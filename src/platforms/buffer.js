// Posting through Buffer (free plan, official partner of each platform). Used where our own apps
// may not post publicly: TikTok, and Facebook/Instagram until the Meta app is live.
import { sign } from '../util.js';

const SERVICES = ['tiktok', 'facebook', 'instagram', 'threads'];

async function call(key, query, variables = {}) {
  const res = await fetch('https://api.buffer.com', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ query, variables }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.errors?.length || !out.data) throw new Error(`Buffer failed (${res.status}): ${String(out.errors?.[0]?.message || 'no answer').slice(0, 200)}`);
  return out.data;
}

/** The TikTok, Facebook, Instagram and Threads channels this key can post to. */
export async function bufferChannels(key) {
  const { account } = await call(key, 'query { account { organizations { id } } }');
  const found = [];
  for (const o of account.organizations.slice(0, 3)) {
    const { channels } = await call(key, 'query($id: OrganizationId!) { channels(input: { organizationId: $id }) { id name displayName service } }', { id: o.id });
    for (const c of channels) if (SERVICES.includes(c.service)) found.push({ platform: c.service, externalId: `buffer:${c.id}`, name: c.displayName || c.name, token: key });
  }
  return found;
}

export const buffer = {
  label: 'Buffer',
  async start(env, { token, account, post, media }) {
    const video = media?.content_type.startsWith('video/');
    const input = { channelId: account.external_id.slice(7), text: post.text, schedulingType: 'automatic', mode: 'shareNow', assets: [] };
    if (media) {
      // Buffer needs a plain file link, so the file is passed on under our own address for one day.
      const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'video/mp4': 'mp4', 'video/quicktime': 'mov' }[media.content_type];
      const url = `${env.PUBLIC_URL}/media/${await sign(env, { role: 'media', id: media.id }, 86400)}/file.${ext}`;
      input.assets.push(video ? { video: { url } } : { image: { url } });
    }
    if (account.platform === 'instagram') input.metadata = { instagram: { type: video ? 'reel' : 'post', shouldShareToFeed: true } };
    if (account.platform === 'facebook') input.metadata = { facebook: { type: 'post' } };
    const { createPost: r } = await call(token, `mutation($input: CreatePostInput!) { createPost(input: $input) {
      ... on PostActionSuccess { post { id } } ... on MutationError { message } } }`, { input });
    if (!r.post) throw new Error(`Buffer refused the post: ${r.message || 'no reason given'}`);
    return { status: 'processing', containerId: r.post.id };
  },
  async resume(env, { token, post }) {
    const { post: p } = await call(token, 'query($id: PostId!) { post(input: { id: $id }) { status externalLink error { message } } }', { id: post.container_id });
    if (p.status === 'sent') return { status: 'published', externalId: p.externalLink || post.container_id };
    if (p.status === 'error') throw new Error(`Buffer could not publish: ${p.error?.message || 'no reason given'}`);
    return { status: 'processing', containerId: post.container_id };
  },
};
