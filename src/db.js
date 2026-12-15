import Database from 'better-sqlite3';
import { config } from './config.js';

export const db = new Database(config.dbFile);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  chat TEXT, chat_name TEXT, sender TEXT, sender_name TEXT,
  ts INTEGER, kind TEXT, text TEXT, quoted_id TEXT,
  media_path TEXT, bundle_id INTEGER, source TEXT DEFAULT 'live'
);
CREATE INDEX IF NOT EXISTS idx_msg_bundle ON messages(bundle_id);

CREATE TABLE IF NOT EXISTS bundles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat TEXT, chat_name TEXT, sender TEXT, sender_name TEXT,
  first_ts INTEGER, last_ts INTEGER,
  state TEXT DEFAULT 'open',          -- open | ready | done | error
  quoted_id TEXT, result TEXT, error TEXT, attempts INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bundle_state ON bundles(state);

CREATE TABLE IF NOT EXISTS listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE,
  category TEXT,            -- rent | sale | land | commercial
  property_type TEXT, title TEXT, location TEXT,
  price INTEGER, price_text TEXT, price_unit TEXT,
  size_text TEXT, land_size_text TEXT,
  bedrooms TEXT, bathrooms TEXT, carpark TEXT, furnishing TEXT, tenure TEXT,
  highlights TEXT,          -- JSON array
  description TEXT,         -- public, cleaned
  internal_notes TEXT,      -- commission / co-broke etc. NEVER public
  source_agent TEXT, source_sender TEXT, source_chat TEXT, source_chat_name TEXT,
  source_text TEXT, source_msg_ids TEXT, bundle_id INTEGER,
  fingerprint TEXT,
  status TEXT DEFAULT 'available',   -- available | rented | sold | withdrawn
  social_ok INTEGER DEFAULT 1, social_reason TEXT,
  review TEXT DEFAULT 'approved',    -- approved | pending | hidden
  confidence REAL, parser TEXT,
  created_at INTEGER, updated_at INTEGER, last_seen_at INTEGER,
  last_fb_at INTEGER, fb_count INTEGER DEFAULT 0,
  last_mp_at INTEGER, mp_count INTEGER DEFAULT 0,
  views INTEGER DEFAULT 0, clicks INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_listing_fp ON listings(fingerprint);

CREATE TABLE IF NOT EXISTS photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER REFERENCES listings(id) ON DELETE CASCADE,
  path TEXT, thumb TEXT, sort INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER, channel TEXT, ts INTEGER, ext_id TEXT, ok INTEGER, error TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER, kind TEXT, ts INTEGER, info TEXT
);

CREATE TABLE IF NOT EXISTS status_hints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bundle_id INTEGER, sender TEXT, sender_name TEXT, chat TEXT, ts INTEGER,
  text TEXT, new_status TEXT, refers_to TEXT, listing_id INTEGER, resolved INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT, phone TEXT, listing_code TEXT, note TEXT,
  next_at TEXT, stage TEXT DEFAULT 'new', created_at INTEGER, updated_at INTEGER
);
`);

const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setStmt = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

export const DEFAULTS = {
  agent_name: '', agent_mobile: '', ren_no: '',
  firm_name: 'Affluence Properties', firm_reg_no: '', firm_tel: '',
  site_title: 'Kuching Property Listings',
  ai_provider: 'gemini', ai_model: '', ai_key: '',
  auto_approve: '1',
  fb_per_day: '5', repost_gap_days: '14', min_photos: '3',
  fb_autopost: '0', fb_times: '08:00,10:00,12:30,16:00,20:00', fb_review: '0', fb_review_time: '07:30',
  fb_app_id: '', fb_app_secret: '', fb_page_id: '', fb_page_name: '', fb_page_token: '', fb_graph_version: 'v24.0',
  mp_per_day: '5',
  watched_groups: '[]',
};

export function getSetting(key) {
  const row = getStmt.get(key);
  return row ? row.value : (DEFAULTS[key] ?? '');
}
export function setSetting(key, value) {
  setStmt.run(key, value == null ? '' : String(value));
}
export function getJSON(key, fallback) {
  try { return JSON.parse(getSetting(key)); } catch { return fallback; }
}
export const now = () => Math.floor(Date.now() / 1000);

// ---- light migrations (add columns to older databases)
for (const [t, c, def] of [['status_hints', 'ai_checked', 'INTEGER DEFAULT 0'], ['status_hints', 'suggested_id', 'INTEGER'],
  ['status_hints', 'match_conf', 'REAL'], ['status_hints', 'match_reason', 'TEXT'], ['photos', 'bytes', 'INTEGER'], ['listings', 'other_agents', 'TEXT']]) {
  if (!db.prepare(`PRAGMA table_info(${t})`).all().some(r => r.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`);
}
