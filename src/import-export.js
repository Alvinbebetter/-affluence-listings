// Imports a WhatsApp "Export chat" (.zip with media, or _chat.txt) so old listings come in.
// iPhone format: [01/12/2026, 10:22:11] Name: text   and   <attached: 00000012-PHOTO-2026-12-01-10-22-11.jpg>
// Android format: 01/12/2026, 10:22 - Name: text   and   IMG-20261201-WA0003.jpg (file attached)
import AdmZip from 'adm-zip';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { addMessage, closeAllOpen } from './pipeline.js';
import { config } from './config.js';
import { savePhoto } from './images.js';

const IOS = /^‎?\[(\d{1,2})\/(\d{1,2})\/(\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?\]\s([^:]+?):\s([\s\S]*)$/i;
const ANDROID = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4}),?\s+(\d{1,2}):(\d{2})\s*([ap]\.?m\.?)?\s+-\s([^:]+?):\s([\s\S]*)$/i;

function toTs(d, mo, y, h, mi, s, ampm) {
  y = +y < 100 ? 2000 + +y : +y; h = +h;
  if (ampm) { const pm = /p/i.test(ampm); if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  // Exports use the phone's local time; Kuching is UTC+8
  return Math.floor(Date.UTC(y, +mo - 1, +d, h - 8, +mi, +(s || 0)) / 1000);
}

export function parseChat(txt) {
  const out = [];
  for (const raw of txt.replace(/\r/g, '').split('\n')) {
    const line = raw.replace(/^‎/, '');
    let m = line.match(IOS), e;
    if (m) e = { ts: toTs(m[1], m[2], m[3], m[4], m[5], m[6], m[7]), sender: m[8].replace(/^~\s?/, '').trim(), body: m[9] };
    else if ((m = line.match(ANDROID))) e = { ts: toTs(m[1], m[2], m[3], m[4], m[5], 0, m[6]), sender: m[7].replace(/^~\s?/, '').trim(), body: m[8] };
    if (e) out.push(e);
    else if (out.length) out[out.length - 1].body += '\n' + line; // multi-line message
  }
  return out.map(e => {
    const att = e.body.match(/<attached:\s*([^>]+)>/i) || e.body.match(/^‎?(\S+\.(?:jpe?g|png|webp|heic))\s*\(file attached\)/i);
    return { ...e, file: att ? att[1].trim() : null, body: e.body.replace(/‎?<attached:[^>]+>/i, '').replace(/^‎?\S+\.(jpe?g|png|webp|heic)\s*\(file attached\)/i, '').trim() };
  });
}

export async function importExport(buffer, { chatName = 'Imported chat', chatId } = {}) {
  let txt, files = new Map();
  if (buffer[0] === 0x50 && buffer[1] === 0x4b) {
    const zip = new AdmZip(buffer);
    for (const ent of zip.getEntries()) {
      const base = path.basename(ent.entryName);
      if (/\.txt$/i.test(base) && !txt) txt = ent.getData().toString('utf8');
      else files.set(base, ent);
    }
  } else txt = buffer.toString('utf8');
  if (!txt) throw new Error('No chat text found in the file');
  const entries = parseChat(txt);
  const chat = chatId || `import:${crypto.createHash('sha1').update(chatName).digest('hex').slice(0, 10)}`;
  let added = 0, photos = 0;
  const cutoff = Math.floor(Date.now() / 1000) - config.historyDays * 86400; // only the last ~6 months
  let skippedOld = 0;
  for (const e of entries) {
    if (e.ts < cutoff) { skippedOld++; continue; }
    if (/^(messages and calls are end-to-end|.*created group|.*added |.*joined using|.*left$|.*changed the)/i.test(e.body) && !e.file) continue;
    if (/<media omitted>|image omitted|video omitted|sticker omitted/i.test(e.body) && !e.file) continue;
    let media_path = null, kind = 'text';
    if (e.file && /\.(jpe?g|png|webp|heic)$/i.test(e.file)) {
      kind = 'image';
      const ent = files.get(e.file);
      if (ent) { try { media_path = (await savePhoto(ent.getData())).path; photos++; } catch {} }
    } else if (e.file) kind = 'other';
    const id = 'imp_' + crypto.createHash('sha1').update(`${chat}|${e.ts}|${e.sender}|${e.body}|${e.file || ''}`).digest('hex').slice(0, 20);
    if (addMessage({ id, chat, chat_name: chatName, sender: `name:${e.sender}`, sender_name: e.sender, ts: e.ts, kind, text: e.body, media_path, source: 'import' })) added++;
  }
  closeAllOpen();
  return { messages: entries.length, added, photos, skippedOld };
}

// CLI: node src/import-export.js <file.zip> "Kch RENTAL Listings"
if (process.argv[1] && process.argv[1].endsWith('import-export.js')) {
  const [file, name] = process.argv.slice(2);
  importExport(fs.readFileSync(file), { chatName: name || path.basename(file) })
    .then(r => { console.log(r); console.log('Now start the app; the AI queue will process them.'); })
    .catch(e => { console.error(e.message); process.exit(1); });
}
