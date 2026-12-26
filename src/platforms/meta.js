import { api, now } from '../util.js';

const graph = (env, path) => `https://graph.facebook.com/${env.GRAPH_VERSION}/${path}`;
const bearer = (token) => ({ headers: { Authorization: `Bearer ${token}` } });
const form = (o) => ({ method: 'POST', body: new URLSearchParams(o) });

/** One Facebook sign-in connects the person's Pages and the Instagram accounts linked to them. */
export const facebook = {
  label: 'Facebook + Instagram',
  configured: (env) => Boolean(env.META_APP_ID && env.META_APP_SECRET),

  authUrl(env, redirectUri, state) {
    const q = new URLSearchParams({ client_id: env.META_APP_ID, redirect_uri: redirectUri, state, response_type: 'code' });
    // Facebook Login for Business uses a saved configuration; plain scopes are the fallback.
    if (env.META_CONFIG_ID) q.set('config_id', env.META_CONFIG_ID);
    else q.set('scope', 'pages_show_list,pages_read_engagement,pages_manage_posts,pages_read_user_content,pages_manage_engagement,business_management,instagram_basic,instagram_content_publish,instagram_manage_comments,instagram_manage_insights');
    return `https://www.facebook.com/${env.GRAPH_VERSION}/dialog/oauth?${q}`;
  },

  async connect(env, code, redirectUri) {
    const app = { client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET };
    const { data: short } = await api(env, 'Facebook sign-in', graph(env, 'oauth/access_token'), form({ ...app, redirect_uri: redirectUri, code }));
    const { data: long } = await api(env, 'Facebook token', graph(env, 'oauth/access_token'), form({ ...app, grant_type: 'fb_exchange_token', fb_exchange_token: short.access_token }));
    const out = [];
    let url = graph(env, `me/accounts?limit=100&fields=id,name,access_token,instagram_business_account{id,username}&access_token=${encodeURIComponent(long.access_token)}`);
    while (url && out.length < 200) {
      const { data } = await api(env, 'Facebook Pages', url);
      for (const p of data.data || []) {
        out.push({ platform: 'facebook', externalId: p.id, name: p.name, token: p.access_token });
        const ig = p.instagram_business_account;
        if (ig) out.push({ platform: 'instagram', externalId: ig.id, name: ig.username || p.name, token: p.access_token });
      }
      url = data.paging?.next;
    }
    if (!out.length) throw new Error('No Facebook Page was shared with the app. Sign in again and tick your Page.');
    return out;
  },

  async profile(env, { token, account }) {
    const { data } = await api(env, 'Facebook Page', graph(env, `${account.external_id}?fields=name,username,about,description,category,website,link,followers_count`), bearer(token));
    return data;
  },

  async recent(env, { token, account, limit }) {
    const fields = 'id,message,created_time,permalink_url,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)';
    const { data } = await api(env, 'Facebook posts', graph(env, `${account.external_id}/posts?limit=${limit}&fields=${fields}`), bearer(token));
    return (data.data || []).map((p) => ({ post_id: p.id, text: (p.message || '').slice(0, 300), posted: p.created_time, link: p.permalink_url,
      reactions: p.reactions?.summary?.total_count ?? null, comments: p.comments?.summary?.total_count ?? null, shares: p.shares?.count ?? 0 }));
  },

  async comments(env, { token, postId }) {
    const { data } = await api(env, 'Facebook comments', graph(env, `${postId}/comments?limit=50&fields=id,message,created_time,from`), bearer(token));
    return (data.data || []).map((c) => ({ comment_id: c.id, from: c.from?.name ?? null, text: c.message, at: c.created_time }));
  },

  async reply(env, { token, targetId, text }) {
    const { data } = await api(env, 'Facebook reply', graph(env, `${targetId}/comments`), form({ message: text, access_token: token }));
    return data.id;
  },

  async start(env, { token, account, post, media, mediaUrl }) {
    const id = account.external_id;
    let path = `${id}/feed`;
    let body = { message: post.text };
    if (media?.content_type.startsWith('image/')) [path, body] = [`${id}/photos`, { caption: post.text, url: mediaUrl }];
    if (media?.content_type.startsWith('video/')) [path, body] = [`${id}/videos`, { description: post.text, file_url: mediaUrl }];
    const { data } = await api(env, 'Facebook post', graph(env, path), form({ ...body, access_token: token }));
    return { status: 'published', externalId: data.post_id || data.id };
  },
};

export const instagram = {
  label: 'Instagram',

  async profile(env, { token, account }) {
    const { data } = await api(env, 'Instagram profile', graph(env, `${account.external_id}?fields=username,name,biography,website,followers_count,follows_count,media_count`), bearer(token));
    return data;
  },

  async recent(env, { token, account, limit }) {
    const { data } = await api(env, 'Instagram posts', graph(env, `${account.external_id}/media?limit=${limit}&fields=id,caption,media_type,permalink,timestamp,like_count,comments_count`), bearer(token));
    return Promise.all((data.data || []).map(async (m) => {
      const row = { post_id: m.id, text: (m.caption || '').slice(0, 300), type: m.media_type, posted: m.timestamp, link: m.permalink, likes: m.like_count ?? null, comments: m.comments_count ?? null };
      try {
        const { data: i } = await api(env, 'Instagram insights', graph(env, `${m.id}/insights?metric=reach,views,saved,shares`), bearer(token));
        for (const x of i.data || []) row[x.name] = x.values?.[0]?.value ?? null;
      } catch { row.insights = 'not available for this post'; }
      return row;
    }));
  },

  async comments(env, { token, postId }) {
    const { data } = await api(env, 'Instagram comments', graph(env, `${postId}/comments?limit=50&fields=id,text,username,timestamp`), bearer(token));
    return (data.data || []).map((c) => ({ comment_id: c.id, from: c.username ?? null, text: c.text, at: c.timestamp }));
  },

  async reply(env, { token, targetId, text }) {
    const { data } = await api(env, 'Instagram reply', graph(env, `${targetId}/replies`), form({ message: text, access_token: token }));
    return data.id;
  },

  async start(env, { token, account, post, media, mediaUrl }) {
    if (!media) throw new Error('Instagram needs an image or a video');
    const kind = media.content_type.startsWith('video/') ? { media_type: 'REELS', video_url: mediaUrl } : { image_url: mediaUrl };
    const { data } = await api(env, 'Instagram upload', graph(env, `${account.external_id}/media`), form({ ...kind, caption: post.text, access_token: token }));
    return { status: 'processing', containerId: data.id };
  },
  async resume(env, { token, account, post }) {
    const { data: s } = await api(env, 'Instagram status', graph(env, `${post.container_id}?fields=status_code&access_token=${encodeURIComponent(token)}`));
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error('Instagram could not process the media');
    if (s.status_code !== 'FINISHED') return { status: 'processing', containerId: post.container_id };
    const { data } = await api(env, 'Instagram publish', graph(env, `${account.external_id}/media_publish`), form({ creation_id: post.container_id, access_token: token }));
    return { status: 'published', externalId: data.id };
  },
};
