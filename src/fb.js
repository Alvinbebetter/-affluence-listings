// Facebook Page posting through the official Graph API (no Marketplace / Groups API exists).
import fs from 'node:fs';
import { getSetting, setSetting, db, now } from './db.js';
import { config } from './config.js';
import { postText, listingPhotos } from './listings.js';
import { mediaAbs } from './images.js';
import { maybeAlert } from './notify.js';

const G = () => `https://graph.facebook.com/${getSetting('fb_graph_version') || 'v24.0'}`;
const redirectUri = () => `${config.publicUrl}/admin/fb/callback`;

export function fbConnected() {
  return !!(getSetting('fb_page_id') && getSetting('fb_page_token'));
}

export function oauthUrl(state) {
  const p = new URLSearchParams({
    client_id: getSetting('fb_app_id'), redirect_uri: redirectUri(), state,
    scope: 'pages_show_list,pages_manage_posts,pages_read_engagement,pages_messaging',
    response_type: 'code',
  });
  return `https://www.facebook.com/${getSetting('fb_graph_version') || 'v24.0'}/dialog/oauth?${p}`;
}

async function gget(path, params) {
  const r = await fetch(`${G()}${path}?${new URLSearchParams(params)}`);
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j;
}

// code -> short user token -> long-lived user token -> Page tokens (long-lived pages tokens don't expire)
export async function handleCallback(code) {
  const app = { client_id: getSetting('fb_app_id'), client_secret: getSetting('fb_app_secret') };
  const short = await gget('/oauth/access_token', { ...app, redirect_uri: redirectUri(), code });
  const long = await gget('/oauth/access_token', { ...app, grant_type: 'fb_exchange_token', fb_exchange_token: short.access_token });
  const pages = await gget('/me/accounts', { access_token: long.access_token, fields: 'id,name,access_token,tasks' });
  const list = (pages.data || []).map(p => ({ id: p.id, name: p.name, token: p.access_token, canPost: (p.tasks || []).includes('CREATE_CONTENT') }));
  setSetting('fb_pages_tmp', JSON.stringify(list));
  return list;
}

export function choosePage(id) {
  const list = JSON.parse(getSetting('fb_pages_tmp') || '[]');
  const p = list.find(x => x.id === id);
  if (!p) throw new Error('page not found');
  setSetting('fb_page_id', p.id); setSetting('fb_page_name', p.name); setSetting('fb_page_token', p.token);
  setSetting('fb_pages_tmp', '');
}

export async function postToPage(listing) {
  const page = getSetting('fb_page_id'); const token = getSetting('fb_page_token');
  if (!page || !token) throw new Error('Facebook Page not connected');
  const photos = listingPhotos(listing.id).slice(0, 10);
  const media = [];
  for (const p of photos) {
    const fd = new FormData();
    fd.append('published', 'false');
    fd.append('access_token', token);
    fd.append('source', new Blob([fs.readFileSync(mediaAbs(p.path))], { type: 'image/jpeg' }), 'photo.jpg');
    const r = await fetch(`${G()}/${page}/photos`, { method: 'POST', body: fd });
    const j = await r.json();
    if (j.error) throw new Error(`photo upload: ${j.error.message}`);
    media.push({ media_fbid: j.id });
  }
  const body = new URLSearchParams({ message: postText(listing), access_token: token });
  media.forEach((m, i) => body.append(`attached_media[${i}]`, JSON.stringify(m)));
  if (!media.length) body.append('link', `${config.publicUrl}/l/${listing.code}`);
  const r = await fetch(`${G()}/${page}/feed`, { method: 'POST', body });
  const j = await r.json();
  const t = now();
  if (j.error) {
    db.prepare('INSERT INTO posts (listing_id, channel, ts, ok, error) VALUES (?,?,?,0,?)').run(listing.id, 'fb_page', t, j.error.message);
    throw new Error(j.error.message);
  }
  db.prepare('INSERT INTO posts (listing_id, channel, ts, ext_id, ok) VALUES (?,?,?,?,1)').run(listing.id, 'fb_page', t, j.id);
  db.prepare('UPDATE listings SET last_fb_at=?, fb_count=fb_count+1 WHERE id=?').run(t, listing.id);
  return j.id;
}

// Messenger alerts: poll the Page inbox every few minutes (no webhook, so no App Review needed
// for your own Page). Only raises phone alerts; never replies.
export async function pollPageInbox() {
  const page = getSetting('fb_page_id'); const token = getSetting('fb_page_token');
  if (!page || !token) return;
  const since = Number(getSetting('fb_inbox_since') || 0) || now() - 600;
  const r = await fetch(`${G()}/${page}/conversations?${new URLSearchParams({ platform: 'messenger', fields: 'id,updated_time,link,messages.limit(1){message,from,created_time}', limit: '15', access_token: token })}`);
  const j = await r.json();
  if (j.error) { setSetting('fb_inbox_error', j.error.message); return; }
  setSetting('fb_inbox_error', '');
  let newest = since;
  for (const c of j.data || []) {
    const m = c.messages?.data?.[0];
    if (!m || m.from?.id === page) continue;
    const t = Math.floor(new Date(m.created_time).getTime() / 1000);
    if (t <= since) continue;
    newest = Math.max(newest, t);
    await maybeAlert({ source: 'messenger', chat: `fb:${c.id}`, name: m.from?.name, text: m.message || '(photo/sticker)', link: c.link ? `https://www.facebook.com${c.link}` : 'https://business.facebook.com/latest/inbox' });
  }
  setSetting('fb_inbox_since', String(newest));
}
