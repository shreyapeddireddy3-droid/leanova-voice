// Storage for Leanova Voice.
// Postgres (DATABASE_URL) keeps one row per record, with transactions and a unique email index,
// so several app instances can share it safely. Without DATABASE_URL a local JSON file is used:
// one process only, every write is awaited and written atomically (temp file + rename).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class EmailTakenError extends Error {
  constructor() { super('An account with this email already exists. Please log in.'); this.code = 'EMAIL_TAKEN'; }
}

export const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const clone = v => (v == null ? v : structuredClone(v));

// ---------- shared admission rules (same in both stores) ----------
// usage = settled seconds + the full reservation of every call still open (conservative until settled)
function usageOf(calls, workspaceId, now) {
  let usedSeconds = 0, openVoice = 0, textToday = 0;
  const dayAgo = now - 24 * 3600 * 1000;
  for (const c of calls) {
    if (c.workspaceId !== workspaceId) continue;
    if (c.kind === 'voice') {
      if (c.status === 'open') { usedSeconds += c.maxSeconds; openVoice++; } else usedSeconds += c.chargedSeconds || 0;
    } else if (c.started > dayAgo) textToday++;
  }
  return { usedSeconds, openVoice, textToday };
}
function admit(calls, req, now) {
  const u = usageOf(calls, req.workspaceId, now);
  if (req.kind === 'text') {
    if (u.textToday >= req.textPerDay) return { ok: false, reason: 'text-limit' };
    return { ok: true, maxSeconds: req.textSeconds };
  }
  const remaining = req.allowanceSeconds - u.usedSeconds;
  if (remaining < req.minSeconds) return { ok: false, reason: 'allowance' };
  if (u.openVoice >= req.perWorkspace) return { ok: false, reason: 'busy' };
  const globalOpen = calls.filter(c => c.kind === 'voice' && c.status === 'open').length;
  if (globalOpen >= req.global) return { ok: false, reason: 'capacity' };
  return { ok: true, maxSeconds: Math.min(req.callMaxSeconds, remaining) };
}

// ---------- local JSON file ----------
class FileStore {
  constructor(file) { this.file = file; this.chain = Promise.resolve(); }
  async init() {
    const empty = { users: [], sessions: {}, identities: [], workspaces: [], leads: [], calls: [] };
    this.d = empty;
    if (fs.existsSync(this.file)) this.d = { ...empty, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
    // sessions saved by the old version kept the raw token: store only its hash from now on
    const s = {};
    for (const [k, v] of Object.entries(this.d.sessions)) s[v.hashed ? k : hashToken(k)] = { ...v, hashed: true, expires: v.expires || v.created + 30 * 864e5 };
    this.d.sessions = s;
    for (const w of this.d.workspaces) if (!w.ownerId) w.ownerId = this.d.users.find(u => u.workspaceId === w.id)?.id;
    await this.persist();
  }
  persist() {
    const snapshot = JSON.stringify(this.d, null, 2);
    this.chain = this.chain.then(async () => {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.' + process.pid + '.tmp';
      await fs.promises.writeFile(tmp, snapshot);
      await fs.promises.rename(tmp, this.file);
    });
    return this.chain; // callers await this, so a failed write is reported, not hidden
  }
  async createAccount(user, ws) {
    // check and insert happen with no await in between, so two requests cannot both pass
    if (this.d.users.some(u => u.email === user.email)) throw new EmailTakenError();
    this.d.users.push(clone(user)); this.d.workspaces.push(clone(ws));
    await this.persist();
  }
  async findUserByEmail(email) { return clone(this.d.users.find(u => u.email === email)); }
  async getUser(id) { return clone(this.d.users.find(u => u.id === id)); }
  async updateUser(id, fn) { const u = this.d.users.find(x => x.id === id); if (!u) return null; fn(u); await this.persist(); return clone(u); }
  async findUserByIdentity(iss, sub) { const i = this.d.identities.find(x => x.iss === iss && x.sub === sub); return i ? this.getUser(i.userId) : null; }
  async linkIdentity(userId, iss, sub, provider = '') {
    const i = this.d.identities.find(x => x.iss === iss && x.sub === sub);
    if (i && i.userId !== userId) throw new Error('This sign-in is already connected to another account.');
    if (!i) { this.d.identities.push({ iss, sub, userId, provider }); await this.persist(); }
  }
  async listIdentityProviders(userId) { return [...new Set(this.d.identities.filter(i => i.userId === userId).map(i => i.provider).filter(Boolean))]; }
  async createSession(token, userId, expires) { this.d.sessions[hashToken(token)] = { userId, created: Date.now(), expires, hashed: true }; await this.persist(); }
  async getSession(token) { const s = this.d.sessions[hashToken(token)]; return s && s.expires > Date.now() ? clone(s) : null; }
  async deleteSession(token) { delete this.d.sessions[hashToken(token)]; await this.persist(); }
  async getWorkspace(id) { return clone(this.d.workspaces.find(w => w.id === id)); }
  async findWorkspaceByAgentId(agentId) { return clone(this.d.workspaces.find(w => w.agentId && w.agentId === agentId)); }
  async listWorkspaceIds() { return this.d.workspaces.map(w => w.id); }
  // read-modify-write of one workspace; fn changes the live record
  async updateWorkspace(id, fn) {
    const w = this.d.workspaces.find(x => x.id === id);
    if (!w) return null;
    fn(w); w.updated = Date.now();
    await this.persist();
    return clone(w);
  }
  async addLead(lead) { this.d.leads.push(clone(lead)); await this.persist(); }
  async reserveCall(req) {
    const now = Date.now();
    const a = admit(this.d.calls, req, now);
    if (!a.ok) return a;
    const call = { id: req.id, workspaceId: req.workspaceId, kind: req.kind, started: now, maxSeconds: a.maxSeconds, status: 'open', conversationId: null, chargedSeconds: null };
    this.d.calls.push(call);
    await this.persist();
    return { ok: true, call: clone(call) };
  }
  async getCall(id) { return clone(this.d.calls.find(c => c.id === id)); }
  async setCallConversation(id, conversationId) {
    const c = this.d.calls.find(x => x.id === id);
    if (!c || c.conversationId) return false;
    if (this.d.calls.some(x => x.conversationId === conversationId)) return false;
    c.conversationId = conversationId; await this.persist(); return true;
  }
  // settles exactly once; later attempts change nothing
  async settleCall(id, seconds) {
    const c = this.d.calls.find(x => x.id === id);
    if (!c || c.status !== 'open') return false;
    c.status = 'settled'; c.chargedSeconds = Math.max(0, Math.round(seconds)); c.settledAt = Date.now();
    await this.persist(); return true;
  }
  async openCalls() { return clone(this.d.calls.filter(c => c.status === 'open')); }
  async usage(workspaceId) { return usageOf(this.d.calls, workspaceId, Date.now()); }
}

// ---------- Postgres ----------
class PgStore {
  constructor(pool) { this.pool = pool; }
  async tx(fn) {
    const c = await this.pool.connect();
    try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  }
  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, data JSONB NOT NULL, created BIGINT NOT NULL);
      CREATE TABLE IF NOT EXISTS identities (iss TEXT NOT NULL, sub TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (iss, sub));
      ALTER TABLE identities ADD COLUMN IF NOT EXISTS provider TEXT;
      CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created BIGINT NOT NULL, expires BIGINT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, owner_id TEXT, agent_id TEXT, data JSONB NOT NULL, updated BIGINT NOT NULL);
      CREATE INDEX IF NOT EXISTS workspaces_agent_id ON workspaces (agent_id);
      CREATE TABLE IF NOT EXISTS leads (id TEXT PRIMARY KEY, created TIMESTAMPTZ NOT NULL DEFAULT now(), data JSONB NOT NULL);
      CREATE TABLE IF NOT EXISTS call_sessions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL, started BIGINT NOT NULL,
        max_seconds INT NOT NULL, status TEXT NOT NULL, conversation_id TEXT UNIQUE, charged_seconds INT, settled_at BIGINT);
      CREATE INDEX IF NOT EXISTS call_sessions_ws ON call_sessions (workspace_id, status);
    `);
    await this.migrateFromAppState();
  }
  // the first version kept everything in one JSON row (app_state 'main'); copy it over once
  async migrateFromAppState() {
    const t = await this.pool.query("SELECT to_regclass('app_state') AS t");
    if (!t.rows[0].t) return;
    const has = await this.pool.query('SELECT 1 FROM users LIMIT 1');
    if (has.rows.length) return;
    const r = await this.pool.query("SELECT data FROM app_state WHERE id = 'main'");
    const old = r.rows[0]?.data;
    if (!old) return;
    await this.tx(async c => {
      for (const u of old.users || []) await c.query('INSERT INTO users (id, email, data, created) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [u.id, u.email, u, u.created || Date.now()]);
      for (const w of old.workspaces || []) {
        const owner = w.ownerId || (old.users || []).find(u => u.workspaceId === w.id)?.id;
        await c.query('INSERT INTO workspaces (id, owner_id, agent_id, data, updated) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [w.id, owner, w.agentId || null, { ...w, ownerId: owner }, Date.now()]);
      }
      for (const [tok, s] of Object.entries(old.sessions || {}))
        await c.query('INSERT INTO sessions (token_hash, user_id, created, expires) SELECT $1,$2,$3,$4 WHERE EXISTS (SELECT 1 FROM users WHERE id=$2) ON CONFLICT DO NOTHING', [hashToken(tok), s.userId, s.created, (s.created || Date.now()) + 30 * 864e5]);
      for (const l of old.leads || []) await c.query('INSERT INTO leads (id, data) VALUES ($1,$2) ON CONFLICT DO NOTHING', [l.id, l]);
    });
    console.log('Moved data from the old app_state row into separate tables (app_state kept as a backup).');
  }
  async createAccount(user, ws) {
    try {
      await this.tx(async c => {
        await c.query('INSERT INTO users (id, email, data, created) VALUES ($1,$2,$3,$4)', [user.id, user.email, user, user.created]);
        await c.query('INSERT INTO workspaces (id, owner_id, agent_id, data, updated) VALUES ($1,$2,$3,$4,$5)', [ws.id, user.id, ws.agentId, ws, Date.now()]);
      });
    } catch (e) { if (e.code === '23505') throw new EmailTakenError(); throw e; }
  }
  async findUserByEmail(email) { return (await this.pool.query('SELECT data FROM users WHERE email=$1', [email])).rows[0]?.data || null; }
  async getUser(id) { return (await this.pool.query('SELECT data FROM users WHERE id=$1', [id])).rows[0]?.data || null; }
  async updateUser(id, fn) {
    return this.tx(async c => {
      const r = await c.query('SELECT data FROM users WHERE id=$1 FOR UPDATE', [id]);
      if (!r.rows[0]) return null;
      const u = r.rows[0].data; fn(u);
      await c.query('UPDATE users SET data=$2 WHERE id=$1', [id, u]);
      return u;
    });
  }
  async findUserByIdentity(iss, sub) {
    const r = await this.pool.query('SELECT u.data FROM identities i JOIN users u ON u.id=i.user_id WHERE i.iss=$1 AND i.sub=$2', [iss, sub]);
    return r.rows[0]?.data || null;
  }
  async linkIdentity(userId, iss, sub, provider = '') {
    const r = await this.pool.query('INSERT INTO identities (iss, sub, user_id, provider) VALUES ($1,$2,$3,$4) ON CONFLICT (iss, sub) DO NOTHING RETURNING user_id', [iss, sub, userId, provider]);
    if (!r.rows.length) {
      const e = await this.pool.query('SELECT user_id FROM identities WHERE iss=$1 AND sub=$2', [iss, sub]);
      if (e.rows[0]?.user_id !== userId) throw new Error('This sign-in is already connected to another account.');
    }
  }
  async listIdentityProviders(userId) {
    return (await this.pool.query('SELECT DISTINCT provider FROM identities WHERE user_id=$1 AND provider IS NOT NULL', [userId])).rows.map(r => r.provider).filter(Boolean);
  }
  async createSession(token, userId, expires) { await this.pool.query('INSERT INTO sessions (token_hash, user_id, created, expires) VALUES ($1,$2,$3,$4)', [hashToken(token), userId, Date.now(), expires]); }
  async getSession(token) {
    const r = await this.pool.query('SELECT user_id, created, expires FROM sessions WHERE token_hash=$1 AND expires > $2', [hashToken(token), Date.now()]);
    const s = r.rows[0]; return s ? { userId: s.user_id, created: +s.created, expires: +s.expires } : null;
  }
  async deleteSession(token) { await this.pool.query('DELETE FROM sessions WHERE token_hash=$1', [hashToken(token)]); }
  async getWorkspace(id) { return (await this.pool.query('SELECT data FROM workspaces WHERE id=$1', [id])).rows[0]?.data || null; }
  async findWorkspaceByAgentId(agentId) { return (await this.pool.query('SELECT data FROM workspaces WHERE agent_id=$1', [agentId])).rows[0]?.data || null; }
  async listWorkspaceIds() { return (await this.pool.query('SELECT id FROM workspaces')).rows.map(r => r.id); }
  async updateWorkspace(id, fn) {
    return this.tx(async c => {
      const r = await c.query('SELECT data FROM workspaces WHERE id=$1 FOR UPDATE', [id]);
      if (!r.rows[0]) return null;
      const w = r.rows[0].data; fn(w); w.updated = Date.now();
      await c.query('UPDATE workspaces SET data=$2, agent_id=$3, updated=$4 WHERE id=$1', [id, w, w.agentId || null, w.updated]);
      return w;
    });
  }
  async addLead(lead) { await this.pool.query('INSERT INTO leads (id, data) VALUES ($1,$2)', [lead.id, lead]); }
  rowToCall(r) { return r && { id: r.id, workspaceId: r.workspace_id, kind: r.kind, started: +r.started, maxSeconds: r.max_seconds, status: r.status, conversationId: r.conversation_id, chargedSeconds: r.charged_seconds }; }
  async reserveCall(req) {
    return this.tx(async c => {
      // one admission at a time across all instances, so limits cannot be overrun by parallel requests
      await c.query('SELECT pg_advisory_xact_lock(4242001)');
      const rows = (await c.query("SELECT * FROM call_sessions WHERE status='open' OR (workspace_id=$1)", [req.workspaceId])).rows.map(r => this.rowToCall(r));
      const now = Date.now();
      const a = admit(rows, req, now);
      if (!a.ok) return a;
      await c.query("INSERT INTO call_sessions (id, workspace_id, kind, started, max_seconds, status) VALUES ($1,$2,$3,$4,$5,'open')", [req.id, req.workspaceId, req.kind, now, a.maxSeconds]);
      return { ok: true, call: { id: req.id, workspaceId: req.workspaceId, kind: req.kind, started: now, maxSeconds: a.maxSeconds, status: 'open' } };
    });
  }
  async getCall(id) { return this.rowToCall((await this.pool.query('SELECT * FROM call_sessions WHERE id=$1', [id])).rows[0]); }
  async setCallConversation(id, conversationId) {
    try {
      const r = await this.pool.query('UPDATE call_sessions SET conversation_id=$2 WHERE id=$1 AND conversation_id IS NULL', [id, conversationId]);
      return r.rowCount === 1;
    } catch (e) { if (e.code === '23505') return false; throw e; }
  }
  async settleCall(id, seconds) {
    const r = await this.pool.query("UPDATE call_sessions SET status='settled', charged_seconds=$2, settled_at=$3 WHERE id=$1 AND status='open'", [id, Math.max(0, Math.round(seconds)), Date.now()]);
    return r.rowCount === 1;
  }
  async openCalls() { return (await this.pool.query("SELECT * FROM call_sessions WHERE status='open'")).rows.map(r => this.rowToCall(r)); }
  async usage(workspaceId) {
    const rows = (await this.pool.query('SELECT * FROM call_sessions WHERE workspace_id=$1', [workspaceId])).rows.map(r => this.rowToCall(r));
    return usageOf(rows, workspaceId, Date.now());
  }
}

export async function openStore({ databaseUrl, pgSsl, file }) {
  let store;
  if (databaseUrl) {
    const { default: pg } = await import('pg');
    store = new PgStore(new pg.Pool({ connectionString: databaseUrl, ssl: pgSsl ? { rejectUnauthorized: false } : false }));
  } else store = new FileStore(file);
  await store.init();
  return store;
}
