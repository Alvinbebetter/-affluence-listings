import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// Minimal .env loader (no dependency)
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true });

export const config = {
  root,
  dataDir,
  mediaDir: path.join(dataDir, 'media'),
  authDir: path.join(dataDir, 'wa-auth'),
  dbFile: path.join(dataDir, 'listings.db'),
  port: Number(process.env.PORT || 3000),
  publicUrl: (process.env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, ''),
  adminPassword: process.env.ADMIN_PASSWORD || '',
  sessionSecret: process.env.SESSION_SECRET || process.env.ADMIN_PASSWORD || 'change-me',
  disableWhatsApp: process.env.DISABLE_WHATSAPP === '1',
  // Messages from the same agent within this many seconds are one listing post
  bundleGapSec: Number(process.env.BUNDLE_GAP_SEC || 150),
  historyDays: Number(process.env.HISTORY_DAYS || 180),
  staleDays: Number(process.env.STALE_DAYS || 180),
};
