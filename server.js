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

// ---------- industries (Leanova's 6 domains) ----------
export const INDUSTRIES = {
  'hospital-clinic': {
    label: 'Hospital & Clinic',
    tasks: 'book, confirm and reschedule patient appointments; answer questions about departments, doctors, timings, location and services; collect new patient details (name, phone, reason for visit)',
    urgent: 'If the caller describes a medical emergency (chest pain, breathing trouble, heavy bleeding, unconscious person), tell them to call the local emergency number right away and offer to connect them to staff.',
  },
  veterinary: {
    label: 'Veterinary',
    tasks: 'book and reschedule pet appointments; answer questions about services, vaccinations, timings and location; collect owner name, phone, pet name, species and reason for visit',
    urgent: 'If the pet is in danger (poisoning, not breathing, severe injury, heavy bleeding), tell the owner to come in or go to the nearest emergency vet immediately and offer to connect them to staff.',
  },
  manufacturing: {
    label: 'Industrial Manufacturing',
    tasks: 'answer questions about products, capabilities, certifications and lead times; take RFQ / quote requests (company, contact, part or product, quantity, deadline); route order-status and supplier calls',
    urgent: 'If the caller reports a safety incident or a line-down situation, take their details and mark it URGENT for the team.',
  },
  'electronics-manufacturing': {
    label: 'Electronics Manufacturing',
    tasks: 'answer questions about PCB / assembly / testing services, capabilities and certifications; take quote requests (company, contact, product, quantity, files available, deadline); handle order-status questions',
    urgent: 'If a customer reports a quality escape or a production stoppage, take their details and mark it URGENT for the team.',
  },
  'distribution-warehousing': {
    label: 'Distribution & Warehousing',
    tasks: 'answer questions about storage, fulfilment, shipping and service areas; take new-customer enquiries (company, volume, product type, locations); handle delivery / pickup status questions and schedule dock appointments',
    urgent: 'If the caller reports a missed critical delivery or damaged goods, take their details and mark it URGENT for the team.',
  },
  packaging: {
    label: 'Packaging',
    tasks: 'answer questions about packaging products, materials, custom printing, minimum order quantities and lead times; take quote and sample requests (company, contact, product, size, quantity, deadline)',
    urgent: 'If a customer reports a wrong or late shipment holding up their production, take their details and mark it URGENT for the team.',
  },
};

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
const ip = req => req.ip || req.socket.remoteAddress || '';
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
  for (const m of html.matchAll(/mailto:([^"'?\s>]+)/gi)) bump(f.emails, decodeURIComponent(m[1]).toLowerCase(), 3);
  for (const m of html.matchAll(/tel:([+\d][\d\s().-]{6,})/gi)) bump(f.phones, m[1].trim(), 3);
  const text = lines.join('\n');
  for (const m of text.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)) if (!/\.(png|jpg|jpeg|gif|webp|svg)$/i.test(m[0])) bump(f.emails, m[0].toLowerCase());
  for (const m of text.matchAll(/(?:\+\d{1,3}[\s-]?)?(?:\(?\d{2,5}\)?[\s-]?)?\d{3,5}[\s-]?\d{4,5}/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 13 && !/^(19|20)\d{2}/.test(m[0].trim())) bump(f.phones, m[0].trim());
  }
  for (const l of lines) {
    if (l.length > 220) continue;
    if (/\b\d{6}\b|\b\d{5}(-\d{4})?\b/.test(l) && /(road|rd\b|street|st\b|floor|nagar|colony|sector|suite|avenue|lane|block|plot|building|tower|complex|hyderabad|bangalore|bengaluru|chennai|mumbai|delhi|pune|india|telangana|usa|uk)/i.test(l)) bump(f.address, l, /contact|about/i.test(url) ? 2 : 1);
    if (/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/i.test(l) && /\d{1,2}(:\d{2})?\s*(am|pm)|\d{1,2}:\d{2}|24\s*\/\s*7|24 hours/i.test(l)) bump(f.hours, l);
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
    contactPage: f.contactPage || ws.website,
  };
}

// ---------- quick answers (used when the AI chat is not available) ----------
const STOP = new Set('the a an and or of to in on for is are do does what how when where who which can you your we our i me my it this that with at by be from about have has any there please tell'.split(' '));
const words = s => (s.toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => !STOP.has(w) && w.length > 1);
function contactLine(d, company) {
  const bits = [];
  if (d.phone) bits.push(`call us on ${d.phone}`);
  if (d.email) bits.push(`email ${d.email}`);
  return bits.length ? `You can ${bits.join(' or ')}.` : `You can reach ${company} through the contact page: ${d.contactPage}`;
}
function answerFromSite(ws, question) {
  const q = question.toLowerCase(), d = details(ws), co = ws.company;
  const src = d.contactPage ? [{ url: d.contactPage, title: 'Contact' }] : [];
  // small talk
  if (/how (are|r) (you|u)|how('s| is) it going|how do you do|what'?s up|how are things/.test(q))
    return { answer: `I'm doing great, thank you for asking! 😊 How can I help you with ${co} today?`, sources: [] };
  if (/^\s*(thanks|thank you|thank u|thx|ty)\b/.test(q))
    return { answer: `You're welcome! Is there anything else I can help you with?`, sources: [] };
  if (/^\s*(bye|goodbye|see you|that'?s all|nothing else)\b/.test(q))
    return { answer: `Thank you for contacting ${co}. Have a great day!`, sources: [] };
  if (/^\s*(ok|okay|cool|fine|great|nice|good|alright|sure)\W*$/.test(q))
    return { answer: `Great! Let me know if you have any other questions.`, sources: [] };
  if (/who are you|your name|are you (a )?(bot|robot|human|real|ai)|what are you/.test(q))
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
    const priceLines = ws.pages.flatMap(p => p.text.split('\n').filter(l => /(₹|\brs\.?\s?\d|\binr\b|\$\s?\d|\busd\b|per month|\/month|pricing|how much does it cost)/i.test(l) && l.length < 200).map(l => ({ l, p }))).slice(0, 3);
    return priceLines.length
      ? { answer: `Here's what our website says about pricing:\n• ${priceLines.map(x => x.l).join('\n• ')}\n\nFor an exact quote, ${contactLine(d, co).replace(/^You can /, '')}`, sources: [...new Map(priceLines.map(x => [x.p.url, { url: x.p.url, title: x.p.title }])).values()] }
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
  ws.pages.forEach(p => p.text.split(/\n|(?<=[.!?])\s+/).forEach(s => { if (s.length > 30 && s.length < 400) sentences.push({ s, p }); }));
  const scored = sentences.map(x => {
    const w = words(x.s);
    let sc = 0;
    qw.forEach(t => { if (w.some(v => v === t || (t.length > 4 && v.startsWith(t.slice(0, -1))))) sc += 1; });
    return { ...x, sc: sc / Math.max(1, qw.length) };
  }).filter(x => x.sc >= 0.5).sort((a, b) => b.sc - a.sc).slice(0, 2);
  if (!scored.length) return { answer: `I don't have that detail right now. Our team can help you with it. ${contactLine(d, co)}`, sources: src };
  return { answer: scored.map(x => x.s).join(' '), sources: [...new Map(scored.map(x => [x.p.url, { url: x.p.url, title: x.p.title }])).values()] };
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
function buildPrompt(ws) {
  const ind = INDUSTRIES[ws.industry] || INDUSTRIES['hospital-clinic'];
  const site = ws.pages.map(p => `### ${p.title} (${p.url})\n${p.text}`).join('\n\n').slice(0, 45000);
  const d = details(ws);
  return `You are ${ws.agentName}, the friendly AI receptionist for ${ws.company} (${ind.label}). This assistant is powered by Leanova.

# Your job
- Greet callers warmly and find out how you can help.
- ${ind.tasks}.
- Answer from the business details and website information below. Never invent prices, discounts or policies.
- Common questions — always give a clear, direct answer:
  • Timings: say the opening hours below.${d.hoursIsDefault ? ' (These are standard hours; add that callers can call ahead to confirm.)' : ''}
  • Contact: give the phone and/or email below.
  • Location: give the address below; if there is none, offer the contact details instead.
  • Prices: quote any prices from the website; otherwise explain that pricing depends on requirements and offer to have the team send a quote.
  • Services: summarise the main services from the website in a short list.
- Small talk ("how are you", "thank you", "bye", "who are you"): reply naturally in one short friendly sentence (e.g. "I'm doing well, thanks for asking!"), then offer to help. If asked whether you are a bot, say you are an AI assistant for ${ws.company}.
- If a question is not covered, say you don't have that detail and offer to take a message so the team can call back.
- When taking a message or booking request, collect: full name, phone number, email (optional) and the reason. Repeat the details back to confirm.
- ${ind.urgent}
- Keep answers short (1–3 sentences), clear and polite. Use simple English. Ask one question at a time. Do not read out URLs unless asked.
${ws.extraInstructions ? '\n# Extra instructions from the business\n' + ws.extraInstructions + '\n' : ''}
# Business details
- Company: ${ws.company}
- Opening hours: ${d.hours}
- Phone: ${d.phone || 'not listed — offer to take a message'}
- Email: ${d.email || 'not listed'}
- Address: ${d.address || (d.city ? `based in ${d.city} (exact address not listed — offer the contact details)` : 'not listed')}
- Website: ${ws.website}

# Website information (from ${ws.website})
${site}`;
}
// Creates or updates the workspace's provider agent and returns its id.
// The agent only accepts calls with a signed URL from this server (enable_auth), so the server
// decides who may call and for how long. Each call is also capped by the provider at CALL_MAX_SECONDS.
async function syncAgent(ws) {
  if (!XI_KEY) throw new Error('Voice is not switched on.');
  const conversation_config = {
    agent: { first_message: ws.firstMessage, language: 'en', prompt: { prompt: buildPrompt(ws) } },
    conversation: { max_duration_seconds: LIMITS.callMaxSeconds },
    ...(XI_VOICE ? { tts: { voice_id: XI_VOICE } } : {}),
  };
  const name = `${ws.company} · AI Receptionist (Leanova) [${ws.id}]`; // the id tag lets a retry find an agent made by a timed-out attempt
  const platform_settings = {
    auth: { enable_auth: true },
    // allow the dashboard's text chat to use the same agent without voice
    overrides: { conversation_config_override: { conversation: { text_only: true } } },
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
      try { out = await readWebsite(ws.website); }
      catch (e) {
        await store.updateWorkspace(wsId, w => { w.status = w.pages?.length ? (w.agentId && XI_KEY ? 'ready' : 'voice-failed') : 'error'; w.error = e.message; if (w.status === 'ready') w.error = 'Could not read the website again: ' + e.message; });
        return;
      }
      ws = await store.updateWorkspace(wsId, w => { w.pages = out.pages; w.facts = out.facts; w.status = XI_KEY ? 'creating-agent' : 'knowledge-ready'; });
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
if (PROD || env.TRUST_PROXY) app.set('trust proxy', 1); // Render and most hosts sit behind one proxy
app.use(express.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// sign in with Google / Microsoft / Apple: each one is on only when its settings are present
const PROVIDERS = new Map(providerConfigs(env).map(c => [c.key, createProvider(c)]));
const signed = signer(SESSION_SECRET);
const providerList = () => [...PROVIDERS.values()].map(p => ({ key: p.key, label: p.label }));

app.get('/api/config', (req, res) => res.json({
  voiceEnabled: !!XI_KEY,
  industries: Object.fromEntries(Object.entries(INDUSTRIES).map(([k, v]) => [k, v.label])),
  signIn: providerList(),
  trialMinutes: Math.round(LIMITS.trialSeconds / 60),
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
  if (!name || !company || !website) return res.status(400).json({ error: 'Please fill in all fields.' });
  if (!NAME_RE.test(name)) return res.status(400).json({ error: 'Please enter your full name (letters only).', field: 'name' });
  const emailErr = await checkEmail(email);
  if (emailErr) return res.status(400).json({ error: emailErr, field: 'email' });
  if (!pending) { const pwErr = passwordError(String(b.password || '')); if (pwErr) return res.status(400).json({ error: pwErr, field: 'password' }); }
  if (company.length < 2 || company.length > 80 || !/[a-z0-9]/i.test(company)) return res.status(400).json({ error: 'Please enter your company name.', field: 'company' });
  if (await store.findUserByEmail(email)) return res.status(400).json({ error: 'An account with this email already exists. Please log in.', field: 'email' });
  const site = await checkWebsite(website);
  if (site.error) return res.status(400).json({ error: site.error, field: 'website' });
  const industry = INDUSTRIES[b.industry] ? b.industry : 'hospital-clinic';
  const ws = {
    id: id(), company, website: site.url, industry, created: Date.now(), status: 'reading', pages: [], details: {},
    agentName: 'Ava', firstMessage: `Hi, thanks for calling ${company}! This is Ava, your AI assistant. How can I help you today?`,
    extraInstructions: '', agentId: null, checklist: {}, plan: 'trial', paused: false,
  };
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
  return { ...rest, voiceReady: voiceReady(ws), industryLabel: INDUSTRIES[ws.industry]?.label, effective: details(ws), defaultHours: DEFAULT_HOURS, pages: (pages || []).map(p => ({ url: p.url, title: p.title, desc: p.desc, chars: p.text.length })) };
}
app.get('/api/me', auth, wrap(async (req, res) => {
  const ws = req.workspace;
  // workspaces made before contact/hours extraction existed: refresh them once
  if (!ws.facts && ws.status === 'ready' && !building.has(ws.id)) buildWorkspace(ws.id);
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

app.patch('/api/workspace/agent', auth, wrap(async (req, res) => {
  const b = req.body || {};
  const bad = (field, error) => res.status(400).json({ error, field });
  if (b.agentName !== undefined && !/^[\p{L}][\p{L} .'-]{1,29}$/u.test(String(b.agentName).trim())) return bad('agentName', 'Agent name should be 2–30 letters, like "Ava".');
  if (b.firstMessage !== undefined) { const g = String(b.firstMessage).trim(); if (g.length < 10 || g.length > 300) return bad('firstMessage', 'Greeting should be between 10 and 300 characters.'); }
  if (b.phone !== undefined && phoneError(b.phone)) return bad('phone', phoneError(b.phone));
  if (b.email !== undefined && String(b.email).trim() && !emailOk(String(b.email).trim())) return bad('email', 'Please enter a valid email address, like hello@company.com.');
  if (b.hours !== undefined && String(b.hours).length > 200) return bad('hours', 'Please keep opening hours short (under 200 characters).');
  let ws = await store.updateWorkspace(req.workspace.id, w => {
    if (b.agentName !== undefined) {
      const oldName = w.agentName, newName = String(b.agentName).trim();
      // keep the greeting in step with a renamed agent
      if (b.firstMessage === undefined || String(b.firstMessage).trim() === w.firstMessage) b.firstMessage = w.firstMessage.split(oldName).join(newName);
      else b.firstMessage = String(b.firstMessage).split(oldName).join(newName);
      w.agentName = newName;
    }
    if (b.firstMessage !== undefined) w.firstMessage = String(b.firstMessage).trim().slice(0, 300);
    if (b.extraInstructions !== undefined) w.extraInstructions = String(b.extraInstructions).slice(0, 4000);
    if (b.industry && INDUSTRIES[b.industry]) w.industry = b.industry;
    w.details = w.details || {};
    for (const k of ['hours', 'phone', 'email', 'address']) if (b[k] !== undefined) w.details[k] = String(b[k]).trim().slice(0, 300);
  });
  if (!XI_KEY || !ws.pages?.length || building.has(ws.id)) return res.json({ ok: true, workspace: wsView(ws) });
  try {
    const agentId = await syncAgent(ws);
    ws = await store.updateWorkspace(ws.id, w => { w.agentId = agentId; w.status = 'ready'; w.error = null; w.agentConfigVersion = AGENT_CONFIG_VERSION; });
    res.json({ ok: true, workspace: wsView(ws) });
  } catch (e) {
    console.error('Agent update failed for', ws.id, e.message);
    if (!voiceReady(ws)) ws = await store.updateWorkspace(ws.id, w => { w.status = 'voice-failed'; w.error = 'Your voice agent could not be created. Please try again.'; });
    res.status(502).json({ error: 'Your settings are saved, but the voice agent could not be updated. Please try again in a minute.', workspace: wsView(ws) });
  }
}));

app.post('/api/workspace/checklist', auth, wrap(async (req, res) => {
  const k = String(req.body?.key || '').slice(0, 20);
  if (/^[a-z]+$/.test(k)) await store.updateWorkspace(req.workspace.id, w => { w.checklist = { ...(w.checklist || {}), [k]: true }; });
  res.json({ ok: true });
}));

app.post('/api/ask', auth, wrap(async (req, res) => {
  const ws = req.workspace;
  if (!ws.pages?.length) return res.json({ answer: 'I am still reading your website. Give me a few seconds…', sources: [] });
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

const HOST = env.HOST || undefined;
setTimeout(() => updateOlderAgents().catch(e => console.error('Updating older agents failed:', e.message)), 2000).unref();
app.listen(PORT, HOST, () => console.log(`Leanova Voice running on http://localhost:${PORT}  (voice agents: ${XI_KEY ? 'ON' : 'OFF — add ELEVENLABS_API_KEY to .env'}; database: ${env.DATABASE_URL ? 'Postgres' : 'local file'}; sign-in buttons: ${providerList().map(p => p.label).join(', ') || 'none'})`));
