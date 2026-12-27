// End-to-end test. Runs the real bundle in Miniflare; every outside call is answered by the fake below.
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

execSync('npx wrangler deploy --dry-run --outdir .wrangler/test-build', { stdio: 'ignore' });
const BASE = 'https://localhost';
const calls = [];
let fileSize = 2048;
let bufferPosts = [];
const json = (o, init) => Response.json(o, init);
async function fake(req) {
  const u = new URL(req.url); const k = `${req.method} ${u.host}${u.pathname}`; calls.push(k);
  if (k.endsWith('/oauth/v2/accessToken')) return json({ access_token: 'li-token', expires_in: 5000000 });
  if (k.endsWith('/v2/userinfo')) return json({ sub: 'abc', name: 'Test LinkedIn' });
  if (k === 'POST api.linkedin.com/rest/posts') return new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:1' } });
  if (k.endsWith('/rest/images')) return json({ value: { uploadUrl: 'https://upload.example/li', image: 'urn:li:image:1' } });
  if (u.host === 'upload.example') return new Response(null, { status: 201 });
  if (k.endsWith('/oauth/access_token') && u.host === 'graph.facebook.com') return json({ access_token: 'fb-token' });
  if (k.endsWith('/me/accounts')) return json({ data: [{ id: 'p1', name: 'My Page', access_token: 'page-token', instagram_business_account: { id: 'ig1', username: 'my_ig' } }] });
  if (k.startsWith('POST api.linkedin.com/rest/socialActions/')) return json({}, { status: 201, headers: { 'x-restli-id': '99' } });
  if (k.endsWith('/video/list/')) return json({ data: { videos: [{ id: '1', title: 'Clip', create_time: 1, view_count: 9 }] } });
  if (k.endsWith('/p1/posts')) return json({ data: [{ id: 'p1_1', message: 'Hi', reactions: { summary: { total_count: 4 } }, comments: { summary: { total_count: 1 } }, shares: { count: 2 } }] });
  if (k === 'GET graph.facebook.com/v27.0/p1') return json({ id: 'p1', name: 'My Page', about: 'About text' });
  if (k === 'GET graph.facebook.com/v27.0/ig1') return json({ id: 'ig1', username: 'my_ig', biography: 'Bio text' });
  if (k === 'GET graph.facebook.com/v27.0/ig1/media') return json({ data: [{ id: 'm1', caption: 'Cap', like_count: 5 }] });
  if (k.endsWith('/m1/insights')) return json({ data: [{ name: 'reach', values: [{ value: 77 }] }] });
  if (k.endsWith('/p1_1/comments')) return json({ data: [{ id: 'p1_1_5', message: 'Nice', from: { name: 'Someone' } }] });
  if (k === 'POST graph.facebook.com/v27.0/p1_1_5/comments') return json({ id: 'reply1' });
  if (k.endsWith('/ig1/media')) return json({ id: 'igc' });
  if (k.endsWith('/igc')) return json({ status_code: 'FINISHED' });
  if (k.endsWith('/ig1/media_publish')) return json({ id: 'igpost' });
  if (k.endsWith('/p1/photos')) return json({ id: 'ph', post_id: 'p1_1' });
  if (u.host === 'graph.threads.net') {
    if (u.pathname === '/oauth/access_token') return json({ access_token: 'short' });
    if (u.pathname === '/access_token') return json({ access_token: 'long', expires_in: 5184000 });
    if (u.pathname.endsWith('/me')) return json({ id: 't1', username: 'me_threads' });
    if (u.pathname.endsWith('/threads')) return json({ id: 'thc' });
    if (u.pathname.endsWith('/thc')) return json({ status: 'FINISHED' });
    if (u.pathname.endsWith('/threads_publish')) return json({ id: 'thpost' });
  }
  if (k.endsWith('/v2/oauth/token/')) return json({ access_token: 'tt', refresh_token: 'ttr', expires_in: 86400, open_id: 'o1' });
  if (k.endsWith('/v2/user/info/')) return json({ data: { user: { display_name: 'Tik' } }, error: { code: 'ok' } });
  if (k.endsWith('/inbox/video/init/')) return json({ data: { publish_id: 'pub1', upload_url: 'https://upload.example/tt' }, error: { code: 'ok' } });
  if (k.endsWith('/status/fetch/')) return json({ data: { status: 'SEND_TO_USER_INBOX' }, error: { code: 'ok' } });
  if (u.host === 'www.tiktok.com' && u.pathname === '/oembed') return json({ title: 'T', author_name: 'A', html: '<blockquote></blockquote>' });
  if (u.host === 'api.buffer.com') {
    assert.equal(req.headers.get('authorization'), 'Bearer buf-key');
    const { query, variables: v } = await req.json();
    if (query.includes('organizations')) return json({ data: { account: { organizations: [{ id: 'org1' }] } } });
    if (query.includes('channels(')) return json({ data: { channels: [{ id: 'c1', name: 'me', displayName: 'Me TT', service: 'tiktok' }, { id: 'c2', name: 'ig', displayName: 'Me IG', service: 'instagram' }, { id: 'c3', name: 'li', service: 'linkedin' }] } });
    if (query.includes('createPost')) { bufferPosts.push(v.input); return json({ data: { createPost: { post: { id: 'bp' + bufferPosts.length } } } }); }
    return json({ data: { post: v.id === 'bp1' ? { status: 'sent', externalLink: 'https://www.tiktok.com/@me/video/1' } : { status: 'error', error: { message: 'bad ratio' } } } });
  }
  if (u.host === 'files.example') return new Response(Buffer.alloc(fileSize, 1), { headers: { 'content-type': u.pathname.endsWith('mp4') ? 'video/mp4' : 'image/jpeg', 'content-length': String(fileSize) } });
  return json({ message: `unexpected ${k}` }, { status: 500 });
}

const start = (DRY_RUN) => new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: '.wrangler/test-build/index.js', compatibilityDate: '2026-12-01', compatibilityFlags: ['global_fetch_strictly_public'],
  d1Databases: ['DB'], kvNamespaces: ['OAUTH_KV'], outboundService: fake,
  bindings: { PUBLIC_URL: BASE, BRAND: 'Test', DRY_RUN, POST_DAYS: '2,4,5', POST_TIME_PKT: '08:10', LINKEDIN_VERSION: '202611', GRAPH_VERSION: 'v27.0',
    LINKEDIN_CLIENT_ID: 'x', LINKEDIN_CLIENT_SECRET: 'x', META_APP_ID: 'x', META_APP_SECRET: 'x', THREADS_APP_ID: 'x', THREADS_APP_SECRET: 'x',
    TIKTOK_SCOPES: 'user.info.basic,user.info.profile,user.info.stats,video.list,video.upload', TIKTOK_CLIENT_KEY: 'x', TIKTOK_CLIENT_SECRET: 'tt-secret', ADMIN_PASSWORD: 'a-long-test-password' },
}));

async function run(dry) {
  const mf = start(dry);
  const db = await mf.getD1Database('DB');
  for (const stmt of readFileSync('schema.sql', 'utf8').split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  const jar = {};
  const call = async (path, { method = 'GET', form, body, headers = {}, origin = BASE } = {}) => {
    const h = { ...headers, cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (method === 'POST' && origin) h.origin = origin;
    if (form) { body = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await mf.dispatchFetch(path.startsWith('http') ? path : BASE + path, { method, body, headers: h, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
    return res;
  };

  // the server makes its own keys on the first timer run, once
  assert.notEqual((await call('/admin/login', { method: 'POST', form: { password: 'a-long-test-password' } })).status, 303, 'no sign-in before the keys exist');
  const kv = await mf.getKVNamespace('OAUTH_KV');
  const tick = async () => (await (await mf.getWorker()).scheduled({ cron: '*/10 * * * *' }));
  await tick();
  const key1 = await kv.get('own-key:TOKEN_KEY');
  assert.ok(key1.length > 30 && key1 !== (await kv.get('own-key:SESSION_KEY')));
  await tick();
  assert.equal(await kv.get('own-key:TOKEN_KEY'), key1, 'keys never change');

  // admin
  assert.equal((await call('/admin')).status, 401);
  assert.equal((await call('/admin/login', { method: 'POST', form: { password: 'wrong' } })).status, 401);
  assert.equal((await call('/admin/login', { method: 'POST', form: { password: 'a-long-test-password' } })).status, 303);
  assert.equal((await call('/admin/people', { method: 'POST', form: { name: 'Haider' }, origin: 'https://evil.example' })).status, 403);
  const added = await (await call('/admin/people', { method: 'POST', form: { name: 'Haider' } })).text();
  const link = added.match(/\/join\/[\w-]+/)[0];
  assert.equal((await call(link)).status, 303);

  // connect every platform
  for (const key of ['linkedin', 'facebook', 'threads', 'tiktok']) {
    const go = await call(`/connect/${key}`);
    const state = new URL(go.headers.get('location')).searchParams.get('state');
    assert.equal((await call(`/callback/${key}?code=c&state=${state}x`)).status, 400, 'tampered state is refused');
    const back = await call(`/callback/${key}?code=c&state=${state}`);
    assert.equal(back.status, 303, `${key}: ${back.status === 303 ? '' : await back.text()}`);
  }
  const stored = (await db.prepare('SELECT platform, token_enc FROM accounts').all()).results;
  assert.equal(stored.length, 5);
  assert.ok(stored.every((a) => !/token|long|^tt$/.test(a.token_enc.split('.')[1])), 'tokens are encrypted');

  // Claude connector sign-in
  assert.equal((await call('/mcp', { method: 'POST', body: '{}', origin: null })).status, 401);
  const reg = await (await call('/oauth/register', { method: 'POST', origin: null, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'none' }) })).json();
  const verifier = randomBytes(32).toString('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', state: 'z', scope: 'mcp',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: `${BASE}/mcp` });
  const consent = await (await call(`/authorize?${q}`)).text();
  const handle = consent.match(/name="handle" value="([^"]+)"/)[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
  const allowed = await call('/authorize', { method: 'POST', form: { handle, password: 'a-long-test-password' } });
  assert.equal(allowed.status, 302, await allowed.clone().text());
  const code = new URL(allowed.headers.get('location')).searchParams.get('code');
  const tok = await (await call('/oauth/token', { method: 'POST', origin: null, form: { grant_type: 'authorization_code', code, client_id: reg.client_id,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: verifier, resource: `${BASE}/mcp` } })).json();
  assert.ok(tok.access_token, JSON.stringify(tok));
  let n = 0;
  const rpc = async (method, params) => (await call('/mcp', { method: 'POST', origin: null, headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) })).json();
  const tool = async (name, args = {}) => { const r = (await rpc('tools/call', { name, arguments: args })).result; return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text); };
  const tools = (await rpc('tools/list')).result.tools.map((t) => t.name);
  assert.ok(!tools.some((t) => /approve|publish/.test(t)), 'the connector cannot approve or publish');

  // drafts
  const accounts = await tool('list_accounts', { person: 'Haider' });
  const id = (p) => accounts.find((a) => a.platform === p).account_id;
  const img = await tool('add_media_from_url', { person: 'Haider', url: 'https://files.example/a.jpg' });
  const vid = await tool('add_media_from_url', { person: 'Haider', url: 'https://files.example/a.mp4' });
  assert.match((await tool('create_draft', { person: 'Haider', account_id: id('instagram'), text: 'no picture' })).error, /needs an image/);
  const past = '2026-01-01T11:00:00+05:00';
  const drafts = {};
  for (const [p, media] of [['linkedin', img], ['facebook', img], ['instagram', img], ['threads', null], ['tiktok', vid]])
    drafts[p] = (await tool('create_draft', { person: 'Haider', account_id: id(p), text: `Hello (${p}) #test`, media_id: media?.media_id, scheduled_at: past })).id;
  const cron = async () => (await (await mf.getWorker()).scheduled({ cron: '*/10 * * * *' }));
  const statuses = async () => Object.fromEntries((await tool('list_posts')).map((p) => [p.platform, p.status]));
  calls.length = 0; await cron();
  assert.deepEqual(new Set(Object.values(await statuses())), new Set(['draft']), 'unapproved posts never move');
  assert.equal(calls.length, 0);

  // a stale page cannot approve edited text
  await tool('update_draft', { post_id: drafts.linkedin, text: 'Edited (linkedin) #test' });
  assert.equal((await call('/me/approve', { method: 'POST', form: { id: drafts.linkedin, version: '1' } })).status, 400);
  for (const [p, post] of Object.entries(drafts)) {
    const r = await call('/me/approve', { method: 'POST', form: { id: post, version: p === 'linkedin' ? '2' : '1' } });
    assert.equal(r.status, 303);
  }
  assert.match(await (await call('/me')).text(), /Open the attached video/);

  // LinkedIn left on the person's own click, never by timer
  const liNow = (await statuses()).linkedin;
  assert.equal(liNow, dry === 'true' ? 'dry_run' : 'published');
  const early = calls.filter((c) => /rest\/posts/.test(c)).length;

  // late approvals moved to a future Tue/Thu/Fri 08:10 slot, and nothing goes out before it
  const rows = (await db.prepare("SELECT scheduled_at FROM posts WHERE status = 'approved'").all()).results;
  assert.equal(rows.length, 4);
  for (const { scheduled_at } of rows) {
    const d = new Date((scheduled_at + 5 * 3600) * 1000);
    assert.ok(scheduled_at > Date.now() / 1000 && [2, 4, 5].includes(d.getUTCDay()) && d.toISOString().slice(11, 16) === '08:10', d.toISOString());
  }
  calls.length = 0; await cron();
  assert.deepEqual(new Set(Object.entries(await statuses()).filter(([p]) => p !== 'linkedin').map(([, s]) => s)), new Set(['approved']), 'approved posts wait for their slot');
  await db.prepare("UPDATE posts SET scheduled_at = 1 WHERE status = 'approved'").run();

  await cron(); await cron(); await cron();
  const end = await statuses();
  if (dry === 'true') {
    assert.deepEqual(new Set(Object.values(end)), new Set(['dry_run']));
    assert.equal(calls.length, 0, 'test mode sends nothing');
  } else {
    assert.deepEqual(end, { linkedin: 'published', facebook: 'published', instagram: 'published', threads: 'published', tiktok: 'sent_to_inbox' }, JSON.stringify(await tool('list_posts')));
    const posted = calls.filter((c) => /rest\/posts|photos|media_publish|threads_publish|video\/init/.test(c));
    assert.equal(posted.length + early, 5, 'each post went out exactly once');
    // a file swapped after approval is never posted
    const swapped = await tool('create_draft', { person: 'Haider', account_id: id('linkedin'), text: 'swap', media_id: img.media_id });
    fileSize = 4096; calls.length = 0;
    await call('/me/approve', { method: 'POST', form: { id: swapped.id, version: '1' } }); fileSize = 2048;
    assert.ok(!calls.some((c) => c.includes('linkedin')), 'swapped file stops the post');
    assert.equal((await tool('list_posts', { status: 'failed' })).length, 1);
  }
  // the timer never sends LinkedIn, even if an approved row is due
  await db.prepare("INSERT INTO posts (id, person_id, account_id, text, status, scheduled_at, created_at, updated_at) SELECT 'timer', person_id, id, 'x', 'approved', 1, 1, 1 FROM accounts WHERE platform = 'linkedin'").run();
  calls.length = 0; await cron();
  assert.equal((await db.prepare("SELECT status FROM posts WHERE id = 'timer'").first()).status, 'approved');
  await db.prepare("DELETE FROM posts WHERE id = 'timer'").run();

  // who the person is, statistics, comments
  await tool('save_profile_notes', { person: 'Haider', notes: 'Digital marketer in Okara' });
  const prof = await tool('get_profile', { person: 'Haider' });
  assert.equal(prof.about_this_person.text, 'Digital marketer in Okara');
  assert.equal(prof.accounts.find((a) => a.platform === 'instagram').biography, 'Bio text');
  assert.equal((await tool('get_statistics', { account_id: id('facebook') })).posts[0].reactions, 4);
  assert.equal((await tool('get_statistics', { account_id: id('instagram') })).posts[0].reach, 77);
  assert.match((await tool('get_statistics', { account_id: id('linkedin') })).error, /does not give/);
  const [c] = (await tool('list_comments', { account_id: id('facebook'), post_id: 'p1_1' })).comments;
  assert.equal(c.comment_id, 'p1_1_5');

  // suggested comments: nothing is sent until the person clicks
  assert.match((await tool('suggest_engagement', { person: 'Haider', items: [{ platform: 'linkedin', post_url: 'https://evil.example/x', text: 'a' }] })).error, /must be an https link/);
  assert.match((await tool('suggest_engagement', { person: 'Haider', items: [{ platform: 'linkedin', post_url: 'https://notlinkedin.com/x', text: 'a' }] })).error, /must be an https link/);
  assert.equal((await tool('get_statistics', { account_id: id('tiktok') })).posts[0].views, 9);
  assert.equal((await tool('server_status')).daily_comment_target, 5);
  const liId = (hoursAgo) => (BigInt(Date.now() - hoursAgo * 3600e3) << 22n).toString();
  const li2 = (h) => ({ platform: 'linkedin', post_url: `https://www.linkedin.com/posts/someone_topic-activity-${liId(h)}-AbCd`, text: 'Good point' });
  assert.match((await tool('suggest_engagement', { person: 'Haider', items: [li2(25)] })).error, /25 hours old/);
  assert.match((await tool('suggest_engagement', { person: 'Haider', items: [{ ...li2(48), posted_at: new Date().toISOString() }] })).error, /48 hours old/, 'a claimed time never beats the real one');
  assert.match((await tool('suggest_engagement', { person: 'Haider', items: [{ platform: 'facebook', post_url: 'https://www.facebook.com/x/posts/1', text: 'a' }] })).error, /posted_at is needed/);
  assert.match((await tool('suggest_engagement', { person: 'Haider', items: Array(6).fill(li2(2)) })).error, /5 comments a day/);
  calls.length = 0;
  const soon = new Date(Date.now() + 3600e3).toISOString();
  const made = await tool('suggest_engagement', { person: 'Haider', items: [
    { platform: 'linkedin', post_url: 'https://www.linkedin.com/posts/someone_topic-activity-' + liId(3) + '-AbCd', post_summary: '<b>Someone</b>', text: 'Good point' },
    { platform: 'instagram', post_url: 'https://www.instagram.com/p/abc/', text: 'Lovely', posted_at: new Date(Date.now() - 3600e3).toISOString() },
    { platform: 'facebook', post_url: 'https://www.facebook.com/p1/posts/1', text: 'Thank you', account_id: id('facebook'), reply_to_comment_id: 'p1_1_5', scheduled_at: soon },
  ] });
  assert.equal(made.saved, 3, JSON.stringify(made));
  await cron();
  assert.equal(calls.length, 0, 'suggestions are never sent by themselves');
  const html = await (await call('/me')).text();
  assert.ok(html.includes('Comments to leave') && !html.includes('<b>Someone</b>'), 'text from outside is escaped');
  const eng = Object.fromEntries((await tool('list_engagement', { person: 'Haider' })).map((e) => [e.platform, e]));
  const press = (e, what, text = e.text) => call('/me/engage', { method: 'POST', form: { id: e.id, version: '1', do: what, text } });
  const eStatus = async (e) => (await db.prepare('SELECT status, text FROM engagements WHERE id = ?').bind(e.id).first());
  assert.equal((await press(eng.instagram, 'send')).status, 400, 'a stranger\'s Instagram post cannot be commented on from here');
  assert.equal((await press(eng.instagram, 'done')).status, 303);
  assert.equal((await press(eng.linkedin, 'send', 'My own words')).status, 303);
  assert.equal((await press(eng.linkedin, 'send', 'twice')).status, 400, 'a second click does not send twice');
  assert.deepEqual(await eStatus(eng.linkedin), { status: dry === 'true' ? 'dry_run' : 'sent', text: 'My own words' });
  assert.equal(calls.filter((x) => x.includes('socialActions')).length, dry === 'true' ? 0 : 1);
  assert.equal((await press(eng.facebook, 'send')).status, 303);
  await cron();
  assert.equal((await eStatus(eng.facebook)).status, 'approved', 'a scheduled reply waits');
  await db.prepare('UPDATE engagements SET scheduled_at = 1 WHERE id = ?').bind(eng.facebook.id).run();
  await cron(); await cron();
  assert.equal((await eStatus(eng.facebook)).status, dry === 'true' ? 'dry_run' : 'sent');
  assert.equal(calls.filter((x) => x === 'POST graph.facebook.com/v27.0/p1_1_5/comments').length, dry === 'true' ? 0 : 1);

  // a Page from the business portfolio is given to another person and stays theirs after a new sign-in
  await call('/admin/people', { method: 'POST', form: { name: 'Amna' } });
  const amna = await db.prepare("SELECT id FROM people WHERE name = 'Amna'").first();
  const owner = async () => (await db.prepare("SELECT person_id, connected FROM accounts WHERE platform = 'facebook'").all()).results;
  await db.prepare("DELETE FROM posts WHERE status IN ('draft','approved')").run();
  const given = await call('/admin/assign', { method: 'POST', form: { id: id('facebook'), person: amna.id } });
  assert.equal(given.status, 200, await given.clone().text());
  const li = await db.prepare("SELECT id FROM accounts WHERE platform = 'linkedin'").first();
  assert.equal((await call('/admin/assign', { method: 'POST', form: { id: li.id, person: amna.id } })).status, 400, 'a personal LinkedIn cannot be moved');
  const again = async () => { const go = await call('/connect/facebook'); return call(`/callback/facebook?code=c&state=${new URL(go.headers.get('location')).searchParams.get('state')}`); };
  assert.equal((await again()).status, 303);
  assert.deepEqual(await owner(), [{ person_id: amna.id, connected: 1 }]);
  await db.prepare("UPDATE accounts SET connected = 0 WHERE platform = 'facebook'").run();
  await again();
  assert.deepEqual(await owner(), [{ person_id: amna.id, connected: 0 }], 'a disconnected Page stays disconnected');

  // Threads can post without approval, only after the owner turns it on; LinkedIn never can
  const th = id('threads');
  assert.equal((await tool('create_draft', { person: 'Haider', account_id: th, text: 'waits' })).status, 'draft');
  assert.equal((await call('/me/auto', { method: 'POST', form: { id: li.id, on: '1' } })).status, 400);
  assert.equal((await call('/me/auto', { method: 'POST', form: { id: th, on: '1' } })).status, 303);
  const autoPost = await tool('create_draft', { person: 'Haider', account_id: th, text: 'goes out' });
  assert.equal(autoPost.status, 'approved');
  assert.equal((await tool('update_draft', { post_id: autoPost.id, text: 'goes out, edited' })).status, 'approved');
  await db.prepare('UPDATE posts SET scheduled_at = 1 WHERE id = ?').bind(autoPost.id).run();
  await cron(); await cron();
  assert.equal((await db.prepare('SELECT status FROM posts WHERE id = ?').bind(autoPost.id).first()).status, dry === 'true' ? 'dry_run' : 'published');
  const next = await tool('create_draft', { person: 'Haider', account_id: th, text: 'then stopped' });
  await call('/me/auto', { method: 'POST', form: { id: th, on: '0' } });
  assert.equal((await db.prepare('SELECT status FROM posts WHERE id = ?').bind(next.id).first()).status, 'draft', 'turning it off holds waiting posts');

  // Buffer: hands-free public TikTok
  bufferPosts = [];
  assert.equal((await call('/me/buffer', { method: 'POST', form: { key: 'buf-key' } })).status, 303);
  const bufs = (await db.prepare("SELECT * FROM accounts WHERE external_id LIKE 'buffer:%' ORDER BY external_id").all()).results;
  assert.deepEqual(bufs.map((b) => b.platform), ['tiktok', 'instagram'], 'LinkedIn is never added through Buffer');
  assert.ok(bufs.every((b) => !b.token_enc.includes('buf-key')), 'the Buffer key is encrypted');
  assert.match((await tool('get_statistics', { account_id: bufs[0].id })).error, /only posts/);
  const directTT = accounts.find((a) => a.platform === 'tiktok').account_id;
  assert.equal((await call('/me/auto', { method: 'POST', form: { id: directTT, on: '1' } })).status, 400, 'the inbox route cannot be automatic');
  assert.equal((await tool('create_draft', { person: 'Haider', account_id: bufs[0].id, text: 'asks first', media_id: vid.media_id })).status, 'draft');
  for (const b of bufs) assert.equal((await call('/me/auto', { method: 'POST', form: { id: b.id, on: '1' } })).status, 303);
  const tt = await tool('create_draft', { person: 'Haider', account_id: bufs[0].id, text: 'My clip', media_id: vid.media_id });
  assert.equal(tt.status, 'approved');
  await db.prepare('UPDATE posts SET scheduled_at = 1 WHERE id = ?').bind(tt.id).run();
  await cron(); await cron();
  const ig = await tool('create_draft', { person: 'Haider', account_id: bufs[1].id, text: 'My picture', media_id: img.media_id });
  await db.prepare('UPDATE posts SET scheduled_at = 1 WHERE id = ?').bind(ig.id).run();
  await cron(); await cron(); await cron();
  const st = async (x) => db.prepare('SELECT status, external_id, error FROM posts WHERE id = ?').bind(x).first();
  if (dry === 'true') {
    assert.equal((await st(tt.id)).status, 'dry_run'); assert.equal(bufferPosts.length, 0);
  } else {
    assert.deepEqual(await st(tt.id), { status: 'published', external_id: 'https://www.tiktok.com/@me/video/1', error: null });
    assert.match((await st(ig.id)).error, /bad ratio/);
    assert.equal(bufferPosts.length, 2, 'each post was sent once');
    assert.equal(bufferPosts[0].channelId, 'c1'); assert.equal(bufferPosts[0].schedulingType, 'automatic');
    assert.deepEqual(bufferPosts[1].metadata, { instagram: { type: 'post', shouldShareToFeed: true } });
    const file = new URL(bufferPosts[0].assets[0].video.url).pathname;
    const got = await call(file);
    assert.equal(got.status, 200); assert.equal((await got.arrayBuffer()).byteLength, 2048);
    assert.equal((await call(file.replace('/media/', '/media/x'))).status, 404, 'a changed link opens nothing');
  }
  assert.ok((await tool('tiktok_embed_code', { url: 'https://www.tiktok.com/@a/video/1' })).html);
  assert.match((await tool('tiktok_embed_code', { url: 'https://evil.example/' })).error, /TikTok link/);

  // TikTok webhook: only a correctly signed message can disconnect an account
  const hook = (t, body, secret) => call('/webhooks/tiktok', { method: 'POST', origin: null, body, headers: { 'tiktok-signature': `t=${t},s=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}` } });
  const t0 = Math.floor(Date.now() / 1000); const msg = JSON.stringify({ event: 'authorization.removed', user_openid: 'o1', content: '{"reason":1}' });
  const linked = async () => (await db.prepare('SELECT connected FROM accounts WHERE id = ?').bind(directTT).first()).connected;
  assert.equal((await hook(t0, msg, 'wrong')).status, 401);
  assert.equal((await hook(t0 - 900, msg, 'tt-secret')).status, 401, 'an old message is refused');
  assert.equal(await linked(), 1);
  assert.equal((await hook(t0, msg, 'tt-secret')).status, 200);
  assert.equal(await linked(), 0);

  // two drafts for one account take two different slots
  const a1 = await tool('create_draft', { person: 'Haider', account_id: id('threads'), text: 'one' });
  const a2 = await tool('create_draft', { person: 'Haider', account_id: id('threads'), text: 'two' });
  assert.notEqual(a1.scheduled_for, a2.scheduled_for);
  await mf.dispose();
  console.log(`PASS (test mode ${dry === 'true' ? 'on' : 'off'})`);
}
await run('true');
await run('false');
