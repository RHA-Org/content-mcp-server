// Web pages: admin (add people), each person's own page (connect, upload, approve) and the Claude sign-in.
import { platforms, signIns, viaBuffer } from './platforms/index.js';
import { bufferChannels } from './platforms/buffer.js';
import { mediaFromUrl, deleteDraft, showTime, checkPost, nextFreeSlot, scheduleText, linkedinManual, canAutoPost, UserError } from './core.js';
import { publishOne } from './publish.js';
import { engagementAction } from './engage.js';
import { esc, redirect, cookie, setCookie, sign, verify, sha256, safeEqual, randomId, now, seal } from './util.js';

function page(env, title, body, status = 200, extra = {}) {
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; frame-ancestors 'none'", ...extra,
  });
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} | ${esc(env.BRAND)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:720px;margin:24px auto;padding:0 16px;color:#1c1c1c}h1{font-size:1.4rem}h2{font-size:1.1rem;margin-top:28px}
.card{border:1px solid #ddd;border-radius:8px;padding:12px;margin:10px 0}button,.btn{font:inherit;padding:8px 14px;border-radius:6px;border:1px solid #333;background:#fff;color:#111;text-decoration:none;cursor:pointer;display:inline-block;margin:3px 0}
.primary{background:#111;color:#fff}input,select{font:inherit;padding:8px;max-width:100%}textarea{font:inherit;padding:8px;width:100%;box-sizing:border-box;min-height:84px}pre{white-space:pre-wrap;font:inherit;margin:8px 0}img,video{max-width:100%;max-height:320px}small{color:#666}.warn{background:#fff6d6;padding:8px 12px;border-radius:6px}form{display:inline}</style>
<h1>${esc(env.BRAND)}</h1>${body}
<p><small><a href="${esc(env.PRIVACY_URL)}">Privacy</a> · <a href="${esc(env.TERMS_URL)}">Terms</a></small></p></html>`, { status, headers });
}

const session = async (env, request, name, role) => {
  const s = await verify(env, cookie(request, name));
  return s?.role === role ? s : null;
};

async function currentPerson(env, request) {
  const s = await session(env, request, 'person', 'person');
  if (!s) return null;
  const p = await env.DB.prepare('SELECT id, name, link_version FROM people WHERE id = ?').bind(s.id).first();
  return p && p.link_version === s.v ? p : null; // issuing a new link signs out the old one
}

async function adminPasswordOk(env, request, password) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const { n } = await env.DB.prepare('SELECT COUNT(*) n FROM login_failures WHERE ip = ? AND at > ?').bind(ip, now() - 900).first();
  if (n >= 8) throw new UserError('Too many wrong passwords. Wait 15 minutes.');
  if (env.ADMIN_PASSWORD?.length >= 12 && (await safeEqual(password, env.ADMIN_PASSWORD))) return true;
  await env.DB.prepare('INSERT INTO login_failures (ip, at) VALUES (?, ?)').bind(ip, now()).run();
  return false;
}

const passwordForm = (action, hidden = '', label = 'Sign in') =>
  `<form method="post" action="${action}">${hidden}<p><input type="password" name="password" placeholder="Admin password" autocomplete="current-password" required> <button class="primary">${label}</button></p></form>`;

// ---------- admin ----------
async function adminPage(env, notice = '') {
  const { results } = await env.DB.prepare(`SELECT p.id, p.name, (SELECT COUNT(*) FROM accounts a WHERE a.person_id = p.id AND a.connected = 1) n FROM people p ORDER BY name`).all();
  const { results: shared } = await env.DB.prepare(`SELECT a.id, a.platform, a.name, a.person_id FROM accounts a WHERE a.connected = 1 AND a.platform IN ('facebook','instagram') AND a.external_id NOT LIKE 'buffer:%' ORDER BY a.name, a.platform`).all();
  return page(env, 'Admin', `${notice}${env.DRY_RUN !== 'false' ? '<p class="warn">Test mode is on. Nothing is sent to any platform.</p>' : ''}
<h2>People</h2>${results.map((p) => `<div class="card"><b>${esc(p.name)}</b> <small>${p.n} connected</small>
<form method="post" action="/admin/new-link"><input type="hidden" name="id" value="${esc(p.id)}"><button>New private link</button></form></div>`).join('') || '<p>No one yet.</p>'}
${shared.length ? `<h2>Who does each Page belong to?</h2><p><small>One person can connect several Pages from a business portfolio. Give each Page and Instagram account to the person who approves its posts.</small></p>${shared.map((a) => `<div class="card"><form method="post" action="/admin/assign"><b>${esc(a.name)}</b> <small>${esc(a.platform)}</small> <input type="hidden" name="id" value="${esc(a.id)}"><select name="person">${results.map((p) => `<option value="${esc(p.id)}"${p.id === a.person_id ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select> <button>Save</button></form></div>`).join('')}` : ''}
<h2>Add a person</h2><form method="post" action="/admin/people"><input name="name" maxlength="60" required placeholder="Name"> <button class="primary">Add</button></form>`);
}
const linkNotice = (env, name, token) => `<p class="warn">Private link for <b>${esc(name)}</b>. It is shown only now. Send it to that person only:<br><code>${esc(env.PUBLIC_URL)}/join/${esc(token)}</code></p>`;

// ---------- person ----------
async function personPage(env, p, notice = '') {
  const [{ results: accounts }, { results: posts }, { results: media }, { results: engage }] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM accounts WHERE person_id = ? AND connected = 1 ORDER BY platform, name').bind(p.id),
    env.DB.prepare(`SELECT p.*, a.platform, a.name AS account, m.content_type, m.url AS media_url FROM posts p JOIN accounts a ON a.id = p.account_id LEFT JOIN media m ON m.id = p.media_id
        WHERE p.person_id = ? ORDER BY (p.status = 'draft') DESC, p.scheduled_at DESC LIMIT 50`).bind(p.id),
    env.DB.prepare('SELECT * FROM media WHERE person_id = ? ORDER BY created_at DESC LIMIT 12').bind(p.id),
    env.DB.prepare(`SELECT * FROM engagements WHERE person_id = ? AND status IN ('suggested','approved','failed','needs_check','dry_run') ORDER BY created_at DESC LIMIT 40`).bind(p.id),
  ]);
  const button = (action, post, label, cls = '') => `<form method="post" action="/me/${action}"><input type="hidden" name="id" value="${esc(post.id)}"><input type="hidden" name="version" value="${post.version}"><button class="${cls}">${label}</button></form>`;
  const preview = (post) => !post.media_id ? '' : `<p><a href="${esc(post.media_url)}" target="_blank" rel="noopener noreferrer">Open the attached ${post.content_type.startsWith('video/') ? 'video' : 'image'}</a></p>`;
  const actions = (post) => [
    post.status === 'draft' ? button('approve', post, post.platform === 'linkedin' && linkedinManual(env) ? 'Post now' : 'Approve', 'primary') : '',
    post.status === 'approved' ? button('unapprove', post, 'Take back approval') : '',
    ['draft', 'approved', 'failed', 'dry_run', 'needs_check'].includes(post.status) ? button('delete', post, 'Delete') : '',
  ].join(' ');
  const engageCard = (e) => {
    const canSend = e.account_id && e.target_id && ['suggested', 'failed', 'dry_run'].includes(e.status);
    const later = e.scheduled_at > now() && e.platform !== 'linkedin';
    return `<div class="card"><b>${esc(e.platform)}</b> · ${esc(e.status)} ${e.scheduled_at ? `<small>for ${showTime(e.scheduled_at)}</small>` : ''}<br>${esc(e.post_summary)}${e.why ? `<br><small>${esc(e.why)}</small>` : ''}${e.posted_at ? `<br><small>Posted ${showTime(e.posted_at)}${e.time_confirmed ? '' : ' (time not confirmed)'}</small>` : ''}
<p><a class="btn" href="${esc(e.post_url)}" target="_blank" rel="noopener noreferrer">Open the post</a></p>${e.error ? `<p class="warn">${esc(e.error)}</p>` : ''}
<form method="post" action="/me/engage"><input type="hidden" name="id" value="${esc(e.id)}"><input type="hidden" name="version" value="${e.version}"><textarea name="text" aria-label="Comment">${esc(e.text)}</textarea>
${canSend ? `<button class="primary" name="do" value="send">${later ? 'Approve for that time' : 'Send comment'}</button>` : ''} <button name="do" value="done">I posted it</button> <button name="do" value="skip">Skip</button></form></div>`;
  };
  return page(env, p.name, `${notice}<p>Signed in as <b>${esc(p.name)}</b>.</p>${env.DRY_RUN !== 'false' ? '<p class="warn">Test mode is on. Approved posts are marked "dry_run" and not sent.</p>' : ''}
<h2>Connect your accounts</h2><p>${signIns.map((k) => platforms[k].configured(env) ? `<a class="btn" href="/connect/${k}">${esc(platforms[k].label)}</a>` : `<small>${esc(platforms[k].label)}: not set up yet. </small>`).join(' ')}</p>
${accounts.map((a) => `<div class="card">${esc(platforms[a.platform].label.split(' + ')[0])}: <b>${esc(a.name)}</b> ${viaBuffer(a) ? '<small>posts through Buffer</small>' : ''}${a.expires_at ? `<small>sign-in until ${showTime(a.expires_at)}</small>` : ''}
<form method="post" action="/me/disconnect"><input type="hidden" name="id" value="${esc(a.id)}"><button>Disconnect</button></form>${canAutoPost(a) ? ` <form method="post" action="/me/auto"><input type="hidden" name="id" value="${esc(a.id)}"><input type="hidden" name="on" value="${a.auto_post ? 0 : 1}"><button>${a.auto_post ? 'Turn off automatic posting' : 'Post here without asking me'}</button></form><br><small>${a.auto_post ? 'Automatic posting is on. New posts go out at their time without your approval.' : 'Each post waits for your approval.'}</small>` : ''}</div>`).join('')}
<h2>Automatic public posting (Buffer)</h2><p><small>For TikTok, Facebook and Instagram. Make a free account on buffer.com, connect up to 3 channels there, create an API key in its settings and paste it here. The key is stored encrypted. Paste it again after adding a channel.</small></p><form method="post" action="/me/buffer"><input type="password" name="key" autocomplete="off" required placeholder="Buffer API key"> <button>Connect Buffer</button></form>
<h2>Posts</h2><p><small>Usual posting time: ${esc(scheduleText(env))}. A post approved after its time moves to the next free slot.${linkedinManual(env) ? ' LinkedIn posts go out only when you press "Post now".' : ''}</small></p>${posts.map((post) => `<div class="card"><b>${esc(post.platform)}</b> · ${esc(post.account)} · ${esc(post.status)}<br><small>${showTime(post.scheduled_at)}</small><pre>${esc(post.text)}</pre>${preview(post)}
${post.error ? `<p class="warn">${esc(post.error)}</p>` : ''}<div>${actions(post)}</div></div>`).join('') || '<p>No posts yet.</p>'}
${engage.length ? `<h2>Comments to leave</h2><p><small>Change the words if you like. Where there is no Send button, open the post, paste the comment, then press "I posted it".</small></p>${engage.map(engageCard).join('')}` : ''}
<h2>Add an image or video</h2><p><small>Put the file in your Google Drive, choose "Anyone with the link", and paste the link here. Images: JPEG or PNG. Videos: MP4 or MOV, up to 64 MB.</small></p><form method="post" action="/me/upload"><input name="url" type="url" placeholder="https://drive.google.com/..." required style="width:100%;max-width:520px"> <input name="label" placeholder="Short description" maxlength="120"> <button>Add</button></form>
${media.map((m) => `<div class="card"><small>${esc(m.label || m.content_type)} · ${esc(m.id)}</small> <a href="${esc(m.url)}" rel="noopener">open</a></div>`).join('')}`);
}

async function personAction(env, request, p, action) {
  const form = await request.formData();
  const id = String(form.get('id') || '');
  if (action === 'engage') {
    const what = String(form.get('do'));
    if (!['send', 'done', 'skip'].includes(what)) throw new UserError('Unknown action');
    await engagementAction(env, p.id, what, { id, version: form.get('version'), text: form.get('text') });
  } else if (action === 'upload') {
    await mediaFromUrl(env, { person: p.id, url: String(form.get('url') || ''), label: form.get('label') });
  } else if (action === 'approve') {
    const post = await env.DB.prepare(`SELECT p.*, a.platform FROM posts p JOIN accounts a ON a.id = p.account_id WHERE p.id = ? AND p.person_id = ?`).bind(id, p.id).first();
    if (!post) throw new UserError('Post not found');
    checkPost(post.platform, post.text, post.media_id ? await env.DB.prepare('SELECT * FROM media WHERE id = ?').bind(post.media_id).first() : null);
    // Approved too late for its time: use the next free slot instead of posting at a random moment.
    const byHand = post.platform === 'linkedin' && linkedinManual(env);
    const at = byHand ? now() : post.scheduled_at > now() ? post.scheduled_at : await nextFreeSlot(env, post.account_id, post.id);
    // The version must match what was on screen, so an edit made meanwhile is never approved unseen.
    const r = await env.DB.prepare(`UPDATE posts SET status = 'approved', approved_at = ?1, updated_at = ?1, scheduled_at = ?5 WHERE id = ?2 AND person_id = ?3 AND status = 'draft' AND version = ?4`)
      .bind(now(), id, p.id, Number(form.get('version')), at).run();
    if (!r.meta.changes) throw new UserError('This post changed since you opened the page. Read it again, then approve.');
    if (byHand) await publishOne(env, { id, status: 'approved' });
  } else if (action === 'buffer') {
    const found = await bufferChannels(String(form.get('key') || '').trim());
    if (!found.length) throw new UserError('Buffer has no TikTok, Facebook, Instagram or Threads channel yet. Add one there, then paste the key again.');
    await saveAccounts(env, p, found);
  } else if (action === 'auto') {
    const on = form.get('on') === '1' ? 1 : 0;
    const a = await env.DB.prepare('SELECT platform, external_id FROM accounts WHERE id = ? AND person_id = ? AND connected = 1').bind(id, p.id).first();
    if (!a || !canAutoPost(a)) throw new UserError('Automatic posting is not available for that account');
    await env.DB.prepare('UPDATE accounts SET auto_post = ? WHERE id = ?').bind(on, id).run();
    if (!on) await env.DB.prepare(`UPDATE posts SET status = 'draft', approved_at = NULL, version = version + 1 WHERE account_id = ? AND person_id = ? AND status = 'approved'`).bind(id, p.id).run();
  } else if (action === 'unapprove') {
    await env.DB.prepare(`UPDATE posts SET status = 'draft', approved_at = NULL, version = version + 1, updated_at = ? WHERE id = ? AND person_id = ? AND status = 'approved'`).bind(now(), id, p.id).run();
  } else if (action === 'delete') {
    await deleteDraft(env, id, p.id);
  } else if (action === 'disconnect') {
    await env.DB.batch([
      env.DB.prepare('UPDATE accounts SET connected = 0, auto_post = 0, token_enc = NULL, refresh_enc = NULL, updated_at = ? WHERE id = ? AND person_id = ?').bind(now(), id, p.id),
      env.DB.prepare(`UPDATE posts SET status = 'draft', approved_at = NULL WHERE account_id = ? AND person_id = ? AND status = 'approved'`).bind(id, p.id),
    ]);
  } else return new Response('Not found', { status: 404 });
  return redirect('/me');
}

// ---------- platform sign-ins ----------
async function connectStart(env, p, key) {
  if (!signIns.includes(key) || !platforms[key].configured(env)) return page(env, 'Not set up', '<p>This sign-in is not set up yet.</p>', 404);
  const nonce = randomId();
  const state = await sign(env, { role: 'state', person: p.id, key, nonce }, 900);
  return redirect(platforms[key].authUrl(env, `${env.PUBLIC_URL}/callback/${key}`, state), [setCookie('oauth_nonce', nonce, 900)]);
}

async function connectFinish(env, request, key) {
  const url = new URL(request.url);
  const p = await currentPerson(env, request);
  const state = await verify(env, url.searchParams.get('state'));
  if (!p || !state || state.role !== 'state' || state.key !== key || state.person !== p.id || state.nonce !== cookie(request, 'oauth_nonce'))
    return page(env, 'Sign-in failed', '<p>This sign-in expired or was opened in another browser. Open your private link and try again.</p>', 400);
  if (url.searchParams.get('error')) return personPage(env, p, '<p class="warn">Sign-in was cancelled.</p>');
  const found = await platforms[key].connect(env, url.searchParams.get('code'), `${env.PUBLIC_URL}/callback/${key}`);
  await saveAccounts(env, p, found);
  return redirect('/me', [setCookie('oauth_nonce', '', 0)]);
}

async function saveAccounts(env, p, found) {
  for (const a of found) {
    // A Page this person connected earlier may since have been given to someone else: refresh it there,
    // unless that person disconnected it themselves.
    const given = await env.DB.prepare('SELECT id, connected FROM accounts WHERE platform = ? AND external_id = ? AND connected_by = ? AND person_id <> connected_by').bind(a.platform, String(a.externalId), p.id).first();
    if (given) {
      if (given.connected) await env.DB.prepare('UPDATE accounts SET name = ?, token_enc = ?, refresh_enc = ?, expires_at = ?, updated_at = ? WHERE id = ?')
        .bind(a.name, await seal(env, a.token), await seal(env, a.refresh), a.expiresAt ?? null, now(), given.id).run();
      continue;
    }
    await env.DB.prepare(`INSERT INTO accounts (id, person_id, platform, external_id, name, token_enc, refresh_enc, expires_at, connected, updated_at, connected_by) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,1,?9,?2)
        ON CONFLICT (person_id, platform, external_id) DO UPDATE SET name = excluded.name, token_enc = excluded.token_enc, refresh_enc = excluded.refresh_enc, expires_at = excluded.expires_at, connected = 1, updated_at = excluded.updated_at, connected_by = excluded.connected_by`)
      .bind(randomId(12), p.id, a.platform, String(a.externalId), a.name, await seal(env, a.token), await seal(env, a.refresh), a.expiresAt ?? null, now()).run();
  }
}

// ---------- Claude connector sign-in (OAuth consent) ----------
async function authorize(env, request) {
  const oauth = env.OAUTH_PROVIDER;
  if (request.method === 'GET') {
    const auth = await oauth.parseAuthRequest(request);
    const d = await oauth.describeConsent(auth);
    const consent = await oauth.beginConsent(auth);
    const res = page(env, 'Connect', `<h2>Connect ${esc(d.clientName)}?</h2><p>Access will be sent to <b>${esc(d.redirectHost)}</b>. It can read posts, statistics and comments, and prepare drafts. It cannot approve or send anything.</p>
${d.redirectIsLoopback ? '<p class="warn">This sends access to an app on your computer. Continue only if you just started this yourself.</p>' : ''}
${passwordForm('/authorize', `<input type="hidden" name="handle" value="${esc(consent.handle)}">`, 'Allow')}`);
    for (const [k, v] of consent.headers) if (k.toLowerCase() === 'set-cookie') res.headers.append(k, v);
    return res;
  }
  const form = await request.formData();
  if (!(await adminPasswordOk(env, request, form.get('password')))) return page(env, 'Wrong password', '<p>Wrong password. Start the connection again from Claude.</p>', 401);
  const approved = await oauth.approveConsent(request, String(form.get('handle')), { scope: ['mcp'] });
  const { redirectTo } = await oauth.completeAuthorization({ request: approved.request, userId: 'admin', metadata: {}, scope: ['mcp'], props: { role: 'admin' } });
  approved.headers.set('Location', redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

/** Passes one approved file on to Buffer. The link is signed and works for a day. */
async function mediaFile(env, request, token) {
  const t = await verify(env, token);
  const m = t?.role === 'media' && (await env.DB.prepare('SELECT url, content_type, size FROM media WHERE id = ?').bind(t.id).first());
  if (!m || !['GET', 'HEAD'].includes(request.method)) return new Response('Not found', { status: 404 });
  const headers = new Headers({ 'Content-Type': m.content_type, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
  if (request.method === 'HEAD') { headers.set('Content-Length', String(m.size)); return new Response(null, { headers }); }
  const range = request.headers.get('Range');
  const res = await fetch(m.url, range ? { headers: { Range: range } } : {});
  if (!res.ok || (res.headers.get('content-type') || '').startsWith('text/html')) return new Response('File not available', { status: 502 });
  for (const h of ['Content-Length', 'Content-Range']) if (res.headers.get(h)) headers.set(h, res.headers.get(h));
  return new Response(res.body, { status: res.status, headers });
}

/** TikTok tells us when someone removes the app from their account: forget their tokens at once. */
async function tiktokWebhook(env, request) {
  const body = await request.text();
  const sig = Object.fromEntries((request.headers.get('TikTok-Signature') || '').split(',').map((x) => x.trim().split('=')));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.TIKTOK_CLIENT_SECRET || 'unset'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${sig.t}.${body}`)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (!env.TIKTOK_CLIENT_SECRET || !sig.s || !(await safeEqual(mac, sig.s)) || Math.abs(now() - Number(sig.t)) > 300) return new Response('Bad signature', { status: 401 });
  const e = JSON.parse(body);
  if (e.event === 'authorization.removed' && e.user_openid)
    await env.DB.prepare(`UPDATE accounts SET connected = 0, auto_post = 0, token_enc = NULL, refresh_enc = NULL, updated_at = ? WHERE platform = 'tiktok' AND external_id = ?`).bind(now(), String(e.user_openid)).run();
  return new Response('ok');
}

// ---------- router ----------
async function route(env, request) {
  const url = new URL(request.url);
  const path = url.pathname;
  const post = request.method === 'POST';

  if (path === '/webhooks/tiktok' && post) return tiktokWebhook(env, request);

  // Cross-site form posts are refused. The OAuth helper protects /authorize with its own handle too.
  if (post && request.headers.get('Origin') !== new URL(env.PUBLIC_URL).origin) return new Response('Bad origin', { status: 403 });

  if (path === '/') return page(env, 'Home', '<p>This service drafts, schedules and publishes social posts for accounts their owners connect. The owner approves each post, or chooses automatic posting for an account.</p><p>If you were invited, open your private link.</p>');
  if (path === '/authorize') return authorize(env, request);
  if (env.TIKTOK_VERIFY_CODE && path === `/tiktok${env.TIKTOK_VERIFY_CODE}.txt`)
    return new Response(`tiktok-developers-site-verification=${env.TIKTOK_VERIFY_CODE}`, { headers: { 'Content-Type': 'text/plain' } });

  const shared = path.match(/^\/media\/([\w-]+\.[\w-]+)\/file\.\w+$/);
  if (shared) return mediaFile(env, request, shared[1]);

  if (path.startsWith('/join/')) {
    const p = await env.DB.prepare('SELECT id, link_version FROM people WHERE link_hash = ?').bind(await sha256(path.slice(6))).first();
    if (!p) return page(env, 'Link not valid', '<p>This link is not valid. Ask for a new one.</p>', 404);
    return redirect('/me', [setCookie('person', await sign(env, { role: 'person', id: p.id, v: p.link_version }, 30 * 86400), 30 * 86400)]);
  }

  if (path === '/admin/login' && post) {
    const form = await request.formData();
    if (!(await adminPasswordOk(env, request, form.get('password')))) return page(env, 'Admin', `<p class="warn">Wrong password.</p>${passwordForm('/admin/login')}`, 401);
    return redirect('/admin', [setCookie('admin', await sign(env, { role: 'admin' }, 8 * 3600), 8 * 3600)]);
  }
  if (path.startsWith('/admin')) {
    if (!(await session(env, request, 'admin', 'admin'))) return page(env, 'Admin', passwordForm('/admin/login'), 401);
    if (path === '/admin/people' && post) {
      const name = String((await request.formData()).get('name') || '').trim().slice(0, 60);
      if (!name) throw new UserError('Enter a name');
      if (await env.DB.prepare('SELECT 1 FROM people WHERE lower(name) = lower(?)').bind(name).first()) throw new UserError('That name already exists');
      const token = randomId(32);
      await env.DB.prepare('INSERT INTO people (id, name, link_hash, created_at) VALUES (?,?,?,?)').bind(randomId(12), name, await sha256(token), now()).run();
      return adminPage(env, linkNotice(env, name, token));
    }
    if (path === '/admin/assign' && post) {
      const form = await request.formData();
      const a = await env.DB.prepare(`SELECT id, person_id, name FROM accounts WHERE id = ? AND connected = 1 AND platform IN ('facebook','instagram') AND external_id NOT LIKE 'buffer:%'`).bind(String(form.get('id'))).first();
      const to = await env.DB.prepare('SELECT id, name FROM people WHERE id = ?').bind(String(form.get('person'))).first();
      if (!a || !to) throw new UserError('Account or person not found');
      if (a.person_id !== to.id) {
        const waiting = await env.DB.prepare(`SELECT 1 FROM posts WHERE account_id = ?1 AND status IN ('draft','approved','publishing','processing') UNION SELECT 1 FROM engagements WHERE account_id = ?1 AND status IN ('suggested','approved','sending')`).bind(a.id).first();
        if (waiting) throw new UserError('This account still has waiting posts or comments. Finish or delete them first.');
        if (await env.DB.prepare('SELECT 1 FROM accounts x JOIN accounts a ON a.platform = x.platform AND a.external_id = x.external_id WHERE a.id = ? AND x.person_id = ?').bind(a.id, to.id).first()) throw new UserError(`${to.name} already has this account`);
        await env.DB.prepare('UPDATE accounts SET person_id = ?, updated_at = ? WHERE id = ?').bind(to.id, now(), a.id).run();
      }
      return adminPage(env, `<p class="warn">${esc(a.name)} now belongs to ${esc(to.name)}.</p>`);
    }
    if (path === '/admin/new-link' && post) {
      const id = String((await request.formData()).get('id'));
      const token = randomId(32);
      const p = await env.DB.prepare('UPDATE people SET link_hash = ?, link_version = link_version + 1 WHERE id = ? RETURNING name').bind(await sha256(token), id).first();
      if (!p) throw new UserError('Person not found');
      return adminPage(env, linkNotice(env, p.name, token));
    }
    return adminPage(env);
  }

  const callback = path.match(/^\/callback\/(\w+)$/);
  if (callback && signIns.includes(callback[1])) return connectFinish(env, request, callback[1]);

  if (path === '/me' || path.startsWith('/me/') || path.startsWith('/connect/')) {
    const p = await currentPerson(env, request);
    if (!p) return page(env, 'Sign in', '<p>Open your private link to sign in.</p>', 401);
    if (path.startsWith('/connect/')) return connectStart(env, p, path.slice(9));
    if (post) return personAction(env, request, p, path.slice(4));
    return personPage(env, p);
  }
  return new Response('Not found', { status: 404 });
}

export const webHandler = {
  async fetch(request, env) {
    try {
      return await route(env, request);
    } catch (e) {
      console.error(JSON.stringify({ event: 'web_error', path: new URL(request.url).pathname.split('/')[1], message: e.message }));
      const known = e instanceof UserError || e.name === 'AuthorizationError' || / failed |^No Facebook/.test(e.message);
      return page(env, 'Problem', `<p class="warn">${esc(known ? e.description || e.message : 'Something went wrong. Please try again.')}</p><p><a href="/me">Back</a></p>`, known ? 400 : 500);
    }
  },
};
