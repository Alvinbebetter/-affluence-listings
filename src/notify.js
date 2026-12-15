// Free phone alerts: Web Push to the admin app on the iPhone home screen (iOS 16.4+),
// optionally also the free ntfy app. Alerts only — nothing is ever sent to customers.
import webpush from 'web-push';
import { db, getSetting, setSetting, now } from './db.js';
import { config } from './config.js';

db.exec(`
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT, chat TEXT, name TEXT, text TEXT, listing_code TEXT, link TEXT,
  ts INTEGER, handled INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, sub TEXT, created_at INTEGER);
`);

export function vapidPublicKey() {
  if (!getSetting('vapid_public')) {
    const k = webpush.generateVAPIDKeys();
    setSetting('vapid_public', k.publicKey); setSetting('vapid_private', k.privateKey);
  }
  return getSetting('vapid_public');
}

export function saveSubscription(sub) {
  db.prepare('INSERT OR REPLACE INTO push_subs (endpoint, sub, created_at) VALUES (?,?,?)').run(sub.endpoint, JSON.stringify(sub), now());
}

export async function push(title, body, url = '/admin/alerts') {
  vapidPublicKey();
  webpush.setVapidDetails(config.publicUrl.startsWith('https') ? config.publicUrl : 'mailto:admin@example.invalid', getSetting('vapid_public'), getSetting('vapid_private'));
  const payload = JSON.stringify({ title, body: body.slice(0, 180), url });
  for (const row of db.prepare('SELECT * FROM push_subs').all()) {
    try { await webpush.sendNotification(JSON.parse(row.sub), payload, { TTL: 3600 }); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE endpoint=?').run(row.endpoint); }
  }
  const topic = getSetting('ntfy_topic');
  if (topic) {
    try {
      await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, { method: 'POST', body: `${title}\n${body}`.slice(0, 400), headers: { Click: `${config.publicUrl}${url}` } });
    } catch {}
  }
}

const CODE = /\b([RSLC]\d{4})\b/i;
const PROPERTY = /(rent|rental|sewa|for sale|jual|beli|\bbuy|available|viewing|\bview\b|price|harga|how much|berapa|house|rumah|\broom|bilik|condo|apartment|\bunit\b|\bland\b|tanah|interested|deposit|booking|listing|property|租|买|房|看房|价钱|多少钱)/i;

// Decide whether a private message looks like a property enquiry and alert.
export async function maybeAlert({ source, chat, name, text, link }) {
  const mode = getSetting('alert_mode') || 'property';
  if (mode === 'off' || !text) return false;
  const code = (text.match(CODE) || [])[1]?.toUpperCase();
  let listing = code ? db.prepare('SELECT code, title FROM listings WHERE code=?').get(code) : null;
  if (!listing) {
    const low = text.toLowerCase();
    listing = db.prepare("SELECT code, title, location FROM listings WHERE status='available' AND location IS NOT NULL AND length(location) >= 5 ORDER BY last_seen_at DESC LIMIT 500").all()
      .find(l => low.includes(l.location.toLowerCase().split(',')[0].trim())) || null;
  }
  if (mode === 'property' && !listing && !PROPERTY.test(text)) return false;
  // one alert per chat per 10 minutes, so a burst of messages doesn't spam the phone
  const recent = db.prepare('SELECT id FROM alerts WHERE chat=? AND ts > ? AND handled=0').get(chat, now() - 600);
  if (recent) { db.prepare('UPDATE alerts SET text=?, ts=? WHERE id=?').run(text.slice(0, 300), now(), recent.id); return true; }
  db.prepare('INSERT INTO alerts (source, chat, name, text, listing_code, link, ts) VALUES (?,?,?,?,?,?,?)')
    .run(source, chat, name || '', text.slice(0, 300), listing?.code || null, link || null, now());
  const where = source === 'messenger' ? 'Messenger' : 'WhatsApp';
  await push(`${where}: ${name || '客户'}${listing ? ` · ${listing.code}` : ''}`, `${listing ? listing.title + ' — ' : ''}${text}`);
  return true;
}

export function pruneAlerts() {
  db.prepare('DELETE FROM alerts WHERE ts < ?').run(now() - 30 * 86400);
}
