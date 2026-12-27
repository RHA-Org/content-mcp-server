// Comments, replies, statistics and profile reading. Nothing here is sent without the person's own click.
import { platforms, viaBuffer } from './platforms/index.js';
import { freshToken } from './publish.js';
import { getPerson, parseTime, showTime, UserError } from './core.js';
import { linkedinUrn } from './platforms/linkedin.js';
import { now, randomId } from './util.js';

const KEEP_DAYS = 30;
const LIMITS = { linkedin: 1250, facebook: 8000, instagram: 2200, threads: 500, tiktok: 150 };

/** Comments to suggest per person per day: 5 in the first month, then 5 more each month, up to 25. */
export function dailyTarget(env, at = now()) {
  const month = (t) => { const d = new Date((t + 5 * 3600) * 1000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
  const start = Date.parse(`${env.ENGAGE_START || '2027-01-01'}T00:00:00+05:00`) / 1000;
  return Math.min(25, 5 * (Math.max(0, month(at) - month(start)) + 1));
}
const maxAgeHours = (env) => Number(env.ENGAGE_MAX_AGE_HOURS) || 24;

/** LinkedIn, Instagram and TikTok build the time of posting into the post's id, so its age can be checked. */
export function postedAt(link) {
  let ms = null;
  const li = linkedinUrn(link)?.match(/(\d+)$/);
  const ig = String(link).match(/instagram\.com\/(?:[\w.]+\/)?(?:p|reel|tv)\/([\w-]{11})/);
  const tt = String(link).match(/\/(?:video|photo)\/(\d{15,})/);
  if (li) ms = Number(BigInt(li[1]) >> 22n);
  else if (ig) {
    const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    ms = Number(([...ig[1]].reduce((n, c) => n * 64n + BigInt(abc.indexOf(c)), 0n) >> 23n) + 1314220021721n);
  } else if (tt) ms = Number(BigInt(tt[1]) >> 32n) * 1000;
  const t = ms && Math.floor(ms / 1000);
  return t && t > 1300000000 && t < now() + 3600 ? t : null;
}

async function account(env, accountId, personId = null) {
  const a = await env.DB.prepare('SELECT * FROM accounts WHERE id = ?1 AND connected = 1 AND (?2 IS NULL OR person_id = ?2)').bind(accountId || '', personId).first();
  if (!a) throw new UserError('That account is not connected for this person');
  if (viaBuffer(a)) throw new UserError('This account only posts, through Buffer. For statistics, comments and replies use the account that is connected directly.');
  return a;
}

/** Runs one read and turns a platform error into a note, so one broken account does not hide the others. */
async function attempt(fn) {
  try { return await fn(); } catch (e) { return { error: String(e.message).slice(0, 300) }; }
}

export async function getProfile(env, { person }) {
  const p = await getPerson(env, person);
  const notes = await env.DB.prepare('SELECT notes, updated_at FROM profile_notes WHERE person_id = ?').bind(p.id).first();
  const { results } = await env.DB.prepare('SELECT * FROM accounts WHERE person_id = ? AND connected = 1 ORDER BY platform').bind(p.id).all();
  const accounts = [];
  for (const a of results.slice(0, 20)) {
    const read = !viaBuffer(a) && platforms[a.platform].profile;
    accounts.push({ account_id: a.id, platform: a.platform, name: a.name, ...(read ? await attempt(async () => read(env, { token: await freshToken(env, a), account: a })) : {}) });
  }
  return { person: p.name, about_this_person: notes ? { text: notes.notes, saved: showTime(notes.updated_at) } : null, accounts };
}

export async function saveProfileNotes(env, { person, notes }) {
  const p = await getPerson(env, person);
  const text = String(notes || '').trim();
  if (!text || text.length > 20000) throw new UserError('Notes must be between 1 and 20000 characters');
  await env.DB.prepare('INSERT INTO profile_notes (person_id, notes, updated_at) VALUES (?1,?2,?3) ON CONFLICT (person_id) DO UPDATE SET notes = ?2, updated_at = ?3').bind(p.id, text, now()).run();
  return { saved_for: p.name, characters: text.length };
}

export async function getStatistics(env, { account_id, limit }) {
  const a = await account(env, account_id);
  if (!platforms[a.platform].recent || platforms[a.platform].canList?.(env) === false) throw new UserError(`${platforms[a.platform].label} does not give this app statistics`);
  const n = Math.min(Math.max(Number(limit) || 10, 1), 15);
  return { platform: a.platform, account: a.name, posts: await platforms[a.platform].recent(env, { token: await freshToken(env, a), account: a, limit: n }) };
}

export async function listComments(env, { account_id, post_id }) {
  const a = await account(env, account_id);
  if (!platforms[a.platform].comments) throw new UserError(`${platforms[a.platform].label} does not let this app read comments`);
  if (!/^[\w-]+$/.test(String(post_id || ''))) throw new UserError('post_id is not valid. Take it from get_statistics.');
  return { platform: a.platform, comments: await platforms[a.platform].comments(env, { token: await freshToken(env, a), postId: post_id }) };
}

/** Saves ready-made comments for one person to look at. Each one still needs that person's click. */
export async function suggestEngagement(env, { person, items }) {
  const p = await getPerson(env, person);
  if (!Array.isArray(items) || !items.length || items.length > 25) throw new UserError('Send between 1 and 25 items');
  const fresh = items.filter((it) => !it.reply_to_comment_id).length;
  const midnight = Math.floor((now() + 5 * 3600) / 86400) * 86400 - 5 * 3600;
  const { n } = await env.DB.prepare(`SELECT COUNT(*) n FROM engagements WHERE person_id = ? AND created_at >= ? AND status <> 'skipped' AND posted_at IS NOT NULL`).bind(p.id, midnight).first();
  if (n + fresh > dailyTarget(env)) throw new UserError(`${p.name} can get ${dailyTarget(env)} comments a day this month; ${n} are already on the page today`);
  const rows = [];
  for (const [i, it] of items.entries()) {
    const bad = (m) => { throw new UserError(`Item ${i + 1}: ${m}`); };
    if (!LIMITS[it.platform]) bad('unknown platform');
    const text = String(it.text || '').trim();
    if (!text || text.length > LIMITS[it.platform]) bad(`the comment must be 1 to ${LIMITS[it.platform]} characters`);
    let url;
    try { url = new URL(it.post_url); } catch { bad('post_url is not a valid link'); }
    const domain = { linkedin: 'linkedin.com', facebook: 'facebook.com', instagram: 'instagram.com', threads: 'threads.', tiktok: 'tiktok.com' }[it.platform];
    const host = url.hostname;
    const ok = it.platform === 'threads' ? /(^|\.)threads\.(net|com)$/.test(host) : host === domain || host.endsWith(`.${domain}`);
    if (url.protocol !== 'https:' || !ok) bad(`post_url must be an https link on ${it.platform}`);

    let accountId = null; let target = null; let posted = null; let confirmed = 0;
    if (!it.reply_to_comment_id) {
      posted = postedAt(it.post_url);
      confirmed = posted ? 1 : 0;
      posted ??= it.posted_at ? parseTime(it.posted_at) : bad('posted_at is needed for this link');
      const hours = Math.floor((now() - posted) / 3600);
      if (hours >= maxAgeHours(env) || posted > now() + 3600) bad(`that post is ${hours} hours old; only posts from the last ${maxAgeHours(env)} hours are allowed`);
    }
    if (it.reply_to_comment_id) {
      const a = await account(env, it.account_id, p.id);
      if (a.platform !== it.platform || !platforms[a.platform].reply) bad('replies are only possible on Facebook and Instagram, with the matching account_id');
      if (!/^\w+$/.test(it.reply_to_comment_id)) bad('reply_to_comment_id is not valid');
      [accountId, target] = [a.id, it.reply_to_comment_id];
    } else if (it.platform === 'linkedin') {
      target = linkedinUrn(it.post_url);
      const a = target && await env.DB.prepare(`SELECT id FROM accounts WHERE person_id = ? AND platform = 'linkedin' AND connected = 1`).bind(p.id).first();
      accountId = a?.id ?? null;
    }
    const at = it.scheduled_at ? parseTime(it.scheduled_at) : null;
    if (at && (!it.reply_to_comment_id)) bad('only replies on your own Facebook and Instagram posts can be scheduled');
    rows.push([randomId(12), p.id, accountId, it.platform, url.toString(), target, String(it.post_summary || '').slice(0, 400), String(it.why || '').slice(0, 300), text, at, now(), now(), posted, confirmed]);
  }
  const insert = env.DB.prepare('INSERT INTO engagements (id, person_id, account_id, platform, post_url, target_id, post_summary, why, text, scheduled_at, created_at, updated_at, posted_at, time_confirmed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  await env.DB.batch(rows.map((r) => insert.bind(...r)));
  return { saved: rows.length, next_step: `${p.name} opens ${env.PUBLIC_URL}/me to send, copy or skip each one` };
}

export async function listEngagement(env, { person, status }) {
  const p = await getPerson(env, person);
  const { results } = await env.DB.prepare(`SELECT id, platform, post_url, post_summary, text, status, scheduled_at, error FROM engagements
      WHERE person_id = ?1 AND (?2 IS NULL OR status = ?2) ORDER BY created_at DESC LIMIT 60`).bind(p.id, status || null).all();
  return results.map(({ scheduled_at, ...r }) => ({ ...r, scheduled_for: scheduled_at ? showTime(scheduled_at) : null }));
}

/** The person's click on their own page. `text` is what they saw or edited there. */
export async function engagementAction(env, personId, action, { id, version, text }) {
  const e = await env.DB.prepare('SELECT * FROM engagements WHERE id = ? AND person_id = ?').bind(id || '', personId).first();
  if (!e) throw new UserError('That comment was not found');
  if (action === 'skip' || action === 'done') {
    await env.DB.prepare(`UPDATE engagements SET status = ?, updated_at = ? WHERE id = ? AND status IN ('suggested','approved','failed','dry_run','needs_check')`).bind(action === 'skip' ? 'skipped' : 'done', now(), e.id).run();
    return;
  }
  const body = String(text || '').trim();
  if (!e.account_id || !e.target_id) throw new UserError('This one cannot be sent from here. Open the post and paste the comment.');
  if (!body || body.length > LIMITS[e.platform]) throw new UserError(`The comment must be 1 to ${LIMITS[e.platform]} characters`);
  const wait = e.scheduled_at > now() && e.platform !== 'linkedin';
  const r = await env.DB.prepare(`UPDATE engagements SET status = 'approved', text = ?, approved_at = ?, updated_at = ?, version = version + 1, error = NULL WHERE id = ? AND version = ? AND status IN ('suggested','failed','dry_run')`)
    .bind(body, now(), now(), e.id, Number(version)).run();
  if (!r.meta.changes) throw new UserError('This comment changed since you opened the page. Look again.');
  if (!wait) await sendOne(env, e.id);
}

async function sendOne(env, id) {
  const claim = await env.DB.prepare(`UPDATE engagements SET status = 'sending', claimed_at = ? WHERE id = ? AND status = 'approved'`).bind(now(), id).run();
  if (!claim.meta.changes) return;
  const finish = (status, extra = {}) => env.DB.prepare('UPDATE engagements SET status = ?, external_id = ?, error = ?, updated_at = ? WHERE id = ?').bind(status, extra.externalId ?? null, extra.error ?? null, now(), id).run();
  try {
    if (env.DRY_RUN !== 'false') return await finish('dry_run');
    const e = await env.DB.prepare('SELECT * FROM engagements WHERE id = ?').bind(id).first();
    const a = await account(env, e.account_id, e.person_id);
    const args = { token: await freshToken(env, a), account: a, targetId: e.target_id, text: e.text };
    const externalId = await (a.platform === 'linkedin' ? platforms.linkedin.comment(env, args) : platforms[a.platform].reply(env, args));
    await finish('sent', { externalId });
  } catch (e) {
    console.error(JSON.stringify({ event: 'comment_failed', id, message: e.message }));
    await finish('failed', { error: String(e.message).slice(0, 500) });
  }
}

/** Cron: only replies the person already approved for a time. LinkedIn is never sent from here. */
export async function runEngagement(env) {
  await env.DB.batch([
    env.DB.prepare(`UPDATE engagements SET status = 'needs_check', error = 'Sending stopped half-way. Look at the post before trying again.', updated_at = ?1 WHERE status = 'sending' AND claimed_at < ?2`).bind(now(), now() - 900),
    env.DB.prepare('DELETE FROM engagements WHERE created_at < ?').bind(now() - KEEP_DAYS * 86400),
  ]);
  const { results } = await env.DB.prepare(`SELECT id FROM engagements WHERE status = 'approved' AND platform <> 'linkedin' AND scheduled_at <= ? ORDER BY scheduled_at LIMIT 3`).bind(now()).all();
  for (const { id } of results) await sendOne(env, id);
}
