// Leanova Voice — AI receptionist platform (prototype)
// Run: npm start   (put ELEVENLABS_API_KEY in .env to turn on voice agents)
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import dns from 'node:dns/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { openStore, EmailTakenError } from './lib/store.js';
import { fetchPage as safeFetchPage, checkUrl, resolvePublic, BlockedAddressError } from './lib/safe-fetch.js';
import { providerConfigs, createProvider, signer } from './lib/oidc.js';
import { INDUSTRIES, GOALS, FIELD_INFO, LANGUAGES, goalView, goalsFor, goalSteps, defaultFields } from './catalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const PORT = env.PORT || 3000;
const XI_KEY = env.ELEVENLABS_API_KEY || '';
const XI_VOICE = env.ELEVENLABS_VOICE_ID || '';
const XI = env.ELEVENLABS_API_BASE || 'https://api.elevenlabs.io';
const DB_FILE = env.DB_FILE || path.join(__dirname, 'data', 'db.json');
const PROD = env.NODE_ENV === 'production';
const num = (v, d) => (Number.isFinite(+v) && v !== '' && v != null ? +v : d);
// Usage limits. Every call is admitted by this server first; the provider also stops each call at CALL_MAX_SECONDS.
const LIMITS = {
  trialSeconds: num(env.TRIAL_SECONDS, 15 * 60),        // free-trial voice allowance per workspace
  callMaxSeconds: num(env.CALL_MAX_SECONDS, 5 * 60),    // longest single call
  minSeconds: 20,                                       // no new call with less than this left
  perWorkspace: num(env.CALLS_PER_WORKSPACE, 2),        // simultaneous calls per workspace
  global: num(env.MAX_CONCURRENT_CALLS, 10),            // simultaneous calls across the whole service
  textPerDay: num(env.TEXT_SESSIONS_PER_DAY, 40),       // dashboard text-chat sessions per workspace per day
  textSeconds: 30 * 60,
};
const SESSION_DAYS = 30;
const TEST = env.NODE_ENV === 'test'; // test-only switches below are ignored outside NODE_ENV=test
const SESSION_SECRET = env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

// ---------- database: one record per row (Postgres) or an atomic local JSON file ----------
const store = await openStore({ databaseUrl: env.DATABASE_URL, pgSsl: env.PGSSL === 'true', file: DB_FILE });
const id = () => crypto.randomBytes(9).toString('base64url');
const withTimeout = (p, ms, msg = 'timeout') => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

export { INDUSTRIES }; // business types, use-cases and fields live in catalog.js

// ---------- auth helpers ----------
const scrypt = promisify(crypto.scrypt); // async, so hashing does not block other requests
async function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: (await scrypt(pw, salt, 64)).toString('hex') };
}
const DUMMY = { salt: '0'.repeat(32), hash: '0'.repeat(128) };
async function checkPassword(pw, user) {
  const u = user?.hash ? user : DUMMY; // same work for unknown emails, so timing does not reveal accounts
  const { hash } = await hashPassword(pw, u.salt);
  return !!user?.hash && crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(u.hash, 'hex'));
}
function getCookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  if (!m) return null;
  try { return decodeURIComponent(m.slice(name.length + 1)); } catch { return null; } // malformed cookie = not signed in
}
const secureFlag = req => (PROD || req.secure ? '; Secure' : '');
function setCookie(req, res, name, value, maxAgeSec, { sameSite = 'Lax', secure = false } = {}) {
  const prev = res.getHeader('Set-Cookie'); const list = prev ? [].concat(prev) : [];
  list.push(`${name}=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=${sameSite}; Max-Age=${maxAgeSec}${secure ? '; Secure' : secureFlag(req)}`);
  res.setHeader('Set-Cookie', list);
}
async function startSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await store.createSession(token, userId, Date.now() + SESSION_DAYS * 864e5);
  setCookie(req, res, 'lv_session', token, SESSION_DAYS * 86400);
}
async function currentUser(req) {
  const token = getCookie(req, 'lv_session');
  if (!token) return null;
  const s = await store.getSession(token);
  return s ? store.getUser(s.userId) : null;
}
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const auth = wrap(async (req, res, next) => {
  const user = await currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please log in.' });
  const ws = await store.getWorkspace(user.workspaceId);
  if (!ws || ws.ownerId !== user.id) return res.status(403).json({ error: 'No access to this workspace.' });
  req.user = user; req.workspace = ws;
  next();
});

// ---------- simple per-instance rate limits ----------
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const h = (hits.get(key) || []).filter(t => t > now - windowMs);
  if (h.length >= max) { hits.set(key, h); return true; }
  h.push(now); hits.set(key, h);
  return false;
}
setInterval(() => { const cut = Date.now() - 3600e3; for (const [k, v] of hits) if (!v.some(t => t > cut)) hits.delete(k); }, 600e3).unref();
// Azure App Service forwards the client address with its port ("1.2.3.4:5678" or "[2001:db8::1]:5678"):
// drop the port, or every new connection would look like a new visitor to the rate limits
const ip = req => String(req.ip || req.socket.remoteAddress || '').replace(/^\[([^\]]+)\]:\d+$/, '$1').replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1');
const NO_LIMITS = TEST && env.LV_TEST_NO_RATE_LIMIT === '1';
const rate = (name, max, windowMs) => (req, res, next) =>
  NO_LIMITS ? next() : limited(`${name}:${ip(req)}`, max, windowMs) ? res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' }) : next();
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
  if (TEST && domain.endsWith('.test')) return null;
  try { const mx = await withTimeout(dns.resolveMx(domain), 4000); if (mx.length) return null; } catch {}
  try { await withTimeout(dns.resolve4(domain), 4000); return null; } catch {}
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
// checks the website address is real, public and actually opens
async function checkWebsite(raw) {
  const v = String(raw || '').trim();
  if (!/^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/.*)?$/i.test(v)) return { error: 'Please enter a valid website, like www.yourcompany.com.' };
  let u;
  try { u = await safeUrl(v); } catch (e) { return { error: e.message === 'Could not find that website.' ? `We couldn't find "${v}". Please check the spelling.` : e.message }; }
  try {
    let page = await fetchPage(u.href);
    if (!page && u.protocol === 'https:') { u = new URL(u.href.replace(/^https:/, 'http:')); page = await fetchPage(u.href); }
    if (!page) return { error: `We couldn't open ${u.hostname}. Please check the website is live and try again.` };
    return { url: page.url };
  } catch (e) { return { error: e instanceof BlockedAddressError ? e.message : `We couldn't open ${u.hostname}.` }; }
}

// ---------- website reader ----------
// every address and every redirect is checked; see lib/safe-fetch.js
async function safeUrl(raw) {
  const u = checkUrl(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
  await resolvePublic(u.hostname);
  return u;
}
const fetchPage = url => safeFetchPage(url, { timeoutMs: 8000 });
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
// bounded crawl: at most maxPages pages, maxAttempts fetches, 4 at a time, finished within deadlineMs
async function readWebsite(startUrl, { maxPages = 12, maxAttempts = 30, concurrency = 4, deadlineMs = 45000 } = {}) {
  const start = await safeUrl(startUrl);
  const host = start.hostname.replace(/^www\./, '');
  const queue = [start.href], seen = new Set(), pages = [];
  const facts = { emails: new Map(), phones: new Map(), address: new Map(), hours: new Map(), contactPage: null };
  const priority = /(about|service|product|solution|pricing|price|contact|team|faq|location|hours|department|doctor|industr|capabilit)/i;
  const stopAt = Date.now() + deadlineMs;
  let attempts = 0;
  const keyOf = u => u.replace(/[#?].*$/, '').replace(/\/$/, '');
  async function worker() {
    while (pages.length < maxPages && attempts < maxAttempts && Date.now() < stopAt) {
      const url = queue.shift();
      if (!url) { if (active === 0) return; await new Promise(r => setTimeout(r, 50)); continue; }
      if (seen.has(keyOf(url))) continue;
      seen.add(keyOf(url)); attempts++; active++;
      let page = null;
      try { page = await safeFetchPage(url, { timeoutMs: Math.min(8000, Math.max(1000, stopAt - Date.now())) }); } catch { page = null; } // blocked hops are skipped
      finally { active--; }
      if (!page || pages.length >= maxPages) continue;
      const { html } = page;
      const { title, desc, lines } = htmlToText(html);
      pages.push({ url, title, desc, lines });
      collectFacts(facts, html, lines, url);
      const links = [...html.matchAll(/href=["']([^"'#]+)["']/gi)].map(m => { try { return new URL(m[1], url); } catch { return null; } })
        .filter(u => u && /^https?:$/.test(u.protocol) && u.hostname.replace(/^www\./, '') === host && !/\.(pdf|jpg|jpeg|png|gif|svg|zip|mp4|webp|css|js|xml)$/i.test(u.pathname))
        .map(u => u.href.replace(/#.*$/, ''));
      links.sort((a, b) => priority.test(b) - priority.test(a));
      for (const l of links.slice(0, 60)) if (!seen.has(keyOf(l)) && queue.length < 200) queue.push(l);
    }
  }
  let active = 0;
  await Promise.all(Array.from({ length: concurrency }, worker));
  // keep the start page first so the summary uses the home page
  pages.sort((a, b) => (a.url === start.href ? -1 : b.url === start.href ? 1 : 0));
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
    return { answer: about?.desc || ws.pages[0]?.desc || `${co}${ws.website ? ` — see our website ${ws.website}` : ''}.`, sources: about ? [{ url: about.url, title: about.title }] : [] };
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
    signal: AbortSignal.timeout(opts.timeoutMs || 20000),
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
      desc: v.labels?.description || v.description || '', preview: v.preview_url || '',
    })),
  };
  return voiceCache.list;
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
    about: `${ws.company} is a ${ind.label.toLowerCase()} business${d.city ? ` in ${d.city}` : ''}.${home?.desc && home.desc.length > 20 ? ' ' + home.desc : ''}`,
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
function aboutFacts(ws) {
  const f = { emails: new Map(), phones: new Map(), address: new Map(), hours: new Map(), contactPage: null };
  // one fact per line or sentence, so "Open every day…. Address: …" is read as two facts
  const lines = String(ws.about || '').split(/\n|(?<=[A-Za-z0-9)][.!])\s+(?=[A-Z])/).map(l => l.trim()).filter(Boolean);
  collectFacts(f, '', lines, '');
  // the owner wrote "Address: …" themselves, so trust it even without a PIN code
  for (const l of lines) { const m = l.match(/^(our )?(address|location)\s*[:\-]\s*(.{5,200})$/i); if (m) f.address.set(m[3].replace(/\.$/, ''), 9); }
  const top = m => [...m.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
  return { pages: [aboutPage(ws)], facts: { emails: top(f.emails).slice(0, 2), phones: top(f.phones).slice(0, 2), address: top(f.address)[0] || '', city: '', hours: top(f.hours)[0] || '', contactPage: null } };
}
// give a workspace its use-case, handbook and fields (new or changed goal)
function applyGoal(ws, goal, note) {
  ws.goal = GOALS[goal] ? goal : (INDUSTRIES[ws.industry] || INDUSTRIES.other).goals[0];
  if (note !== undefined) ws.goalNote = String(note || '').trim().slice(0, 500);
  ws.collect = defaultFields(ws.goal);
  ws.handbook = makeHandbook(ws); ws.handbookCustom = false;
}


// Creates or updates the workspace's provider agent and returns its id.
// The agent only accepts calls with a signed URL from this server (enable_auth), so the server
// decides who may call and for how long. Each call is also capped by the provider at CALL_MAX_SECONDS.
async function syncAgent(ws) {
  if (!XI_KEY) throw new Error('Voice is not switched on.');
  const lang = LANGUAGES[ws.language] ? ws.language : 'en';
  const voiceId = ws.voiceId || XI_VOICE;
  // English agents must use a v2 model, other languages the multilingual v2.5 model
  const tts = { ...(voiceId ? { voice_id: voiceId } : {}), model_id: lang === 'en' ? 'eleven_flash_v2' : 'eleven_flash_v2_5' };
  const conversation_config = {
    agent: { first_message: ws.speaksFirst === false ? '' : ws.firstMessage, language: lang, prompt: { prompt: buildPrompt(ws) } },
    conversation: { max_duration_seconds: LIMITS.callMaxSeconds },
    tts,
  };
  const name = `${ws.company} · AI Receptionist (Leanova) [${ws.id}]`; // the id tag lets a retry find an agent made by a timed-out attempt
  const platform_settings = {
    auth: { enable_auth: true },
    // allow the dashboard's text chat to use the same agent without voice
    overrides: { conversation_config_override: { conversation: { text_only: true } } },
    // the details pulled out of every conversation afterwards
    data_collection: Object.fromEntries((ws.collect || []).map(f => [f.key, { type: 'string', description: f.desc }])),
  };
  let agentId = ws.agentId;
  if (!agentId) {
    try {
      const found = await xi(`/v1/convai/agents?search=${encodeURIComponent(`[${ws.id}]`)}&page_size=5`);
      agentId = (found.agents || []).find(a => String(a.name || '').endsWith(`[${ws.id}]`))?.agent_id || null;
    } catch { /* search is best effort */ }
  }
  if (agentId) {
    await xi(`/v1/convai/agents/${encodeURIComponent(agentId)}`, { method: 'PATCH', body: JSON.stringify({ name, conversation_config, platform_settings }) });
  } else {
    const out = await xi('/v1/convai/agents/create', { method: 'POST', body: JSON.stringify({ name, conversation_config, platform_settings }) });
    agentId = out.agent_id;
  }
  // confirm the agent really exists before anyone is told it is ready
  const check = await xi(`/v1/convai/agents/${encodeURIComponent(agentId)}`);
  if (!check || (check.agent_id && check.agent_id !== agentId)) throw new Error('The voice agent could not be confirmed.');
  return agentId;
}

// Workspace states:
//   reading         reading the website
//   creating-agent  website read, creating the voice agent
//   ready           voice agent created and confirmed (the only state shown as "Agent ready")
//   knowledge-ready website read; voice is not switched on for this service
//   voice-failed    website read, but the voice agent could not be created (retry available)
//   error           the website could not be read
const building = new Set();
// Raised whenever syncAgent's settings change, so agents made earlier are updated at start-up.
// Version 1: calls need a signed URL from this server (enable_auth) and each call has a length cap.
const AGENT_CONFIG_VERSION = 1;
// Agents created before version 1 still accept calls without the server's limits. Update them, one at a time.
async function updateOlderAgents() {
  if (!XI_KEY) return;
  let updated = 0, failed = 0;
  for (const wsId of await store.listWorkspaceIds()) {
    const ws = await store.getWorkspace(wsId);
    if (!ws?.agentId || !ws.pages?.length || (ws.agentConfigVersion || 0) >= AGENT_CONFIG_VERSION) continue;
    // workspaces from before use cases existed get the default one, as /api/me does
    if (!ws.goal) await store.updateWorkspace(wsId, w => { applyGoal(w); w.knowledge = w.knowledge || []; });
    await buildWorkspace(wsId, { readSite: false });
    (await store.getWorkspace(wsId))?.agentConfigVersion >= AGENT_CONFIG_VERSION ? updated++ : failed++;
  }
  if (updated || failed) console.log(`Updated older voice agents: ${updated} done, ${failed} failed (failed ones show "Try again" to their owner).`);
}
async function buildWorkspace(wsId, { readSite = true } = {}) {
  if (building.has(wsId)) return;
  building.add(wsId);
  try {
    let ws = await store.updateWorkspace(wsId, w => { w.status = readSite ? 'reading' : 'creating-agent'; w.error = null; });
    if (!ws) return;
    if (readSite) {
      let out;
      if (!ws.website) out = aboutFacts(ws); // no website: the owner's own description is the page
      else try { out = await readWebsite(ws.website); }
      catch (e) {
        await store.updateWorkspace(wsId, w => { w.status = w.pages?.length ? (!w.goal ? 'choose-goal' : w.agentId && XI_KEY ? 'ready' : 'voice-failed') : 'error'; w.error = e.message; if (w.status === 'ready') w.error = 'Could not read the website again: ' + e.message; });
        return;
      }
      ws = await store.updateWorkspace(wsId, w => { w.pages = out.pages; w.facts = out.facts; w.status = !w.goal ? 'choose-goal' : XI_KEY ? 'creating-agent' : 'knowledge-ready'; });
      if (!ws.goal) return; // the owner picks what the agent does on /setup, then we build it
    }
    if (!XI_KEY) { await store.updateWorkspace(wsId, w => { w.status = 'knowledge-ready'; w.readyAt = Date.now(); }); return; }
    try {
      const agentId = await syncAgent(ws);
      await store.updateWorkspace(wsId, w => { w.agentId = agentId; w.status = 'ready'; w.error = null; w.readyAt = Date.now(); w.agentConfigVersion = AGENT_CONFIG_VERSION; });
    } catch (e) {
      console.error('Voice agent setup failed for', wsId, e.message);
      await store.updateWorkspace(wsId, w => { w.status = 'voice-failed'; w.error = 'Your voice agent could not be created. Please try again.'; w.providerError = e.message.slice(0, 300); });
    }
  } catch (e) {
    console.error('Workspace build failed for', wsId, e);
  } finally { building.delete(wsId); }
}
const voiceReady = ws => !!(XI_KEY && ws.status === 'ready' && ws.agentId);

// ---------- app ----------
const app = express();
if (PROD || env.TRUST_PROXY) app.set('trust proxy', 1); // Azure App Service (and most hosts) sit behind one proxy
app.disable('x-powered-by');
app.use((req, res, next) => {
  if (PROD) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
  if (req.path !== '/leanova-call.js' && !req.path.startsWith('/api/call/')) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net blob: data:",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob: data: https:",
      "worker-src 'self' blob: data:",
      "connect-src 'self' https: wss:",
      "frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'",
    ].join('; '));
  }
  next();
});
app.use(express.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// "Sign in with Google / Microsoft / Apple": each on only when its settings are present.
// Leanova Voice's own registration with each provider, so its login is separate from every other product.
const PROVIDERS = new Map(providerConfigs(env).map(c => [c.key, createProvider(c)]));
const signed = signer(SESSION_SECRET);
const providerList = () => [...PROVIDERS.values()].map(p => ({ key: p.key, label: p.label }));

app.get('/api/config', (req, res) => res.json({
  voiceEnabled: !!XI_KEY,
  industries: Object.fromEntries(Object.entries(INDUSTRIES).map(([k, v]) => [k, { label: v.label, icon: v.icon }])),
  goals: Object.fromEntries(Object.keys(INDUSTRIES).map(k => [k, goalsFor(k)])),
  languages: LANGUAGES, fieldInfo: FIELD_INFO,
  signIn: providerList(),
  trialMinutes: Math.round(LIMITS.trialSeconds / 60), callMaxMinutes: Math.max(1, Math.round(LIMITS.callMaxSeconds / 60)),
}));

// live field checks for the forms (email / website)
app.post('/api/check', rate('check', 30, 60e3), wrap(async (req, res) => {
  const b = req.body || {};
  if (b.email !== undefined) return res.json({ error: await checkEmail(String(b.email).trim().toLowerCase()) });
  if (b.website !== undefined) { const w = await checkWebsite(b.website); return res.json({ error: w.error || null }); }
  res.json({ error: null });
}));

// Book a demo
app.post('/api/demo', rate('demo', 5, 3600e3), wrap(async (req, res) => {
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
  await store.addLead(lead);
  console.log('New demo request:', lead.id);
  res.json({ ok: true });
}));

// Sign up (Try for free): creates account + workspace, then reads the website in the background.
// With provider sign-in, the verified identity replaces the password.
app.post('/api/signup', rate('signup', 5, 3600e3), wrap(async (req, res) => {
  const b = req.body || {};
  const pending = signed.unsign(getCookie(req, 'lv_pending'));
  const name = String(b.name || '').trim(), email = pending?.email || String(b.email || '').trim().toLowerCase();
  const company = String(b.company || '').trim(), website = String(b.website || '').trim();
  const noWebsite = b.noWebsite === true || b.noWebsite === 'on', about = String(b.about || '').trim();
  if (!name || !company || (!website && !noWebsite)) return res.status(400).json({ error: 'Please fill in all fields.', ...(!website && !noWebsite && name && company ? { field: 'website' } : {}) });
  if (!NAME_RE.test(name)) return res.status(400).json({ error: 'Please enter your full name (letters only).', field: 'name' });
  const emailErr = await checkEmail(email);
  if (emailErr) return res.status(400).json({ error: emailErr, field: 'email' });
  if (!pending) { const pwErr = passwordError(String(b.password || '')); if (pwErr) return res.status(400).json({ error: pwErr, field: 'password' }); }
  if (company.length < 2 || company.length > 80 || !/[a-z0-9]/i.test(company)) return res.status(400).json({ error: 'Please enter your business name.', field: 'company' });
  if (b.industry !== undefined && b.industry !== '' && !INDUSTRIES[b.industry]) return res.status(400).json({ error: 'Please choose your type of business.', field: 'industry' });
  if (await store.findUserByEmail(email)) return res.status(400).json({ error: 'An account with this email already exists. Please log in.', field: 'email' });
  let siteUrl = '';
  if (noWebsite) {
    if (about.length < 40) return res.status(400).json({ error: 'Please describe your business in a few lines (at least 40 characters): what you offer, timings, address and phone.', field: 'about' });
  } else {
    const site = await checkWebsite(website);
    if (site.error) return res.status(400).json({ error: site.error, field: 'website' });
    siteUrl = site.url;
  }
  const industry = INDUSTRIES[b.industry] ? b.industry : 'hospital-clinic';
  const ws = {
    id: id(), company, website: siteUrl, about: noWebsite ? about.slice(0, 12000) : '', industry, created: Date.now(), status: 'reading', pages: [], details: {},
    agentName: 'Ava', firstMessage: `Hi, thanks for calling ${company}! This is Ava, your AI assistant. How can I help you today?`,
    extraInstructions: '', agentId: null, checklist: {}, plan: 'trial', paused: false,
    goal: null, language: 'en', speaksFirst: true, knowledge: [],
  };
  // the sign-up page asks for the use case on /setup; other clients get the recommended one straight away
  if (b.askGoal !== true) applyGoal(ws);
  const user = { id: id(), name, email, ...(pending ? {} : await hashPassword(String(b.password))), workspaceId: ws.id, created: Date.now() };
  ws.ownerId = user.id;
  try { await store.createAccount(user, ws); } // the database refuses a second account with the same email
  catch (e) { if (e instanceof EmailTakenError) return res.status(400).json({ error: e.message, field: 'email' }); throw e; }
  if (pending) { await store.linkIdentity(user.id, pending.iss, pending.sub, pending.provider); setCookie(req, res, 'lv_pending', '', 0); }
  await startSession(req, res, user.id);
  res.json({ ok: true });
  buildWorkspace(ws.id);
}));

app.post('/api/login', wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const key = `login:${ip(req)}:${email}`;
  if (!NO_LIMITS && ((hits.get(key) || []).filter(t => t > Date.now() - 15 * 60e3).length >= 10 || limited(`login-ip:${ip(req)}`, 60, 15 * 60e3)))
    return res.status(429).json({ error: 'Too many attempts. Please wait 15 minutes and try again.' });
  const user = await store.findUserByEmail(email);
  if (!(await checkPassword(String(req.body?.password || ''), user))) {
    limited(key, 10, 15 * 60e3); // count the failure
    return res.status(400).json({ error: user && !user.hash ? 'This account has no password. Use the sign-in button you signed up with.' : 'Wrong email or password.' });
  }
  await startSession(req, res, user.id);
  res.json({ ok: true });
}));
app.post('/api/logout', wrap(async (req, res) => {
  const t = getCookie(req, 'lv_session');
  if (t) await store.deleteSession(t);
  setCookie(req, res, 'lv_session', '', 0);
  res.json({ ok: true });
}));

// ---------- sign in with Google / Microsoft / Apple ----------
const baseUrl = req => (env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
const callbackUrl = (req, p) => p.configuredRedirect || `${baseUrl(req)}/auth/${p.key}/callback`;
const fail = (res, msg, to = '/login') => res.redirect(to + '?error=' + encodeURIComponent(msg));

// /auth/google/start, /auth/microsoft/start, /auth/apple/start   (?link=1 connects it to the account that is logged in)
app.get('/auth/:provider/start', rate('signin', 20, 15 * 60e3), wrap(async (req, res) => {
  const p = PROVIDERS.get(req.params.provider);
  if (!p) return res.redirect('/login');
  const me = req.query.link ? await currentUser(req) : null;
  if (req.query.link && !me) return fail(res, 'Please log in first.');
  const redirectUri = callbackUrl(req, p);
  const b = await p.begin(redirectUri);
  const value = signed.sign({ provider: p.key, state: b.state, nonce: b.nonce, verifier: b.verifier, redirectUri, link: me?.id || null, exp: Date.now() + 10 * 60e3 });
  // Apple answers with a POST from its own site, which only carries SameSite=None cookies
  setCookie(req, res, 'lv_signin', value, 600, p.formPost ? { sameSite: 'None', secure: true } : {});
  res.redirect(b.url);
}));

const finishSignIn = wrap(async (req, res) => {
  const p = PROVIDERS.get(req.params.provider);
  if (!p) return res.redirect('/login');
  const t = signed.unsign(getCookie(req, 'lv_signin'));
  setCookie(req, res, 'lv_signin', '', 0, p.formPost ? { sameSite: 'None', secure: true } : {});
  let who;
  // only Apple answers with a POST; the others must use GET
  if ((req.method === 'POST') !== p.formPost) return res.redirect('/login');
  try { who = await p.finish(req.method === 'POST' ? req.body || {} : req.query, t); }
  catch (e) { console.warn(`${p.label} sign-in failed:`, e.message); return fail(res, e.message); }
  if (t.link) { // connecting a sign-in button to an existing account
    try { await store.linkIdentity(t.link, who.iss, who.sub, p.key); } catch (e) { return fail(res, e.message, '/app'); }
    return res.redirect('/app?connected=' + p.key);
  }
  const user = await store.findUserByIdentity(who.iss, who.sub);
  if (user) { await startSession(req, res, user.id); return res.redirect('/app'); }
  if (!who.email) return fail(res, `${p.label} did not share an email address. Please allow email access and try again.`);
  // never join a sign-in to an existing account by email alone; the owner connects it after logging in
  if (await store.findUserByEmail(who.email))
    return fail(res, `An account with ${who.email} already exists. Log in with your password, then connect ${p.label} from your dashboard.`);
  // new person: remember the verified sign-in for 30 minutes while they add their company details
  setCookie(req, res, 'lv_pending', signed.sign({ provider: p.key, label: p.label, iss: who.iss, sub: who.sub, email: who.email, name: who.name, exp: Date.now() + 30 * 60e3 }), 1800);
  res.redirect('/signup?provider=' + p.key);
});
app.get('/auth/:provider/callback', finishSignIn);
app.post('/auth/:provider/callback', express.urlencoded({ extended: false, limit: '20kb' }), finishSignIn);

app.get('/api/signup/pending', (req, res) => {
  const pnd = signed.unsign(getCookie(req, 'lv_pending'));
  res.json(pnd ? { email: pnd.email, name: pnd.name, label: pnd.label } : {});
});

// ---------- workspace ----------
async function usageView(ws) {
  const u = await store.usage(ws.id);
  return { usedSeconds: u.usedSeconds, allowanceSeconds: LIMITS.trialSeconds, remainingSeconds: Math.max(0, LIMITS.trialSeconds - u.usedSeconds), openCalls: u.openVoice };
}
function wsView(ws) {
  const { pages, providerError, ...rest } = ws;
  return {
    ...rest, voiceReady: voiceReady(ws), industryLabel: INDUSTRIES[ws.industry]?.label, effective: details(ws), defaultHours: DEFAULT_HOURS,
    voiceName: ws.voiceName || (voiceCache.list.find(v => v.id === XI_VOICE) || {}).name || '',
    goalInfo: ws.goal ? goalView(ws.goal, ws.industry) : null, goals: goalsFor(ws.industry), allGoals: goalsFor(ws.industry, true),
    summary: ['choose-goal', 'creating-agent', 'ready', 'knowledge-ready', 'voice-failed'].includes(ws.status) ? siteSummary(ws) : null,
    pages: (pages || []).map(p => ({ url: p.url, title: p.title, desc: p.desc, chars: p.text.length })),
  };
}
app.get('/api/me', auth, wrap(async (req, res) => {
  let ws = req.workspace;
  // workspaces made before contact/hours extraction existed: refresh them once
  if (!ws.facts && ws.status === 'ready' && !building.has(ws.id)) buildWorkspace(ws.id);
  // workspaces made before use-cases existed: give them the recommended one
  if (!ws.goal && ['ready', 'knowledge-ready', 'voice-failed'].includes(ws.status)) ws = await store.updateWorkspace(ws.id, w => { applyGoal(w); w.knowledge = w.knowledge || []; });
  res.json({ user: publicUser(req.user), workspace: wsView(ws), voiceEnabled: !!XI_KEY, usage: await usageView(ws), signIn: { available: providerList(), connected: await store.listIdentityProviders(req.user.id), hasPassword: !!req.user.hash } });
}));

app.post('/api/workspace/rebuild', auth, (req, res) => {
  if (building.has(req.workspace.id)) return res.status(409).json({ error: 'Already working on it.' });
  buildWorkspace(req.workspace.id); res.json({ ok: true });
});
// retry only the voice agent (after "voice-failed")
app.post('/api/workspace/retry-voice', auth, (req, res) => {
  const ws = req.workspace;
  if (!XI_KEY) return res.status(400).json({ error: 'Voice is not switched on.' });
  if (!ws.pages?.length) return res.status(400).json({ error: 'Read your website first.' });
  if (building.has(ws.id)) return res.status(409).json({ error: 'Already working on it.' });
  buildWorkspace(ws.id, { readSite: false }); res.json({ ok: true });
});

// push the latest settings to the voice agent; keeps the workspace state honest
async function pushAgent(wsId) {
  let ws = await store.getWorkspace(wsId);
  if (!XI_KEY || !ws.pages?.length || !ws.goal || building.has(ws.id)) return { ws };
  try {
    const agentId = await syncAgent(ws);
    ws = await store.updateWorkspace(ws.id, w => { w.agentId = agentId; w.status = 'ready'; w.error = null; w.readyAt = w.readyAt || Date.now(); w.agentConfigVersion = AGENT_CONFIG_VERSION; });
    return { ws };
  } catch (e) {
    console.error('Agent update failed for', ws.id, e.message);
    if (!voiceReady(ws)) ws = await store.updateWorkspace(ws.id, w => { w.status = 'voice-failed'; w.error = 'Your voice agent could not be created. Please try again.'; w.providerError = e.message.slice(0, 300); });
    return { ws, failed: true };
  }
}

// setup step 2: the owner picks what the agent should do, then we build it
app.post('/api/workspace/setup', auth, wrap(async (req, res) => {
  const b = req.body || {};
  let ws = req.workspace;
  if (!['choose-goal', 'ready', 'knowledge-ready', 'voice-failed'].includes(ws.status) || !ws.pages?.length || building.has(ws.id)) return res.status(409).json({ error: 'Still reading about your business. Please wait a few seconds.' });
  if (!GOALS[b.goal]) return res.status(400).json({ error: 'Please choose what your agent should do.', field: 'goal' });
  if (String(b.note || '').length > 500) return res.status(400).json({ error: 'Please keep this under 500 characters.', field: 'note' });
  ws = await store.updateWorkspace(ws.id, w => { applyGoal(w, b.goal, b.note); w.status = XI_KEY ? 'creating-agent' : 'knowledge-ready'; if (!XI_KEY) w.readyAt = Date.now(); });
  if (XI_KEY) await voices().catch(() => {});
  const out = await pushAgent(ws.id);
  res.json({ ok: true, workspace: wsView(out.ws), agent: agentSummary(out.ws), ...(out.failed ? { warning: 'Your voice agent could not be created yet. Open "Your agent" and press Try again.' } : {}) });
}));

app.get('/api/voices', auth, wrap(async (req, res) => {
  try { res.json({ voices: await voices(), selected: req.workspace.voiceId || XI_VOICE || '' }); }
  catch (e) { console.error('Voice list failed:', e.message); res.status(502).json({ error: 'Could not load voices right now. Please try again.' }); }
}));

app.patch('/api/workspace/agent', auth, wrap(async (req, res) => {
  const b = req.body || {};
  const bad = (field, error) => res.status(400).json({ error, field });
  if (b.agentName !== undefined && !/^[\p{L}][\p{L} .'-]{1,29}$/u.test(String(b.agentName).trim())) return bad('agentName', 'Agent name should be 2–30 letters, like "Ava".');
  if (b.firstMessage !== undefined) { const g = String(b.firstMessage).trim(); if (g.length < 10 || g.length > 300) return bad('firstMessage', 'Greeting should be between 10 and 300 characters.'); }
  if (b.phone !== undefined && phoneError(b.phone)) return bad('phone', phoneError(b.phone));
  if (b.email !== undefined && String(b.email).trim() && !emailOk(String(b.email).trim())) return bad('email', 'Please enter a valid email address, like hello@company.com.');
  if (b.hours !== undefined && String(b.hours).length > 200) return bad('hours', 'Please keep opening hours short (under 200 characters).');
  if (b.handbook !== undefined && (String(b.handbook).trim().length < 50 || String(b.handbook).length > 12000)) return bad('handbook', 'The handbook should be between 50 and 12,000 characters.');
  if (b.language !== undefined && !LANGUAGES[b.language]) return bad('language', 'Please choose a language from the list.');
  if (b.goal !== undefined && !GOALS[b.goal]) return bad('goal', 'Please choose a use case from the list.');
  let voiceName;
  if (b.voiceId !== undefined && b.voiceId) {
    const v = (await voices().catch(() => [])).find(x => x.id === b.voiceId);
    if (!v) return bad('voiceId', 'That voice is not available.');
    voiceName = v.name;
  }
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
  await store.updateWorkspace(req.workspace.id, w => {
    const regen = !w.handbookCustom && (b.agentName !== undefined || b.industry !== undefined || b.goal !== undefined);
    if (b.agentName !== undefined) {
      const oldName = w.agentName, newName = String(b.agentName).trim();
      // keep the greeting in step with a renamed agent
      if (b.firstMessage === undefined || String(b.firstMessage).trim() === w.firstMessage) b.firstMessage = w.firstMessage.split(oldName).join(newName);
      else b.firstMessage = String(b.firstMessage).split(oldName).join(newName);
      w.agentName = newName;
    }
    if (b.firstMessage !== undefined) w.firstMessage = String(b.firstMessage).trim().slice(0, 300);
    if (b.speaksFirst !== undefined) w.speaksFirst = b.speaksFirst !== false && b.speaksFirst !== 'false';
    if (b.extraInstructions !== undefined) w.extraInstructions = String(b.extraInstructions).slice(0, 4000);
    if (b.industry && INDUSTRIES[b.industry]) w.industry = b.industry;
    if (b.language !== undefined) w.language = b.language;
    if (b.voiceId !== undefined) { w.voiceId = b.voiceId || ''; w.voiceName = voiceName || ''; }
    if (b.goal !== undefined && b.goal !== w.goal) { w.goal = b.goal; if (collect === undefined) w.collect = defaultFields(b.goal); }
    if (collect !== undefined) w.collect = collect;
    if (b.resetHandbook) { w.handbook = makeHandbook(w); w.handbookCustom = false; }
    else if (b.handbook !== undefined && String(b.handbook).trim() !== String(w.handbook || '').trim()) { w.handbook = String(b.handbook).trim(); w.handbookCustom = true; }
    else if (regen || !w.handbook) w.handbook = makeHandbook(w);
    w.details = w.details || {};
    for (const k of ['hours', 'phone', 'email', 'address']) if (b[k] !== undefined) w.details[k] = String(b[k]).trim().slice(0, 300);
  });
  const out = await pushAgent(req.workspace.id);
  if (out.failed) return res.status(502).json({ error: 'Your settings are saved, but the voice agent could not be updated. Please try again in a minute.', workspace: wsView(out.ws) });
  res.json({ ok: true, workspace: wsView(out.ws) });
}));

// extra knowledge: notes / FAQs typed by the owner, or another web page to read
app.post('/api/workspace/knowledge', auth, rate('knowledge', 30, 3600e3), wrap(async (req, res) => {
  const b = req.body || {};
  if ((req.workspace.knowledge || []).length >= 30) return res.status(400).json({ error: 'You can add up to 30 knowledge items.' });
  let item;
  if (b.type === 'url') {
    const w = await checkWebsite(b.url);
    if (w.error) return res.status(400).json({ error: w.error, field: 'url' });
    let html = null;
    try { html = (await fetchPage(w.url))?.html; } catch { /* reported below */ }
    const t = html && htmlToText(html);
    if (!t || !t.lines.length) return res.status(400).json({ error: 'We could not read any text on that page.', field: 'url' });
    item = { id: id(), type: 'url', url: w.url, title: t.title || w.url, text: t.lines.join('\n').slice(0, 12000) };
  } else {
    const title = String(b.title || '').trim(), text = String(b.text || '').trim();
    if (title.length < 2 || title.length > 100) return res.status(400).json({ error: 'Please give it a short title, like "Menu" or "Parking".', field: 'title' });
    if (text.length < 10 || text.length > 12000) return res.status(400).json({ error: 'Please add the details (10 to 12,000 characters).', field: 'text' });
    item = { id: id(), type: 'text', title, text };
  }
  await store.updateWorkspace(req.workspace.id, w => { w.knowledge = [...(w.knowledge || []), item]; });
  const out = await pushAgent(req.workspace.id);
  res.json({ ok: true, workspace: wsView(out.ws) });
}));
app.delete('/api/workspace/knowledge/:kid', auth, wrap(async (req, res) => {
  await store.updateWorkspace(req.workspace.id, w => { w.knowledge = (w.knowledge || []).filter(k => k.id !== req.params.kid); });
  const out = await pushAgent(req.workspace.id);
  res.json({ ok: true, workspace: wsView(out.ws) });
}));

app.post('/api/workspace/checklist', auth, wrap(async (req, res) => {
  const k = String(req.body?.key || '').slice(0, 20);
  if (/^[a-z]+$/.test(k)) await store.updateWorkspace(req.workspace.id, w => { w.checklist = { ...(w.checklist || {}), [k]: true }; });
  res.json({ ok: true });
}));

app.post('/api/ask', auth, wrap(async (req, res) => {
  const ws = req.workspace;
  if (!ws.pages?.length) return res.json({ answer: 'I am still reading about your business. Give me a few seconds…', sources: [] });
  if (!ws.checklist?.asked) await store.updateWorkspace(ws.id, w => { w.checklist = { ...(w.checklist || {}), asked: true }; });
  res.json(answerFromSite(ws, String(req.body?.question || '').slice(0, 500)));
}));

app.get('/api/conversations', auth, wrap(async (req, res) => {
  const ws = req.workspace;
  if (!XI_KEY || !ws.agentId) return res.json({ conversations: [] });
  try {
    const out = await xi(`/v1/convai/conversations?agent_id=${encodeURIComponent(ws.agentId)}&page_size=50`);
    res.json({ conversations: (out.conversations || []).filter(c => !c.agent_id || c.agent_id === ws.agentId) });
  } catch (e) { console.error('List conversations failed:', e.message); res.status(502).json({ error: 'Could not load conversations. Please try again.' }); }
}));
app.get('/api/conversations/:cid', auth, wrap(async (req, res) => {
  const ws = req.workspace;
  if (!XI_KEY || !ws.agentId) return res.status(404).json({ error: 'Not found' });
  try {
    const out = await xi(`/v1/convai/conversations/${encodeURIComponent(req.params.cid)}`);
    // only show a transcript the provider says belongs to this workspace's agent; anything else is refused
    if (!out || out.agent_id !== ws.agentId) return res.status(404).json({ error: 'Not found' });
    res.json(out);
  } catch (e) { console.error('Get conversation failed:', e.message); res.status(502).json({ error: 'Could not load this conversation.' }); }
}));

// public share page data: /talk/<workspaceId>
app.get('/api/public/:wid', wrap(async (req, res) => {
  const ws = await store.getWorkspace(req.params.wid);
  if (!ws) return res.status(404).json({ error: 'Not found' });
  res.json({ company: ws.company, agentName: ws.agentName, industryLabel: INDUSTRIES[ws.industry]?.label, available: voiceReady(ws) && !ws.paused });
}));
app.get('/talk/:wid', (req, res) => res.sendFile(path.join(__dirname, 'public', 'talk.html')));

// ---------- calls: every call is admitted, limited and settled here ----------
const selfOrigin = req => `${req.protocol}://${req.get('host')}`;
function allowedOrigins(req, ws) {
  const set = new Set([selfOrigin(req)]);
  try {
    const u = new URL(ws.website), bare = u.hostname.replace(/^www\./, '');
    for (const h of [bare, 'www.' + bare]) for (const p of ['https:', 'http:']) set.add(`${p}//${h}`);
  } catch {}
  for (const o of ws.allowedOrigins || []) set.add(o);
  return set;
}
// the embed runs on the business's own website, so these two endpoints answer cross-origin requests
function cors(req, res) {
  if (req.headers.origin) { res.setHeader('Access-Control-Allow-Origin', req.headers.origin); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
app.options(['/api/call/start', '/api/call/end'], (req, res) => { cors(req, res); res.sendStatus(204); });

const REFUSED = {
  allowance: 'The free trial minutes for this agent are used up. Please contact the business directly.',
  busy: 'This agent is already on the maximum number of calls. Please try again in a few minutes.',
  capacity: 'All lines are busy right now. Please try again in a few minutes.',
  'text-limit': 'Daily chat limit reached. Quick answers from your website are still available.',
};
app.post('/api/call/start', rate('call', 20, 3600e3), wrap(async (req, res) => {
  cors(req, res);
  const b = req.body || {};
  const kind = b.kind === 'text' ? 'text' : 'voice';
  let ws = b.workspaceId ? await store.getWorkspace(String(b.workspaceId)) : b.agentId ? await store.findWorkspaceByAgentId(String(b.agentId)) : null;
  if (!ws) return res.status(404).json({ error: 'This agent was not found.' });
  if (kind === 'text') {
    const me = await currentUser(req); // text chat is the owner's dashboard test only
    if (!me || me.workspaceId !== ws.id || req.headers.origin !== selfOrigin(req)) return res.status(403).json({ error: 'Please log in.' });
  } else if (!allowedOrigins(req, ws).has(req.headers.origin || '')) {
    return res.status(403).json({ error: 'Calls to this agent are not allowed from this website.' });
  }
  if (!voiceReady(ws)) return res.status(409).json({ error: 'This agent is not live yet.' });
  if (ws.paused) return res.status(403).json({ error: 'This agent is paused.' });
  const r = await store.reserveCall({ id: id() + id(), workspaceId: ws.id, kind, ...LIMITS, allowanceSeconds: LIMITS.trialSeconds });
  if (!r.ok) return res.status(429).json({ error: REFUSED[r.reason] || 'Calls are not available right now.', reason: r.reason });
  try {
    const out = await xi(`/v1/convai/conversation/get-signed-url?agent_id=${encodeURIComponent(ws.agentId)}`, { timeoutMs: 10000 });
    if (!out.signed_url) throw new Error('No signed URL');
    res.json({ sessionId: r.call.id, signedUrl: out.signed_url, maxSeconds: r.call.maxSeconds });
  } catch (e) {
    await store.settleCall(r.call.id, 0); // nothing started, release the reservation
    console.error('Signed URL failed for', ws.id, e.message);
    res.status(502).json({ error: 'The call could not be started. Please try again.' });
  }
}));
// sendBeacon (used when the page closes) posts text/plain, so that is accepted here too
app.post('/api/call/end', express.text({ type: 'text/plain', limit: '2kb' }), rate('callend', 60, 3600e3), wrap(async (req, res) => {
  cors(req, res);
  let b = req.body || {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  const call = await store.getCall(String(b.sessionId || ''));
  if (!call) return res.status(404).json({ error: 'Not found' });
  const cid = String(b.conversationId || '').slice(0, 120);
  if (cid && /^[\w-]+$/.test(cid)) await store.setCallConversation(call.id, cid);
  settleOne(call.id).catch(e => console.warn('Settle later:', e.message));
  res.json({ ok: true });
}));

// Settles a call from the provider's own record, exactly once.
// Until then the full reservation counts against the allowance, so late or missing reports never allow extra calls.
async function settleOne(callId) {
  const call = await store.getCall(callId);
  if (!call || call.status !== 'open') return;
  const now = Date.now();
  const expired = now > call.started + (call.maxSeconds + 120) * 1000;
  if (call.kind === 'text') { if (expired) await store.settleCall(call.id, 0); return; }
  const ws = await store.getWorkspace(call.workspaceId);
  if (!ws?.agentId || !XI_KEY) { if (expired) await store.settleCall(call.id, call.maxSeconds); return; }
  let cid = call.conversationId;
  if (!cid) {
    if (now < call.started + 60e3) return;
    // find the conversation this admission started (signed URLs are only valid for 15 minutes)
    const list = await xi(`/v1/convai/conversations?agent_id=${encodeURIComponent(ws.agentId)}&page_size=50`);
    const from = call.started / 1000 - 5, to = call.started / 1000 + 15 * 60;
    const cands = (list.conversations || []).filter(c => (!c.agent_id || c.agent_id === ws.agentId) && c.start_time_unix_secs >= from && c.start_time_unix_secs <= to)
      .sort((a, b) => a.start_time_unix_secs - b.start_time_unix_secs);
    for (const c of cands) if (await store.setCallConversation(call.id, c.conversation_id)) { cid = c.conversation_id; break; }
    if (!cid) { if (now > call.started + 16 * 60e3) await store.settleCall(call.id, 0); return; } // nothing started
  }
  const conv = await xi(`/v1/convai/conversations/${encodeURIComponent(cid)}`);
  const startSec = conv?.metadata?.start_time_unix_secs;
  if (!conv || conv.agent_id !== ws.agentId || (startSec && startSec < call.started / 1000 - 5)) {
    await store.settleCall(call.id, call.maxSeconds); // the reported conversation is not this call: charge the full reservation
    return;
  }
  if (['done', 'failed'].includes(conv.status)) await store.settleCall(call.id, conv.metadata?.call_duration_secs ?? call.maxSeconds);
  else if (now > call.started + (call.maxSeconds + 600) * 1000) await store.settleCall(call.id, call.maxSeconds);
}
let sweeping = false;
setInterval(async () => {
  if (sweeping) return; sweeping = true;
  try { for (const c of await store.openCalls()) await settleOne(c.id).catch(e => console.warn('Settle later:', c.id, e.message)); }
  finally { sweeping = false; }
}, num(env.SETTLE_INTERVAL_MS, 30000)).unref();

app.use((err, req, res, next) => {
  console.error('Request failed:', req.method, req.path, err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

voices().catch(() => {}); // warm the voice list so names show straight away
const HOST = env.HOST || undefined;
setTimeout(() => updateOlderAgents().catch(e => console.error('Updating older agents failed:', e.message)), 2000).unref();
app.listen(PORT, HOST, () => console.log(`Leanova Voice running on http://localhost:${PORT}  (voice agents: ${XI_KEY ? 'ON' : 'OFF — add ELEVENLABS_API_KEY to .env'}; database: ${env.DATABASE_URL ? 'Postgres' : 'local file'}; sign-in buttons: ${providerList().map(p => p.label).join(', ') || 'none'})`));
