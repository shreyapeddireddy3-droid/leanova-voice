// Leanova Voice — AI receptionist platform (prototype)
// Run: npm start   (put ELEVENLABS_API_KEY in .env to turn on voice agents)
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const XI_KEY = process.env.ELEVENLABS_API_KEY || '';
const XI_VOICE = process.env.ELEVENLABS_VOICE_ID || '';
const XI = 'https://api.elevenlabs.io';
const DB_FILE = path.join(__dirname, 'data', 'db.json');

// ---------- tiny database: Postgres when DATABASE_URL is set (hosting), else a JSON file (local) ----------
let db = { users: [], sessions: {}, workspaces: [], leads: [] };
let pool = null;
if (process.env.DATABASE_URL) {
  const { default: pg } = await import('pg');
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false });
  await pool.query('CREATE TABLE IF NOT EXISTS app_state (id TEXT PRIMARY KEY, data JSONB NOT NULL)');
  const r = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
  if (r.rows[0]) db = { ...db, ...r.rows[0].data };
} else if (fs.existsSync(DB_FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) };
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (pool) pool.query("INSERT INTO app_state (id, data) VALUES ('main', $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data", [JSON.stringify(db)]).catch(e => console.error('DB save failed:', e.message));
    else fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  }, 50);
}
const id = () => crypto.randomBytes(9).toString('base64url');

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
function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = { userId, created: Date.now() };
  save();
  res.setHeader('Set-Cookie', `lv_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`);
}
function auth(req, res, next) {
  const s = db.sessions[getCookie(req, 'lv_session')];
  const user = s && db.users.find(u => u.id === s.userId);
  if (!user) return res.status(401).json({ error: 'Please log in.' });
  req.user = user;
  req.workspace = db.workspaces.find(w => w.id === user.workspaceId);
  next();
}
const publicUser = u => ({ id: u.id, name: u.name, email: u.email });
const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || '');

// ---------- website reader ----------
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80');
}
async function safeUrl(raw) {
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch { throw new Error('That website address does not look right.'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Website must start with http or https.');
  const { address } = await dns.lookup(u.hostname).catch(() => { throw new Error('Could not find that website.'); });
  if (isPrivateIp(address)) throw new Error('That website address is not allowed.');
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
    const r = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'LeanovaVoiceBot/1.0 (+website reader)' } });
    if (!r.ok || !(r.headers.get('content-type') || '').includes('text/html')) return null;
    return (await r.text()).slice(0, 1_500_000);
  } catch { return null; } finally { clearTimeout(t); }
}
async function readWebsite(startUrl, maxPages = 12) {
  const start = await safeUrl(startUrl);
  const host = start.hostname.replace(/^www\./, '');
  const queue = [start.href], seen = new Set(), pages = [];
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
  return pages.map((p, i) => ({
    url: p.url, title: p.title || p.url, desc: p.desc,
    text: p.lines.filter(l => i === 0 || count[l] < limit || pages.length < 3).join('\n').slice(0, 12000),
  }));
}

// ---------- quick answers from the website (works without any AI key) ----------
const STOP = new Set('the a an and or of to in on for is are do does what how when where who which can you your we our i me my it this that with at by be from about have has any there'.split(' '));
const words = s => (s.toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => !STOP.has(w) && w.length > 1);
function answerFromSite(ws, question) {
  const q = words(question);
  if (!q.length) return { answer: 'Ask me anything about ' + ws.company + ' — services, timings, pricing, contact details…', sources: [] };
  const chunks = [];
  ws.pages.forEach(p => {
    const lines = p.text.split('\n');
    for (let i = 0; i < lines.length; i += 3) chunks.push({ url: p.url, title: p.title, text: lines.slice(i, i + 4).join(' ') });
  });
  const scored = chunks.map(c => {
    const w = words(c.text);
    let s = 0;
    q.forEach(t => { const n = w.filter(x => x === t || x.startsWith(t) || t.startsWith(x) && x.length > 3).length; if (n) s += 1 + Math.log(n); });
    return { ...c, s };
  }).filter(c => c.s > 0).sort((a, b) => b.s - a.s).slice(0, 3);
  if (!scored.length) return { answer: `I could not find that on ${ws.company}'s website. Try asking another way, or add the details under Knowledge.`, sources: [] };
  return {
    answer: scored.map(c => c.text.length > 420 ? c.text.slice(0, 420) + '…' : c.text).join('\n\n'),
    sources: [...new Map(scored.map(c => [c.url, { url: c.url, title: c.title }])).values()],
  };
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
function buildPrompt(ws) {
  const ind = INDUSTRIES[ws.industry] || INDUSTRIES['hospital-clinic'];
  const site = ws.pages.map(p => `### ${p.title} (${p.url})\n${p.text}`).join('\n\n').slice(0, 45000);
  return `You are ${ws.agentName}, the friendly AI receptionist for ${ws.company} (${ind.label}). This assistant is powered by Leanova.

# Your job
- Greet callers warmly and find out how you can help.
- ${ind.tasks}.
- Answer ONLY from the business information below. If you do not know, say so honestly and offer to take a message for the team. Never invent prices, timings or policies.
- When taking a message or booking request, collect: full name, phone number, email (optional) and the reason. Repeat the details back to confirm.
- ${ind.urgent}
- Keep answers short (1–3 sentences), clear and polite. Speak in simple English. Ask one question at a time.
${ws.extraInstructions ? '\n# Extra instructions from the business\n' + ws.extraInstructions + '\n' : ''}
# Business information (from ${ws.website})
${site}`;
}
async function syncAgent(ws) {
  if (!XI_KEY) return;
  const conversation_config = {
    agent: { first_message: ws.firstMessage, language: 'en', prompt: { prompt: buildPrompt(ws) } },
    ...(XI_VOICE ? { tts: { voice_id: XI_VOICE } } : {}),
  };
  const name = `${ws.company} · AI Receptionist (Leanova)`;
  if (ws.agentId) {
    await xi(`/v1/convai/agents/${ws.agentId}`, { method: 'PATCH', body: JSON.stringify({ name, conversation_config }) });
  } else {
    const out = await xi('/v1/convai/agents/create', { method: 'POST', body: JSON.stringify({ name, conversation_config }) });
    ws.agentId = out.agent_id;
  }
}

async function buildWorkspace(ws) {
  ws.status = 'reading'; ws.error = null; save();
  try {
    ws.pages = await readWebsite(ws.website);
    ws.status = XI_KEY ? 'creating-agent' : 'ready'; save();
    if (XI_KEY) { await syncAgent(ws); ws.status = 'ready'; }
    ws.readyAt = Date.now();
  } catch (e) {
    ws.status = ws.pages?.length ? 'ready' : 'error';
    ws.error = e.message;
  }
  save();
}

// ---------- app ----------
const app = express();
app.use(express.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('/api/config', (req, res) => res.json({ voiceEnabled: !!XI_KEY, industries: Object.fromEntries(Object.entries(INDUSTRIES).map(([k, v]) => [k, v.label])) }));

// Book a demo
app.post('/api/demo', (req, res) => {
  const b = req.body || {};
  const need = ['firstName', 'lastName', 'email', 'company'];
  for (const k of need) if (!String(b[k] || '').trim()) return res.status(400).json({ error: 'Please fill in all required fields.' });
  if (!emailOk(b.email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  const pick = ['firstName', 'lastName', 'email', 'phone', 'company', 'website', 'industry', 'teamSize', 'callVolume', 'message'];
  const lead = { id: id(), created: new Date().toISOString(), ...Object.fromEntries(pick.map(k => [k, String(b[k] || '').slice(0, 2000)])) };
  db.leads.push(lead); save();
  console.log('New demo request:', lead.firstName, lead.lastName, lead.company);
  res.json({ ok: true });
});

// Sign up (Try for free) — creates account + workspace, then reads the website in the background
app.post('/api/signup', async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim(), email = String(b.email || '').trim().toLowerCase();
  const company = String(b.company || '').trim(), website = String(b.website || '').trim();
  if (!name || !company || !website) return res.status(400).json({ error: 'Please fill in all fields.' });
  if (!emailOk(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  if (String(b.password || '').length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  if (db.users.some(u => u.email === email)) return res.status(400).json({ error: 'An account with this email already exists. Please log in.' });
  try { await safeUrl(website); } catch (e) { return res.status(400).json({ error: e.message }); }
  const industry = INDUSTRIES[b.industry] ? b.industry : 'hospital-clinic';
  const ws = {
    id: id(), company, website, industry, created: Date.now(), status: 'reading', pages: [],
    agentName: 'Ava', firstMessage: `Hi, thanks for calling ${company}! This is Ava, your AI assistant. How can I help you today?`,
    extraInstructions: '', agentId: null, checklist: {},
  };
  const user = { id: id(), name, email, ...hashPassword(b.password), workspaceId: ws.id, created: Date.now() };
  ws.ownerId = user.id;
  db.users.push(user); db.workspaces.push(ws); save();
  startSession(res, user.id);
  res.json({ ok: true });
  buildWorkspace(ws);
});

app.post('/api/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const user = db.users.find(u => u.email === email);
  if (!user || !checkPassword(String(req.body?.password || ''), user)) return res.status(400).json({ error: 'Wrong email or password.' });
  startSession(res, user.id);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  delete db.sessions[getCookie(req, 'lv_session')]; save();
  res.setHeader('Set-Cookie', 'lv_session=; Path=/; Max-Age=0');
  res.json({ ok: true });
});

function wsView(ws) {
  const { pages, ...rest } = ws;
  return { ...rest, industryLabel: INDUSTRIES[ws.industry]?.label, pages: (pages || []).map(p => ({ url: p.url, title: p.title, desc: p.desc, chars: p.text.length })) };
}
app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user), workspace: wsView(req.workspace), voiceEnabled: !!XI_KEY }));

app.post('/api/workspace/rebuild', auth, (req, res) => { buildWorkspace(req.workspace); res.json({ ok: true }); });

app.patch('/api/workspace/agent', auth, async (req, res) => {
  const ws = req.workspace, b = req.body || {};
  if (b.agentName !== undefined) ws.agentName = String(b.agentName).slice(0, 40) || 'Ava';
  if (b.firstMessage !== undefined) ws.firstMessage = String(b.firstMessage).slice(0, 500);
  if (b.extraInstructions !== undefined) ws.extraInstructions = String(b.extraInstructions).slice(0, 4000);
  if (b.industry && INDUSTRIES[b.industry]) ws.industry = b.industry;
  save();
  try { await syncAgent(ws); save(); res.json({ ok: true, workspace: wsView(ws) }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

app.post('/api/workspace/checklist', auth, (req, res) => {
  const k = String(req.body?.key || '');
  if (k) { req.workspace.checklist[k] = true; save(); }
  res.json({ ok: true });
});

app.post('/api/ask', auth, (req, res) => {
  const ws = req.workspace;
  if (!ws.pages?.length) return res.json({ answer: 'I am still reading your website. Give me a few seconds…', sources: [] });
  ws.checklist.asked = true; save();
  res.json(answerFromSite(ws, String(req.body?.question || '').slice(0, 500)));
});

app.get('/api/conversations', auth, async (req, res) => {
  const ws = req.workspace;
  if (!XI_KEY || !ws.agentId) return res.json({ conversations: [] });
  try {
    const out = await xi(`/v1/convai/conversations?agent_id=${encodeURIComponent(ws.agentId)}&page_size=50`);
    res.json({ conversations: out.conversations || [] });
  } catch (e) { res.status(502).json({ error: e.message }); }
});
app.get('/api/conversations/:cid', auth, async (req, res) => {
  const ws = req.workspace;
  if (!XI_KEY || !ws.agentId) return res.status(404).json({ error: 'Not found' });
  try {
    const out = await xi(`/v1/convai/conversations/${encodeURIComponent(req.params.cid)}`);
    if (out.agent_id && out.agent_id !== ws.agentId) return res.status(404).json({ error: 'Not found' });
    res.json(out);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// public share page data: /talk/<workspaceId>
app.get('/api/public/:wid', (req, res) => {
  const ws = db.workspaces.find(w => w.id === req.params.wid);
  if (!ws) return res.status(404).json({ error: 'Not found' });
  res.json({ company: ws.company, agentName: ws.agentName, agentId: ws.agentId, industryLabel: INDUSTRIES[ws.industry]?.label });
});
app.get('/talk/:wid', (req, res) => res.sendFile(path.join(__dirname, 'public', 'talk.html')));

app.listen(PORT, () => console.log(`Leanova Voice running on http://localhost:${PORT}  (voice agents: ${XI_KEY ? 'ON' : 'OFF — add ELEVENLABS_API_KEY to .env'})`));
