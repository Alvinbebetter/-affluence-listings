import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

// Saves a photo as a web-sized JPEG (max 1600px, ~150-300KB) plus a 480px thumbnail.
// Returns paths relative to the media dir.
export async function savePhoto(buffer, hint = '') {
  const hash = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 16);
  const dir = hash.slice(0, 2);
  fs.mkdirSync(path.join(config.mediaDir, dir), { recursive: true });
  const rel = `${dir}/${hash}.jpg`;
  const relThumb = `${dir}/${hash}_t.jpg`;
  const abs = path.join(config.mediaDir, rel);
  if (!fs.existsSync(abs)) {
    const img = sharp(buffer, { failOn: 'none' }).rotate();
    await img.clone().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80, mozjpeg: true }).toFile(abs);
    await img.clone().resize({ width: 480, height: 480, fit: 'cover' }).jpeg({ quality: 72, mozjpeg: true }).toFile(path.join(config.mediaDir, relThumb));
  }
  return { path: rel, thumb: relThumb, hash, hint };
}

export function mediaAbs(rel) {
  return path.join(config.mediaDir, rel);
}
