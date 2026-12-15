import { db, getSetting, now } from './db.js';
import { extractBatch, aiConfigured } from './ai.js';
import { aiMatchStatus } from './ai.js';
import { config } from './config.js';

const PREFIX = { rent: 'R', sale: 'S', land: 'L', commercial: 'C' };

function nextCode(category) {
  const p = PREFIX[category] || 'P';
  const row = db.prepare("SELECT code FROM listings WHERE code LIKE ? ORDER BY id DESC LIMIT 1").get(`${p}%`);
  const n = row ? parseInt(row.code.slice(1), 10) + 1 : 1001;
  return `${p}${n}`;
}

function fingerprint(l) {
  const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return [l.category, l.price || '', norm(l.location).slice(0, 30), norm(l.size_text || l.land_size_text), l.bedrooms || ''].join('|');
}

const log = (...a) => console.log(new Date().toISOString(), '[listings]', ...a);

// Loads a closed bundle and decides whether it is worth sending to the AI.
// Returns null when the bundle was settled without AI (empty / chit-chat).
export function prepareBundle(bundleId) {
  const bundle = db.prepare('SELECT * FROM bundles WHERE id = ?').get(bundleId);
  if (!bundle) return null;
  const msgs = db.prepare('SELECT * FROM messages WHERE bundle_id = ? ORDER BY ts, id').all(bundleId);
  const texts = msgs.map(m => (m.text || '').trim()).filter(Boolean);
  const photos = msgs.filter(m => m.kind === 'image' && m.media_path);
  const quotedId = bundle.quoted_id || msgs.find(m => m.quoted_id)?.quoted_id || null;
  const quoted = quotedId ? db.prepare('SELECT text FROM messages WHERE id = ?').get(quotedId) : null;
  const done = (r) => { db.prepare("UPDATE bundles SET state='done', result=? WHERE id=?").run(JSON.stringify(r), bundleId); return null; };
  if (!texts.length && !photos.length) return done({ kind: 'empty' });

  // Cheap pre-filter: chit-chat with no photos never goes to the AI (saves free quota)
  const joined = texts.join(' ');
  const statusLike = /(rented|sold|taken|let out|no longer|not available|still available|withdrawn|booked|deposit (paid|taken)|已租|已卖)/i.test(joined);
  const listingLike = /(rm|myr)\s*[\d,.]+|\d\s*k\b|sq\s*ft|sqft|acre|\bbed|\d\s*r\s*\d\s*b|for (rent|sale)|furnish|freehold|leasehold|rental|subsale/i.test(joined);
  if (!photos.length && !(statusLike && joined.length < 300) && !(listingLike && joined.length >= 30)) return done({ kind: 'other', parser: 'prefilter' });
  // Photos with no words yet: keep as a hidden draft without spending AI
  if (photos.length && !texts.length) {
    const ctx = { bundle, msgs, texts, photos, quotedId };
    applyResult(ctx, { kind: 'listing', parser: 'photos-only', listings: [{ category: guessFromChat(bundle.chat_name), title: 'Photos only (needs details)', social_ok: 1, highlights: [], description: '', internal_notes: '', confidence: 0.1 }] });
    return null;
  }
  return { bundle, msgs, texts, photos, quotedId, quotedText: quoted?.text };
}

export async function processBundles(ids) {
  const ctxs = ids.map(prepareBundle).filter(Boolean);
  if (!ctxs.length) return 0;
  let results;
  try {
    results = await extractBatch(ctxs.map(c => ({ ...c.bundle, texts: c.texts, photoCount: c.photos.length, quotedText: c.quotedText })));
  } catch (e) {
    for (const c of ctxs) {
      const attempts = c.bundle.attempts + 1;
      db.prepare('UPDATE bundles SET state=?, error=?, attempts=? WHERE id=?')
        .run(!e.retry && attempts >= 5 ? 'error' : 'ready', String(e.message).slice(0, 500), attempts, c.bundle.id);
    }
    log('extract failed', e.message);
    throw e;
  }
  ctxs.forEach((c, i) => applyResult(c, results[i]));
  return ctxs.length;
}

// Back-compat: single bundle
export const processBundle = (id) => processBundles([id]);

function applyResult(ctx, res) {
  const { bundle, msgs, texts, photos, quotedId } = ctx;
  const bundleId = bundle.id;
  db.prepare("UPDATE bundles SET state='done', result=?, error=NULL WHERE id=?").run(JSON.stringify(res), bundleId);

  if (res.kind === 'status_update' && res.status_update) {
    applyStatusUpdate(bundle, res, quotedId, texts.join('\n'));
    return;
  }
  if (res.kind === 'listing_unknown' && photos.length) {
    res = { kind: 'listing', parser: res.parser, listings: [{ category: guessFromChat(bundle.chat_name), title: 'Photos only (needs details)', social_ok: 1, highlights: [], description: '', internal_notes: '', confidence: 0.1 }] };
  }
  if (res.kind !== 'listing' || !res.listings?.length) return;
  const autoApprove = getSetting('auto_approve') === '1' && aiConfigured();
  const t = now();
  for (const [i, l] of res.listings.entries()) {
    const fp = fingerprint(l);
    const existing = l.price && l.location ? db.prepare(
      "SELECT * FROM listings WHERE fingerprint = ? AND created_at > ? ORDER BY id DESC LIMIT 1"
    ).get(fp, t - 365 * 86400) : null; // same unit re-posted (by anyone) -> refresh, don't duplicate

    const review = l.confidence < 0.5 || !autoApprove ? 'pending' : 'approved';
    const msgIds = JSON.stringify(msgs.map(m => m.id));
    const sourceText = texts.join('\n---\n');

    let listingId;
    if (existing) {
      // Same unit re-posted (same or other agent): one listing, keep its code & history.
      // Newer post -> take its details; a repost after "rented/sold" means it is back on the market.
      const postTs = bundle.last_ts || t;
      const newer = postTs >= (existing.last_seen_at || 0);
      const lastStatus = db.prepare("SELECT MAX(ts) ts FROM events WHERE listing_id=? AND kind='status'").get(existing.id)?.ts || 0;
      const reopen = ['rented', 'sold', 'withdrawn'].includes(existing.status) && (bundle.first_ts || postTs) > lastStatus;
      if (newer) {
        db.prepare(`UPDATE listings SET title=?, property_type=COALESCE(?, property_type), location=?, price=?, price_text=?, price_unit=COALESCE(?, price_unit),
          size_text=COALESCE(?, size_text), land_size_text=COALESCE(?, land_size_text), bedrooms=COALESCE(?, bedrooms), bathrooms=COALESCE(?, bathrooms),
          carpark=COALESCE(?, carpark), furnishing=COALESCE(?, furnishing), tenure=COALESCE(?, tenure),
          description=?, highlights=?, internal_notes=?, source_text=?, source_msg_ids=?,
          social_ok=?, social_reason=?, last_seen_at=?, updated_at=? WHERE id=?`).run(
          l.title, l.property_type || null, l.location, l.price, l.price_text, l.price_unit || null,
          l.size_text || null, l.land_size_text || null, l.bedrooms || null, l.bathrooms || null, l.carpark || null, l.furnishing || null, l.tenure || null,
          l.description, JSON.stringify(l.highlights),
          // keep earlier agents' internal notes (commission, owner) — a repost often leaves them out
          [l.internal_notes, existing.internal_notes && existing.internal_notes !== l.internal_notes ? `（之前 ${existing.source_agent || ''}）${existing.internal_notes}` : ''].filter(Boolean).join('\n').slice(0, 4000),
          [sourceText, existing.source_text ? `=== 之前的帖子 ===\n${existing.source_text}` : ''].filter(Boolean).join('\n---\n').slice(0, 12000), msgIds,
          // "no social media" from any agent sticks
          existing.social_ok === 0 ? 0 : l.social_ok, existing.social_ok === 0 ? existing.social_reason : l.social_reason, postTs, t, existing.id);
      }
      // remember every agent who posted this unit, so their later "rented/sold" can be matched
      if (bundle.sender !== existing.source_sender && !(existing.other_agents || '').includes(`|${bundle.sender}|`))
        db.prepare("UPDATE listings SET other_agents=COALESCE(other_agents,'|') || ? || '|' || ? || '|' WHERE id=?").run(bundle.sender, bundle.sender_name || '', existing.id);
      if (reopen) {
        db.prepare("UPDATE listings SET status='available', updated_at=? WHERE id=?").run(t, existing.id);
        db.prepare('INSERT INTO events (listing_id, kind, ts, info) VALUES (?,?,?,?)').run(existing.id, 'status', bundle.first_ts || postTs, `available（${bundle.sender_name} 重新发了）`);
      }
      listingId = existing.id;
      log('merged repost', existing.code, newer ? '(newer details)' : '(older post)');
    } else {
      const code = nextCode(l.category);
      const info = db.prepare(`INSERT INTO listings (code, category, property_type, title, location, price, price_text, price_unit,
        size_text, land_size_text, bedrooms, bathrooms, carpark, furnishing, tenure, highlights, description, internal_notes,
        source_agent, source_sender, source_chat, source_chat_name, source_text, source_msg_ids, bundle_id, fingerprint,
        social_ok, social_reason, review, confidence, parser, created_at, updated_at, last_seen_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        code, l.category, l.property_type, l.title, l.location, l.price, l.price_text, l.price_unit,
        l.size_text, l.land_size_text, l.bedrooms, l.bathrooms, l.carpark, l.furnishing, l.tenure,
        JSON.stringify(l.highlights), l.description, l.internal_notes,
        bundle.sender_name, bundle.sender, bundle.chat, bundle.chat_name, sourceText, msgIds, bundleId, fp,
        l.social_ok, l.social_reason, review, l.confidence, res.parser, bundle.first_ts || t, t, bundle.last_ts || t);
      listingId = info.lastInsertRowid;
      log('new listing', code, l.title, review, l.social_ok ? '' : '(no social)');
    }
    // Photos belong to the listing only when the bundle holds a single listing
    if (res.listings.length === 1 && photos.length) {
      const have = new Set(db.prepare('SELECT path FROM photos WHERE listing_id=?').all(listingId).map(p => p.path));
      const ins = db.prepare('INSERT INTO photos (listing_id, path, thumb, sort) VALUES (?,?,?,?)');
      photos.forEach((p, idx) => {
        if (!have.has(p.media_path)) ins.run(listingId, p.media_path, p.media_path.replace(/\.jpg$/, '_t.jpg'), idx);
      });
    }
  }
}

function guessFromChat(name = '') {
  const n = name.toLowerCase();
  return n.includes('rent') ? 'rent' : n.includes('land') ? 'land' : 'sale';
}

const CLOSED = ['rented', 'sold', 'withdrawn'];
export function setListingStatus(listing, st, ts, info) {
  // never let an older message override a newer status (history import runs oldest first, live can race)
  const last = db.prepare("SELECT MAX(ts) ts FROM events WHERE listing_id=? AND kind='status'").get(listing.id)?.ts || 0;
  if (ts < last) return false;
  db.prepare('UPDATE listings SET status=?, updated_at=? WHERE id=?').run(st, now(), listing.id);
  if (st === 'available') db.prepare('UPDATE listings SET last_seen_at=MAX(last_seen_at, ?) WHERE id=?').run(ts, listing.id);
  db.prepare('INSERT INTO events (listing_id, kind, ts, info) VALUES (?,?,?,?)').run(listing.id, 'status', ts, info);
  log('status', listing.code, '->', st, info);
  return true;
}

// The agent's own listings that could be the one a status message is about
export function statusCandidates(sender, senderName, ts) {
  return db.prepare(`SELECT * FROM listings WHERE (source_sender=? OR source_agent=? OR other_agents LIKE ?) AND status='available'
    AND created_at <= ? AND created_at > ? ORDER BY created_at DESC LIMIT 12`).all(sender, senderName, `%|${sender}|%`, ts + 60, ts - 365 * 86400);
}

const STOP = new Set('the for rent sale sold rented taken unit house room near at in of and to is a an my one jalan taman lorong no'.split(' '));
const words = s => new Set(String(s || '').toLowerCase().split(/[^a-z0-9一-鿿]+/).filter(w => w.length > 2 && !STOP.has(w)));
// Rules first: a detail in the message that fits exactly one of the agent's listings
function ruleMatch(text, cands) {
  const tw = words(text);
  const nums = (String(text).match(/\d[\d,.]*\s*k?/gi) || []).map(n => { let v = parseFloat(n.replace(/,/g, '')); if (/k/i.test(n)) v *= 1000; return v; });
  const scored = cands.map(c => {
    let sc = 0;
    for (const w of words(`${c.location} ${c.title}`)) if (tw.has(w)) sc += 2;
    if (c.price && nums.some(v => Math.abs(v - c.price) / c.price < 0.02)) sc += 2;
    return { c, sc };
  }).sort((a, b) => b.sc - a.sc);
  if (scored.length && scored[0].sc >= 3 && (scored.length === 1 || scored[1].sc < scored[0].sc - 1)) return scored[0].c;
  return null;
}

function applyStatusUpdate(bundle, res, quotedId, text) {
  const st = res.status_update.new_status;
  if (![...CLOSED, 'available'].includes(st)) return;
  const ts = bundle.last_ts || now();
  let listing = null;
  if (quotedId) {
    listing = db.prepare("SELECT * FROM listings WHERE source_msg_ids LIKE ? ORDER BY id DESC LIMIT 1").get(`%"${quotedId}"%`);
    if (!listing) {
      const qb = db.prepare('SELECT bundle_id FROM messages WHERE id=?').get(quotedId);
      if (qb?.bundle_id) listing = db.prepare('SELECT * FROM listings WHERE bundle_id=? ORDER BY id DESC LIMIT 1').get(qb.bundle_id);
    }
  }
  if (listing) { setListingStatus(listing, st, ts, `${st}（${bundle.sender_name} 回复原帖）`); return; }
  const detail = `${text}\n${res.status_update.refers_to || ''}`;
  const cands = statusCandidates(bundle.sender, bundle.sender_name, ts);
  const hit = ruleMatch(detail, cands);
  if (hit) { setListingStatus(hit, st, ts, `${st}（${bundle.sender_name}：地点/价钱对上）`); return; }
  if (!cands.length && st === 'available') return; // "still available" about nothing we know
  // Not sure which listing: AI tries next (aiMatchHints); otherwise "待确认" in the admin app. Never auto-hidden.
  db.prepare(`INSERT INTO status_hints (bundle_id, sender, sender_name, chat, ts, text, new_status, refers_to, ai_checked)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(bundle.id, bundle.sender, bundle.sender_name, bundle.chat, ts, text.slice(0, 500), st,
    res.status_update.refers_to || '', cands.length ? 0 : 1);
}

// Batch the open hints into one AI call; auto-apply only confident, unambiguous matches.
export async function aiMatchHints() {
  if (!aiConfigured()) return 0;
  const hints = db.prepare('SELECT * FROM status_hints WHERE resolved=0 AND ai_checked=0 ORDER BY ts LIMIT 20').all();
  if (!hints.length) return 0;
  const day = ts => new Date(ts * 1000).toISOString().slice(0, 10);
  const items = hints.map((h, i) => {
    const cands = statusCandidates(h.sender, h.sender_name, h.ts);
    return { n: i + 1, h, cands, text: `${h.text}\n${h.refers_to || ''}`, sender_name: h.sender_name, date: day(h.ts),
      candidates: cands.map(c => ({ code: c.code, title: c.title, location: c.location, price_text: c.price_text, size: c.size_text || c.land_size_text, beds: c.bedrooms, posted: day(c.created_at) })) };
  }).filter(it => it.cands.length);
  const mark = db.prepare('UPDATE status_hints SET ai_checked=1, suggested_id=?, match_conf=?, match_reason=? WHERE id=?');
  if (!items.length) { hints.forEach(h => mark.run(null, null, null, h.id)); return 0; }
  let results = [];
  try { results = await aiMatchStatus(items); } catch (e) { log('status match failed', e.message); if (e.retry) return 0; }
  let applied = 0;
  for (const it of items) {
    const r = results.find(x => Number(x.n) === it.n) || {};
    const c = r.code ? it.cands.find(x => x.code === String(r.code).toUpperCase()) : null;
    const conf = Number(r.confidence) || 0;
    if (c && conf >= 0.85) {
      if (setListingStatus(c, it.h.new_status, it.h.ts, `${it.h.new_status}（${it.h.sender_name}，AI 对上：${String(r.reason || '').slice(0, 80)}）`)) applied++;
      db.prepare('UPDATE status_hints SET resolved=1, ai_checked=1, listing_id=?, suggested_id=?, match_conf=?, match_reason=? WHERE id=?').run(c.id, c.id, conf, String(r.reason || ''), it.h.id);
    } else mark.run(c ? c.id : null, conf || null, String(r.reason || ''), it.h.id);
  }
  hints.filter(h => !items.some(it => it.h.id === h.id)).forEach(h => mark.run(null, null, null, h.id));
  return applied;
}

// Public view of a listing: never includes internal_notes / source fields
export function publicListing(l) {
  return {
    code: l.code, category: l.category, property_type: l.property_type, title: l.title, location: l.location,
    price: l.price, price_text: l.price_text, size_text: l.size_text, land_size_text: l.land_size_text,
    bedrooms: l.bedrooms, bathrooms: l.bathrooms, carpark: l.carpark, furnishing: l.furnishing, tenure: l.tenure,
    highlights: safeArr(l.highlights), description: l.description, status: l.status,
  };
}
const safeArr = s => { try { return JSON.parse(s || '[]'); } catch { return []; } };

export const PUBLIC_WHERE = `review='approved' AND social_ok=1 AND status='available' AND last_seen_at > (strftime('%s','now') - ${config.staleDays}*86400)`;

export function listingPhotos(id) {
  return db.prepare('SELECT * FROM photos WHERE listing_id=? ORDER BY sort, id').all(id);
}

const CAT_LABEL = { rent: 'FOR RENT', sale: 'FOR SALE', land: 'LAND FOR SALE', commercial: 'COMMERCIAL' };

export function postText(l, { forMarketplace = false } = {}) {
  const p = publicListing(l);
  const lines = [];
  lines.push(`🏠 ${CAT_LABEL[p.category] || 'PROPERTY'} | ${p.title}`);
  if (p.location) lines.push(`📍 ${p.location}`);
  if (p.price_text) lines.push(`💰 ${p.price_text}`);
  const facts = [p.bedrooms && `🛏 ${p.bedrooms} bed`, p.bathrooms && `🛁 ${p.bathrooms} bath`, p.size_text && `📐 ${p.size_text}`, p.land_size_text && `🌳 ${p.land_size_text}`].filter(Boolean);
  if (facts.length) lines.push(facts.join(' | '));
  if (p.furnishing) lines.push(`🛋 ${p.furnishing}`);
  if (p.tenure) lines.push(`📜 ${p.tenure}`);
  if (p.highlights.length) { lines.push(''); p.highlights.forEach(h => lines.push(`✅ ${h}`)); }
  if (p.description) { lines.push(''); lines.push(p.description); }
  lines.push('');
  const name = getSetting('agent_name'); const mobile = getSetting('agent_mobile');
  if (name || mobile) lines.push(`📲 ${name ? name + ' ' : ''}${mobile ? mobile : ''}`.trim());
  if (!forMarketplace) lines.push(`🔎 Ref ${p.code}: ${config.publicUrl}/l/${p.code}`);
  else lines.push(`Ref: ${p.code}`);
  lines.push(adFooter());
  return lines.join('\n').trim();
}

// MEAS Standard 6: firm name, firm registration no., office tel, REN name, mobile, REN no.
export function adFooter() {
  const firm = [getSetting('firm_name'), getSetting('firm_reg_no') && `(${getSetting('firm_reg_no')})`].filter(Boolean).join(' ');
  const ren = [getSetting('agent_name'), getSetting('ren_no') && `(${getSetting('ren_no')})`].filter(Boolean).join(' ');
  const parts = [ren, firm, getSetting('firm_tel') && `Office ${getSetting('firm_tel')}`].filter(Boolean);
  return parts.length ? `— ${parts.join(' · ')}` : '';
}

export function profileComplete() {
  return ['agent_name', 'agent_mobile', 'ren_no', 'firm_name', 'firm_reg_no', 'firm_tel'].every(k => getSetting(k));
}
