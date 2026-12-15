import cron from 'node-cron';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { db, getSetting, setSetting, now } from './db.js';
import { PUBLIC_WHERE } from './listings.js';
import { postToPage, fbConnected, pollPageInbox } from './fb.js';
import { pruneAlerts, push } from './notify.js';
import { drainQueue } from './pipeline.js';

const log = (...a) => console.log(new Date().toISOString(), '[sched]', ...a);
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'Asia/Kuching' });
const hhmm = () => new Date().toLocaleTimeString('en-GB', { timeZone: process.env.TZ || 'Asia/Kuching', hour: '2-digit', minute: '2-digit' });

// What gets posted: only good-looking, still-available listings, never the same one within
// repost_gap_days, never-posted first, then best-looking, then the one posted longest ago (old good
// ones recycle while unsold). The category alternates so the page doesn't show 5 rentals in a row.
const photoBytes = db.prepare('SELECT id, path, bytes FROM photos WHERE listing_id=?');
const setBytes = db.prepare('UPDATE photos SET bytes=? WHERE id=?');
export function goodPhotos(listingId) {
  // resized JPEGs under ~35 KB are usually screenshots, floor plans or blurry thumbnails
  return photoBytes.all(listingId).filter(p => {
    let b = p.bytes;
    if (b == null) { try { b = fs.statSync(path.join(config.mediaDir, p.path)).size; } catch { b = 0; } setBytes.run(b, p.id); }
    return b >= 35_000;
  }).length;
}
export function lookScore(l) {
  const g = goodPhotos(l.id);
  let s = Math.min(g, 8) * 8;
  if (l.price) s += 15;
  if (l.location) s += 15;
  if (l.size_text || l.land_size_text) s += 8;
  if (l.bedrooms) s += 4;
  if ((l.description || '').length > 80) s += 5;
  if (/photos only/i.test(l.title || '')) s -= 50;
  return { score: s, goodPhotos: g };
}
export function eligible(l, channel) {
  const col = channel === 'fb' ? 'last_fb_at' : 'last_mp_at';
  const gap = (parseInt(getSetting('repost_gap_days'), 10) || 14) * 86400;
  const minPhotos = parseInt(getSetting('min_photos'), 10) || 3;
  const { score, goodPhotos: g } = lookScore(l);
  return { ok: g >= minPhotos && !!l.price && !!l.location && (!l[col] || l[col] < now() - gap), score };
}

export function pickNext(channel, exclude = []) {
  const col = channel === 'fb' ? 'last_fb_at' : 'last_mp_at';
  const rows = db.prepare(`SELECT l.* FROM listings l WHERE ${PUBLIC_WHERE}`).all()
    .filter(r => !exclude.includes(r.id))
    .map(r => ({ ...r, ...eligible(r, channel) }))
    .filter(r => r.ok)
    .sort((a, b) => (!!a[col] - !!b[col]) || (b.score - a.score) || ((a[col] || 0) - (b[col] || 0)) || (b.last_seen_at - a.last_seen_at));
  if (!rows.length) return null;
  const lastCat = getSetting(`last_${channel}_cat`);
  // switch category only if that one is about as good (same "never posted" group, score within 15)
  const alt = rows.slice(0, 15).find(r => r.category !== lastCat && !!r[col] === !!rows[0][col] && r.score >= rows[0].score - 15);
  return alt || rows[0];
}

export function postedToday(channel) {
  const start = Math.floor(Date.parse(`${today()}T00:00:00+08:00`) / 1000); // Kuching has no DST
  return db.prepare("SELECT COUNT(*) n FROM posts WHERE channel=? AND ok=1 AND ts >= ?").get(channel === 'fb' ? 'fb_page' : 'marketplace', start).n;
}

export function marketplacePicks() {
  const day = today();
  if (getSetting('mp_day') === day) {
    const ids = JSON.parse(getSetting('mp_picks') || '[]');
    return ids.map(id => db.prepare('SELECT * FROM listings WHERE id=?').get(id)).filter(Boolean);
  }
  const n = Math.max(1, Math.min(20, parseInt(getSetting('mp_per_day'), 10) || 5));
  const picks = [];
  for (let i = 0; i < n; i++) {
    const l = pickNext('mp', picks.map(p => p.id));
    if (!l) break;
    picks.push(l);
    setSetting('last_mp_cat', l.category);
  }
  setSetting('mp_day', day);
  setSetting('mp_picks', JSON.stringify(picks.map(p => p.id)));
  return picks;
}

// Review mode: the day's FB picks are chosen once in the morning and wait for one tap in the app.
const getL = id => db.prepare('SELECT * FROM listings WHERE id=?').get(id);
export function fbTodayPicks({ create = true } = {}) {
  const day = today();
  if (getSetting('fb_day') !== day) {
    if (!create) return { picks: [], approved: [] };
    const n = Math.max(1, Math.min(20, parseInt(getSetting('fb_per_day'), 10) || 5));
    const picks = [];
    for (let i = 0; i < n; i++) { const l = pickNext('fb', picks.map(p => p.id)); if (!l) break; picks.push(l); setSetting('last_fb_cat', l.category); }
    setSetting('fb_day', day); setSetting('fb_picks', JSON.stringify(picks.map(p => p.id))); setSetting('fb_approved', '[]');
  }
  return { picks: JSON.parse(getSetting('fb_picks') || '[]').map(getL).filter(Boolean), approved: JSON.parse(getSetting('fb_approved') || '[]') };
}
export function setFbApproved(ids) { setSetting('fb_approved', JSON.stringify(ids.map(Number))); }
export function swapFbPick(id) {
  const { picks } = fbTodayPicks();
  const rep = pickNext('fb', picks.map(p => p.id));
  const ids = picks.map(p => p.id === Number(id) ? rep?.id : p.id).filter(Boolean);
  setSetting('fb_picks', JSON.stringify(ids));
  setFbApproved(JSON.parse(getSetting('fb_approved') || '[]').filter(x => x !== Number(id)));
  return rep;
}

export async function postNextToFacebook({ auto = false } = {}) {
  const cap = parseInt(getSetting('fb_per_day'), 10) || 5;
  if (auto && postedToday('fb') >= cap) { log('daily cap reached', cap); return null; }
  let l;
  if (auto && getSetting('fb_review') === '1') {
    const { picks, approved } = fbTodayPicks();
    const dayStart = Math.floor(Date.parse(`${today()}T00:00:00+08:00`) / 1000);
    l = picks.find(p => approved.includes(p.id) && !(p.last_fb_at >= dayStart) && p.status === 'available');
    if (!l) { log('review mode: nothing approved left'); return null; }
  } else l = pickNext('fb');
  if (!l) { log('nothing to post'); return null; }
  const id = await postToPage(l);
  setSetting('last_fb_cat', l.category);
  log('posted', l.code, id);
  return { code: l.code, id };
}

export function startScheduler() {
  // AI queue every 20s
  cron.schedule('*/20 * * * * *', () => drainQueue().catch(e => log('queue', e.message)));
  // Messenger inbox alerts every 2 minutes
  cron.schedule('*/2 * * * *', () => { if (fbConnected() && getSetting('alert_mode') !== 'off') pollPageInbox().catch(e => log('inbox', e.message)); });
  cron.schedule('17 4 * * *', () => pruneAlerts());
  // Review mode: choose today's posts in the morning and ping the phone
  cron.schedule('* * * * *', async () => {
    if (getSetting('fb_review') !== '1' || getSetting('fb_autopost') !== '1') return;
    if (hhmm() !== (getSetting('fb_review_time') || '07:30').padStart(5, '0') || getSetting('fb_day') === today()) return;
    const { picks } = fbTodayPicks();
    if (picks.length) await push(`今天 ${picks.length} 条 FB 帖子等你确认`, '按一下“全部同意”就会按时间发', '/admin/today').catch(() => {});
  }, { timezone: process.env.TZ || 'Asia/Kuching' });
  // Facebook slots, checked each minute
  cron.schedule('* * * * *', async () => {
    if (getSetting('fb_autopost') !== '1' || !fbConnected()) return;
    const slots = getSetting('fb_times').split(',').map(s => s.trim().padStart(5, '0'));
    const t = hhmm();
    if (!slots.includes(t)) return;
    const key = `${today()} ${t}`;
    if (getSetting('fb_last_slot') === key) return;
    setSetting('fb_last_slot', key);
    try { await postNextToFacebook({ auto: true }); } catch (e) { log('fb post failed', e.message); setSetting('fb_last_error', `${key}: ${e.message}`); }
  }, { timezone: process.env.TZ || 'Asia/Kuching' });
}
