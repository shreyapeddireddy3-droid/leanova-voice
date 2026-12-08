// Leanova Voice — AI receptionist platform (prototype)
// Run: npm start   (put ELEVENLABS_API_KEY in .env to turn on voice agents)
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { INDUSTRIES, GOALS, FIELD_INFO, LANGUAGES, goalView, goalsFor, goalSteps, defaultFields } from './catalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const XI_KEY = process.env.ELEVENLABS_API_KEY || '';
const XI_VOICE = process.env.ELEVENLABS_VOICE_ID || '';
const XI = 'https://api.elevenlabs.io';
// data folder: on Azure App Service use /home/data (private, persistent, encrypted at rest)
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const DB_FILE = path.join(DATA_DIR, 'db.json');

// ---------- tiny database: Postgres when DATABASE_URL is set (hosting), else a JSON file (local) ----------
let db = { users: [], sessions: {}, workspaces: [], leads: [] };
let pool = null;
if (process.env.DATABASE_URL) {
  const { default: pg } = await import('pg');
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: true } : false });
  await pool.query('CREATE TABLE IF NOT EXISTS app_state (id TEXT PRIMARY KEY, data JSONB NOT NULL)');
  const r = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
  if (r.rows[0]) db = { ...db, ...r.rows[0].data };
} else if (fs.existsSync(DB_FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) };
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (pool) pool.query("INSERT INTO app_state (id, data) VALUES ('main', $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data", [JSON.stringify(db)]).catch(e => console.error('DB save failed:', e.message));
    else { fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db), { mode: 0o600 }); fs.renameSync(DB_FILE + '.tmp', DB_FILE); } // write-then-rename: never a half-written file
  }, 50);
}
const id = () => crypto.randomBytes(9).toString('base64url');


// ---------- auth helpers ----------
function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') };
}
function checkPassword(pw, user) {
  const { hash } = hashPassword(pw, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'));
}
function getCookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const tokenKey = token => crypto.createHash('sha256').update(String(token || '')).digest('hex');
function cookie(req, value, maxAgeSec) {
  const secure = req.secure ? '; Secure' : '';
  return `lv_session=${value}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}
function startSession(req, res, userId) {
  // drop this user's expired sessions, then issue a fresh token (only its hash is stored)
  const now = Date.now();
  for (const [k, s] of Object.entries(db.sessions)) if (now - s.created > SESSION_MS) delete db.sessions[k];
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[tokenKey(token)] = { userId, created: now };
  save();
  res.setHeader('Set-Cookie', cookie(req, token, SESSION_MS / 1000));
}
function auth(req, res, next) {
  const key = tokenKey(getCookie(req, 'lv_session'));
  const s = db.sessions[key];
  if (s && Date.now() - s.created > SESSION_MS) { delete db.sessions[key]; save(); }
  const user = s && Date.now() - s.created <= SESSION_MS && db.users.find(u => u.id === s.userId);
  if (!user) return res.status(401).json({ error: 'Please log in.' });
  req.user = user;
  req.workspace = db.workspaces.find(w => w.id === user.workspaceId);
  next();
}
const publicUser = u => ({ id: u.id, name: u.name, email: u.email });
const emailOk = e => /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(e || '');
const TYPO_DOMAINS = { 'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmail.co': 'gmail.com', 'gamil.com': 'gmail.com', 'gnail.com': 'gmail.com', 'yaho.com': 'yahoo.com', 'yahoo.co': 'yahoo.com', 'hotmal.com': 'hotmail.com', 'outlok.com': 'outlook.com' };
const DISPOSABLE = new Set(['mailinator.com', 'tempmail.com', 'temp-mail.org', '10minutemail.com', 'guerrillamail.com', 'yopmail.com', 'trashmail.com', 'getnada.com', 'sharklasers.com', 'example.com', 'test.com']);
// checks the format, common typos, throwaway domains and that the domain can receive email
async function checkEmail(email) {
  if (!emailOk(email)) return 'Please enter a valid email address, like name@company.com.';
  const domain = email.split('@')[1].toLowerCase();
  if (TYPO_DOMAINS[domain]) return `Did you mean ${email.split('@')[0]}@${TYPO_DOMAINS[domain]}?`;
  if (DISPOSABLE.has(domain)) return 'Please use your real work or personal email, not a temporary one.';
  try { const mx = await dns.resolveMx(domain); if (mx.length) return null; } catch {}
  try { await dns.resolve4(domain); return null; } catch {}
  return `The email domain "${domain}" doesn't exist. Please check your email address.`;
}
const NAME_RE = /^[\p{L}][\p{L} .'-]{1,59}$/u;
const PHONE_RE = /^\+?[\d\s()-]{7,20}$/;
function passwordError(pw) {
  if (pw.length < 8) return 'Password must be at least 8 characters.';
  if (!/[a-z]/i.test(pw) || !/\d/.test(pw)) return 'Password must have at least one letter and one number.';
  return null;
}
function phoneError(p) {
  const v = String(p || '').trim();
  if (!v) return null;
  const digits = v.replace(/\D/g, '');
  if (!PHONE_RE.test(v) || digits.length < 10 || digits.length > 13) return 'Please enter a valid phone number (10 digits, with country code if outside India).';
  return null;
}
// checks the website address is real and actually opens
async function checkWebsite(raw) {
  const v = String(raw || '').trim();
  if (!/^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/.*)?$/i.test(v)) return { error: 'Please enter a valid website, like www.yourcompany.com.' };
  let u;
  try { u = await safeUrl(v); } catch (e) { return { error: e.message === 'Could not find that website.' ? `We couldn't find "${v}". Please check the spelling.` : e.message }; }
  let html = await fetchPage(u.href);
  if (!html && u.protocol === 'https:') { u = new URL(u.href.replace(/^https:/, 'http:')); html = await fetchPage(u.href); }
  if (!html) return { error: `We couldn't open ${u.hostname}. Please check the website is live and try again.` };
  return { url: u.href };
}

// ---------- website reader ----------
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || ip === '168.63.129.16';
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}
async function safeUrl(raw) {
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch { throw new Error('That website address does not look right.'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Website must start with http or https.');
  if (u.port && !['80', '443'].includes(u.port)) throw new Error('That website address is not allowed.');
  if (u.username || u.password) throw new Error('That website address is not allowed.');
  const all = await dns.lookup(u.hostname, { all: true }).catch(() => { throw new Error('Could not find that website.'); });
  if (!all.length || all.some(a => isPrivateIp(a.address))) throw new Error('That website address is not allowed.');
  return u;
}
const decode = s => s
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&(trade|copy|reg|rsquo|lsquo|rdquo|ldquo|ndash|mdash|hellip|middot|bull|rarr);/g, (_, n) => ({ trade: '™', copy: '©', reg: '®', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…', middot: '·', bull: '•', rarr: '→' }[n]));
function htmlToText(html) {
  const title = decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim();
  const desc = decode((html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i) || [])[1] || '').trim();
  const body = html
    .replace(/<(script|style|noscript|svg|iframe|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|br|header|footer)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decode(body).split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(l => l.length > 2);
  // drop lines repeated on many pages (menus, footers) later; dedupe here
  return { title, desc, lines: [...new Set(text)] };
}
async function fetchPage(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 9000);
  try {
    let r, next = url;
    for (let hop = 0; hop < 5; hop++) { // follow redirects ourselves so each hop is checked
      await safeUrl(next);
      r = await fetch(next, { signal: ctrl.signal, redirect: 'manual', headers: { 'User-Agent': 'LeanovaVoiceBot/1.0 (+website reader)' } });
      if (r.status < 300 || r.status >= 400 || !r.headers.get('location')) break;
      next = new URL(r.headers.get('location'), next).href;
    }
    if (!r.ok || !(r.headers.get('content-type') || '').includes('text/html')) return null;
    return (await r.text()).slice(0, 1_500_000);
  } catch { return null; } finally { clearTimeout(t); }
}
async function readWebsite(startUrl, maxPages = 12) {
  const start = await safeUrl(startUrl);
  const host = start.hostname.replace(/^www\./, '');
  const queue = [start.href], seen = new Set(), pages = [];
  const facts = { emails: new Map(), phones: new Map(), address: new Map(), hours: new Map(), contactPage: null };
  const priority = /(about|service|product|solution|pricing|price|contact|team|faq|location|hours|department|doctor|industr|capabilit)/i;
  while (queue.length && pages.length < maxPages) {
    const url = queue.shift();
    const key = url.replace(/[#?].*$/, '').replace(/\/$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    const html = await fetchPage(url);
    if (!html) continue;
    const { title, desc, lines } = htmlToText(html);
    pages.push({ url, title, desc, lines });
    collectFacts(facts, html, lines, url);
    const links = [...html.matchAll(/href=["']([^"'#]+)["']/gi)].map(m => { try { return new URL(m[1], url); } catch { return null; } })
      .filter(u => u && /^https?:$/.test(u.protocol) && u.hostname.replace(/^www\./, '') === host && !/\.(pdf|jpg|jpeg|png|gif|svg|zip|mp4|webp|css|js|xml)$/i.test(u.pathname))
      .map(u => u.href.replace(/#.*$/, ''));
    links.sort((a, b) => priority.test(b) - priority.test(a));
    for (const l of links) if (!seen.has(l.replace(/[#?].*$/, '').replace(/\/$/, ''))) queue.push(l);
  }
  if (!pages.length) throw new Error('Could not read that website. Check the address and try again.');
  // remove boilerplate lines that appear on most pages (menus, footers)
  const count = {};
  pages.forEach(p => p.lines.forEach(l => (count[l] = (count[l] || 0) + 1)));
  const limit = Math.max(2, Math.ceil(pages.length * 0.6));
  const top = m => [...m.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
  // same number written differently: keep one, preferring the version with spaces (easier to read)
  const phones = new Map();
  for (const p of top(facts.phones)) { const k = p.replace(/\D/g, '').slice(-10); if (!phones.has(k) || (/\s/.test(p) && !/\s/.test(phones.get(k)))) phones.set(k, p); }
  const emails = top(facts.emails).filter(e => !/(\.example$|example\.(com|org)$|@test\.|@domain\.|yourcompany|sentry|wixpress)/i.test(e));
  const city = (pages.map(p => `${p.title} ${p.desc}`).join(' ').match(/\b(Hyderabad|Bengaluru|Bangalore|Chennai|Mumbai|Pune|Delhi|New Delhi|Noida|Gurugram|Gurgaon|Kolkata|Ahmedabad|Coimbatore|Kochi|Visakhapatnam|Vijayawada|Warangal|Jaipur|Lucknow|Indore|Nagpur|Surat|Dubai|Singapore|London|New York)\b/i) || [])[1] || '';
  return {
    pages: pages.map((p, i) => ({
      url: p.url, title: p.title || p.url, desc: p.desc,
      text: p.lines.filter(l => i === 0 || count[l] < limit || pages.length < 3).join('\n').slice(0, 12000),
    })),
    facts: { emails: emails.slice(0, 2), phones: [...phones.values()].slice(0, 2), address: top(facts.address)[0] || '', city, hours: top(facts.hours)[0] || '', contactPage: facts.contactPage },
  };
}

// pull contact details, address and opening hours out of a page
function collectFacts(f, html, lines, url) {
  const bump = (m, k, n = 1) => k && m.set(k, (m.get(k) || 0) + n);
  if (!f.contactPage && /contact/i.test(url)) f.contactPage = url;
  for (const m of html.matchAll(/mailto:([^"'?\s>]+)/gi)) { let e = m[1]; try { e = decodeURIComponent(e); } catch {} bump(f.emails, decode(e).toLowerCase(), 3); }
  for (const m of html.matchAll(/tel:([+\d][\d\s().-]{6,})/gi)) bump(f.phones, m[1].trim(), 3);
  const text = lines.join('\n');
  for (const m of text.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)) if (!/\.(png|jpg|jpeg|gif|webp|svg)$/i.test(m[0])) bump(f.emails, m[0].toLowerCase());
  for (const m of text.matchAll(/(?:\+\d{1,3}[\s-]?)?(?:\(?\d{2,5}\)?[\s-]?)?\d{3,5}[\s-]?\d{4,5}/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 13 && !/^(19|20)\d{2}/.test(m[0].trim())) bump(f.phones, m[0].trim());
  }
  for (const l of lines) {
    if (l.length > 220) continue;
    if (/\b\d{6}\b|\b\d{5}(-\d{4})?\b/.test(l) && /(road|rd\b|street|st\b|floor|nagar|colony|sector|suite|avenue|lane|block|plot|building|tower|complex|hyderabad|bangalore|bengaluru|chennai|mumbai|delhi|pune|india|telangana|usa|uk)/i.test(l)) bump(f.address, l.replace(/^(our )?(address|location|visit us)\s*[:\-]\s*/i, ''), /contact|about/i.test(url) ? 2 : 1);
    if (/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\b(every ?day|daily|all days|7 days|open)\b/i.test(l) && /\d{1,2}(:\d{2})?\s*(am|pm)|\d{1,2}:\d{2}|24\s*\/\s*7|24 hours/i.test(l)) bump(f.hours, l);
  }
}

// ---------- business details (website facts + owner edits + sensible defaults) ----------
const DEFAULT_HOURS = 'Monday to Saturday, 9:00 AM to 6:00 PM (closed on Sundays and public holidays)';
function details(ws) {
  const d = ws.details || {}, f = ws.facts || {};
  return {
    hours: d.hours || f.hours || DEFAULT_HOURS,
    hoursIsDefault: !d.hours && !f.hours,
    phone: d.phone || (f.phones || [])[0] || '',
    email: d.email || (f.emails || [])[0] || '',
    address: d.address || f.address || '',
    city: f.city || '',
    contactPage: f.contactPage || ws.website || '',
  };
}

// ---------- quick answers (used when the AI chat is not available) ----------
const STOP = new Set('the a an and or of to in on for is are do does what how when where who which can you your we our i me my it this that with at by be from about have has any there please tell'.split(' '));
const words = s => (s.toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => !STOP.has(w) && w.length > 1);
function contactLine(d, company) {
  const bits = [];
  if (d.phone) bits.push(`call us on ${d.phone}`);
  if (d.email) bits.push(`email ${d.email}`);
  return bits.length ? `You can ${bits.join(' or ')}.` : d.contactPage ? `You can reach ${company} through the contact page: ${d.contactPage}` : `Please contact ${company} directly and the team will help you.`;
}
function answerFromSite(ws, question) {
  const q = question.toLowerCase(), d = details(ws), co = ws.company;
  const docs = [...(ws.pages || []), ...(ws.knowledge || []).map(k => ({ url: k.url || '', title: k.title, text: k.text }))];
  const srcOf = list => [...new Map(list.filter(x => x.p.url).map(x => [x.p.url, { url: x.p.url, title: x.p.title }])).values()];
  const src = d.contactPage ? [{ url: d.contactPage, title: 'Contact' }] : [];
  // small talk
  if (/\bhow (are|r) (you|u)\b|how('s| is) it going|how do you do|what'?s up|how are things/.test(q))
    return { answer: `I'm doing great, thank you for asking! 😊 How can I help you with ${co} today?`, sources: [] };
  if (/^\s*(thanks|thank you|thank u|thx|ty)\b/.test(q))
    return { answer: `You're welcome! Is there anything else I can help you with?`, sources: [] };
  if (/^\s*(bye|goodbye|see you|that'?s all|nothing else)\b/.test(q))
    return { answer: `Thank you for contacting ${co}. Have a great day!`, sources: [] };
  if (/^\s*(ok|okay|cool|fine|great|nice|good|alright|sure)\W*$/.test(q))
    return { answer: `Great! Let me know if you have any other questions.`, sources: [] };
  if (/\bwho are you\b|\byour name\b|\bare you (a |an )?(bot|robot|human|real|ai)\b|\bwhat are you\b/.test(q))
    return { answer: `I'm ${ws.agentName || 'Ava'}, the AI assistant for ${co}${/leanova/i.test(co) ? '' : ', powered by Leanova'}. I can answer questions about our services, timings, location and contact details, or take a message for the team.`, sources: [] };
  if (/^\s*(hi|hello|hey|hii+|good (morning|afternoon|evening)|namaste|vanakkam)\b/.test(q))
    return { answer: `Hello! Welcome to ${co}. How can I help you today? You can ask about our services, timings, location or how to contact us.`, sources: [] };
  if (/timing|hours|open|close|working|time|available|holiday|sunday|saturday|weekend/.test(q))
    return { answer: `${co} is open ${d.hours}.${d.hoursIsDefault ? ' Timings may vary on some days, so please call ahead to confirm.' : ''} ${contactLine(d, co)}`, sources: [] };
  if (/contact|phone|call|email|e-mail|mail|reach|number|whatsapp|talk to|speak to|get in touch/.test(q))
    return { answer: `${contactLine(d, co)}${d.address ? ` Our address is ${d.address}.` : ''} We're available ${d.hours}.`, sources: src };
  if (/where|locat|address|office|visit|direction|situated|branch|map/.test(q))
    return { answer: d.address ? `We're located at ${d.address}. ${contactLine(d, co)}` : d.city ? `${co} is based in ${d.city}. For the exact address and directions, please contact us. ${contactLine(d, co)}` : `For our exact location and directions, please contact us. ${contactLine(d, co)}`, sources: src };
  if (/price|pricing|cost|fee|charge|rate|quote|how much|budget|package|plan/.test(q)) {
    const priceLines = docs.flatMap(p => p.text.split('\n').filter(l => /(₹|\brs\.?\s?\d|\binr\b|\$\s?\d|\busd\b|per month|\/month|pricing|how much does it cost)/i.test(l) && l.length < 200).map(l => ({ l, p }))).slice(0, 3);
    return priceLines.length
      ? { answer: `Here's what our website says about pricing:\n• ${priceLines.map(x => x.l).join('\n• ')}\n\nFor an exact quote, ${contactLine(d, co).replace(/^You can /, '')}`, sources: srcOf(priceLines) }
      : { answer: `Pricing depends on your exact requirements, so ${co} shares a custom quote. Tell us what you need and our team will get back to you. ${contactLine(d, co)}`, sources: src };
  }
  if (/service|offer|do you do|provide|product|solution|what do you|what does|speciali|help with/.test(q)) {
    const home = ws.pages[0];
    const seenT = new Set([home?.desc]);
    const sp = ws.pages.slice(1).filter(p => /service|product|solution|offer|what-we-do|industr|capabilit/i.test(p.url))
      .filter(p => { const k = p.title.split(/[|–]/)[0].trim().toLowerCase(); if (seenT.has(k) || seenT.has(p.desc)) return false; seenT.add(k); seenT.add(p.desc); return true; }).slice(0, 5);
    const list = sp.map(p => `• ${p.title.split(/[|–]/)[0].trim()}${p.desc ? ': ' + p.desc : ''}`).join('\n');
    return { answer: `${home?.desc || `${co} offers the following:`}${list ? '\n\n' + list : ''}\n\nWould you like to know more about any of these?`, sources: sp.length ? sp.map(p => ({ url: p.url, title: p.title })) : [] };
  }
  if (/who are you|about (you|the company|us)|what is |tell me about|company/.test(q)) {
    const about = ws.pages.find(p => /about/i.test(p.url)) || ws.pages[0];
    return { answer: about?.desc || ws.pages[0]?.desc || `${co} — see our website ${ws.website}.`, sources: about ? [{ url: about.url, title: about.title }] : [] };
  }
  // general question: find the best matching sentences on the website
  const qw = words(question);
  const sentences = [];
  docs.forEach(p => p.text.split(/\n|(?<=[.!?])\s+/).forEach(s => { if (s.length > 30 && s.length < 400) sentences.push({ s, p }); }));
  const scored = sentences.map(x => {
    const w = words(x.s);
    let sc = 0;
    qw.forEach(t => { if (w.some(v => v === t || (t.length > 4 && v.startsWith(t.slice(0, -1))))) sc += 1; });
    return { ...x, sc: sc / Math.max(1, qw.length) };
  }).filter(x => x.sc >= 0.5).sort((a, b) => b.sc - a.sc).slice(0, 2);
  if (!scored.length) return { answer: `I don't have that detail right now. Our team can help you with it. ${contactLine(d, co)}`, sources: src };
  return { answer: scored.map(x => x.s).join(' '), sources: srcOf(scored) };
}

// ---------- ElevenLabs ----------
async function xi(pathname, opts = {}) {
  const r = await fetch(XI + pathname, {
    ...opts,
    headers: { 'xi-api-key': XI_KEY, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const body = await r.text();
  let json; try { json = JSON.parse(body); } catch { json = { raw: body }; }
  if (!r.ok) throw new Error(`ElevenLabs ${r.status}: ${(json.detail && (json.detail.message || JSON.stringify(json.detail))) || body.slice(0, 200)}`);
  return json;
}
// ---------- the agent's handbook (role + call flow + rules), editable by the owner ----------
function makeHandbook(ws) {
  const ind = INDUSTRIES[ws.industry] || INDUSTRIES.other;
  const g = goalView(ws.goal || ind.goals[0], ws.industry);
  const steps = goalSteps(ws.goal || ind.goals[0], ws.industry);
  return `## Role
You are ${ws.agentName}, the friendly AI receptionist for ${ws.company} (${ind.label}). Your main job: ${g.title.toLowerCase()}. You also ${ind.tasks}. Speak warmly and professionally, in short, simple sentences.${ws.goalNote ? `\n\nThe business asked for this: ${ws.goalNote}` : ''}

## Call flow
${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}

## Common questions (always answer clearly)
- Timings: say the opening hours from Business details.
- Contact: give the phone and / or email from Business details.
- Location: give the address. If there is none, give the city and the contact details.
- Prices: quote only prices that are on the website. Otherwise say the price depends on what they need and offer to have the team share it.
- Services: summarise the main services or products in a short list.

## Rules
- Answer only from Business details, Extra knowledge and Website information. Never invent prices, discounts, availability or policies.
- Ask one question at a time and skip anything the caller already told you.
- Small talk ("how are you", "thank you", "bye"): reply naturally in one short friendly sentence, then offer to help. If asked whether you are a bot, say you are an AI assistant for ${ws.company}.
- If you don't know something, say so and offer to take a message so the team can call back.
- ${ind.urgent}
- Do not read out website links unless the caller asks.`;
}
function buildPrompt(ws) {
  const site = (ws.pages || []).map(p => `### ${p.title}${p.url ? ` (${p.url})` : ''}\n${p.text}`).join('\n\n').slice(0, 45000);
  const d = details(ws);
  const kb = (ws.knowledge || []).map(k => `### ${k.title}\n${k.text}`).join('\n\n').slice(0, 20000);
  const fields = (ws.collect || []);
  return `${ws.handbook || makeHandbook(ws)}

## Details to collect on every call
${fields.length ? fields.map(f => `- ${f.key.replace(/_/g, ' ')}: ${f.desc}`).join('\n') : '- Nothing special. Only answer questions.'}

## Powered by
This assistant is powered by Leanova.

# Business details
- Company: ${ws.company}
- Business type: ${INDUSTRIES[ws.industry]?.label || 'Business'}
- Opening hours: ${d.hours}${d.hoursIsDefault ? ' (standard hours: add that callers can call ahead to confirm)' : ''}
- Phone: ${d.phone || 'not listed (offer to take a message)'}
- Email: ${d.email || 'not listed'}
- Address: ${d.address || (d.city ? `based in ${d.city} (exact address not listed, so offer the contact details)` : 'not listed')}
- Website: ${ws.website || 'none'}
${ws.extraInstructions ? `\n# Extra instructions from the business\n${ws.extraInstructions}\n` : ''}${kb ? `\n# Extra knowledge (added by the business)\n${kb}\n` : ''}
# Website information${ws.website ? ` (from ${ws.website})` : ''}
${site || 'No website. Use the business details and extra knowledge above.'}`;
}
// ElevenLabs voices on the account (cached for an hour)
let voiceCache = { at: 0, list: [] };
async function voices() {
  if (!XI_KEY) return [];
  if (Date.now() - voiceCache.at < 3600_000 && voiceCache.list.length) return voiceCache.list;
  const out = await xi('/v1/voices');
  voiceCache = {
    at: Date.now(),
    list: (out.voices || []).map(v => ({
      id: v.voice_id, name: v.name.split(/\s+-\s+/)[0], gender: v.labels?.gender || '', accent: v.labels?.accent || '',
      age: (v.labels?.age || '').replace(/_/g, ' '), use: (v.labels?.use_case || v.labels?.['use case'] || '').replace(/_/g, ' '),
      desc: v.name.split(/\s+-\s+/)[1] || v.labels?.descriptive || '', preview: v.preview_url || '',
    })),
  };
  return voiceCache.list;
}
const MAX_CALL = [300, 600, 900, 1800];
async function syncAgent(ws) {
  if (!XI_KEY) return;
  const lang = LANGUAGES[ws.language] ? ws.language : 'en';
  const voiceId = ws.voiceId || XI_VOICE;
  // English agents must use a v2 model, other languages the multilingual v2.5 model
  const tts = { ...(voiceId ? { voice_id: voiceId } : {}), model_id: lang === 'en' ? 'eleven_flash_v2' : 'eleven_flash_v2_5' };
  const conversation_config = {
    agent: { first_message: ws.speaksFirst === false ? '' : ws.firstMessage, language: lang, prompt: { prompt: buildPrompt(ws) } },
    conversation: { max_duration_seconds: MAX_CALL.includes(+ws.maxCall) ? +ws.maxCall : 600 },
    tts,
  };
  const name = `${ws.company} · ${ws.agentName} (Leanova)`;
  // text_only override: lets the dashboard chat use the same agent without voice.
  // data_collection: the details pulled out of every conversation afterwards.
  const platform_settings = {
    overrides: { conversation_config_override: { conversation: { text_only: true } } },
    data_collection: Object.fromEntries((ws.collect || []).map(f => [f.key, { type: 'string', description: f.desc }])),
  };
  const body = JSON.stringify({ name, conversation_config, platform_settings });
  if (ws.agentId) await xi(`/v1/convai/agents/${ws.agentId}`, { method: 'PATCH', body });
  else ws.agentId = (await xi('/v1/convai/agents/create', { method: 'POST', body })).agent_id;
}

// what the setup screen says after reading the website
function siteSummary(ws) {
  const d = details(ws), ind = INDUSTRIES[ws.industry] || INDUSTRIES.other;
  const home = (ws.pages || [])[0];
  const found = [], missing = [];
  (d.phone ? found : missing).push(d.phone ? `Phone: ${d.phone}` : 'phone number');
  (d.email ? found : missing).push(d.email ? `Email: ${d.email}` : 'email');
  (d.address ? found : missing).push(d.address ? `Address: ${d.address}` : 'address');
  if (!d.hoursIsDefault) found.push(`Timings: ${d.hours}`); else missing.push('opening hours');
  return {
    about: home?.desc && home.desc.length > 20 ? home.desc : `${ws.company} is a ${ind.label} business${d.city ? ` in ${d.city}` : ''}.`,
    pages: (ws.pages || []).filter(p => p.url).length, found, missing,
    hoursNote: d.hoursIsDefault ? `No timings found, so your agent will say "${DEFAULT_HOURS}". You can change this any time.` : '',
  };
}
// what the setup screen says after building the agent
function agentSummary(ws) {
  const v = voiceCache.list.find(x => x.id === (ws.voiceId || XI_VOICE));
  return {
    name: ws.agentName, greeting: ws.firstMessage, goal: goalView(ws.goal, ws.industry),
    steps: goalSteps(ws.goal, ws.industry), collect: ws.collect || [],
    knows: [ws.website ? `${(ws.pages || []).filter(p => p.url).length} pages of ${ws.website}` : 'Your business description', 'Your timings, phone, email and address', 'Common questions, small talk and urgent calls'],
    language: LANGUAGES[ws.language] || 'English', voice: v ? v.name : 'Standard voice',
  };
}

// turn a "no website" description into a page the agent can read
function aboutPage(ws) {
  return { url: '', title: ws.company, desc: ws.about.split('\n')[0].slice(0, 200), text: ws.about.slice(0, 12000) };
}
async function buildWorkspace(ws) {
  ws.status = 'reading'; ws.error = null; save();
  try {
    if (ws.website) { const out = await readWebsite(ws.website); ws.pages = out.pages; ws.facts = out.facts; }
    else {
      ws.pages = [aboutPage(ws)];
      const f = { emails: new Map(), phones: new Map(), address: new Map(), hours: new Map(), contactPage: null };
      const lines = ws.about.split('\n').map(l => l.trim()).filter(Boolean);
      collectFacts(f, '', lines, '');
      const top = m => [...m.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
      ws.facts = { emails: top(f.emails).slice(0, 2), phones: top(f.phones).slice(0, 2), address: top(f.address)[0] || '', city: '', hours: top(f.hours)[0] || '', contactPage: null };
    }
    if (!ws.goal) { ws.status = 'choose-goal'; save(); return; } // the owner picks what the agent does, then we build it
    ws.status = XI_KEY ? 'creating-agent' : 'ready'; save();
    if (XI_KEY) { await syncAgent(ws); ws.status = 'ready'; }
    ws.readyAt = Date.now();
  } catch (e) {
    ws.status = ws.pages?.length ? (ws.goal ? 'ready' : 'choose-goal') : 'error';
    ws.error = e.message;
  }
  save();
}
// give a workspace its use-case, handbook and fields (new or changed goal)
function applyGoal(ws, goal, note) {
  ws.goal = GOALS[goal] ? goal : (INDUSTRIES[ws.industry] || INDUSTRIES.other).goals[0];
  if (note !== undefined) ws.goalNote = String(note || '').trim().slice(0, 500);
  ws.collect = defaultFields(ws.goal);
  ws.handbook = makeHandbook(ws); ws.handbookCustom = false;
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Azure / Render sit behind a proxy: needed for HTTPS detection and client IPs
app.use((req, res, next) => {
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (req.path !== '/leanova-call.js') {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net blob: data:",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob:",
      "media-src 'self' blob: data: https:",
      "worker-src 'self' blob: data:",
      "connect-src 'self' https: wss:",
      "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'", "object-src 'none'",
    ].join('; '));
  } else res.setHeader('Access-Control-Allow-Origin', '*'); // the embed script may be loaded by customer websites
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});
// simple in-memory rate limiter: max requests per window per client IP (+ optional key)
const hits = new Map();
function limit(name, max, windowMs, keyFn = () => '') {
  return (req, res, next) => {
    const k = `${name}|${req.ip}|${keyFn(req)}`, now = Date.now();
    const h = (hits.get(k) || []).filter(x => now - x < windowMs);
    if (h.length >= max) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    h.push(now); hits.set(k, h); next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (!h.some(x => now - x < 3600_000)) hits.delete(k); }, 600_000).unref();
app.use('/api', (req, res, next) => {
  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) && !req.is('application/json') && (+req.headers['content-length'] > 0 || req.headers['transfer-encoding']) && req.path !== '/workspace/rebuild' && req.path !== '/logout')
    return res.status(415).json({ error: 'Unsupported request.' });
  next();
});
app.use(express.json({ limit: '200kb' })); // parse JSON before the login limiter reads the email
app.use('/api/login', limit('login', 10, 15 * 60_000, req => String(req.body?.email || '').toLowerCase()));
app.use('/api/signup', limit('signup', 5, 60 * 60_000));
app.use('/api/demo', limit('demo', 5, 60 * 60_000));
app.use('/api/check', limit('check', 40, 60_000));
app.use('/api/ask', limit('ask', 30, 60_000));
app.use('/api/workspace', limit('ws', 30, 60_000));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));


// Book a demo
// live field checks for the forms (email / website)
app.post('/api/check', async (req, res) => {
  const b = req.body || {};
  if (b.email !== undefined) return res.json({ error: await checkEmail(String(b.email).trim().toLowerCase()) });
  if (b.website !== undefined) { const w = await checkWebsite(b.website); return res.json({ error: w.error || null }); }
  res.json({ error: null });
});

app.post('/api/demo', async (req, res) => {
  const b = req.body || {};
  const need = ['firstName', 'lastName', 'email', 'company'];
  for (const k of need) if (!String(b[k] || '').trim()) return res.status(400).json({ error: 'This field is required.', field: k });
  for (const k of ['firstName', 'lastName']) if (!NAME_RE.test(String(b[k]).trim())) return res.status(400).json({ error: 'Please use letters only.', field: k });
  const emailErr = await checkEmail(String(b.email).trim().toLowerCase());
  if (emailErr) return res.status(400).json({ error: emailErr, field: 'email' });
  if (phoneError(b.phone)) return res.status(400).json({ error: phoneError(b.phone), field: 'phone' });
  if (b.website && String(b.website).trim()) { const w = await checkWebsite(b.website); if (w.error) return res.status(400).json({ error: w.error, field: 'website' }); }
  const pick = ['firstName', 'lastName', 'email', 'phone', 'company', 'website', 'industry', 'teamSize', 'callVolume', 'message'];
  const lead = { id: id(), created: new Date().toISOString(), ...Object.fromEntries(pick.map(k => [k, String(b[k] || '').slice(0, 2000)])) };
  db.leads.push(lead); save();
  console.log('New demo request received:', lead.id);
  res.json({ ok: true });
});

// Sign up (Try for free) — creates account + workspace, then reads the website (or the description) in the background
app.post('/api/signup', async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim(), email = String(b.email || '').trim().toLowerCase();
  const company = String(b.company || '').trim(), website = String(b.website || '').trim();
  const noWebsite = b.noWebsite === true || b.noWebsite === 'on', about = String(b.about || '').trim();
  if (!NAME_RE.test(name)) return res.status(400).json({ error: 'Please enter your full name (letters only).', field: 'name' });
  const emailErr = await checkEmail(email);
  if (emailErr) return res.status(400).json({ error: emailErr, field: 'email' });
  const pwErr = passwordError(String(b.password || ''));
  if (pwErr) return res.status(400).json({ error: pwErr, field: 'password' });
  if (db.users.some(u => u.email === email)) return res.status(400).json({ error: 'An account with this email already exists. Please log in.', field: 'email' });
  if (company.length < 2 || company.length > 80 || !/[a-z0-9]/i.test(company)) return res.status(400).json({ error: 'Please enter your business name.', field: 'company' });
  if (!INDUSTRIES[b.industry]) return res.status(400).json({ error: 'Please choose your type of business.', field: 'industry' });
  let siteUrl = '';
  if (noWebsite) {
    if (about.length < 40) return res.status(400).json({ error: 'Please describe your business in a few lines (at least 40 characters): what you offer, timings, address and phone.', field: 'about' });
  } else {
    if (!website) return res.status(400).json({ error: 'Please enter your website, or tick "I don\'t have a website".', field: 'website' });
    const site = await checkWebsite(website);
    if (site.error) return res.status(400).json({ error: site.error, field: 'website' });
    siteUrl = site.url;
  }
  const ws = {
    id: id(), company, website: siteUrl, about: noWebsite ? about.slice(0, 12000) : '', industry: b.industry, created: Date.now(), status: 'reading', pages: [], details: {},
    agentName: 'Ava', firstMessage: `Hi, thanks for calling ${company}! This is Ava, your AI assistant. How can I help you today?`,
    extraInstructions: '', agentId: null, checklist: {}, goal: null, language: 'en', speaksFirst: true, maxCall: 600, knowledge: [],
  };
  const user = { id: id(), name, email, ...hashPassword(b.password), workspaceId: ws.id, created: Date.now() };
  ws.ownerId = user.id;
  db.users.push(user); db.workspaces.push(ws); save();
  startSession(req, res, user.id);
  res.json({ ok: true });
  buildWorkspace(ws);
});

app.post('/api/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const user = db.users.find(u => u.email === email);
  if (!user || !checkPassword(String(req.body?.password || ''), user)) return res.status(400).json({ error: 'Wrong email or password.' });
  startSession(req, res, user.id);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  delete db.sessions[tokenKey(getCookie(req, 'lv_session'))]; save();
  res.setHeader('Set-Cookie', cookie(req, '', 0));
  res.json({ ok: true });
});

function wsView(ws) {
  const { pages, ownerId, upgrading, ...rest } = ws;
  return {
    ...rest, industryLabel: INDUSTRIES[ws.industry]?.label, effective: details(ws), defaultHours: DEFAULT_HOURS,
    voiceName: ws.voiceName || (voiceCache.list.find(v => v.id === XI_VOICE) || {}).name || '',
    goalInfo: ws.goal ? goalView(ws.goal, ws.industry) : null, goals: goalsFor(ws.industry), allGoals: goalsFor(ws.industry, true),
    summary: ['choose-goal', 'creating-agent', 'ready'].includes(ws.status) ? siteSummary(ws) : null,
    pages: (pages || []).map(p => ({ url: p.url, title: p.title, desc: p.desc, chars: p.text.length })),
  };
}
app.get('/api/me', auth, (req, res) => {
  const ws = req.workspace;
  // workspaces made before contact/hours extraction existed: refresh them once
  if (!ws.facts && ws.status === 'ready' && !ws.upgrading) { ws.upgrading = true; buildWorkspace(ws).finally(() => { delete ws.upgrading; save(); }); }
  // workspaces made before use-cases existed: give them the recommended one
  if (!ws.goal && ws.status === 'ready') { applyGoal(ws); ws.knowledge = ws.knowledge || []; save(); }
  res.json({ user: publicUser(req.user), workspace: wsView(ws), voiceEnabled: !!XI_KEY });
});

app.get('/api/config', (req, res) => res.json({
  voiceEnabled: !!XI_KEY, languages: LANGUAGES, fieldInfo: FIELD_INFO,
  industries: Object.fromEntries(Object.entries(INDUSTRIES).map(([k, v]) => [k, { label: v.label, icon: v.icon }])),
  goals: Object.fromEntries(Object.keys(INDUSTRIES).map(k => [k, goalsFor(k)])),
}));

app.post('/api/workspace/rebuild', auth, (req, res) => { buildWorkspace(req.workspace); res.json({ ok: true }); });

// setup step 2: the owner picks what the agent should do, then we build it
app.post('/api/workspace/setup', auth, async (req, res) => {
  const ws = req.workspace, b = req.body || {};
  if (!['choose-goal', 'ready', 'error'].includes(ws.status) || !ws.pages?.length) return res.status(409).json({ error: 'Still reading your website. Please wait a few seconds.' });
  if (!GOALS[b.goal]) return res.status(400).json({ error: 'Please choose what your agent should do.', field: 'goal' });
  if (String(b.note || '').length > 500) return res.status(400).json({ error: 'Please keep this under 500 characters.', field: 'note' });
  applyGoal(ws, b.goal, b.note);
  ws.status = XI_KEY ? 'creating-agent' : 'ready'; save();
  try {
    if (XI_KEY) { await voices().catch(() => {}); await syncAgent(ws); }
    ws.status = 'ready'; ws.readyAt = Date.now(); ws.error = null; save();
    res.json({ ok: true, workspace: wsView(ws), agent: agentSummary(ws) });
  } catch (e) {
    console.error('ElevenLabs error:', e.message);
    ws.status = 'ready'; ws.error = 'Voice agent could not be created yet. Open "Your agent" and press Save to try again.'; save();
    res.json({ ok: true, workspace: wsView(ws), agent: agentSummary(ws), warning: ws.error });
  }
});

app.get('/api/voices', auth, async (req, res) => {
  try { res.json({ voices: await voices(), selected: req.workspace.voiceId || XI_VOICE || '' }); }
  catch (e) { console.error('ElevenLabs error:', e.message); res.status(502).json({ error: 'Could not load voices right now. Please try again.' }); }
});

app.patch('/api/workspace/agent', auth, async (req, res) => {
  const ws = req.workspace, b = req.body || {};
  const bad = (field, error) => res.status(400).json({ error, field });
  if (b.agentName !== undefined && !/^[\p{L}][\p{L} .'-]{1,29}$/u.test(String(b.agentName).trim())) return bad('agentName', 'Agent name should be 2–30 letters, like "Ava".');
  if (b.firstMessage !== undefined) { const g = String(b.firstMessage).trim(); if (g.length < 10 || g.length > 300) return bad('firstMessage', 'Greeting should be between 10 and 300 characters.'); }
  if (b.phone !== undefined && phoneError(b.phone)) return bad('phone', phoneError(b.phone));
  if (b.email !== undefined && String(b.email).trim() && !emailOk(String(b.email).trim())) return bad('email', 'Please enter a valid email address, like hello@company.com.');
  if (b.hours !== undefined && String(b.hours).length > 200) return bad('hours', 'Please keep opening hours short (under 200 characters).');
  if (b.handbook !== undefined && (String(b.handbook).trim().length < 50 || String(b.handbook).length > 12000)) return bad('handbook', 'The handbook should be between 50 and 12,000 characters.');
  if (b.language !== undefined && !LANGUAGES[b.language]) return bad('language', 'Please choose a language from the list.');
  if (b.maxCall !== undefined && !MAX_CALL.includes(+b.maxCall)) return bad('maxCall', 'Please choose a call length from the list.');
  if (b.goal !== undefined && !GOALS[b.goal]) return bad('goal', 'Please choose a use case from the list.');
  if (b.voiceId !== undefined && b.voiceId && !(await voices().catch(() => [])).some(v => v.id === b.voiceId)) return bad('voiceId', 'That voice is not available.');
  let collect;
  if (b.collect !== undefined) {
    if (!Array.isArray(b.collect) || b.collect.length > 15) return bad('collect', 'You can collect up to 15 details.');
    collect = [];
    for (const f of b.collect) {
      const key = String(f?.key || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
      const desc = String(f?.desc || '').trim().slice(0, 200);
      if (!key || !/^[a-z]/.test(key)) return bad('collect', 'Each detail needs a name that starts with a letter, like "party size".');
      if (!desc) return bad('collect', `Please describe "${key.replace(/_/g, ' ')}" in a few words.`);
      if (!collect.some(c => c.key === key)) collect.push({ key, desc });
    }
  }
  const regen = !ws.handbookCustom && (b.agentName !== undefined || b.industry !== undefined || b.goal !== undefined);
  if (b.agentName !== undefined) {
    const oldName = ws.agentName, newName = String(b.agentName).trim();
    // keep the greeting in step with a renamed agent
    if (b.firstMessage === undefined || String(b.firstMessage).trim() === ws.firstMessage) b.firstMessage = ws.firstMessage.split(oldName).join(newName);
    else b.firstMessage = String(b.firstMessage).split(oldName).join(newName);
    ws.agentName = newName;
  }
  if (b.firstMessage !== undefined) ws.firstMessage = String(b.firstMessage).trim().slice(0, 300);
  if (b.speaksFirst !== undefined) ws.speaksFirst = b.speaksFirst !== false && b.speaksFirst !== 'false';
  if (b.extraInstructions !== undefined) ws.extraInstructions = String(b.extraInstructions).slice(0, 4000);
  if (b.industry && INDUSTRIES[b.industry]) ws.industry = b.industry;
  if (b.language !== undefined) ws.language = b.language;
  if (b.maxCall !== undefined) ws.maxCall = +b.maxCall;
  if (b.voiceId !== undefined) { ws.voiceId = b.voiceId || ''; ws.voiceName = (voiceCache.list.find(v => v.id === ws.voiceId) || {}).name || ''; }
  if (b.goal !== undefined && b.goal !== ws.goal) { ws.goal = b.goal; if (collect === undefined) ws.collect = defaultFields(b.goal); }
  if (collect !== undefined) ws.collect = collect;
  if (b.resetHandbook) { ws.handbook = makeHandbook(ws); ws.handbookCustom = false; }
  else if (b.handbook !== undefined && String(b.handbook).trim() !== String(ws.handbook || '').trim()) { ws.handbook = String(b.handbook).trim(); ws.handbookCustom = true; }
  else if (regen) ws.handbook = makeHandbook(ws);
  ws.details = ws.details || {};
  for (const k of ['hours', 'phone', 'email', 'address']) if (b[k] !== undefined) ws.details[k] = String(b[k]).trim().slice(0, 300);
  save();
  try { await syncAgent(ws); ws.error = null; save(); res.json({ ok: true, workspace: wsView(ws) }); }
  catch (e) { console.error('ElevenLabs error:', e.message); res.status(502).json({ error: 'Saved, but the voice service is busy. Press Save again in a moment.' }); }
});

// extra knowledge: notes / FAQs typed by the owner, or another web page to read
app.post('/api/workspace/knowledge', auth, async (req, res) => {
  const ws = req.workspace, b = req.body || {};
  ws.knowledge = ws.knowledge || [];
  if (ws.knowledge.length >= 30) return res.status(400).json({ error: 'You can add up to 30 knowledge items.' });
  let item;
  if (b.type === 'url') {
    const w = await checkWebsite(b.url);
    if (w.error) return res.status(400).json({ error: w.error, field: 'url' });
    const html = await fetchPage(w.url);
    const t = html && htmlToText(html);
    if (!t || !t.lines.length) return res.status(400).json({ error: 'We could not read any text on that page.', field: 'url' });
    item = { id: id(), type: 'url', url: w.url, title: t.title || w.url, text: t.lines.join('\n').slice(0, 12000) };
  } else {
    const title = String(b.title || '').trim(), text = String(b.text || '').trim();
    if (title.length < 2 || title.length > 100) return res.status(400).json({ error: 'Please give it a short title, like "Menu" or "Parking".', field: 'title' });
    if (text.length < 10 || text.length > 12000) return res.status(400).json({ error: 'Please add the details (10 to 12,000 characters).', field: 'text' });
    item = { id: id(), type: 'text', title, text };
  }
  ws.knowledge.push(item); save();
  try { await syncAgent(ws); } catch (e) { console.error('ElevenLabs error:', e.message); }
  res.json({ ok: true, workspace: wsView(ws) });
});
app.delete('/api/workspace/knowledge/:kid', auth, async (req, res) => {
  const ws = req.workspace;
  ws.knowledge = (ws.knowledge || []).filter(k => k.id !== req.params.kid); save();
  try { await syncAgent(ws); } catch (e) { console.error('ElevenLabs error:', e.message); }
  res.json({ ok: true, workspace: wsView(ws) });
});

app.post('/api/workspace/checklist', auth, (req, res) => {
  const k = String(req.body?.key || '');
  if (k) { req.workspace.checklist[k] = true; save(); }
  res.json({ ok: true });
});

app.post('/api/ask', auth, (req, res) => {
  const ws = req.workspace;
  if (!ws.pages?.length) return res.json({ answer: 'I am still reading about your business. Give me a few seconds…', sources: [] });
  ws.checklist.asked = true; save();
  res.json(answerFromSite(ws, String(req.body?.question || '').slice(0, 500)));
});

app.get('/api/conversations', auth, async (req, res) => {
  const ws = req.workspace;
  if (!XI_KEY || !ws.agentId) return res.json({ conversations: [] });
  try {
    const out = await xi(`/v1/convai/conversations?agent_id=${encodeURIComponent(ws.agentId)}&page_size=50`);
    res.json({ conversations: out.conversations || [] });
  } catch (e) { console.error('ElevenLabs error:', e.message); res.status(502).json({ error: 'The voice service is busy. Please try again in a moment.' }); }
});
app.get('/api/conversations/:cid', auth, async (req, res) => {
  const ws = req.workspace;
  if (!XI_KEY || !ws.agentId) return res.status(404).json({ error: 'Not found' });
  try {
    const out = await xi(`/v1/convai/conversations/${encodeURIComponent(req.params.cid)}`);
    if (out.agent_id && out.agent_id !== ws.agentId) return res.status(404).json({ error: 'Not found' });
    res.json(out);
  } catch (e) { console.error('ElevenLabs error:', e.message); res.status(502).json({ error: 'The voice service is busy. Please try again in a moment.' }); }
});

// public share page data: /talk/<workspaceId>
app.get('/api/public/:wid', (req, res) => {
  const ws = db.workspaces.find(w => w.id === req.params.wid);
  if (!ws) return res.status(404).json({ error: 'Not found' });
  res.json({ company: ws.company, agentName: ws.agentName, agentId: ws.agentId, industryLabel: INDUSTRIES[ws.industry]?.label });
});
app.get('/talk/:wid', (req, res) => res.sendFile(path.join(__dirname, 'public', 'talk.html')));

voices().catch(() => {}); // warm the voice list so names show straight away
app.listen(PORT, () => console.log(`Leanova Voice running on http://localhost:${PORT}  (voice agents: ${XI_KEY ? 'ON' : 'OFF — add ELEVENLABS_API_KEY to .env'})`));
