import { linkedin } from './linkedin.js';
import { facebook, instagram } from './meta.js';
import { threads } from './threads.js';
import { tiktok } from './tiktok.js';
import { buffer } from './buffer.js';

export const platforms = { linkedin, facebook, instagram, threads, tiktok };
export const signIns = ['linkedin', 'facebook', 'threads', 'tiktok']; // Instagram comes with Facebook
export const viaBuffer = (a) => String(a.external_id).startsWith('buffer:');
/** What sends this account's posts: Buffer for accounts added with a Buffer key, else the platform itself. */
export const sender = (a) => (viaBuffer(a) ? buffer : platforms[a.platform]);
