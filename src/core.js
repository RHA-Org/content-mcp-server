// Rules shared by the web pages, the Claude connector and the scheduler.
import { now, randomId } from './util.js';
import { viaBuffer } from './platforms/index.js';
import { TIKTOK_MAX_BYTES } from './platforms/tiktok.js';

export const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
export const MEDIA_TYPES = ['image/jpeg', 'image/png', 'video/mp4', 'video/quicktime'];
const PKT_OFFSET = 5 * 3600; // Pakistan has no daylight saving time

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function schedule(env) {
  const days = String(env.POST_DAYS || '2,4,5').split(',').map(Number); // 0 = Sunday
  const [h, m] = String(env.POST_TIME_PKT || '08:10').split(':').map(Number);
  if (!days.length || days.some((d) => !(d >= 0 && d <= 6)) || !(h >= 0 && h < 24) || !(m >= 0 && m < 60)) throw new Error('POST_DAYS or POST_TIME_PKT is not valid');
  return { days, seconds: h * 3600 + m * 60 };
}
export const scheduleText = (env) => `${schedule(env).days.map((d) => DAY_NAMES[d]).join(', ')} at ${env.POST_TIME_PKT || '08:10'} Karachi time`;

/** The next posting slot after `from`, skipping any slot in `taken`. */
export function nextSlot(env, from = now(), taken = new Set()) {
  const { days, seconds } = schedule(env);
  let day = Math.floor((from + PKT_OFFSET) / 86400);
  for (;; day++) {
    const slot = day * 86400 + seconds - PKT_OFFSET;
    if (days.includes((day + 4) % 7) && slot > from && !taken.has(slot)) return slot; // 1 Jan 1970 was a Thursday
  }
}
/** One post per account per slot, so a batch of drafts spreads over the coming days. */
export async function nextFreeSlot(env, accountId, exceptPost = '') {
  const { results } = await env.DB.prepare(`SELECT scheduled_at FROM posts WHERE account_id = ? AND scheduled_at > ? AND id <> ? AND status <> 'failed'`)
    .bind(accountId, now(), exceptPost).all();
  return nextSlot(env, now(), new Set(results.map((r) => r.scheduled_at)));
}
export const showTime = (t) => new Date((t + PKT_OFFSET) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' PKT';

export class UserError extends Error {}

/** LinkedIn's API terms restrict automated posting, so its posts leave only on the person's own click. */
export const linkedinManual = (env) => env.LINKEDIN_AUTO_POST !== 'true';

async function person(env, nameOrId) {
  const p = await env.DB.prepare('SELECT id, name FROM people WHERE id = ?1 OR lower(name) = lower(?1)').bind(String(nameOrId || '')).first();
  if (!p) throw new UserError(`No person called "${nameOrId}"`);
  return p;
}
export const getPerson = person;

/** Checks a post is publishable on its platform before it is saved or approved. */
export function checkPost(platform, text, media) {
  if (!text.trim() && !media) throw new UserError('A post needs text or media');
  if (platform === 'instagram' && !media) throw new UserError('Instagram needs an image or video');
  if (platform === 'instagram' && media?.content_type === 'image/png') throw new UserError('Instagram accepts JPEG images, not PNG');
  if (platform === 'instagram' && text.length > 2200) throw new UserError('Instagram captions are limited to 2200 characters');
  if (platform === 'threads' && text.length > 500) throw new UserError('Threads is limited to 500 characters');
  if (platform === 'linkedin' && text.length > 3000) throw new UserError('LinkedIn is limited to 3000 characters');
  if (platform === 'tiktok' && !media?.content_type.startsWith('video/')) throw new UserError('TikTok needs a video');
  if (platform === 'tiktok' && media.size > TIKTOK_MAX_BYTES) throw new UserError('TikTok videos must be 64 MB or smaller');
}

async function mediaFor(env, personId, mediaId) {
  if (!mediaId) return null;
  const m = await env.DB.prepare('SELECT * FROM media WHERE id = ? AND person_id = ?').bind(mediaId, personId).first();
  if (!m) throw new UserError('That media does not belong to this person');
  return m;
}

export function parseTime(value) {
  if (!/(Z|[+-]\d\d:\d\d)$/.test(value)) throw new UserError('scheduled_at needs a time zone, for example 2026-12-29T08:10:00+05:00');
  const t = Math.floor(Date.parse(value) / 1000);
  if (!Number.isFinite(t)) throw new UserError('scheduled_at is not a valid date');
  return t;
}

/** Automatic posting: Threads, and any account that posts through Buffer. Only the owner can turn it on, on their own page. */
export const canAutoPost = (a) => a.platform === 'threads' || viaBuffer(a);
const autoPosts = (a) => Boolean(a.auto_post) && canAutoPost(a);

export async function createDraft(env, { person: who, account_id, text = '', media_id, scheduled_at }) {
  const p = await person(env, who);
  const a = await env.DB.prepare('SELECT * FROM accounts WHERE id = ? AND person_id = ? AND connected = 1').bind(account_id || '', p.id).first();
  if (!a) throw new UserError('That account is not connected for this person');
  const media = await mediaFor(env, p.id, media_id);
  checkPost(a.platform, text, media);
  const id = randomId(12);
  const at = scheduled_at ? parseTime(scheduled_at) : await nextFreeSlot(env, a.id);
  const auto = autoPosts(a);
  await env.DB.prepare('INSERT INTO posts (id, person_id, account_id, text, media_id, scheduled_at, created_at, updated_at, status, approved_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?7,?8,?9)')
    .bind(id, p.id, a.id, text, media?.id ?? null, at, now(), auto ? 'approved' : 'draft', auto ? now() : null).run();
  if (auto) return { id, status: 'approved', platform: a.platform, account: a.name, scheduled_for: showTime(at), next_step: `Goes out by itself. ${p.name} turned on automatic posting for this account.` };
  return { id, status: 'draft', platform: a.platform, account: a.name, scheduled_for: showTime(at), next_step: linkedinManual(env) && a.platform === 'linkedin' ? `${p.name} presses "Post now" on the web page. LinkedIn posts never go out by timer.` : `${p.name} must approve it on the web page before it can post` };
}

/** Any edit sends an approved post back to draft, so nobody's approval covers text they never saw.
 * The exception is an account whose owner turned on automatic posting. */
export async function updateDraft(env, { post_id, text, media_id, scheduled_at }) {
  const post = await env.DB.prepare('SELECT p.*, a.platform, a.auto_post, a.external_id AS account_external FROM posts p JOIN accounts a ON a.id = p.account_id WHERE p.id = ?').bind(post_id || '').first();
  if (!post || !['draft', 'approved', 'failed', 'dry_run'].includes(post.status)) throw new UserError('That post cannot be edited');
  const newText = text ?? post.text;
  const media = await mediaFor(env, post.person_id, media_id === undefined ? post.media_id : media_id);
  checkPost(post.platform, newText, media);
  const status = autoPosts({ ...post, external_id: post.account_external }) ? 'approved' : 'draft';
  let at = scheduled_at ? parseTime(scheduled_at) : post.scheduled_at;
  if (status === 'approved' && at <= now()) at = await nextFreeSlot(env, post.account_id, post.id);
  const r = await env.DB.prepare(`UPDATE posts SET text = ?, media_id = ?, scheduled_at = ?, status = ?, approved_at = ?, container_id = NULL, error = NULL,
      version = version + 1, updated_at = ? WHERE id = ? AND version = ?`)
    .bind(newText, media?.id ?? null, at, status, status === 'approved' ? now() : null, now(), post.id, post.version).run();
  if (!r.meta.changes) throw new UserError('The post changed at the same moment. Try again.');
  return { id: post.id, status, scheduled_for: showTime(at) };
}

export async function deleteDraft(env, postId, personId = null) {
  const r = await env.DB.prepare(`DELETE FROM posts WHERE id = ?1 AND (?2 IS NULL OR person_id = ?2) AND status IN ('draft','approved','failed','dry_run','needs_check')`)
    .bind(postId || '', personId).run();
  if (!r.meta.changes) throw new UserError('That post cannot be deleted');
  return { deleted: postId };
}

/** Google Drive share links become direct download links; anything else must be https. */
export function directLink(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new UserError('That is not a valid link'); }
  if (u.protocol !== 'https:') throw new UserError('Only https links are accepted');
  const id = u.hostname === 'drive.google.com' && (u.pathname.match(/\/file\/d\/([\w-]+)/)?.[1] || u.searchParams.get('id'));
  if (id) return `https://drive.google.com/uc?export=download&id=${id}`;
  return u.toString();
}

/** Asks the server for a file's type and size without downloading all of it. */
async function probe(url) {
  const res = await fetch(url, { headers: { Range: 'bytes=0-0' } });
  if (!res.ok && res.status !== 206) throw new UserError(`Could not open the file (${res.status}). Is it shared as "anyone with the link"?`);
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (type.startsWith('text/html')) throw new UserError('That link opens a web page, not a file. In Google Drive choose "Anyone with the link" and copy the file link.');
  if (!MEDIA_TYPES.includes(type)) throw new UserError(`Unsupported file type "${type}". Use JPEG, PNG, MP4 or MOV.`);
  const total = Number((res.headers.get('content-range') || '').split('/')[1] || res.headers.get('content-length'));
  if (!total || total > MAX_MEDIA_BYTES) throw new UserError('Files must be between 1 byte and 64 MB');
  await res.body?.cancel();
  return { type, total };
}

/** Approval covers the exact file: stop if the link now gives a different or private one. */
export async function checkMediaUnchanged(media) {
  const { type, total } = await probe(media.url);
  if (type !== media.content_type || total !== media.size) throw new UserError('The file behind the link changed after it was added. Add it again and approve again.');
}

async function saveMedia(env, personId, url, label) {
  const { type, total } = await probe(url);
  const id = randomId(18);
  await env.DB.prepare('INSERT INTO media (id, person_id, content_type, size, url, label, created_at) VALUES (?,?,?,?,?,?,?)')
    .bind(id, personId, type, total, url, String(label || '').slice(0, 120), now()).run();
  return { media_id: id, content_type: type, size: total };
}

export async function mediaFromUrl(env, { person: who, url, label }) {
  const p = await person(env, who);
  return saveMedia(env, p.id, directLink(url), label);
}
