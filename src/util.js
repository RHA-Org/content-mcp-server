const enc = new TextEncoder();
const dec = new TextDecoder();

export const now = () => Math.floor(Date.now() / 1000);

export function randomId(bytes = 16) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
export function b64url(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
export async function sha256(text) {
  return b64url(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}
/** Compares two strings through their hashes so timing does not leak content. */
export async function safeEqual(a, b) {
  const [x, y] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// TOKEN_KEY and SESSION_KEY are made by the server itself on its first timer run and kept in KV, apart from
// the database that holds the encrypted tokens. A Cloudflare secret with the same name wins.
const OWN_KEYS = ['TOKEN_KEY', 'SESSION_KEY'];
const kept = {};
async function need(env, name) {
  const value = env[name] || (kept[name] ??= await env.OAUTH_KV.get(`own-key:${name}`));
  if (!value || String(value).length < 16) { kept[name] = undefined; throw new Error('Server setup is not finished: its keys are missing'); }
  return value;
}
/** Runs only from the timer, so two visitors can never create two different keys. */
export async function ensureKeys(env) {
  for (const name of OWN_KEYS) {
    if (env[name] || (await env.OAUTH_KV.get(`own-key:${name}`))) continue;
    if (name === 'TOKEN_KEY' && (await env.DB.prepare('SELECT 1 FROM accounts WHERE token_enc IS NOT NULL').first())) throw new Error('TOKEN_KEY is missing although accounts are connected');
    await env.OAUTH_KV.put(`own-key:${name}`, randomId(32));
    console.log(JSON.stringify({ event: 'key_created', name }));
  }
}

// Tokens at rest: AES-GCM with a key derived from the TOKEN_KEY secret.
async function aesKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(await need(env, 'TOKEN_KEY')));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function seal(env, text) {
  if (!text) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), enc.encode(text));
  return `${b64url(iv)}.${b64url(out)}`;
}
export async function open(env, sealed) {
  if (!sealed) return null;
  const [iv, data] = sealed.split('.');
  return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64url(iv) }, await aesKey(env), unb64url(data)));
}

// Signed, expiring values for session cookies and OAuth "state".
async function hmac(env, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(await need(env, 'SESSION_KEY')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
export async function sign(env, payload, ttlSeconds) {
  const body = b64url(enc.encode(JSON.stringify({ ...payload, exp: now() + ttlSeconds })));
  return `${body}.${await hmac(env, body)}`;
}
export async function verify(env, token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac || !(await safeEqual(mac, await hmac(env, body)))) return null;
  const data = JSON.parse(dec.decode(unb64url(body)));
  return data.exp > now() ? data : null;
}

export function cookie(request, name) {
  const m = (request.headers.get('Cookie') || '').match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return m ? m[1] : null;
}
export const setCookie = (name, value, maxAge) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function redirect(location, cookies = []) {
  const headers = new Headers({ Location: location });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(null, { status: 303, headers });
}

/** Downloads an approved file (64 MB at most) and refuses anything but that exact size. */
export async function mediaBytes(media) {
  const res = await fetch(media.url);
  if (!res.ok || (res.headers.get('content-type') || '').startsWith('text/html')) throw new Error(`The file could not be downloaded (${res.status}). Is it still shared as "anyone with the link"?`);
  const buf = await res.arrayBuffer();
  if (buf.byteLength !== media.size) throw new Error('The file changed after it was added. Add it again and approve again.');
  return buf;
}

/** Calls an API and throws a short, token-free error when it fails. */
export async function api(env, label, url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  const tiktokError = data.error?.code && data.error.code !== 'ok';
  if (!res.ok || tiktokError) {
    const msg = data.error?.message || data.message || data.error_description || data.error_message || text.slice(0, 200);
    throw new Error(`${label} failed (${res.status}): ${msg}`);
  }
  return { data, res };
}
