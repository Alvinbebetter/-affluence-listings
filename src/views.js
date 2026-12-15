import { getSetting } from './db.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const nl2br = (s) => esc(s).replace(/\n/g, '<br>');
export const CAT = { rent: 'For Rent', sale: 'For Sale', land: 'Land', commercial: 'Commercial' };
export const CAT_ZH = { rent: '出租', sale: '出售', land: '土地', commercial: '商业' };
export const STATUS_ZH = { available: '在架', rented: '已租', sold: '已卖', withdrawn: '下架' };

const CSS = `
:root{--bg:#f6f5f2;--card:#fff;--ink:#1c1c1a;--mute:#6b6a65;--line:#e6e4de;--acc:#0f6b4f;--acc2:#e9f3ef;--warn:#b4561c;--bad:#b3261e}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC",sans-serif;background:var(--bg);color:var(--ink)}
a{color:inherit}img{max-width:100%;display:block}
.wrap{max-width:980px;margin:0 auto;padding:0 14px}
header.top{position:sticky;top:0;z-index:5;background:rgba(246,245,242,.92);backdrop-filter:blur(10px);border-bottom:1px solid var(--line)}
header.top .wrap{display:flex;align-items:center;gap:10px;height:56px}
header.top .brand{font-weight:700;text-decoration:none;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tabs{display:flex;gap:8px;overflow-x:auto;padding:12px 0;scrollbar-width:none}.tabs::-webkit-scrollbar{display:none}
.tab{padding:8px 14px;border-radius:999px;border:1px solid var(--line);background:#fff;text-decoration:none;white-space:nowrap;font-size:15px}
.tab.on{background:var(--ink);color:#fff;border-color:var(--ink)}
.search{display:flex;gap:8px;margin-bottom:12px}
.search input,.search select{flex:1;min-width:0}
input,select,textarea,button{font:inherit}
input,select,textarea{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:#fff;color:var(--ink)}
textarea{min-height:110px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:14px;padding-bottom:30px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;text-decoration:none;display:flex;flex-direction:column}
.card .ph{aspect-ratio:4/3;background:#e9e7e1 center/cover no-repeat}
.card .bd{padding:12px 14px 14px}
.price{font-weight:700;font-size:19px}
.mute{color:var(--mute)}.small{font-size:13px}
.facts{display:flex;flex-wrap:wrap;gap:6px 12px;margin-top:6px;color:var(--mute);font-size:14px}
.pill{display:inline-block;padding:2px 9px;border-radius:999px;background:var(--acc2);color:var(--acc);font-size:12px;font-weight:600}
.pill.w{background:#fbeee5;color:var(--warn)}.pill.b{background:#fbe9e8;color:var(--bad)}.pill.g{background:#eee;color:#555}
.gallery{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;gap:6px;margin:0 -14px;padding:0 14px}
.gallery img{scroll-snap-align:center;height:62vw;max-height:440px;width:auto;border-radius:10px;flex:0 0 auto}
h1{font-size:23px;line-height:1.25;margin:14px 0 6px}h2{font-size:18px;margin:22px 0 8px}
table.kv{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:12px;overflow:hidden}
table.kv td{padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top}table.kv td:first-child{color:var(--mute);width:38%}
.sticky{position:sticky;bottom:0;padding:12px 0 calc(12px + env(safe-area-inset-bottom));background:linear-gradient(transparent,var(--bg) 30%)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:12px 16px;border-radius:12px;border:1px solid var(--line);background:#fff;text-decoration:none;font-weight:600;cursor:pointer;color:var(--ink)}
.btn.pri{background:var(--acc);border-color:var(--acc);color:#fff}.btn.wa{background:#1fa855;border-color:#1fa855;color:#fff}
.btn.dan{color:var(--bad)}.btn.full{width:100%}.btn.sm{padding:7px 11px;font-size:14px;border-radius:9px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.box{background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px;margin:12px 0}
.box h3{margin:0 0 8px;font-size:16px}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}.stat{background:#fff;border:1px solid var(--line);border-radius:12px;padding:10px;text-align:center}
.stat b{display:block;font-size:22px}
.list a.it{display:flex;gap:10px;padding:10px 0;border-bottom:1px solid var(--line);text-decoration:none}
.list .th{width:64px;height:64px;border-radius:10px;background:#e9e7e1 center/cover;flex:0 0 auto}
label{display:block;font-size:14px;color:var(--mute);margin:10px 0 4px}
.flash{background:var(--acc2);color:var(--acc);padding:10px 12px;border-radius:10px;margin:12px 0}
.flash.err{background:#fbe9e8;color:var(--bad)}
.code{font:600 28px ui-monospace,Menlo,monospace;letter-spacing:2px;text-align:center;padding:14px;background:var(--acc2);border-radius:12px}
pre.src{white-space:pre-wrap;background:#faf9f6;border:1px dashed var(--line);padding:10px;border-radius:10px;font-size:13px}
nav.adm{display:flex;gap:6px;overflow-x:auto;padding:8px 0}nav.adm a{padding:7px 11px;border-radius:9px;text-decoration:none;background:#fff;border:1px solid var(--line);white-space:nowrap;font-size:14px}
.thumbs{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}.thumbs img{aspect-ratio:1;object-fit:cover;border-radius:8px;width:100%}
footer{padding:24px 0 40px;color:var(--mute);font-size:13px}
@media(max-width:420px){.stats{grid-template-columns:repeat(2,1fr)}}
`;

export function layout({ title, body, admin = false, head = '' }) {
  const site = getSetting('site_title');
  return `<!doctype html><html lang="${admin ? 'zh' : 'en'}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title ? `${title} · ${site}` : site)}</title>
<meta name="theme-color" content="#f6f5f2">
<link rel="manifest" href="${admin ? '/admin/manifest.webmanifest' : '/manifest.webmanifest'}">
<link rel="apple-touch-icon" href="/icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
${head}<style>${CSS}</style></head><body>
<header class="top"><div class="wrap"><a class="brand" href="${admin ? '/admin' : '/'}">${esc(admin ? '房源管理' : site)}</a>
${admin ? '<a class="btn sm" href="/" target="_blank">看网站</a>' : (getSetting('agent_mobile') ? `<a class="btn sm wa" href="/go/contact">WhatsApp</a>` : '')}</div></header>
<main class="wrap">${body}</main>
${admin ? '' : `<footer class="wrap">${esc(footerText())}</footer>`}
</body></html>`;
}

export function footerText() {
  const ren = [getSetting('agent_name'), getSetting('ren_no')].filter(Boolean).join(' · ');
  const firm = [getSetting('firm_name'), getSetting('firm_reg_no')].filter(Boolean).join(' · ');
  return [ren, firm, getSetting('firm_tel') && `Office: ${getSetting('firm_tel')}`].filter(Boolean).join(' | ');
}

export function adminNav() {
  return `<nav class="adm"><a href="/admin">首页</a><a href="/admin/listings">房源</a><a href="/admin/alerts">客户消息</a><a href="/admin/posts">发帖记录</a><a href="/admin/mp">Marketplace 发帖包</a><a href="/admin/hints">已租已卖待确认</a><a href="/admin/leads">客户跟进</a><a href="/admin/settings">设置</a></nav>`;
}

export function factsLine(l) {
  return [l.bedrooms && `${esc(l.bedrooms)} bed`, l.bathrooms && `${esc(l.bathrooms)} bath`, l.size_text && esc(l.size_text), l.land_size_text && esc(l.land_size_text), l.furnishing && esc(l.furnishing)]
    .filter(Boolean).map(x => `<span>${x}</span>`).join('');
}

export function priceLabel(l) {
  if (l.price_text) return esc(l.price_text);
  if (l.price) return `RM${Number(l.price).toLocaleString('en-MY')}${l.category === 'rent' ? '/month' : ''}`;
  return 'Price on request';
}
