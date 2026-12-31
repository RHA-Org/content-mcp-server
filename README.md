# HAIDER Digital Marketing Solutions

One Cloudflare Worker: Claude drafts posts through it, each person approves their own posts on a web page, and a cron publishes approved posts to LinkedIn, Facebook Pages, Instagram, Threads and TikTok (TikTok: into the creator's inbox).

## Set up (once)
1. `npm install`
2. `npx wrangler d1 create content-automation-solutions`, `npx wrangler kv namespace create OAUTH_KV`
3. Paste the D1 and KV ids into `wrangler.jsonc`.
4. `npm run db:remote` then `npm run deploy`.
5. Add the secrets in Cloudflare: Workers & Pages > this worker > Settings > Variables and Secrets > type **Secret**. Never put them in a file or a chat.

| Secret | Where the value comes from |
|---|---|
| ADMIN_PASSWORD | You choose it (12+ characters) |
| LINKEDIN_CLIENT_SECRET | LinkedIn app > Auth |
| META_APP_SECRET | Meta app > App settings > Basic |
| THREADS_APP_SECRET | Meta app > Threads use case > Settings |
| TIKTOK_CLIENT_SECRET | TikTok app > **Sandbox** (HAIDER_DMS-Sandbox) > Credentials |

## Login return addresses
Add `<PUBLIC_URL>/callback/linkedin`, `/callback/facebook`, `/callback/threads` and `/callback/tiktok` to the matching apps.
If Facebook Login for Business gives you a configuration ID, put it in `META_CONFIG_ID`.

## When posts go out
Tuesday, Thursday and Friday at 08:10 Karachi time, one post per account per slot. Change `POST_DAYS` and `POST_TIME_PKT` in `wrangler.jsonc`. A draft can also carry its own time.

LinkedIn is different: its posts go out only when the person presses "Post now", because LinkedIn restricts automated posting (`LINKEDIN_AUTO_POST`).

## Public posting through Buffer
TikTok gives public direct posting only to audited apps, and Meta shows posts publicly only after the app is published. Buffer's free plan (3 channels per account) has both approvals. Each person makes a free Buffer account, connects TikTok, Facebook and Instagram there, and pastes their own API key on their page. The key is encrypted like every other token. Buffer fetches the file from a signed `/media/...` link that works for one day.

## TikTok webhook
`<PUBLIC_URL>/webhooks/tiktok` checks TikTok's signature and forgets the tokens when someone removes the app.

## Comments, statistics and profiles
- Claude can read the recent posts and numbers of a Page, Instagram or TikTok account, and the comments on Pages and Instagram.
- Suggested comments per person per day: 5 in the month of `ENGAGE_START`, then 5 more each month, up to 25. Posts older than `ENGAGE_MAX_AGE_HOURS` (24) are refused; LinkedIn, Instagram and TikTok links are checked from the post id itself.
- Claude can put suggested comments on a person's page. LinkedIn comments and replies on the person's own Facebook or Instagram posts can be sent with one click; for every other post the person opens it and pastes the comment.
- Only replies on own Facebook and Instagram posts can be scheduled. Suggestions are deleted after 30 days.
- `save_profile_notes` keeps what we know about a person, because LinkedIn gives apps only a name and photo.

## Pages from a business portfolio
One person can sign in with Facebook and bring in every Page they manage. On `/admin`, give each Page and Instagram account to the person who approves its posts.

## Images and videos
Files stay in each person's Google Drive folder, shared as "anyone with the link". JPEG, PNG, MP4 or MOV, 64 MB at most. The worker stores only the link, and refuses to post if the file changed after it was added.

## Use
- `<PUBLIC_URL>/admin`: add a person and send them their private link.
- Claude: add a custom connector with `<PUBLIC_URL>/mcp` and allow it with the admin password.
- Set `DRY_RUN` to `"false"` in `wrangler.jsonc` and redeploy to publish for real. Posts already marked `dry_run` must be edited and approved again.

## Safety rules built in
- Only the person's own web page can approve. The Claude connector has no approve or publish tool.
- `TOKEN_KEY` and `SESSION_KEY` are made by the worker itself on its first timer run and kept in KV (`own-key:*`). Never delete them: every account would have to connect again.
- Editing an approved post sends it back to draft.
- Exception, Threads and accounts that post through Buffer: the owner can press "Post here without asking me" on their own page. New posts there then go out at their time without approval. Turning it off returns waiting posts to draft.
- A failed or interrupted publish is never retried automatically, to avoid double posts.
- Platform tokens are encrypted in the database. Anyone holding a Google Drive media link can open that file.

## Test
`npm test` runs the whole flow locally against stand-in platform APIs. It does not prove the real platforms accept the calls.
