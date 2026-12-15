// WhatsApp listener (read-only). Links as a "linked device" like WhatsApp Web,
// only reads the groups chosen in settings, never sends anything.
import makeWASocket, {
  useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, Browsers,
  downloadMediaMessage, normalizeMessageContent, getContentType, isJidGroup,
} from 'baileys';
import pino from 'pino';
import fs from 'node:fs';
import { config } from './config.js';
import { getJSON, setSetting, now } from './db.js';
import { addMessage } from './pipeline.js';
import { savePhoto } from './images.js';
import { maybeAlert } from './notify.js';

const logger = pino({ level: 'warn' });
const log = (...a) => console.log(new Date().toISOString(), '[wa]', ...a);

export const wa = {
  sock: null,
  state: 'idle',          // idle | connecting | waiting_pair | open | logged_out | error
  pairingCode: null,
  pairPhone: null,
  me: null,
  groups: [],             // [{id, subject, size}]
  lastMessageAt: null,
  lastError: null,
};

let groupNames = new Map();
let retryTimer = null;

function watched() { return new Set(getJSON('watched_groups', [])); }

export async function startWhatsApp() {
  if (config.disableWhatsApp) { wa.state = 'disabled'; return; }
  clearTimeout(retryTimer);
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const registered = !!state.creds?.registered;
  if (!registered && !wa.pairPhone) { wa.state = 'idle'; return; } // wait for the user to ask for a pairing code

  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* use bundled */ }
  wa.state = 'connecting';
  const sock = makeWASocket({
    version, auth: state, logger,
    browser: Browsers.macOS('Chrome'),
    markOnlineOnConnect: false,     // don't show "online", don't affect phone notifications
    syncFullHistory: true,          // ask the phone for older messages so old listings come in
    shouldSyncHistoryMessage: () => true,
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined,
  });
  wa.sock = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr && !sock.authState.creds.registered && wa.pairPhone && !wa.pairingCode) {
      try {
        const code = await sock.requestPairingCode(wa.pairPhone.replace(/\D/g, ''));
        wa.pairingCode = code.match(/.{1,4}/g).join('-');
        wa.state = 'waiting_pair';
        log('pairing code ready');
      } catch (e) { wa.lastError = e.message; wa.state = 'error'; }
    }
    if (connection === 'open') {
      wa.state = 'open'; wa.pairingCode = null; wa.pairPhone = null; wa.lastError = null;
      wa.me = sock.user?.name || sock.user?.id;
      log('connected as', wa.me);
      refreshGroups().catch(e => log('groups error', e.message));
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      wa.lastError = lastDisconnect?.error?.message || String(code);
      if (code === DisconnectReason.loggedOut) {
        wa.state = 'logged_out';
        fs.rmSync(config.authDir, { recursive: true, force: true });
        log('logged out from phone; auth removed');
        return;
      }
      wa.state = 'connecting';
      const delay = code === DisconnectReason.restartRequired ? 500 : 5000;
      retryTimer = setTimeout(() => startWhatsApp().catch(e => log('restart failed', e.message)), delay);
    }
  });

  sock.ev.on('groups.update', (ups) => { for (const g of ups) if (g.subject) groupNames.set(g.id, g.subject); });
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const m of messages) await handle(m, type === 'notify' ? 'live' : 'append').catch(e => log('msg error', e.message));
  });
  sock.ev.on('messaging-history.set', async ({ messages }) => {
    const cutoff = now() - config.historyDays * 86400;
    let n = 0;
    for (const m of messages) {
      if (Number(m.messageTimestamp) < cutoff) continue;
      if (await handle(m, 'history').catch(() => false)) n++;
    }
    if (n) log('history messages stored', n);
  });
}

export async function refreshGroups() {
  if (!wa.sock) return [];
  const all = await wa.sock.groupFetchAllParticipating();
  wa.groups = Object.values(all).map(g => ({ id: g.id, subject: g.subject, size: g.participants?.length || 0, isCommunity: !!g.isCommunity }))
    .sort((a, b) => a.subject.localeCompare(b.subject));
  groupNames = new Map(wa.groups.map(g => [g.id, g.subject]));
  // First run: pre-select groups whose name says "listing"
  if (!getJSON('watched_groups', []).length) {
    const pick = wa.groups.filter(g => /listing/i.test(g.subject) && !g.isCommunity).map(g => g.id);
    if (pick.length) setSetting('watched_groups', JSON.stringify(pick));
  }
  return wa.groups;
}

async function handle(m, source) {
  const chat = m.key?.remoteJid;
  if (!chat || m.key.fromMe) return false;
  if (!isJidGroup(chat)) {
    // Private chat: only a live customer message can raise an alert. Nothing is stored except the alert, nothing is sent.
    if (source !== 'live' || /status@broadcast|@newsletter|@broadcast/.test(chat)) return false;
    const c = normalizeMessageContent(m.message);
    const t = c?.conversation || c?.extendedTextMessage?.text || c?.imageMessage?.caption || '';
    const pn = (m.key.remoteJidAlt && m.key.remoteJidAlt.endsWith('@s.whatsapp.net') ? m.key.remoteJidAlt : chat).split('@')[0];
    await maybeAlert({ source: 'whatsapp', chat, name: m.pushName, text: t, link: /^\d{8,15}$/.test(pn) ? `https://wa.me/${pn}` : null });
    return false;
  }
  if (!watched().has(chat)) return false;
  const content = normalizeMessageContent(m.message);
  if (!content) return false;
  const type = getContentType(content);
  if (!type || ['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'pollUpdateMessage'].includes(type)) return false;

  const inner = content[type] || {};
  const text = content.conversation || inner.text || inner.caption || '';
  const ctx = inner.contextInfo || {};
  const ts = Number(m.messageTimestamp) || now();
  let kind = 'other', media_path = null;

  if (type === 'imageMessage') {
    kind = 'image';
    try {
      const buf = await downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: wa.sock?.updateMediaMessage });
      media_path = (await savePhoto(buf)).path;
    } catch (e) {
      log('image download failed', m.key.id, e.message); // old history media may have expired
    }
  } else if (type === 'conversation' || type === 'extendedTextMessage') kind = 'text';
  else if (type === 'videoMessage') kind = 'video';
  else if (type === 'documentMessage' || type === 'documentWithCaptionMessage') kind = 'document';
  if (kind === 'other' && !text) return false;

  wa.lastMessageAt = now();
  return addMessage({
    id: m.key.id, chat, chat_name: groupNames.get(chat) || chat,
    sender: m.key.participantAlt || m.key.participant || m.participant || 'unknown',
    sender_name: m.pushName || null, ts, kind, text, quoted_id: ctx.stanzaId || null, media_path, source,
  });
}

export async function requestPairing(phone) {
  wa.pairPhone = phone; wa.pairingCode = null;
  if (wa.sock) { try { wa.sock.end(undefined); } catch {} wa.sock = null; }
  fs.rmSync(config.authDir, { recursive: true, force: true });
  await startWhatsApp();
}

export async function logoutWhatsApp() {
  try { await wa.sock?.logout(); } catch {}
  wa.sock = null; wa.state = 'logged_out';
  fs.rmSync(config.authDir, { recursive: true, force: true });
}
