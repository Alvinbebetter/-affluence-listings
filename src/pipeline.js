// Groups incoming messages into "bundles" (one agent's post = photos + text sent close together)
// and feeds closed bundles to the listing extractor, one at a time.
import { db, now } from './db.js';
import { config } from './config.js';
import { processBundles, aiMatchHints } from './listings.js';
import { aiAllowedNow } from './ai.js';

const insertMsg = db.prepare(`INSERT OR IGNORE INTO messages (id, chat, chat_name, sender, sender_name, ts, kind, text, quoted_id, media_path, source)
  VALUES (@id, @chat, @chat_name, @sender, @sender_name, @ts, @kind, @text, @quoted_id, @media_path, @source)`);

export function addMessage(m) {
  const info = insertMsg.run({ quoted_id: null, media_path: null, text: '', source: 'live', ...m });
  if (!info.changes) return false; // duplicate
  // A reply ("just rented", "still available?") is always its own bundle
  let bundle = m.quoted_id ? null : db.prepare(
    "SELECT * FROM bundles WHERE chat=? AND sender=? AND state='open' ORDER BY id DESC LIMIT 1"
  ).get(m.chat, m.sender);
  if (bundle && m.ts - bundle.last_ts > config.bundleGapSec) {
    db.prepare("UPDATE bundles SET state='ready' WHERE id=?").run(bundle.id);
    bundle = null;
  }
  if (!bundle) {
    const r = db.prepare(`INSERT INTO bundles (chat, chat_name, sender, sender_name, first_ts, last_ts, state, quoted_id)
      VALUES (?,?,?,?,?,?, 'open', ?)`).run(m.chat, m.chat_name, m.sender, m.sender_name, m.ts, m.ts, m.quoted_id);
    bundle = { id: r.lastInsertRowid };
  } else {
    db.prepare('UPDATE bundles SET last_ts=MAX(last_ts, ?), sender_name=COALESCE(?, sender_name) WHERE id=?').run(m.ts, m.sender_name, bundle.id);
  }
  db.prepare('UPDATE messages SET bundle_id=? WHERE id=?').run(bundle.id, m.id);
  return true;
}

// Close bundles nobody added to for bundleGapSec. For imported/history messages
// (old timestamps) close immediately via closeAllOpen().
export function closeIdleBundles() {
  db.prepare("UPDATE bundles SET state='ready' WHERE state='open' AND last_ts < ?").run(now() - config.bundleGapSec);
}
export function closeAllOpen() {
  db.prepare("UPDATE bundles SET state='ready' WHERE state='open'").run();
}

let running = false;
let backoffUntil = 0;
// Sends up to BATCH closed bundles per AI call (one call ~ one agent post each), so a
// normal day of 3 listing groups needs only a handful of requests on the free tier.
const BATCH = Number(process.env.AI_BATCH || 15);
export async function drainQueue({ delayMs = 7000, max = Infinity } = {}) {
  if (running || Date.now() < backoffUntil) return 0;
  running = true;
  let n = 0;
  try {
    closeIdleBundles();
    while (n < max) {
      if (!aiAllowedNow()) break; // daily cap reached: continue tomorrow
      const ids = db.prepare("SELECT id FROM bundles WHERE state='ready' ORDER BY first_ts LIMIT ?").all(BATCH).map(r => r.id);
      if (!ids.length) break;
      try {
        await processBundles(ids);
      } catch (e) {
        backoffUntil = Date.now() + (e.daily ? 3600_000 : 90_000);
        break;
      }
      n += ids.length;
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
    }
    // "rented/sold" messages that rules couldn't tie to a listing: one AI call per 20
    if (aiAllowedNow()) await aiMatchHints();
  } finally {
    running = false;
  }
  return n;
}

export function queueStats() {
  return db.prepare("SELECT state, COUNT(*) n FROM bundles GROUP BY state").all()
    .reduce((a, r) => ({ ...a, [r.state]: r.n }), {});
}
