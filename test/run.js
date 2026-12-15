// End-to-end test without WhatsApp/Facebook: import a chat export, run the pipeline
// (rules parser, then a mocked AI), serve the site and check what customers can see.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aff-'));
process.env.DATA_DIR = tmp; process.env.DISABLE_WHATSAPP = '1'; process.env.ADMIN_PASSWORD = 'test-pass-123';
process.env.PUBLIC_URL = 'http://127.0.0.1:3999'; process.env.PORT = '3999';

const { default: AdmZip } = await import('adm-zip');
const { default: sharp } = await import('sharp');
const { db, setSetting } = await import('../src/db.js');
const { importExport } = await import('../src/import-export.js');
const { drainQueue } = await import('../src/pipeline.js');
const { postText } = await import('../src/listings.js');

const img = (c) => sharp({ create: { width: 1200, height: 900, channels: 3, background: c } }).jpeg().toBuffer();
const chat = `[12/12/2026, 10:01:05] ~ Agent Ann: ‎<attached: 00000001-PHOTO-2026-12-12-10-01-05.jpg>
[12/12/2026, 10:01:06] ~ Agent Ann: ‎<attached: 00000002-PHOTO-2026-12-12-10-01-06.jpg>
[12/12/2026, 10:01:40] ~ Agent Ann: *FOR RENT* Vivacity Jazz Suites
Fully furnished 2R2B
Rental RM1,800/month
Built up 850sqft
Comm 1 month, co-broke 50/50
Owner contact Mr Lee 012-888 9999
[12/12/2026, 11:20:00] Agent Ben: ‎<attached: 00000003-PHOTO-2026-12-12-11-20-00.jpg>
[12/12/2026, 11:20:30] Agent Ben: Subsale Desa Ilmu 2 storey terrace
4R3B intermediate
Asking RM480k nego
Freehold
Commission 2%, pls dont post on social media, owner request
[12/12/2026, 12:00:00] ~ Agent Dan: Good morning all
[12/12/2026, 13:00:00] ~ Agent Cat: Just rented
[12/12/2026, 14:00:00] ~ Agent Cat: Land for sale at Matang 2.5 acres mixed zone RM1.2mil
Agent fee 3%`;
const zip = new AdmZip();
zip.addFile('_chat.txt', Buffer.from(chat));
zip.addFile('00000001-PHOTO-2026-12-12-10-01-05.jpg', await img('#88a'));
zip.addFile('00000002-PHOTO-2026-12-12-10-01-06.jpg', await img('#a88'));
zip.addFile('00000003-PHOTO-2026-12-12-11-20-00.jpg', await img('#8a8'));

// ---- 1. rules parser (no AI key)
const r = await importExport(zip.toBuffer(), { chatName: 'Kch RENTAL Listings Sharing' });
console.log('import:', r);
assert.equal(r.photos, 3);
await drainQueue({ delayMs: 0 });
let ls = db.prepare('SELECT * FROM listings ORDER BY id').all();
console.log('rules parser listings:', ls.map(l => [l.code, l.category, l.price, l.social_ok, l.review, l.title]));
assert.equal(ls.length, 3, 'three listings from rules');
for (const l of ls) {
  const pub = postText(l) + l.description + l.title;
  assert.ok(!/comm|co-broke|agent fee|012-888|%/i.test(pub), `internal info leaked in ${l.code}: ${pub}`);
}
assert.equal(ls.find(l => /Desa Ilmu/i.test(l.source_text)).social_ok, 0, 'no-social flag');
assert.equal(db.prepare('SELECT COUNT(*) n FROM status_hints').get().n, 1, 'just rented -> hint');
assert.equal(db.prepare('SELECT COUNT(*) n FROM photos').get().n, 3);

// ---- 2. AI path with mocked Gemini response (checks plumbing + safety net)
db.exec('DELETE FROM photos; DELETE FROM listings; DELETE FROM status_hints; DELETE FROM bundles; DELETE FROM messages;');
setSetting('ai_key', 'test'); setSetting('ai_provider', 'gemini');
const realFetch = globalThis.fetch;
const calls = [];
function answerFor(u) {
  let out = { kind: 'other', listings: [] };
  if (/rented liao/.test(u)) return { kind: 'status_update', status_update: { new_status: 'rented', refers_to: 'Vivacity 1.8k' }, listings: [] };
  if (/Sold already|Taken, thanks/.test(u)) return { kind: 'status_update', status_update: { new_status: 'sold', refers_to: '' }, listings: [] };
  if (/Batu Kawa/.test(u)) return { kind: 'listing', listings: [{ category: 'commercial', title: 'Batu Kawa 3-Storey Shoplot', location: 'Batu Kawa', price: 900000, price_text: 'RM900k', highlights: [], description: 'Corner shoplot.', internal_notes: '', social_media_allowed: true, confidence: 0.9 }] };
  if (/newly renovated/i.test(u)) return { kind: 'listing', listings: [{ category: 'rent', property_type: 'Serviced apartment', title: 'Renovated 2R2B at Vivacity Jazz Suites', location: 'Vivacity Megamall, Kuching', price: 1800, price_text: 'RM1,800/month', price_unit: 'month', size_text: '850 sqft', bedrooms: '2', bathrooms: '2', furnishing: 'Fully furnished', highlights: ['Newly renovated'], description: 'Newly renovated, fully furnished.', internal_notes: '', social_media_allowed: true, confidence: 0.9 }] };
  if (/Vivacity/.test(u)) out = { kind: 'listing', listings: [{ category: 'rent', property_type: 'Serviced apartment', title: 'Fully Furnished 2R2B at Vivacity Jazz Suites', location: 'Vivacity Megamall, Kuching', price: 1800, price_text: 'RM1,800/month', price_unit: 'month', size_text: '850 sqft', bedrooms: '2', bathrooms: '2', furnishing: 'Fully furnished', highlights: ['Walk to Vivacity Megamall', 'Commission 1 month'], description: 'Fully furnished unit above the mall. Call owner 012-888 9999.', internal_notes: 'Comm 1 month, co-broke 50/50, owner Mr Lee 012-888 9999', social_media_allowed: true, confidence: 0.9 }] };
  if (/Desa Ilmu/.test(u)) out = { kind: 'listing', listings: [{ category: 'sale', title: 'Desa Ilmu 2-Storey Terrace', location: 'Desa Ilmu', price: 480000, price_text: 'RM480k', bedrooms: '4', bathrooms: '3', tenure: 'Freehold', highlights: [], description: 'Intermediate terrace.', internal_notes: 'Commission 2%', social_media_allowed: false, social_reason: 'pls dont post on social media, owner request', confidence: 0.9 }] };
  if (/Just rented/.test(u)) out = { kind: 'status_update', status_update: { new_status: 'rented', refers_to: '' }, listings: [] };
  if (/Matang/.test(u)) out = { kind: 'listing', listings: [{ category: 'land', title: '2.5 Acres Mixed Zone Land at Matang', location: 'Matang', price: 1200000, price_text: 'RM1.2 mil', land_size_text: '2.5 acres', tenure: 'Mixed zone', highlights: ['Mixed zone'], description: 'Mixed zone land in Matang.', internal_notes: 'Agent fee 3%', social_media_allowed: true, confidence: 0.85 }] };
  return out;
}
const mockFetch = async (url, opts = {}) => {
  url = String(url);
  if (!url.includes('generativelanguage')) return realFetch(url, opts);
  if (url.includes('/models?')) return new Response(JSON.stringify({ models: [
    { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemma-4-31b-it', supportedGenerationMethods: ['generateContent'] }] }), { status: 200 });
  const model = url.match(/models\/([^:]+):/)[1];
  calls.push(model);
  // first lite call hits the free-tier daily limit -> must fall back to Gemma
  if (model.includes('flash-lite') && calls.filter(m => m.includes('flash-lite')).length === 1)
    return new Response(JSON.stringify({ error: { code: 429, message: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 500, per day' } }), { status: 429 });
  const body = JSON.parse(opts.body); const u = body.contents.map(c => c.parts.map(p => p.text).join('\n')).join('\n');
  if (/### ITEM/.test(u)) { // status matching prompt
    const items = u.split(/### ITEM (\d+)/); const results = [];
    for (let i = 1; i < items.length; i += 2) {
      const desa = (items[i + 1].match(/- ([RSLC]\d{4}) \| Desa/) || [])[1];
      results.push(/Sold already/.test(items[i + 1]) && desa ? { n: Number(items[i]), code: desa, confidence: 0.9, reason: 'only subsale terrace' } : { n: Number(items[i]), code: null, confidence: 0.3 });
    }
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ results }) }] } }] }), { status: 200 });
  }
  const parts = u.split(/### POST (\d+)/);
  const results = [];
  for (let i = 1; i < parts.length; i += 2) results.push({ post: Number(parts[i]), ...answerFor(parts[i + 1]) });
  const text = JSON.stringify({ results });
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: model.startsWith('gemma') ? '```json\n' + text + '\n```' : text }] } }] }), { status: 200 });
};
globalThis.fetch = mockFetch;
await importExport(zip.toBuffer(), { chatName: 'Kch RENTAL Listings Sharing', chatId: 'import:second' });
await drainQueue({ delayMs: 0 });
ls = db.prepare('SELECT * FROM listings ORDER BY id').all();
console.log('AI listings:', ls.map(l => [l.code, l.category, l.price, l.social_ok, l.review, l.title]));
assert.equal(ls.length, 3);
const viv = ls.find(l => l.category === 'rent');
assert.ok(!/012-888|commission/i.test(viv.description + viv.highlights), 'AI slip caught by safety net');
assert.equal(viv.review, 'approved');
console.log('AI calls:', calls);
assert.ok(calls.some(m => m.startsWith('gemma')), 'falls back to Gemma on 429');
assert.ok(calls.length <= 3, 'posts batched into few calls');
assert.ok(!calls.includes('gemini-3.8-flash'), 'never uses Flash (20/day)');
globalThis.fetch = realFetch;

// ---- 2b. alerts: property-related private message alerts, small talk does not
const { maybeAlert } = await import('../src/notify.js');
await maybeAlert({ source: 'whatsapp', chat: '60111@s.whatsapp.net', name: 'Ali', text: `Hi, is ${viv.code} still available?`, link: 'https://wa.me/60111' });
await maybeAlert({ source: 'whatsapp', chat: '60222@s.whatsapp.net', name: 'Mum', text: 'Dinner at 7?', link: 'https://wa.me/60222' });
const al = db.prepare('SELECT * FROM alerts').all();
assert.equal(al.length, 1, 'only property message alerts');
assert.equal(al[0].listing_code, viv.code, 'alert linked to listing');
globalThis.fetch = mockFetch;

// ---- 2c. selective posting: enough clear photos, price, location; 14-day gap
const { pickNext } = await import('../src/scheduler.js');
db.exec('UPDATE photos SET bytes=50000'); setSetting('min_photos', '2');
assert.equal(pickNext('fb')?.code, viv.code, 'good-looking listing picked');
db.prepare('UPDATE listings SET last_fb_at=? WHERE id=?').run(Math.floor(Date.now() / 1000) - 3 * 86400, viv.id);
assert.equal(pickNext('fb'), null, 'not reposted within 14 days; Matang has no photos so never picked');
db.prepare('UPDATE listings SET last_fb_at=? WHERE id=?').run(Math.floor(Date.now() / 1000) - 15 * 86400, viv.id);
assert.equal(pickNext('fb')?.code, viv.code, 'recycled after 14 days');
setSetting('min_photos', '3'); assert.equal(pickNext('fb'), null, 'too few photos -> not posted');
db.prepare('UPDATE listings SET last_fb_at=NULL').run();
// review mode: today's picks wait for approval; nothing posts until approved
{ const { fbTodayPicks, setFbApproved, postNextToFacebook } = await import('../src/scheduler.js');
  setSetting('min_photos', '2'); setSetting('fb_review', '1'); setSetting('fb_day', '');
  const t = fbTodayPicks(); assert.equal(t.picks[0]?.code, viv.code, 'review: picks chosen'); assert.equal(t.approved.length, 0);
  assert.equal(await postNextToFacebook({ auto: true }), null, 'review: nothing posts before approval');
  setFbApproved([viv.id]); assert.deepEqual(fbTodayPicks().approved, [viv.id], 'review: approved stored');
  setSetting('fb_review', '0'); setSetting('min_photos', '3'); }

// ---- 2d. repost merge, status matching without quoting, reopen after repost
const { addMessage, closeAllOpen } = await import('../src/pipeline.js');
const T = Math.floor(Date.parse('2026-12-13T02:00:00Z') / 1000);
const ann = (await db.prepare("SELECT source_sender s FROM listings WHERE id=?").get(viv.id)).s;
const ben = db.prepare("SELECT source_sender s FROM listings WHERE title LIKE 'Desa%'").get().s;
const msg = (id, sender, name, ts, text) => addMessage({ id, chat: 'import:second', chat_name: 'Kch RENTAL Listings Sharing', sender, sender_name: name, ts, kind: 'text', text });
msg('t1', 'name:Other Agent', 'Other Agent', T, 'Vivacity Jazz Suites newly renovated 2R2B RM1800 850sqft');
msg('t2', ben, 'Ben', T + 600, 'Batu Kawa 3 storey shoplot for sale RM900k');
msg('t3', ann, 'Ann', T + 1200, 'Vivacity 1.8k rented liao');
msg('t4', ben, 'Ben', T + 1800, 'Sold already, thanks all');
msg('t5', ben, 'Ben', T + 2400, 'Taken, thanks');
closeAllOpen(); await drainQueue({ delayMs: 0 });
let v2 = db.prepare('SELECT * FROM listings WHERE id=?').get(viv.id);
assert.equal(db.prepare("SELECT COUNT(*) n FROM listings WHERE location LIKE 'Vivacity%'").get().n, 1, 'repost by another agent merged');
assert.match(v2.description, /renovated/, 'newest details kept');
assert.equal(v2.status, 'rented', 'non-quoted "rented" matched by location + price');
const desa = db.prepare("SELECT * FROM listings WHERE title LIKE 'Desa%'").get();
assert.equal(desa.status, 'sold', 'vague "sold" matched by AI');
assert.equal(db.prepare("SELECT status FROM listings WHERE title LIKE 'Batu Kawa%'").get().status, 'available', 'unsure match is not auto-hidden');
assert.equal(db.prepare('SELECT COUNT(*) n FROM status_hints WHERE resolved=0 AND suggested_id IS NULL AND text LIKE ?').get('Taken%').n, 1, 'unsure -> 待确认');
msg('t6', ann, 'Ann', T + 5 * 86400, 'Vivacity Jazz Suites newly renovated 2R2B RM1800 850sqft available again');
closeAllOpen(); await drainQueue({ delayMs: 0 });
assert.equal(db.prepare('SELECT status FROM listings WHERE id=?').get(viv.id).status, 'available', 'repost after rented -> available again');
msg('t7', ann, 'Ann', T + 3000, 'Vivacity 1.8k rented liao'); // an older message arriving late must not override
closeAllOpen(); await drainQueue({ delayMs: 0 });
assert.equal(db.prepare('SELECT status FROM listings WHERE id=?').get(viv.id).status, 'available', 'older status message does not override newer');

// ---- 2e. history import only keeps ~6 months
const oldZip = new AdmZip(); oldZip.addFile('_chat.txt', Buffer.from('[01/03/2026, 10:00:00] ~ Old: Taman Old house for rent RM900\n[13/12/2026, 10:00:00] ~ New: Good night'));
const ri = await importExport(oldZip.toBuffer(), { chatName: 'Kch RENTAL Listings Sharing', chatId: 'import:old' });
assert.equal(ri.skippedOld, 1, 'messages older than 6 months skipped');

// ---- 3. site
setSetting('agent_name', 'Test Agent'); setSetting('agent_mobile', '0123456789'); setSetting('ren_no', 'REN 00000'); setSetting('firm_reg_no', 'E (1) 0000'); setSetting('firm_tel', '082-000000');
const { app } = await import('../src/server.js');
const srv = app.listen(3999);
const base = 'http://127.0.0.1:3999';
const home = await (await fetch(base + '/')).text();
assert.ok(home.includes('Vivacity') && home.includes('Matang'), 'public list');
assert.ok(!home.includes('Desa Ilmu'), 'no-social listing hidden from public site');
assert.ok(!/co-broke|Mr Lee|Commission|Agent fee/i.test(home));
const det = await (await fetch(`${base}/l/${viv.code}`)).text();
assert.ok(det.includes('WhatsApp me about') && !/co-broke|Mr Lee|012-888/i.test(det), 'detail page clean');
const go = await fetch(`${base}/go/${viv.code}`, { redirect: 'manual' });
assert.ok(go.headers.get('location').startsWith('https://wa.me/60123456789'), 'wa link');
assert.equal((await fetch(`${base}/admin`, { redirect: 'manual' })).status, 302, 'admin locked');
const login = await fetch(`${base}/admin/login`, { method: 'POST', body: 'p=test-pass-123', headers: { 'content-type': 'application/x-www-form-urlencoded' }, redirect: 'manual' });
const cookie = login.headers.get('set-cookie').split(';')[0];
for (const p of ['/admin', '/admin/listings', `/admin/l/${viv.code}`, '/admin/mp', '/admin/hints', '/admin/leads', '/admin/settings', '/admin/import', '/admin/alerts', '/admin/posts', '/admin/today']) {
  const rr = await fetch(base + p, { headers: { cookie } });
  assert.equal(rr.status, 200, p);
}
const adminL = await (await fetch(`${base}/admin/l/${viv.code}`, { headers: { cookie } })).text();
assert.ok(adminL.includes('co-broke'), 'admin sees internal notes');
console.log('\n--- FB post preview ---\n' + postText(viv));
srv.close();
fs.writeFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'last-home.html'), home);
console.log('\nALL TESTS PASSED');
process.exit(0);
