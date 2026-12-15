// Turns one bundle of WhatsApp messages (one agent's post) into structured listings.
// Uses an LLM when a key is set, otherwise a rule-based fallback. Every public text
// field is passed through sanitizePublic() afterwards, so commission / co-broke /
// phone numbers can never reach the public site or Facebook even if the AI slips.
import { getSetting, setSetting } from './db.js';

const SYSTEM = `You process messages from a Malaysian real-estate agency's INTERNAL WhatsApp listing-sharing groups (Kuching, Sarawak).
Agents post listings (often photos + one text), but the groups also contain chat, questions, greetings, announcements and status updates like "just rented", "sold", "still available?", "taken".
Messages may be in English, Malay, Chinese or mixed.

Return ONLY JSON:
{
 "kind": "listing" | "status_update" | "request" | "other",
   // listing = an offer of property for rent/sale. request = someone LOOKING for property for a client (not a listing).
 "status_update": null | {"new_status": "rented"|"sold"|"withdrawn"|"available", "refers_to": "every detail given about which property: building/area, price, size, rooms, type"},
 "listings": [ {
   "category": "rent"|"sale"|"land"|"commercial",
   "property_type": "e.g. Terrace house, Condominium, Apartment, Shophouse, Semi-D, Detached, Agricultural land, Room",
   "title": "short catchy public title, max 70 chars, e.g. 'Fully Furnished 3R2B Condo at Vivacity'",
   "location": "area / road / project name as written",
   "price": number in RM (monthly rent for rent, total price for sale) or null,
   "price_text": "e.g. RM1,800/month, RM450k, RM28 psf",
   "price_unit": "month"|"total"|"psf"|"other",
   "size_text": "built-up e.g. 1,250 sqft" or null,
   "land_size_text": "land area e.g. 0.5 acre" or null,
   "bedrooms": "e.g. 3" or null, "bathrooms": "e.g. 2" or null, "carpark": null or "e.g. 2",
   "furnishing": "Fully furnished"|"Partially furnished"|"Unfurnished"|null,
   "tenure": "Freehold"|"Leasehold (xx years left)"|"Native land"|"Mixed zone"|... or null,
   "highlights": ["up to 6 short selling points for customers"],
   "description": "2-5 sentence customer-facing description in natural English. Facts only from the message.",
   "internal_notes": "everything internal: commission %, agent fee, co-broke / co-agency terms, owner's name/phone, viewing arrangement, keys, 'net to owner', remarks meant for agents only",
   "social_media_allowed": true|false,
   "social_reason": "why false, quoting the words (e.g. 'owner requests no social media', 'internal only', 'no ads', 'do not post', 'agent exclusive'); empty if allowed",
   "confidence": 0.0-1.0
 } ]
}

Rules:
- Never put commission, agent fee, co-broke/sharing %, 'net' price to owner, owner or agent names or phone numbers, unit numbers, or any internal remark in title/description/highlights. Put them in internal_notes.
- social_media_allowed=false when the post says or implies it must not be advertised publicly (no social media, no FB, no Mudah, no posting, private listing, internal sharing only, owner wants discreet, etc.), in any language.
- If one message lists several different properties, return several items. If photos are mentioned but text is missing, still return the item with what is known and confidence <= 0.4.
- Do not invent facts. Use null when unknown.
- kind=status_update for messages like "just rented", "sold", "taken", "no longer available", "still available", "price reduced to ..." that refer to an earlier listing. If a status message also contains a new full listing, use kind=listing.
- If kind is not listing, "listings" must be [].`;

function postBlock(bundle, n) {
  const lines = [`### POST ${n}`, `Group: ${bundle.chat_name || ''}`, `Agent: ${bundle.sender_name || ''}`];
  if (bundle.quotedText) lines.push(`Reply to earlier message: """${bundle.quotedText.slice(0, 600)}"""`);
  lines.push(`Photos attached: ${bundle.photoCount || 0}`);
  for (const t of bundle.texts) lines.push(`"""${t.slice(0, 3000)}"""`);
  return lines.join('\n');
}

const BATCH_RULE = `\n\nYou will receive several numbered POSTS. Analyse each one independently with the schema above and return ONLY:
{"results":[{"post":1, ...schema...},{"post":2, ...}]}  — exactly one entry per POST, in order.`;

// ---------- free-tier budget ----------
// Counted per Google project, reset at midnight Pacific. We stop at ~70% of the free daily quota.
const pacificDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const BUDGET = { lite: Number(process.env.AI_LITE_PER_DAY || 350), gemma: Number(process.env.AI_GEMMA_PER_DAY || 10000) };
function used(kind) {
  const v = getSetting(`ai_used_${kind}`); const [d, n] = (v || '').split('|');
  return d === pacificDay() ? Number(n) : 0;
}
function bump(kind) { setSetting(`ai_used_${kind}`, `${pacificDay()}|${used(kind) + 1}`); }
export function aiAllowedNow() {
  if (!getSetting('ai_key') || getSetting('ai_provider') === 'anthropic') return true;
  return used('lite') < BUDGET.lite || used('gemma') < BUDGET.gemma;
}
export function aiUsage() { return { day: pacificDay(), lite: used('lite'), gemma: used('gemma'), budget: BUDGET }; }

// Finds the newest Flash-Lite and Gemma 4 models this key can use (names change over time).
let modelCache = null;
async function discoverModels(key) {
  if (modelCache && Date.now() - modelCache.at < 24 * 3600_000) return modelCache;
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key } });
  if (!r.ok) throw new Error(`gemini models ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const names = ((await r.json()).models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, ''));
  const ver = (n) => parseFloat((n.match(/(\d+(\.\d+)?)/) || [0, 0])[1]);
  const stable = (n) => !/preview|exp|latest|tts|image|audio|live/.test(n);
  const lite = names.filter(n => /^gemini-[\d.]+-flash-lite$/.test(n) || (/flash-lite/.test(n) && stable(n))).sort((a, b) => ver(b) - ver(a))[0];
  const gemma = names.filter(n => /^gemma-4/.test(n) && /it$/.test(n)).sort((a, b) => (parseInt(b.match(/(\d+)b/)?.[1] || 0) - parseInt(a.match(/(\d+)b/)?.[1] || 0)))[0];
  modelCache = { at: Date.now(), lite, gemma, all: names };
  return modelCache;
}

async function geminiCall(key, model, system, user, { gemma = false } = {}) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  // Gemma models take no system instruction / JSON mode: put the rules in the message
  const body = gemma
    ? { contents: [{ role: 'user', parts: [{ text: `${system}\n\n${user}\n\nAnswer with the JSON object only.` }] }], generationConfig: { temperature: 0.2 } }
    : { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } };
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) });
  if (res.status === 429) {
    const t = await res.text();
    throw Object.assign(new Error(`rate_limited ${model}`), { retry: true, daily: /per.?day|PerDay|daily/i.test(t) });
  }
  if (!res.ok) throw Object.assign(new Error(`gemini ${model} ${res.status}: ${(await res.text()).slice(0, 300)}`), { auth: res.status === 401 || res.status === 403 });
  const j = await res.json();
  return j.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
}

async function callGeminiBatch(key, user, system = SYSTEM + BATCH_RULE) {
  const override = getSetting('ai_model');
  const { lite, gemma } = override ? { lite: override, gemma: null } : await discoverModels(key);
  const order = [];
  if (lite && used('lite') < BUDGET.lite) order.push(['lite', lite, false]);
  if (gemma && used('gemma') < BUDGET.gemma) order.push(['gemma', gemma, true]);
  if (!order.length) throw Object.assign(new Error('daily AI budget used up, continuing tomorrow'), { retry: true, daily: true });
  let last;
  for (const [kind, model, isGemma] of order) {
    try {
      bump(kind);
      const text = await geminiCall(key, model, system, user, { gemma: isGemma });
      return { text, model };
    } catch (e) {
      last = e;
      if (!e.retry) throw e;           // real error: stop
      // 429 on Flash-Lite -> fall through to Gemma 4; a daily-quota 429 stops using it until reset
      if (e.daily) setSetting(`ai_used_${kind}`, `${pacificDay()}|${BUDGET[kind]}`);
    }
  }
  throw last;
}

async function callAnthropic(key, model, system, user) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 8000, temperature: 0.2, system, messages: [{ role: 'user', content: user + '\n\nReply with the JSON object only.' }] }),
  });
  if (res.status === 429 || res.status === 529) throw Object.assign(new Error('rate_limited'), { retry: true });
  if (!res.ok) throw new Error(`anthropic ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  return j.content?.map(c => c.text || '').join('') || '';
}

function parseJSON(text) {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e < 0) throw new Error('AI returned no JSON');
  return JSON.parse(text.slice(s, e + 1));
}

export function aiConfigured() {
  return !!getSetting('ai_key');
}

async function aiText(key, system, user) {
  if (getSetting('ai_provider') === 'anthropic') {
    const model = getSetting('ai_model') || 'claude-haiku-5-5';
    return { raw: await callAnthropic(key, model, system, user), parser: `anthropic:${model}` };
  }
  let r;
  try { r = await callGeminiBatch(key, user, system); }
  catch (e) {
    // backup key only when the main key is invalid/revoked (not to stack quota)
    const backup = getSetting('ai_key_backup');
    if (!(backup && (e.auth || /API_KEY_INVALID|API key not valid|PERMISSION_DENIED/i.test(e.message)))) throw e;
    modelCache = null;
    r = await callGeminiBatch(backup, user, system);
  }
  return { raw: r.text, parser: `gemini:${r.model}` };
}

// Which earlier listing does a "rented / sold" message mean?
// items: [{n, text, sender_name, date, candidates:[{code,title,location,price_text,size,beds,posted}]}]
const MATCH_SYSTEM = `You match "rented / sold / taken / no longer available" messages from a Malaysian property agents' WhatsApp group to the listing they refer to.
Each item gives the status message and the agent's earlier listings (candidates). Messages are often short ("Rented", "Sold liao", "Tenant found for the Tabuan one", "RM1.5k unit taken"), in English, Malay or Chinese.
Pick a candidate only if the message clearly points to it: by location/building name, price, size, rooms or type, or because it is the only candidate that fits. If two candidates could fit, or the message has no detail and the agent has more than one candidate, return null.
Return ONLY JSON: {"results":[{"n":1,"code":"R1001" or null,"confidence":0.0-1.0,"reason":"short"}]}`;
export async function aiMatchStatus(items) {
  const key = getSetting('ai_key');
  if (!key || !items.length) return [];
  const user = items.map(it => `### ITEM ${it.n}\nAgent: ${it.sender_name}\nDate: ${it.date}\nMessage: """${it.text.slice(0, 600)}"""\nCandidates:\n` +
    it.candidates.map(c => `- ${c.code} | ${c.title} | ${c.location || ''} | ${c.price_text || ''} | ${c.size || ''} | ${c.beds ? c.beds + ' bed' : ''} | posted ${c.posted}`).join('\n')).join('\n\n');
  const { raw } = await aiText(key, MATCH_SYSTEM, user);
  const parsed = parseJSON(raw);
  return Array.isArray(parsed.results) ? parsed.results : [];
}

// bundles: [{chat_name, sender_name, texts[], photoCount, quotedText}] -> normalized results, same order
export async function extractBatch(bundles) {
  const key = getSetting('ai_key');
  if (!key) return bundles.map(b => normalize({ ...heuristicExtract(b), parser: 'rules' }, b));
  const user = bundles.map((b, i) => postBlock(b, i + 1)).join('\n\n');
  const { raw, parser } = await aiText(key, SYSTEM + BATCH_RULE, user);
  const parsed = parseJSON(raw);
  const arr = Array.isArray(parsed.results) ? parsed.results : Array.isArray(parsed) ? parsed : [parsed];
  return bundles.map((b, i) => {
    const r = arr.find(x => Number(x.post) === i + 1) || arr[i] || { kind: 'other', listings: [] };
    return normalize({ ...r, parser }, b);
  });
}

export async function extract(bundle) {
  return (await extractBatch([bundle]))[0];
}

// ---------- safety net ----------
const INTERNAL_LINE = /(comm?(ission)?\b|\bcomm\s*[:=]|agent\s*fee|co[\s-]?(broke|brok|agency|share)|sharing\s*\d|\bnett?\b.*owner|owner\s*(name|contact|tel|hp)|\bpm\s+me\b|\bdm\s+me\b|whats?app\s+me|call\s+me|contact\s*:|\bhp\s*[:.]|\btel\s*[:.]|\d+(\.\d+)?\s*%|佣金|佣|unit\s*no|key\s*(at|with)|viewing\s*(arrange|contact))/i;
const PHONE = /(\+?6?0?1\d[\s-]?\d{3,4}[\s-]?\d{3,4})|(\+?\d[\d\s-]{8,}\d)/g;
const URL_RE = /https?:\/\/\S+|wa\.me\/\S+/gi;

export function sanitizePublic(text) {
  if (!text) return text;
  return String(text)
    .split(/\n/)
    .filter(l => !INTERNAL_LINE.test(l))
    .map(l => l.replace(PHONE, '').replace(URL_RE, '').replace(/[ \t]{2,}/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Sentences (not lines) that mention internal stuff are dropped from AI prose.
function sanitizeProse(text) {
  if (!text) return '';
  const parts = String(text).split(/(?<=[.!?])\s+/);
  const hasPhone = /(\+?6?0?1\d[\s-]?\d{3,4}[\s-]?\d{3,4})|(\+?\d[\d\s-]{8,}\d)/;
  return sanitizePublic(parts.filter(p => !INTERNAL_LINE.test(p) && !hasPhone.test(p) && !/\b(call|contact|whatsapp|pm|dm)\b.{0,15}\b(owner|agent|me)\b/i.test(p)).join(' '));
}

const NO_SOCIAL = /(no|not|don'?t|do not|cannot|can'?t|pls don'?t|please don'?t|strictly no|jangan|tak boleh|tidak boleh|不要|不可以|不能)[^\n]{0,25}(social|fb|facebook|ig|instagram|tiktok|mudah|iproperty|propertyguru|post|advertis|iklan|publish|marketplace|online|ads?\b|发|广告)|internal\s*(only|sharing)|private\s*listing|for\s*agents?\s*only|agents?\s*only|discreet|confidential/i;

function guessCategory(chatName, text) {
  const t = text.toLowerCase(); const c = (chatName || '').toLowerCase();
  if (/\b(land|tanah|acres?|hectares?)\b/.test(t) && !/\b(\d\s*r\s*\d\s*b|bed(room)?s?)\b/.test(t)) return 'land';
  if (/for rent|rental|to let|\/\s*month|per month|\bsewa\b/.test(t)) return 'rent';
  if (/for sale|subsale|sub-sale|asking|selling|\bnego\b|\bjual\b/.test(t)) return 'sale';
  if (/shop\s*lot|shophouse|office|commercial|warehouse|factory/.test(t)) return 'commercial';
  if (c.includes('rent')) return 'rent';
  if (c.includes('land')) return 'land';
  return 'sale';
}

function parsePrice(text, category) {
  const m = text.match(/(?:rm|myr)\s*([\d,.]+)\s*(k|mil(?:lion)?|m\b)?/i)
    || text.match(/(?:price|rental|rent|asking|selling)\s*[:：]?\s*([\d,.]+)\s*(k|mil(?:lion)?|m\b)?/i);
  if (!m) return { price: null, price_text: null };
  let n = parseFloat(m[1].replace(/,/g, ''));
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'k') n *= 1000;
  if (unit.startsWith('m')) n *= 1_000_000;
  if (!isFinite(n) || n <= 0) return { price: null, price_text: null };
  const price = Math.round(n);
  const price_text = category === 'rent' ? `RM${price.toLocaleString('en-MY')}/month` : `RM${price.toLocaleString('en-MY')}`;
  return { price, price_text };
}

export function heuristicExtract(bundle) {
  const text = bundle.texts.join('\n').trim();
  const lower = text.toLowerCase();
  if (/^(just\s*)?(rented|sold|taken|let out|closed|done deal)\b|\b(already|has been)\s*(rented|sold|taken)\b|no longer available/i.test(text) && text.length < 200) {
    return { kind: 'status_update', status_update: { new_status: /sold/i.test(text) ? 'sold' : 'rented', refers_to: text.slice(0, 120) }, listings: [] };
  }
  const looksListing = /(rm|myr)\s*[\d,.]+|\bsq\s*ft|sqft|\bbed(room)?s?\b|\d\s*r\s*\d\s*b|for (rent|sale)|\bacres?\b|furnished|freehold|leasehold/i.test(text);
  if (!looksListing || text.length < 25) {
    return { kind: bundle.photoCount && !text ? 'listing_unknown' : 'other', listings: [] };
  }
  const category = guessCategory(bundle.chat_name || '', text);
  const { price, price_text } = parsePrice(text, category);
  const beds = lower.match(/(\d)\s*(?:r\b|bed(?:room)?s?|rooms?)/);
  const baths = lower.match(/(\d)\s*(?:b\b|bath(?:room)?s?|toilets?)/);
  const size = text.match(/([\d,]{3,})\s*(sq\.?\s*ft|sqft|sf)\b/i);
  const land = text.match(/([\d.,]+)\s*(acres?|hectares?|ha)\b/i);
  const furnishing = /fully\s*furnish/i.test(text) ? 'Fully furnished' : /partial(ly)?\s*furnish/i.test(text) ? 'Partially furnished' : /unfurnish|bare/i.test(text) ? 'Unfurnished' : null;
  const tenure = /freehold/i.test(text) ? 'Freehold' : /leasehold/i.test(text) ? 'Leasehold' : /native/i.test(text) ? 'Native land' : null;
  const firstLine = sanitizePublic(text).split('\n').find(l => l.trim().length > 5) || '';
  const internal = text.split('\n').filter(l => INTERNAL_LINE.test(l)).join('\n');
  return {
    kind: 'listing',
    listings: [{
      category, property_type: null,
      title: firstLine.replace(/[*_~]/g, '').slice(0, 70),
      location: null, price, price_text, price_unit: category === 'rent' ? 'month' : 'total',
      size_text: size ? `${size[1]} sqft` : null, land_size_text: land ? `${land[1]} ${land[2]}` : null,
      bedrooms: beds ? beds[1] : null, bathrooms: baths ? baths[1] : null, carpark: null,
      furnishing, tenure, highlights: [],
      description: sanitizePublic(text.replace(/[*_~]/g, '')),
      internal_notes: internal,
      social_media_allowed: !NO_SOCIAL.test(text), social_reason: NO_SOCIAL.test(text) ? (text.match(NO_SOCIAL) || [''])[0] : '',
      confidence: 0.35,
    }],
  };
}

function normalize(result, bundle) {
  const out = {
    kind: result.kind || 'other',
    parser: result.parser,
    status_update: result.status_update || null,
    listings: [],
  };
  const rawText = bundle.texts.join('\n');
  const hardNoSocial = NO_SOCIAL.test(rawText);
  for (const l of result.listings || []) {
    const item = {
      category: ['rent', 'sale', 'land', 'commercial'].includes(l.category) ? l.category : guessCategory(bundle.chat_name || '', rawText),
      property_type: l.property_type || null,
      title: sanitizePublic(l.title || '').replace(/\n/g, ' ').slice(0, 90) || null,
      location: sanitizePublic(l.location || '') || null,
      price: Number.isFinite(Number(l.price)) && Number(l.price) > 0 ? Math.round(Number(l.price)) : null,
      price_text: sanitizePublic(l.price_text || '') || null,
      price_unit: l.price_unit || null,
      size_text: l.size_text || null, land_size_text: l.land_size_text || null,
      bedrooms: l.bedrooms != null ? String(l.bedrooms) : null,
      bathrooms: l.bathrooms != null ? String(l.bathrooms) : null,
      carpark: l.carpark != null ? String(l.carpark) : null,
      furnishing: l.furnishing || null, tenure: l.tenure || null,
      highlights: (Array.isArray(l.highlights) ? l.highlights : []).map(h => sanitizeProse(h)).filter(Boolean).slice(0, 6),
      description: sanitizeProse(l.description || ''),
      internal_notes: l.internal_notes || '',
      social_ok: l.social_media_allowed === false || hardNoSocial ? 0 : 1,
      social_reason: l.social_reason || (hardNoSocial ? (rawText.match(NO_SOCIAL) || [''])[0] : ''),
      confidence: typeof l.confidence === 'number' ? l.confidence : 0.5,
    };
    if (!item.title) item.title = [item.property_type, item.location].filter(Boolean).join(' at ') || 'Property listing';
    out.listings.push(item);
  }
  return out;
}
