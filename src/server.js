import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { db, getSetting, setSetting, getJSON, now, DEFAULTS } from './db.js';
import { layout, esc, nl2br, CAT, CAT_ZH, STATUS_ZH, adminNav, factsLine, priceLabel } from './views.js';
import { statusCandidates, PUBLIC_WHERE, publicListing, listingPhotos, postText, profileComplete } from './listings.js';
import { wa, requestPairing, logoutWhatsApp, refreshGroups } from './wa.js';
import { queueStats, drainQueue } from './pipeline.js';
import { importExport } from './import-export.js';
import { oauthUrl, handleCallback, choosePage, fbConnected } from './fb.js';
import { marketplacePicks, postNextToFacebook, postedToday, lookScore, fbTodayPicks, setFbApproved, swapFbPick } from './scheduler.js';
import { aiConfigured, aiUsage } from './ai.js';
import { vapidPublicKey, saveSubscription, push } from './notify.js';
import { postToPage } from './fb.js';

export const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: false, limit: '2mb' }));
app.use('/media', express.static(config.mediaDir, { maxAge: '30d', immutable: true, fallthrough: false }));

const photoUrl = (rel) => `/media/${rel}`;
const firstThumb = (id) => db.prepare('SELECT thumb, path FROM photos WHERE listing_id=? ORDER BY sort, id LIMIT 1').get(id);
const waNumber = () => (getSetting('agent_mobile') || '').replace(/\D/g, '').replace(/^0/, '60');

// ---------------- public site ----------------
app.get('/', (req, res) => {
  const c = ['rent', 'sale', 'land', 'commercial'].includes(req.query.c) ? req.query.c : '';
  const q = String(req.query.q || '').trim().slice(0, 60);
  const max = parseInt(req.query.max, 10) || 0;
  const beds = parseInt(req.query.beds, 10) || 0;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const where = [PUBLIC_WHERE]; const args = [];
  if (c) { where.push('category=?'); args.push(c); }
  if (q) { where.push("(title LIKE ? OR location LIKE ? OR property_type LIKE ? OR code = ?)"); args.push(`%${q}%`, `%${q}%`, `%${q}%`, q.toUpperCase()); }
  if (max) { where.push('price <= ?'); args.push(max); }
  if (beds) { where.push('CAST(bedrooms AS INTEGER) >= ?'); args.push(beds); }
  const per = 24;
  const rows = db.prepare(`SELECT * FROM listings WHERE ${where.join(' AND ')} ORDER BY last_seen_at DESC LIMIT ? OFFSET ?`).all(...args, per + 1, (page - 1) * per);
  const more = rows.length > per; rows.length = Math.min(rows.length, per);
  const qs = (o) => '?' + new URLSearchParams(Object.entries({ c, q, max: max || '', beds: beds || '', ...o }).filter(([, v]) => v !== '' && v != null)).toString();
  const tabs = [['', 'All'], ['rent', 'For Rent'], ['sale', 'For Sale'], ['land', 'Land'], ['commercial', 'Commercial']]
    .map(([k, v]) => `<a class="tab ${c === k ? 'on' : ''}" href="${qs({ c: k, page: '' })}">${v}</a>`).join('');
  const maxOpts = (c === 'rent' ? [800, 1200, 1500, 2000, 3000, 5000] : [300000, 500000, 800000, 1200000, 2000000])
    .map(v => `<option value="${v}" ${max === v ? 'selected' : ''}>Max RM${v.toLocaleString('en-MY')}</option>`).join('');
  const cards = rows.map(l => {
    const t = firstThumb(l.id);
    return `<a class="card" href="/l/${esc(l.code)}"><div class="ph" style="background-image:url('${t ? photoUrl(t.thumb) : ''}')"></div>
      <div class="bd"><div class="price">${priceLabel(l)}</div><div>${esc(l.title)}</div>
      <div class="mute small">${esc(l.location || '')}</div><div class="facts">${factsLine(l)}</div></div></a>`;
  }).join('');
  res.send(layout({ title: '', body: `
    <div class="tabs">${tabs}</div>
    <form class="search" method="get"><input type="hidden" name="c" value="${esc(c)}">
      <input name="q" value="${esc(q)}" placeholder="Area, project or ref no.">
      <select name="max" onchange="this.form.submit()"><option value="">Any price</option>${maxOpts}</select>
      <select name="beds" onchange="this.form.submit()"><option value="">Beds</option>${[1, 2, 3, 4, 5].map(b => `<option value="${b}" ${beds === b ? 'selected' : ''}>${b}+</option>`).join('')}</select>
    </form>
    ${rows.length ? `<div class="grid">${cards}</div>` : '<p class="mute">No listings match. Try another search.</p>'}
    <div class="row" style="justify-content:center;padding-bottom:20px">${page > 1 ? `<a class="btn" href="${qs({ page: page - 1 })}">‹ Prev</a>` : ''}${more ? `<a class="btn" href="${qs({ page: page + 1 })}">More ›</a>` : ''}</div>` }));
});

app.get('/l/:code', (req, res) => {
  const l = db.prepare(`SELECT * FROM listings WHERE code=? AND ${PUBLIC_WHERE}`).get(String(req.params.code).toUpperCase());
  if (!l) return res.status(404).send(layout({ title: 'Not available', body: '<h1>This listing is no longer available</h1><p><a class="btn pri" href="/">See current listings</a></p>' }));
  db.prepare('UPDATE listings SET views=views+1 WHERE id=?').run(l.id);
  const p = publicListing(l);
  const photos = listingPhotos(l.id);
  const rows = [['Ref', p.code], ['Type', p.property_type], ['Location', p.location], ['Price', priceLabel(l)], ['Bedrooms', p.bedrooms], ['Bathrooms', p.bathrooms],
    ['Car park', p.carpark], ['Built-up', p.size_text], ['Land', p.land_size_text], ['Furnishing', p.furnishing], ['Tenure', p.tenure]]
    .filter(([, v]) => v).map(([k, v]) => `<tr><td>${k}</td><td>${k === 'Price' ? v : esc(v)}</td></tr>`).join('');
  const og = photos[0] ? `${config.publicUrl}${photoUrl(photos[0].path)}` : '';
  res.send(layout({
    title: p.title,
    head: `<meta property="og:title" content="${esc(`${priceLabel(l)} · ${p.title}`)}"><meta property="og:description" content="${esc([p.location, CAT[p.category]].filter(Boolean).join(' · '))}">${og ? `<meta property="og:image" content="${esc(og)}">` : ''}`,
    body: `${photos.length ? `<div class="gallery" style="margin-top:12px">${photos.map(ph => `<img loading="lazy" src="${photoUrl(ph.path)}" alt="">`).join('')}</div>` : ''}
    <div class="row" style="margin-top:12px"><span class="pill">${CAT[p.category] || ''}</span><span class="mute small">Ref ${esc(p.code)}${photos.length > 1 ? ` · ${photos.length} photos, swipe →` : ''}</span></div>
    <h1>${esc(p.title)}</h1><div class="price">${priceLabel(l)}</div><div class="mute">${esc(p.location || '')}</div>
    ${p.highlights.length ? `<h2>Highlights</h2><ul>${p.highlights.map(h => `<li>${esc(h)}</li>`).join('')}</ul>` : ''}
    ${p.description ? `<h2>About</h2><p>${nl2br(p.description)}</p>` : ''}
    <h2>Details</h2><table class="kv">${rows}</table>
    <div class="sticky row"><a class="btn wa" style="flex:1" href="/go/${esc(p.code)}">WhatsApp me about ${esc(p.code)}</a>
    <button class="btn" onclick="navigator.share?navigator.share({url:location.href,title:document.title}):navigator.clipboard.writeText(location.href)">Share</button></div>` }));
});

// Logs the click so the admin can see interest, then opens WhatsApp to the agent
app.get('/go/:code', (req, res) => {
  const n = waNumber();
  if (!n) return res.redirect('/');
  if (req.params.code === 'contact') return res.redirect(`https://wa.me/${n}?text=${encodeURIComponent('Hi, I saw your property listings.')}`);
  const l = db.prepare('SELECT * FROM listings WHERE code=?').get(String(req.params.code).toUpperCase());
  if (!l) return res.redirect(`https://wa.me/${n}`);
  db.prepare('UPDATE listings SET clicks=clicks+1 WHERE id=?').run(l.id);
  db.prepare('INSERT INTO events (listing_id, kind, ts, info) VALUES (?,?,?,?)').run(l.id, 'wa_click', now(), (req.get('referer') || '').slice(0, 200));
  const text = `Hi, I'm interested in ${l.code}: ${l.title} (${priceLabel(l).replace(/&amp;/g, '&')}). ${config.publicUrl}/l/${l.code}`;
  res.redirect(`https://wa.me/${n}?text=${encodeURIComponent(text)}`);
});

const manifest = (admin) => ({
  name: admin ? '房源管理' : getSetting('site_title'), short_name: admin ? '房源管理' : 'Listings',
  start_url: admin ? '/admin' : '/', display: 'standalone', background_color: '#f6f5f2', theme_color: '#0f6b4f',
  icons: [{ src: '/icon.png', sizes: '512x512', type: 'image/png' }],
});
app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').send(manifest(false)));
app.get('/admin/manifest.webmanifest', (req, res) => res.type('application/manifest+json').send(manifest(true)));
app.get('/icon.png', (req, res) => res.sendFile(path.join(config.root, 'public', 'icon.png')));
app.get('/sw.js', (req, res) => res.type('application/javascript').set('Cache-Control', 'no-cache').send(`
self.addEventListener('push', e => { const d = e.data ? e.data.json() : {}; e.waitUntil(self.registration.showNotification(d.title || '新消息', { body: d.body || '', data: { url: d.url || '/admin/alerts' }, icon: '/icon.png', badge: '/icon.png' })); });
self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil(clients.openWindow(e.notification.data.url)); });
`));
app.get('/robots.txt', (req, res) => res.type('text').send('User-agent: *\nDisallow: /admin\n'));
app.get('/healthz', (req, res) => res.json({ ok: true, wa: wa.state }));

// ---------------- admin auth ----------------
const sign = (v) => crypto.createHmac('sha256', config.sessionSecret).update(v).digest('hex');
function authed(req) {
  const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('s='));
  if (!c) return false;
  const [ts, mac] = decodeURIComponent(c.slice(2)).split('.');
  if (!ts || !mac || mac.length !== 64) return false;
  const ok = crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(sign(ts)));
  return ok && now() - Number(ts) < 90 * 86400;
}
app.get('/admin/login', (req, res) => res.send(layout({ admin: true, title: '登录', body: `
  <form method="post" class="box" style="margin-top:30px"><label>管理密码</label><input type="password" name="p" autocomplete="current-password" autofocus>
  <button class="btn pri full" style="margin-top:12px">登录</button></form>` })));
const loginTries = new Map();
app.post('/admin/login', (req, res) => {
  const ip = req.ip; const t = loginTries.get(ip) || { n: 0, at: 0 };
  if (t.n >= 8 && Date.now() - t.at < 15 * 60_000) return res.status(429).send('Too many tries, wait 15 minutes');
  const p = String(req.body.p || '');
  const good = config.adminPassword && p.length === config.adminPassword.length && crypto.timingSafeEqual(Buffer.from(p), Buffer.from(config.adminPassword));
  if (!good) { loginTries.set(ip, { n: t.n + 1, at: Date.now() }); return res.redirect('/admin/login'); }
  loginTries.delete(ip);
  const ts = String(now());
  res.setHeader('Set-Cookie', `s=${encodeURIComponent(`${ts}.${sign(ts)}`)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${90 * 86400}${config.publicUrl.startsWith('https') ? '; Secure' : ''}`);
  res.redirect('/admin');
});
app.use('/admin', (req, res, next) => (authed(req) ? next() : res.redirect('/admin/login')));
app.use('/admin', (req, res, next) => {
  // same-origin check for state-changing requests
  if (req.method === 'POST') {
    const o = req.get('origin');
    if (o && !config.publicUrl.startsWith(o) && !o.includes(req.get('host'))) return res.status(403).send('bad origin');
  }
  next();
});
const flash = (res, msg, err) => res.redirect(`${res.locals.back || '/admin'}${(res.locals.back || '').includes('?') ? '&' : '?'}${err ? 'e' : 'm'}=${encodeURIComponent(msg)}`);
const flashHtml = (req) => (req.query.m ? `<div class="flash">${esc(req.query.m)}</div>` : '') + (req.query.e ? `<div class="flash err">${esc(req.query.e)}</div>` : '');
const A = (title, req, body) => layout({ admin: true, title, body: adminNav() + flashHtml(req) + body });

// ---------------- admin: dashboard ----------------
app.get('/admin', (req, res) => {
  const c = (sql, ...a) => db.prepare(sql).get(...a).n;
  const live = c(`SELECT COUNT(*) n FROM listings WHERE ${PUBLIC_WHERE}`);
  const pending = c("SELECT COUNT(*) n FROM listings WHERE review='pending' AND status='available'");
  const nosocial = c("SELECT COUNT(*) n FROM listings WHERE social_ok=0 AND status='available'");
  const closed = c("SELECT COUNT(*) n FROM listings WHERE status IN ('rented','sold','withdrawn')");
  const hints = c('SELECT COUNT(*) n FROM status_hints WHERE resolved=0');
  const stale = c(`SELECT COUNT(*) n FROM listings WHERE status='available' AND review='approved' AND last_seen_at < ?`, now() - config.staleDays * 86400);
  const leadsDue = c("SELECT COUNT(*) n FROM leads WHERE stage NOT IN ('won','lost') AND next_at <= date('now','+8 hours')");
  const q = queueStats();
  const checklist = [
    [profileComplete(), '填写你的 REN 资料（广告规定必须显示）', '/admin/settings#profile'],
    [aiConfigured(), '填入 AI 钥匙（Gemini 免费）', '/admin/settings#ai'],
    [wa.state === 'open', '连接 WhatsApp（输入配对码）', '#wa'],
    [getJSON('watched_groups', []).length > 0, '选要读取的群', '/admin/settings#groups'],
    [fbConnected(), '连接 Facebook 专页', '/admin/settings#fb'],
  ].filter(([ok]) => !ok);
  const waBox = wa.state === 'open'
    ? `<p>✅ 已连接${wa.me ? `（${esc(wa.me)}）` : ''}。最近收到消息：${wa.lastMessageAt ? new Date(wa.lastMessageAt * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Kuching' }) : '还没有'}</p>`
    : wa.state === 'waiting_pair' && wa.pairingCode
      ? `<p>在 WhatsApp 打开 设置 › 已连接的设备 › 连接设备 › 改用电话号码连接，输入：</p><div class="code">${esc(wa.pairingCode)}</div><p class="mute small">连接好后刷新这页。</p>`
      : `<p class="mute">状态：${esc(wa.state)}${wa.lastError ? `（${esc(wa.lastError)}）` : ''}</p>
         <form method="post" action="/admin/wa/pair" class="row"><input name="phone" placeholder="你的 WhatsApp 号码，如 60123456789" inputmode="tel" style="flex:1"><button class="btn pri">拿配对码</button></form>`;
  const picks = marketplacePicks();
  const newAlerts = c('SELECT COUNT(*) n FROM alerts WHERE handled=0');
  const u = aiUsage();
  res.send(A('首页', req, `
    ${newAlerts ? `<a class="box" style="display:block;text-decoration:none;border-color:var(--acc)" href="/admin/alerts"><b>${newAlerts} 个客户消息还没回</b> ›</a>` : ''}
    <div class="box" id="pushbox"><h3>手机提醒</h3><p class="small mute">先把这页“加到主画面”，从主画面打开，再按下面的按钮。</p>
      <button class="btn sm pri" onclick="enablePush(this)">开启手机提醒</button> <form method="post" action="/admin/push/test" style="display:inline"><button class="btn sm">发一条测试</button></form></div>
    <script>
    async function enablePush(b){
      try{
        if(!('serviceWorker' in navigator)||!('PushManager' in window)){b.textContent='请先加到主画面，从主画面打开';return;}
        const reg=await navigator.serviceWorker.register('/sw.js');
        const perm=await Notification.requestPermission(); if(perm!=='granted'){b.textContent='没有允许通知';return;}
        const key='${vapidPublicKey()}';const pad='='.repeat((4-key.length%4)%4);const raw=atob((key+pad).replace(/-/g,'+').replace(/_/g,'/'));
        const sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:Uint8Array.from([...raw].map(c=>c.charCodeAt(0)))});
        await fetch('/admin/push/subscribe',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(sub)});
        b.textContent='✓ 已开启';
      }catch(e){b.textContent='失败：'+e.message;}
    }
    </script>
    ${checklist.length ? `<div class="box"><h3>还差 ${checklist.length} 步就能自动运行</h3>${checklist.map(([, t, h]) => `<div><a href="${h}">○ ${t}</a></div>`).join('')}</div>` : ''}
    <div class="stats"><a class="stat" href="/admin/listings?f=live"><b>${live}</b>在架</a><a class="stat" href="/admin/listings?f=pending"><b>${pending}</b>待确认</a>
      <a class="stat" href="/admin/listings?f=nosocial"><b>${nosocial}</b>不可公开</a><a class="stat" href="/admin/listings?f=closed"><b>${closed}</b>已租/卖</a></div>
    ${hints || stale || leadsDue ? `<div class="box"><h3>需要你看</h3>
      ${hints ? `<div><a href="/admin/hints">${hints} 条“已租/已卖”待确认是哪个房源</a></div>` : ''}
      ${stale ? `<div><a href="/admin/listings?f=stale">${stale} 个房源超过 ${config.staleDays} 天没更新，已暂停发布</a></div>` : ''}
      ${leadsDue ? `<div><a href="/admin/leads">${leadsDue} 个客户今天要跟进</a></div>` : ''}</div>` : ''}
    ${getSetting('fb_review') === '1' && getSetting('fb_autopost') === '1' ? `<div class="box"><h3>今天 FB 帖子</h3><p>${(() => { const t = fbTodayPicks({ create: false }); return t.picks.length ? `${t.picks.length} 条已选，${t.approved.length} 条已同意。` : '早上会选好。'; })()} <a class="btn sm pri" href="/admin/today">去确认</a></p></div>` : ''}
    <div class="box"><h3>今天 Marketplace 发帖包</h3><p>${picks.length} 条已选好。<a class="btn sm pri" href="/admin/mp">开始发</a></p></div>
    <div class="box"><h3>Facebook 专页自动发</h3>
      <p>${fbConnected() ? `专页：${esc(getSetting('fb_page_name'))}` : '还没连接专页'} · 自动发：<b>${getSetting('fb_autopost') === '1' ? '开' : '关'}</b> · 今天 ${postedToday('fb')}/${esc(getSetting('fb_per_day') || '5')} 条 · 时间：${esc(getSetting('fb_times'))}</p>
      ${getSetting('fb_last_error') ? `<p class="small" style="color:var(--bad)">上次失败：${esc(getSetting('fb_last_error'))}</p>` : ''}
      <div class="row"><form method="post" action="/admin/fb/toggle"><button class="btn sm">${getSetting('fb_autopost') === '1' ? '关掉自动发' : '打开自动发'}</button></form>
      ${fbConnected() ? `<form method="post" action="/admin/fb/post-next"><button class="btn sm">现在发下一条</button></form>` : ''}</div></div>
    <div class="box" id="wa"><h3>WhatsApp</h3>${waBox}
      <p class="mute small">AI 整理队列：等待 ${q.ready || 0} · 收集中 ${q.open || 0} · 完成 ${q.done || 0} · 出错 ${q.error || 0}</p>
      <p class="mute small">今天免费 AI 用量：Flash-Lite ${u.lite}/${u.budget.lite} 次 · Gemma ${u.gemma}/${u.budget.gemma} 次（每次处理最多 15 个帖子）</p>
      <div class="row"><a class="btn sm" href="/admin/import">导入旧聊天记录</a>${wa.state === 'open' ? `<form method="post" action="/admin/wa/logout" onsubmit="return confirm('断开 WhatsApp 连接？')"><button class="btn sm dan">断开</button></form>` : ''}</div></div>
  `));
});

app.post('/admin/wa/pair', async (req, res) => {
  const phone = String(req.body.phone || '').replace(/\D/g, '');
  if (phone.length < 10) return flash(res, '号码要包含国家码，例如 60123456789', true);
  try { await requestPairing(phone); } catch (e) { return flash(res, e.message, true); }
  for (let i = 0; i < 20 && !wa.pairingCode && wa.state !== 'error'; i++) await new Promise(r => setTimeout(r, 500));
  res.redirect('/admin#wa');
});
app.post('/admin/wa/logout', async (req, res) => { await logoutWhatsApp(); flash(res, '已断开'); });

// ---------------- admin: listings ----------------
const FILTERS = {
  live: [`${PUBLIC_WHERE}`, '在架（客户看得到）'],
  pending: ["review='pending' AND status='available'", '待确认'],
  nosocial: ["social_ok=0 AND status='available'", '不可公开'],
  closed: ["status IN ('rented','sold','withdrawn')", '已租/已卖/下架'],
  stale: [`status='available' AND review='approved' AND last_seen_at < (strftime('%s','now') - ${config.staleDays}*86400)`, '太久没更新'],
  hidden: ["review='hidden'", '已隐藏'],
  all: ['1=1', '全部'],
};
app.get('/admin/listings', (req, res) => {
  const f = FILTERS[req.query.f] ? req.query.f : 'all';
  const q = String(req.query.q || '').trim();
  const args = []; let where = FILTERS[f][0];
  if (q) { where += ' AND (title LIKE ? OR location LIKE ? OR code=? OR source_agent LIKE ?)'; args.push(`%${q}%`, `%${q}%`, q.toUpperCase(), `%${q}%`); }
  const rows = db.prepare(`SELECT * FROM listings WHERE ${where} ORDER BY created_at DESC LIMIT 200`).all(...args);
  const tabs = Object.entries(FILTERS).map(([k, [, n]]) => `<a class="tab ${k === f ? 'on' : ''}" href="?f=${k}">${n}</a>`).join('');
  res.send(A('房源', req, `<div class="tabs">${tabs}</div>
    <form class="search"><input type="hidden" name="f" value="${f}"><input name="q" value="${esc(q)}" placeholder="搜标题、地点、编号、agent"></form>
    <div class="list">${rows.map(l => {
      const t = firstThumb(l.id);
      return `<a class="it" href="/admin/l/${esc(l.code)}"><div class="th" style="background-image:url('${t ? photoUrl(t.thumb) : ''}')"></div><div>
        <div><b>${esc(l.code)}</b> ${esc(l.title)}</div><div class="small mute">${priceLabel(l)} · ${esc(l.location || '')} · ${esc(l.source_agent || '')}</div>
        <div class="row small">${pills(l)}<span class="mute">FB ${l.fb_count} · MP ${l.mp_count} · 看 ${l.views} · 点 ${l.clicks}</span></div></div></a>`;
    }).join('') || '<p class="mute">没有房源。</p>'}</div>`));
});
function pills(l) {
  const out = [`<span class="pill g">${CAT_ZH[l.category] || l.category}</span>`];
  if (l.status !== 'available') out.push(`<span class="pill b">${STATUS_ZH[l.status]}</span>`);
  if (l.review === 'pending') out.push('<span class="pill w">待确认</span>');
  if (l.review === 'hidden') out.push('<span class="pill g">隐藏</span>');
  if (!l.social_ok) out.push('<span class="pill b">不可公开</span>');
  return out.join('');
}

app.get('/admin/l/:code', (req, res) => {
  const l = db.prepare('SELECT * FROM listings WHERE code=?').get(req.params.code);
  if (!l) return res.redirect('/admin/listings');
  const photos = listingPhotos(l.id);
  const ev = db.prepare('SELECT * FROM events WHERE listing_id=? ORDER BY ts DESC LIMIT 10').all(l.id);
  const posts = db.prepare('SELECT * FROM posts WHERE listing_id=? ORDER BY ts DESC LIMIT 10').all(l.id);
  const f = (k, label, type = 'text') => `<label>${label}</label><input name="${k}" value="${esc(l[k] ?? '')}" type="${type}">`;
  const hl = (() => { try { return JSON.parse(l.highlights || '[]').join('\n'); } catch { return ''; } })();
  res.send(A(l.code, req, `
    <h1>${esc(l.code)} ${esc(l.title)}</h1><div class="row">${pills(l)}</div>
    ${!l.social_ok ? `<div class="flash err">不会公开发布：${esc(l.social_reason || '群里注明不能公开')}</div>` : ''}
    <div class="row" style="margin:12px 0">
      ${l.review !== 'approved' ? `<form method="post" action="/admin/l/${l.code}/act"><input type="hidden" name="a" value="approve"><button class="btn sm pri">确认上架</button></form>` : ''}
      ${['rented', 'sold', 'available'].filter(s => s !== l.status).map(s => `<form method="post" action="/admin/l/${l.code}/act"><input type="hidden" name="a" value="status_${s}"><button class="btn sm">标为${STATUS_ZH[s]}</button></form>`).join('')}
      <form method="post" action="/admin/l/${l.code}/act"><input type="hidden" name="a" value="seen"><button class="btn sm">还有效（重新计时）</button></form>
      <form method="post" action="/admin/l/${l.code}/act"><input type="hidden" name="a" value="${l.social_ok ? 'nosocial' : 'social'}"><button class="btn sm">${l.social_ok ? '设为不可公开' : '允许公开'}</button></form>
      ${l.review !== 'hidden' ? `<form method="post" action="/admin/l/${l.code}/act"><input type="hidden" name="a" value="hide"><button class="btn sm dan">隐藏（不是房源）</button></form>` : ''}
      ${fbConnected() && l.social_ok ? `<form method="post" action="/admin/l/${l.code}/act" onsubmit="return confirm('现在发到 Facebook 专页？')"><input type="hidden" name="a" value="fb"><button class="btn sm">发到 FB 专页</button></form>` : ''}
    </div>
    ${photos.length ? `<div class="thumbs">${photos.map(p => `<div><img src="${photoUrl(p.thumb)}"><form method="post" action="/admin/l/${l.code}/act"><input type="hidden" name="a" value="delphoto"><input type="hidden" name="pid" value="${p.id}"><button class="btn sm full dan" style="margin-top:4px">删</button></form></div>`).join('')}</div>` : '<p class="mute">没有照片</p>'}
    <div class="box"><h3>内部资料（不会公开）</h3><p class="small">来源：${esc(l.source_agent || '')} · ${esc(l.source_chat_name || '')} · ${new Date(l.created_at * 1000).toLocaleDateString('zh-CN')}</p>
      ${l.internal_notes ? `<p><b>佣金/内部：</b>${nl2br(l.internal_notes)}</p>` : ''}<details><summary>群里原文</summary><pre class="src">${esc(l.source_text || '')}</pre></details></div>
    <form method="post" action="/admin/l/${l.code}/save" class="box"><h3>公开内容（可改）</h3>
      <label>类别</label><select name="category">${Object.entries(CAT_ZH).map(([k, v]) => `<option value="${k}" ${l.category === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      ${f('title', '标题')}${f('location', '地点')}${f('price', '价钱（数字）', 'number')}${f('price_text', '价钱显示，如 RM1,800/month')}
      ${f('property_type', '房型')}${f('bedrooms', '房')}${f('bathrooms', '厕所')}${f('carpark', '车位')}${f('size_text', '面积')}${f('land_size_text', '土地面积')}${f('furnishing', '家具')}${f('tenure', '地契')}
      <label>卖点（一行一个）</label><textarea name="highlights">${esc(hl)}</textarea>
      <label>介绍</label><textarea name="description">${esc(l.description || '')}</textarea>
      <button class="btn pri full" style="margin-top:12px">保存</button></form>
    ${(() => { const q = lookScore(l); const need = parseInt(getSetting('min_photos'), 10) || 3; const why = [q.goodPhotos < need ? `清楚的照片只有 ${q.goodPhotos} 张（要 ${need}）` : '', !l.price ? '没价钱' : '', !l.location ? '没地点' : ''].filter(Boolean);
      return `<p class="small ${why.length ? '' : 'mute'}">自动发：${why.length ? '不会选它，因为' + why.join('、') : `可以选，好看分 ${q.score}`}</p>`; })()}
    <div class="box"><h3>帖子预览</h3><pre class="src">${esc(postText(l))}</pre></div>
    <div class="box"><h3>记录</h3>${posts.map(p => `<div class="small">${new Date(p.ts * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Kuching' })} · ${p.channel} · ${p.ok ? '成功' : '失败 ' + esc(p.error)}</div>`).join('')}
      ${ev.map(e => `<div class="small mute">${new Date(e.ts * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Kuching' })} · ${esc(e.kind)} ${esc(e.info || '')}</div>`).join('') || '<p class="mute small">没有</p>'}</div>`));
});

app.post('/admin/l/:code/save', (req, res) => {
  const l = db.prepare('SELECT * FROM listings WHERE code=?').get(req.params.code);
  if (!l) return res.redirect('/admin/listings');
  res.locals.back = `/admin/l/${l.code}`;
  const b = req.body; const s = (k) => String(b[k] ?? '').trim() || null;
  const hl = String(b.highlights || '').split('\n').map(x => x.trim()).filter(Boolean).slice(0, 8);
  db.prepare(`UPDATE listings SET category=?, title=?, location=?, price=?, price_text=?, property_type=?, bedrooms=?, bathrooms=?, carpark=?,
    size_text=?, land_size_text=?, furnishing=?, tenure=?, highlights=?, description=?, updated_at=? WHERE id=?`).run(
    CAT_ZH[b.category] ? b.category : l.category, s('title'), s('location'), parseInt(b.price, 10) || null, s('price_text'), s('property_type'), s('bedrooms'), s('bathrooms'), s('carpark'),
    s('size_text'), s('land_size_text'), s('furnishing'), s('tenure'), JSON.stringify(hl), s('description'), now(), l.id);
  flash(res, '已保存');
});

app.post('/admin/l/:code/act', async (req, res) => {
  const l = db.prepare('SELECT * FROM listings WHERE code=?').get(req.params.code);
  if (!l) return res.redirect('/admin/listings');
  res.locals.back = `/admin/l/${l.code}`;
  const a = String(req.body.a); const t = now();
  const ev = (info) => db.prepare('INSERT INTO events (listing_id, kind, ts, info) VALUES (?,?,?,?)').run(l.id, 'manual', t, info);
  if (a === 'approve') db.prepare("UPDATE listings SET review='approved' WHERE id=?").run(l.id);
  else if (a === 'hide') db.prepare("UPDATE listings SET review='hidden' WHERE id=?").run(l.id);
  else if (a.startsWith('status_')) { const st = a.slice(7); if (STATUS_ZH[st]) { db.prepare('UPDATE listings SET status=?, updated_at=? WHERE id=?').run(st, t, l.id); ev(`标为${STATUS_ZH[st]}`); } }
  else if (a === 'seen') db.prepare("UPDATE listings SET last_seen_at=?, status='available' WHERE id=?").run(t, l.id);
  else if (a === 'nosocial') db.prepare('UPDATE listings SET social_ok=0, social_reason=? WHERE id=?').run('你手动设为不可公开', l.id);
  else if (a === 'social') db.prepare("UPDATE listings SET social_ok=1, social_reason='' WHERE id=?").run(l.id);
  else if (a === 'delphoto') db.prepare('DELETE FROM photos WHERE id=? AND listing_id=?').run(parseInt(req.body.pid, 10), l.id);
  else if (a === 'fb') { try { await postToPage(l); return flash(res, '已发到 Facebook 专页'); } catch (e) { return flash(res, `发送失败：${e.message}`, true); } }
  flash(res, '好了');
});

// ---------------- admin: marketplace kit ----------------
app.get('/admin/mp', (req, res) => {
  const picks = marketplacePicks();
  const done = new Set(db.prepare("SELECT listing_id FROM posts WHERE channel='marketplace' AND ts > ?").all(now() - 18 * 3600).map(r => r.listing_id));
  res.send(A('Marketplace', req, `
    <p class="mute small">每条：① 存照片 ② 复制文字 ③ 打开 Marketplace 新建房源，选照片、贴文字 ④ 回来按“已发”。</p>
    ${picks.map(l => {
      const ph = listingPhotos(l.id).slice(0, 10);
      const txt = postText(l, { forMarketplace: true });
      return `<div class="box" ${done.has(l.id) ? 'style="opacity:.55"' : ''}><h3>${esc(l.code)} · ${esc(l.title)}</h3>
        <div class="mute small">${priceLabel(l)} · ${esc(l.location || '')} · 已在 Marketplace 发过 ${l.mp_count} 次</div>
        <div class="thumbs" style="margin:8px 0">${ph.slice(0, 4).map(p => `<img src="${photoUrl(p.thumb)}">`).join('')}</div>
        <textarea readonly id="t${l.id}" style="min-height:90px;font-size:13px">${esc(txt)}</textarea>
        <div class="row" style="margin-top:8px">
          <button class="btn sm pri" onclick="savePhotos(${JSON.stringify(ph.map(p => photoUrl(p.path))).replace(/"/g, '&quot;')}, this)">① 存照片（${ph.length}）</button>
          <button class="btn sm" onclick="copyT('t${l.id}', this)">② 复制文字</button>
          <a class="btn sm" href="https://www.facebook.com/marketplace/create/${l.category === 'rent' ? 'rental' : 'item'}" target="_blank">③ 打开 Marketplace</a>
          <form method="post" action="/admin/mp/${l.id}/done"><button class="btn sm">${done.has(l.id) ? '✓ 已发' : '④ 已发'}</button></form>
        </div></div>`;
    }).join('') || '<p class="mute">没有可发的房源。</p>'}
    <script>
    async function savePhotos(urls, btn){
      btn.textContent='准备中…';
      try{
        const files=await Promise.all(urls.map(async(u,i)=>{const b=await (await fetch(u)).blob();return new File([b],'photo'+(i+1)+'.jpg',{type:'image/jpeg'})}));
        if(navigator.canShare&&navigator.canShare({files})){await navigator.share({files});btn.textContent='✓ 照片已存';}
        else{urls.forEach(u=>window.open(u,'_blank'));btn.textContent='已打开照片，长按保存';}
      }catch(e){btn.textContent='① 再试一次';}
    }
    async function copyT(id,btn){const el=document.getElementById(id);try{await navigator.clipboard.writeText(el.value)}catch(e){el.select();document.execCommand('copy')}btn.textContent='✓ 已复制';}
    </script>`));
});
app.post('/admin/mp/:id/done', (req, res) => {
  const id = parseInt(req.params.id, 10);
  db.prepare("INSERT INTO posts (listing_id, channel, ts, ok) VALUES (?, 'marketplace', ?, 1)").run(id, now());
  db.prepare('UPDATE listings SET last_mp_at=?, mp_count=mp_count+1 WHERE id=?').run(now(), id);
  res.redirect('/admin/mp');
});

// ---------------- admin: status hints ----------------
app.get('/admin/hints', (req, res) => {
  const hints = db.prepare('SELECT * FROM status_hints WHERE resolved=0 ORDER BY ts DESC LIMIT 50').all();
  res.send(A('待确认：已租/已卖', req, `<p class="mute small">群里有人说“已租/已卖”，系统和 AI 都不够把握是哪一条，所以没有自动下架。选一个就会下架。</p>
    ${hints.map(h => {
      let cands = statusCandidates(h.sender, h.sender_name, h.ts).slice(0, 6);
      if (h.suggested_id) { const sug = db.prepare('SELECT * FROM listings WHERE id=?').get(h.suggested_id); if (sug) cands = [sug, ...cands.filter(c => c.id !== sug.id)]; }
      return `<div class="box"><b>${esc(h.sender_name || '')}</b> <span class="small mute">${new Date(h.ts * 1000).toLocaleDateString('zh-CN', { timeZone: 'Asia/Kuching' })}</span>：${esc(h.text)} <span class="pill b">${STATUS_ZH[h.new_status] || esc(h.new_status)}</span>
        ${h.suggested_id ? `<div class="small mute">AI 猜是第一条${h.match_reason ? `：${esc(h.match_reason)}` : ''}</div>` : ''}
        ${cands.map(l => `<form method="post" action="/admin/hints/${h.id}"><input type="hidden" name="lid" value="${l.id}"><button class="btn sm full" style="margin-top:6px;justify-content:flex-start">${esc(l.code)} ${esc(l.title)} · ${priceLabel(l)}</button></form>`).join('')}
        <form method="post" action="/admin/hints/${h.id}"><input type="hidden" name="lid" value="0"><button class="btn sm dan" style="margin-top:6px">都不是，忽略</button></form></div>`;
    }).join('') || '<p class="mute">没有要处理的。</p>'}`));
});
app.post('/admin/hints/:id', (req, res) => {
  const h = db.prepare('SELECT * FROM status_hints WHERE id=?').get(req.params.id);
  const lid = parseInt(req.body.lid, 10);
  if (h && lid) {
    const st = ['rented', 'sold', 'withdrawn'].includes(h.new_status) ? h.new_status : 'withdrawn';
    db.prepare('UPDATE listings SET status=?, updated_at=? WHERE id=?').run(st, now(), lid);
    db.prepare('INSERT INTO events (listing_id, kind, ts, info) VALUES (?,?,?,?)').run(lid, 'status', now(), `${st}（你确认）`);
  }
  db.prepare('UPDATE status_hints SET resolved=1, listing_id=? WHERE id=?').run(lid || null, req.params.id);
  res.redirect('/admin/hints');
});

// ---------------- admin: leads ----------------
app.get('/admin/leads', (req, res) => {
  const rows = db.prepare("SELECT * FROM leads ORDER BY CASE WHEN stage IN ('won','lost') THEN 1 ELSE 0 END, next_at IS NULL, next_at, id DESC LIMIT 200").all();
  const clicks = db.prepare(`SELECT l.code, l.title, COUNT(*) n, MAX(e.ts) last FROM events e JOIN listings l ON l.id=e.listing_id
    WHERE e.kind='wa_click' AND e.ts > ? GROUP BY l.id ORDER BY last DESC LIMIT 15`).all(now() - 14 * 86400);
  const stages = { new: '新', contacted: '已联系', viewing: '约看房', negotiating: '谈价', won: '成交', lost: '没成' };
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kuching' });
  res.send(A('客户跟进', req, `
    <form method="post" action="/admin/leads" class="box"><h3>加客户</h3>
      <div class="row"><input name="name" placeholder="名字" style="flex:1"><input name="phone" placeholder="电话" inputmode="tel" style="flex:1"></div>
      <div class="row" style="margin-top:8px"><input name="listing_code" placeholder="房源编号（可空）" style="flex:1"><input name="next_at" type="date" value="${today}" style="flex:1"></div>
      <textarea name="note" placeholder="需求、预算、备注" style="min-height:60px;margin-top:8px"></textarea><button class="btn pri full" style="margin-top:8px">加</button></form>
    ${rows.map(r => `<form method="post" action="/admin/leads/${r.id}" class="box">
      <div class="row"><b style="flex:1">${esc(r.name || '无名')}</b>${r.phone ? `<a class="btn sm wa" href="https://wa.me/${esc(r.phone.replace(/\D/g, '').replace(/^0/, '60'))}">WhatsApp</a>` : ''}</div>
      <div class="small mute">${esc(r.listing_code || '')} ${r.next_at && r.next_at <= today && !['won', 'lost'].includes(r.stage) ? '<span class="pill w">今天跟进</span>' : ''}</div>
      <textarea name="note" style="min-height:50px;margin-top:6px">${esc(r.note || '')}</textarea>
      <div class="row" style="margin-top:6px"><select name="stage" style="flex:1">${Object.entries(stages).map(([k, v]) => `<option value="${k}" ${r.stage === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <input type="date" name="next_at" value="${esc(r.next_at || '')}" style="flex:1"><button class="btn sm">存</button></div></form>`).join('')}
    <div class="box"><h3>最近 14 天网站上点 WhatsApp 的房源</h3>${clicks.map(c => `<div class="small"><a href="/admin/l/${esc(c.code)}">${esc(c.code)}</a> ${esc(c.title)} · ${c.n} 次</div>`).join('') || '<p class="mute small">还没有</p>'}</div>`));
});
app.post('/admin/leads', (req, res) => {
  const b = req.body;
  db.prepare('INSERT INTO leads (name, phone, listing_code, note, next_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(b.name || '', b.phone || '', String(b.listing_code || '').toUpperCase(), b.note || '', b.next_at || null, now(), now());
  res.redirect('/admin/leads');
});
app.post('/admin/leads/:id', (req, res) => {
  const b = req.body;
  db.prepare('UPDATE leads SET note=?, stage=?, next_at=?, updated_at=? WHERE id=?').run(b.note || '', b.stage || 'new', b.next_at || null, now(), req.params.id);
  res.redirect('/admin/leads');
});

// ---------------- admin: today's FB picks (review mode) ----------------
app.get('/admin/today', (req, res) => {
  const { picks, approved } = fbTodayPicks();
  res.send(A('今天 FB 帖子', req, `<p class="mute small">同意的会在 ${esc(getSetting('fb_times'))} 按顺序发。不喜欢哪条就换掉。</p>
    ${picks.length ? `<form method="post" action="/admin/today/approve-all"><button class="btn pri full">全部同意</button></form>` : '<p class="mute">今天没有合格的房源可以发。</p>'}
    ${picks.map(l => { const ph = listingPhotos(l.id)[0]; const ok = approved.includes(l.id);
      return `<div class="box">${ph ? `<img src="/media/${esc(ph.thumb)}" style="width:100%;border-radius:8px" loading="lazy">` : ''}
        <div class="row"><b style="flex:1">${esc(l.code)} ${esc(l.title)}</b>${ok ? '<span class="pill g">已同意</span>' : ''}</div>
        <pre class="src">${esc(postText(l))}</pre>
        <div class="row">${ok ? '' : `<form method="post" action="/admin/today/${l.id}/ok"><button class="btn sm">同意</button></form>`}
        <form method="post" action="/admin/today/${l.id}/swap"><button class="btn sm">换一条</button></form>
        <a class="btn sm" href="/admin/l/${esc(l.code)}">改内容</a></div></div>`; }).join('')}`));
});
app.post('/admin/today/approve-all', (req, res) => { setFbApproved(fbTodayPicks().picks.map(p => p.id)); res.redirect('/admin/today'); });
app.post('/admin/today/:id/ok', (req, res) => { const a = fbTodayPicks().approved; setFbApproved([...new Set([...a, Number(req.params.id)])]); res.redirect('/admin/today'); });
app.post('/admin/today/:id/swap', (req, res) => { swapFbPick(req.params.id); res.redirect('/admin/today'); });

// ---------------- admin: push + alerts + post history ----------------
app.post('/admin/push/subscribe', express.json({ limit: '20kb' }), (req, res) => {
  if (!req.body?.endpoint) return res.status(400).send('bad');
  saveSubscription(req.body); res.send('ok');
});
app.post('/admin/push/test', async (req, res) => { await push('测试提醒', '手机提醒已经可以用了'); flash(res, '已发送测试提醒'); });

app.get('/admin/alerts', (req, res) => {
  const rows = db.prepare('SELECT * FROM alerts ORDER BY handled, ts DESC LIMIT 100').all();
  const t = (ts) => new Date(ts * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Kuching' });
  res.send(A('客户消息', req, `<p class="mute small">客户在 WhatsApp 或专页 Messenger 问房子时会在这里出现并推送到手机。系统不会替你回复。</p>
    ${rows.map(a => `<div class="box" ${a.handled ? 'style="opacity:.5"' : ''}>
      <div class="row"><b style="flex:1">${esc(a.name || '客户')}</b><span class="pill g">${a.source === 'messenger' ? 'Messenger' : 'WhatsApp'}</span></div>
      <div class="small mute">${t(a.ts)}${a.listing_code ? ` · 可能是 <a href="/admin/l/${esc(a.listing_code)}">${esc(a.listing_code)}</a>` : ''}</div>
      <p>${esc(a.text)}</p>
      <div class="row">${a.link ? `<a class="btn sm ${a.source === 'messenger' ? '' : 'wa'}" href="${esc(a.link)}">去回复</a>` : ''}
        <form method="post" action="/admin/alerts/${a.id}/lead"><button class="btn sm">加入跟进</button></form>
        ${a.handled ? '' : `<form method="post" action="/admin/alerts/${a.id}/done"><button class="btn sm">已回</button></form>`}</div></div>`).join('') || '<p class="mute">还没有。</p>'}`));
});
app.post('/admin/alerts/:id/done', (req, res) => { db.prepare('UPDATE alerts SET handled=1 WHERE id=?').run(req.params.id); res.redirect('/admin/alerts'); });
app.post('/admin/alerts/:id/lead', (req, res) => {
  const a = db.prepare('SELECT * FROM alerts WHERE id=?').get(req.params.id);
  if (a) {
    const phone = a.link && a.link.startsWith('https://wa.me/') ? a.link.slice(14) : '';
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kuching' });
    db.prepare('INSERT INTO leads (name, phone, listing_code, note, next_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(a.name || '', phone, a.listing_code || '', `${a.source}: ${a.text}`, today, now(), now());
    db.prepare('UPDATE alerts SET handled=1 WHERE id=?').run(a.id);
  }
  res.redirect('/admin/leads');
});

app.get('/admin/posts', (req, res) => {
  const ch = ['fb_page', 'marketplace'].includes(req.query.ch) ? req.query.ch : '';
  const rows = db.prepare(`SELECT p.*, l.code, l.title FROM posts p LEFT JOIN listings l ON l.id=p.listing_id ${ch ? 'WHERE p.channel=?' : ''} ORDER BY p.ts DESC LIMIT 300`).all(...(ch ? [ch] : []));
  const fmt = (ts) => new Date(ts * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Kuching', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const todayN = db.prepare("SELECT channel, COUNT(*) n FROM posts WHERE ok=1 AND ts > ? GROUP BY channel").all(now() - 86400);
  res.send(A('发帖记录', req, `
    <div class="tabs"><a class="tab ${!ch ? 'on' : ''}" href="/admin/posts">全部</a><a class="tab ${ch === 'fb_page' ? 'on' : ''}" href="?ch=fb_page">FB 专页</a><a class="tab ${ch === 'marketplace' ? 'on' : ''}" href="?ch=marketplace">Marketplace</a></div>
    <p class="small mute">过去 24 小时：${todayN.map(r => `${r.channel === 'fb_page' ? 'FB 专页' : 'Marketplace'} ${r.n} 条`).join(' · ') || '还没发'}</p>
    <div class="list">${rows.map(p => `<div style="padding:10px 0;border-bottom:1px solid var(--line)">
      <div class="row"><b>${fmt(p.ts)}</b><span class="pill g">${p.channel === 'fb_page' ? 'FB 专页' : 'Marketplace'}</span>${p.ok ? '' : '<span class="pill b">失败</span>'}</div>
      <div><a href="/admin/l/${esc(p.code || '')}">${esc(p.code || '')} ${esc(p.title || '')}</a></div>
      ${p.ext_id ? `<a class="small" href="https://www.facebook.com/${esc(p.ext_id)}">看 FB 帖子 ›</a>` : ''}${p.error ? `<div class="small" style="color:var(--bad)">${esc(p.error)}</div>` : ''}</div>`).join('') || '<p class="mute">还没有发帖记录。</p>'}</div>`));
});

// ---------------- admin: import ----------------
app.get('/admin/import', (req, res) => {
  res.send(A('导入', req, `<div class="box"><h3>导入旧聊天记录</h3>
    <p class="small">在 WhatsApp 打开群 › 群名称 › 导出聊天 › 附带媒体 › 存到“文件”。然后在这里选那个 .zip。每个群导一次就好。</p>
    <label>这是哪个群</label><select id="cn">${['Kch RENTAL Listings', 'Kch LAND Listings', 'Kch SUBSALE Listings'].map(n => `<option>${n}</option>`).join('')}</select>
    <label>文件</label><input type="file" id="f" accept=".zip,.txt">
    <button class="btn pri full" style="margin-top:12px" onclick="up(this)">导入</button><p id="r" class="small"></p></div>
    <script>async function up(b){const f=document.getElementById('f').files[0];if(!f)return;b.disabled=true;b.textContent='上传中…（大文件要几分钟）';
    const r=await fetch('/admin/import?name='+encodeURIComponent(document.getElementById('cn').value),{method:'POST',body:f,headers:{'content-type':'application/octet-stream'}});
    document.getElementById('r').textContent=await r.text();b.disabled=false;b.textContent='导入';}</script>`));
});
app.post('/admin/import', express.raw({ type: '*/*', limit: '1gb' }), async (req, res) => {
  try {
    const r = await importExport(req.body, { chatName: String(req.query.name || 'Imported') });
    drainQueue().catch(() => {});
    res.send(`完成：读到 ${r.messages} 条，新加 ${r.added} 条，照片 ${r.photos} 张。AI 正在后台整理，几分钟后去“房源”看。`);
  } catch (e) { res.status(400).send(`失败：${e.message}`); }
});

// ---------------- admin: settings ----------------
const SETTING_KEYS = ['agent_name', 'agent_mobile', 'ren_no', 'firm_name', 'firm_reg_no', 'firm_tel', 'site_title', 'ai_provider', 'ai_model', 'auto_approve', 'fb_times', 'fb_review', 'fb_review_time', 'mp_per_day', 'fb_per_day', 'repost_gap_days', 'min_photos', 'fb_app_id', 'fb_graph_version', 'alert_mode', 'ntfy_topic'];
const SECRET_KEYS = ['ai_key', 'ai_key_backup', 'fb_app_secret'];
app.get('/admin/settings', async (req, res) => {
  if (wa.state === 'open' && !wa.groups.length) await refreshGroups().catch(() => {});
  const v = (k) => esc(getSetting(k));
  const inp = (k, label, ph = '') => `<label>${label}</label><input name="${k}" value="${v(k)}" placeholder="${esc(ph)}">`;
  const sec = (k, label) => `<label>${label}</label><input name="${k}" type="password" placeholder="${getSetting(k) ? '已保存（留空不改）' : ''}">`;
  const watchedSet = new Set(getJSON('watched_groups', []));
  const tmpPages = getJSON('fb_pages_tmp', []);
  res.send(A('设置', req, `
    <form method="post" action="/admin/settings">
    <div class="box" id="profile"><h3>你的资料（每条广告底部都会显示，规定必须有）</h3>
      ${inp('agent_name', '名字（和 REN 牌一样）')}${inp('agent_mobile', '手机号码', '0123456789')}${inp('ren_no', 'REN 号码', 'REN 12345')}
      ${inp('firm_name', '公司名')}${inp('firm_reg_no', '公司注册号', 'E (1) 1234')}${inp('firm_tel', '公司电话')}${inp('site_title', '网站名称')}</div>
    <div class="box" id="ai"><h3>AI 整理</h3>
      <label>用哪个</label><select name="ai_provider"><option value="gemini" ${getSetting('ai_provider') === 'gemini' ? 'selected' : ''}>Google Gemini（有免费额度）</option><option value="anthropic" ${getSetting('ai_provider') === 'anthropic' ? 'selected' : ''}>Claude（付费，更准）</option></select>
      ${sec('ai_key', 'API 钥匙')}${sec('ai_key_backup', '备用钥匙（可空，主钥匙失效时才用）')}${inp('ai_model', '模型（建议留空，自动选 Flash-Lite + Gemma）', '')}
      <label>AI 认得清楚的房源直接上架</label><select name="auto_approve"><option value="1" ${getSetting('auto_approve') === '1' ? 'selected' : ''}>是</option><option value="0" ${getSetting('auto_approve') !== '1' ? 'selected' : ''}>否，全部先给我确认</option></select></div>
    <div class="box" id="alerts"><h3>客户消息提醒（只提醒，不会自动回复）</h3>
      <label>提醒哪些</label><select name="alert_mode"><option value="property" ${getSetting('alert_mode') !== 'all' && getSetting('alert_mode') !== 'off' ? 'selected' : ''}>只提醒跟房子有关的</option><option value="all" ${getSetting('alert_mode') === 'all' ? 'selected' : ''}>所有私人消息</option><option value="off" ${getSetting('alert_mode') === 'off' ? 'selected' : ''}>关掉</option></select>
      ${inp('ntfy_topic', '（可选）ntfy 频道名，装 ntfy App 也能收到', '')}</div>
    <div class="box"><h3>发帖</h3>${inp('fb_per_day', 'FB 专页每天最多几条')}
      <label>发之前要我确认？</label><select name="fb_review"><option value="0" ${getSetting('fb_review') !== '1' ? 'selected' : ''}>不用，自动发</option><option value="1" ${getSetting('fb_review') === '1' ? 'selected' : ''}>要，每天早上让我按一下</option></select>
      ${inp('fb_review_time', '几点通知我确认', '07:30')}${inp('fb_times', 'FB 专页发的时间（逗号分开，到上限就停）')}${inp('mp_per_day', 'Marketplace 每天挑几条')}
      ${inp('repost_gap_days', '同一个房源隔几天才能再发')}${inp('min_photos', '至少几张清楚的照片才发')}
      <p class="small mute">只挑还没租/卖、照片够、价钱地点齐全的；没发过的先发，再按好看程度，再轮到最久没发的。网站照样显示全部。</p></div>
    <div class="box" id="fb"><h3>Facebook 专页</h3>
      <p class="small">${fbConnected() ? `已连接：${esc(getSetting('fb_page_name'))}` : '未连接'}</p>
      ${inp('fb_app_id', 'Meta App ID')}${sec('fb_app_secret', 'Meta App Secret')}${inp('fb_graph_version', 'Graph API 版本')}
      <p class="small mute">Meta App 的“有效 OAuth 跳转网址”要填：${esc(config.publicUrl)}/admin/fb/callback</p></div>
    <div class="box" id="groups"><h3>读取哪些群</h3>
      ${wa.groups.length ? wa.groups.map(g => `<label style="display:flex;gap:8px;align-items:center;color:var(--ink)"><input type="checkbox" name="g" value="${esc(g.id)}" style="width:auto" ${watchedSet.has(g.id) ? 'checked' : ''}> ${esc(g.subject)} <span class="mute small">${g.size}人</span></label>`).join('')
        : '<p class="mute small">连接 WhatsApp 后这里会列出你的群。</p>'}
      <input type="hidden" name="groups_present" value="${wa.groups.length ? 1 : 0}"></div>
    <button class="btn pri full">保存设置</button></form>
    <div class="box"><h3>连接专页</h3>
      ${tmpPages.length ? tmpPages.map(p => `<form method="post" action="/admin/fb/page"><input type="hidden" name="id" value="${esc(p.id)}"><button class="btn sm full" style="margin-top:6px">${esc(p.name)}${p.canPost ? '' : '（没有发帖权限）'}</button></form>`).join('')
        : `<a class="btn ${getSetting('fb_app_id') ? 'pri' : ''}" href="/admin/fb/connect">${fbConnected() ? '重新连接' : '连接 Facebook 专页'}</a>`}</div>`));
});
app.post('/admin/settings', (req, res) => {
  res.locals.back = '/admin/settings';
  for (const k of SETTING_KEYS) if (k in req.body) setSetting(k, String(req.body[k]).trim());
  for (const k of SECRET_KEYS) if (String(req.body[k] || '').trim()) setSetting(k, String(req.body[k]).trim());
  if (req.body.groups_present === '1') {
    const g = req.body.g; setSetting('watched_groups', JSON.stringify(Array.isArray(g) ? g : g ? [g] : []));
  }
  flash(res, '已保存');
});
app.post('/admin/fb/toggle', (req, res) => {
  if (getSetting('fb_autopost') !== '1' && !fbConnected()) return flash(res, '先连接 Facebook 专页', true);
  if (getSetting('fb_autopost') !== '1' && !profileComplete()) return flash(res, '先填好 REN 资料，帖子底部要显示', true);
  setSetting('fb_autopost', getSetting('fb_autopost') === '1' ? '0' : '1');
  flash(res, getSetting('fb_autopost') === '1' ? '自动发已打开' : '自动发已关掉');
});
app.post('/admin/fb/post-next', async (req, res) => {
  try { const r = await postNextToFacebook(); flash(res, r ? `已发 ${r.code}` : '没有可发的房源'); } catch (e) { flash(res, e.message, true); }
});
app.get('/admin/fb/connect', (req, res) => {
  res.locals.back = '/admin/settings';
  if (!getSetting('fb_app_id') || !getSetting('fb_app_secret')) return flash(res, '先填 Meta App ID 和 Secret', true);
  const state = crypto.randomBytes(12).toString('hex'); setSetting('fb_oauth_state', state);
  res.redirect(oauthUrl(state));
});
app.get('/admin/fb/callback', async (req, res) => {
  res.locals.back = '/admin/settings';
  if (!req.query.code || req.query.state !== getSetting('fb_oauth_state')) return flash(res, 'Facebook 授权没完成', true);
  try { const pages = await handleCallback(String(req.query.code)); flash(res, pages.length ? '选一个专页' : '这个账号没有管理任何专页', !pages.length); }
  catch (e) { flash(res, e.message, true); }
});
app.post('/admin/fb/page', (req, res) => {
  res.locals.back = '/admin/settings';
  try { choosePage(String(req.body.id)); flash(res, '专页已连接'); } catch (e) { flash(res, e.message, true); }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).send('Something went wrong');
});
