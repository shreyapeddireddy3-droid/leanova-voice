// End-to-end checks against the real server, with a local fixture website and a local mock of the voice provider.
// No real provider, website or cloud resource is used. Run: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isPublicAddress } from '../lib/safe-fetch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-test-'));
const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

// ---------- fixture website ----------
let sitePort, secretHits = 0;
const page = (title, body) => `<html><head><title>${title}</title><meta name="description" content="${title} at Fixture Packaging"></head><body>${body}</body></html>`;
const site = http.createServer((req, res) => {
  const html = b => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(b); };
  if (req.url === '/secret') { secretHits++; return html(page('Internal secret', '<p>internal only</p>')); }
  if (req.url === '/go-internal') { res.writeHead(302, { location: `http://127.0.0.1:${sitePort}/secret` }); return res.end(); }
  if (req.url === '/go-metadata') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }); return res.end(); }
  if (req.url === '/go-mapped') { res.writeHead(302, { location: 'http://[::ffff:127.0.0.1]/secret' }); return res.end(); }
  if (req.url === '/services') return html(page('Services', '<p>We provide packaging and custom printed boxes for factories.</p>'));
  if (req.url === '/about') return html(page('About', '<p>Fixture Packaging has served customers since 1999.</p>'));
  if (req.url === '/') return html(page('Fixture Packaging', `<h1>Fixture Packaging</h1><p>Opening hours Monday to Friday 9 AM to 5 PM.</p>
    <a href="/services">Services</a> <a href="/about">About</a> <a href="/go-internal">Partner</a> <a href="/go-metadata">Status</a> <a href="/go-mapped">Mirror</a>`));
  res.writeHead(404); res.end();
});

// ---------- mock voice provider ----------
let xiPort;
const xiState = { fail: false, agents: new Map(), conversations: new Map(), created: 0 };
const xi = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  let body = ''; for await (const c of req) body += c;
  const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (xiState.fail) return json(503, { detail: 'Simulated outage' });
  const p = u.pathname;
  if (p === '/v1/convai/agents' && req.method === 'GET') {
    const q = u.searchParams.get('search') || '';
    return json(200, { agents: [...xiState.agents.values()].filter(a => a.name.includes(q)) });
  }
  if (p === '/v1/convai/agents/create') {
    const b = JSON.parse(body); xiState.created++;
    const a = { agent_id: 'agent_' + xiState.created, ...b };
    xiState.agents.set(a.agent_id, a); return json(200, { agent_id: a.agent_id });
  }
  let m;
  if ((m = p.match(/^\/v1\/convai\/agents\/([^/]+)$/))) {
    const a = xiState.agents.get(m[1]);
    if (!a) return json(404, { detail: 'not found' });
    if (req.method === 'PATCH') Object.assign(a, JSON.parse(body));
    return json(200, a);
  }
  if (p === '/v1/convai/conversation/get-signed-url') return json(200, { signed_url: 'wss://mock.invalid/' + u.searchParams.get('agent_id') });
  if (p === '/v1/convai/conversations') {
    const id = u.searchParams.get('agent_id');
    return json(200, { conversations: [...xiState.conversations.values()].filter(c => c.agent_id === id).map(c => ({ conversation_id: c.conversation_id, agent_id: c.agent_id, start_time_unix_secs: c.metadata?.start_time_unix_secs, status: c.status })) });
  }
  if ((m = p.match(/^\/v1\/convai\/conversations\/([^/]+)$/))) {
    const c = xiState.conversations.get(m[1]);
    return c ? json(200, c) : json(404, { detail: 'not found' });
  }
  json(404, { detail: 'unknown ' + p });
});

// ---------- app server ----------
let proc = null, origin = '', logs = '';
async function startApp(extra = {}) {
  const probe = http.createServer(); const port = await listen(probe); await new Promise(r => probe.close(r)); // pick a free port
  origin = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: '', DB_FILE: path.join(TMP, 'db.json'),
      LV_TEST_SITE_HOST: 'site.leanova.test', LV_TEST_NO_RATE_LIMIT: '1', ELEVENLABS_API_KEY: 'test-key',
      ELEVENLABS_API_BASE: `http://127.0.0.1:${xiPort}`, TRIAL_SECONDS: '60', CALL_MAX_SECONDS: '40', SETTLE_INTERVAL_MS: '300',
      OIDC_ISSUER: '', OIDC_CLIENT_ID: '', ...extra,
    },
  });
  proc.stdout.on('data', b => (logs += b)); proc.stderr.on('data', b => (logs += b));
  for (let i = 0; i < 200; i++) { try { if ((await fetch(origin + '/api/config')).ok) return; } catch {} await new Promise(r => setTimeout(r, 50)); }
  throw new Error('server did not start\n' + logs);
}
async function stopApp() { if (!proc) return; const done = new Promise(r => proc.once('exit', r)); proc.kill(); await done; proc = null; }
async function req(p, { method = 'GET', body, cookie, headers = {} } = {}) {
  const r = await fetch(origin + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, cookie: (r.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).find(c => c.startsWith('lv_session=')) };
}
const siteUrl = (p = '/') => `http://site.leanova.test:${sitePort}${p}`;
let n = 0;
const account = (o = {}) => ({ name: 'Test Owner', email: `owner${++n}@qa.test`, password: 'test-password-123', company: 'Fixture Packaging ' + n, website: siteUrl(), industry: 'packaging', ...o });
async function settled(cookie) {
  for (let i = 0; i < 200; i++) {
    const r = await req('/api/me', { cookie });
    if (!['reading', 'creating-agent'].includes(r.data.workspace?.status)) return r.data;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('workspace did not finish');
}
const until = async (fn, ms = 5000) => { const t = Date.now() + ms; while (Date.now() < t) { if (await fn()) return true; await new Promise(r => setTimeout(r, 100)); } return false; };

before(async () => { sitePort = await listen(site); xiPort = await listen(xi); });
after(async () => { await stopApp(); site.close(); xi.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

// ---------- address classification ----------
test('private, reserved and IPv4-mapped addresses are refused', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.1.1', '0.0.0.0', '198.18.0.1', '224.0.0.1',
    '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', 'fd00::1', 'fe80::1', '64:ff9b::7f00:1', '2002:7f00:1::1', 'not-an-ip'])
    assert.equal(isPublicAddress(a), false, a);
  for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(a), true, a);
});

test('sign-up, website reading, and redirects to internal addresses', async () => {
  await startApp();
  const bad = await req('/api/signup', { method: 'POST', body: account({ website: siteUrl('/go-internal') }) });
  assert.equal(bad.status, 400, 'a website that redirects to an internal address is refused');
  const ok = await req('/api/signup', { method: 'POST', body: account() });
  assert.equal(ok.status, 200);
  const me = await settled(ok.cookie);
  assert.equal(me.workspace.status, 'ready');
  assert.equal(me.workspace.voiceReady, true);
  const urls = me.workspace.pages.map(p => p.url);
  assert.ok(urls.some(u => u.endsWith('/services')) && urls.some(u => u.endsWith('/about')));
  assert.equal(urls.some(u => /secret|go-/.test(u)), false, 'redirected internal pages are never read');
  assert.equal(secretHits, 0, 'the internal page was never requested');
  const agent = xiState.agents.get(me.workspace.agentId);
  assert.equal(agent.platform_settings.auth.enable_auth, true, 'calls need a signed URL from the server');
  assert.equal(agent.conversation_config.conversation.max_duration_seconds, 40);
});

test('simultaneous sign-ups with one email create exactly one account', async () => {
  const body = account();
  const rs = await Promise.all(Array.from({ length: 6 }, () => req('/api/signup', { method: 'POST', body })));
  assert.equal(rs.filter(r => r.status === 200).length, 1);
  assert.equal(rs.filter(r => r.status === 400).length, 5);
  await new Promise(r => setTimeout(r, 500));
  const agents = [...xiState.agents.values()].filter(a => a.name.includes(body.company + ' ·'));
  assert.ok(agents.length <= 1, 'at most one provider agent');
});

test('provider failure is shown as failed, never as ready; retry recovers', async () => {
  xiState.fail = true;
  const r = await req('/api/signup', { method: 'POST', body: account() });
  const me = await settled(r.cookie);
  assert.equal(me.workspace.status, 'voice-failed');
  assert.equal(me.workspace.voiceReady, false);
  assert.equal(me.workspace.agentId, null);
  assert.ok(me.workspace.pages.length > 0, 'the website knowledge is kept');
  const call = await req('/api/call/start', { method: 'POST', body: { workspaceId: me.workspace.id }, headers: { origin } });
  assert.equal(call.status, 409, 'no calls to an agent that does not exist');
  const pub = await req('/api/public/' + me.workspace.id);
  assert.equal(pub.data.available, false);
  assert.equal(pub.data.agentId, undefined);
  xiState.fail = false;
  assert.equal((await req('/api/workspace/retry-voice', { method: 'POST', cookie: r.cookie })).status, 200);
  const again = await settled(r.cookie);
  assert.equal(again.workspace.status, 'ready');
  assert.ok(again.workspace.agentId);
});

test('malformed and expired cookies are treated as signed out', async () => {
  assert.equal((await req('/api/me', { cookie: 'lv_session=%ZZ' })).status, 401);
  assert.equal((await req('/api/me', { cookie: 'lv_session=deadbeef' })).status, 401);
});

test('transcripts are shown only when the provider confirms they belong to this agent', async () => {
  const r = await req('/api/signup', { method: 'POST', body: account() });
  const me = await settled(r.cookie);
  const mine = me.workspace.agentId;
  xiState.conversations.set('c_mine', { conversation_id: 'c_mine', agent_id: mine, status: 'done', transcript: [{ role: 'agent', message: 'hello' }], metadata: {} });
  xiState.conversations.set('c_noid', { conversation_id: 'c_noid', status: 'done', transcript: [{ role: 'agent', message: 'no owner' }] });
  xiState.conversations.set('c_other', { conversation_id: 'c_other', agent_id: 'agent_someone_else', status: 'done', transcript: [] });
  assert.equal((await req('/api/conversations/c_mine', { cookie: r.cookie })).status, 200);
  assert.equal((await req('/api/conversations/c_noid', { cookie: r.cookie })).status, 404, 'missing owner fails closed');
  assert.equal((await req('/api/conversations/c_other', { cookie: r.cookie })).status, 404);
});

test('calls are admitted by the server and stop at the trial allowance and concurrency limits', async () => {
  const r = await req('/api/signup', { method: 'POST', body: account() });
  const me = await settled(r.cookie);
  const wid = me.workspace.id;
  const start = (o = origin) => req('/api/call/start', { method: 'POST', body: { workspaceId: wid }, headers: o ? { origin: o } : {} });
  assert.equal((await start('https://evil.example')).status, 403, 'other websites cannot start calls');
  assert.equal((await start('')).status, 403, 'requests without an origin are refused');
  const a = await start();
  assert.equal(a.status, 200);
  assert.match(a.data.signedUrl, /^wss:/);
  assert.equal(a.data.maxSeconds, 40);
  const b = await start();
  assert.equal(b.status, 200);
  assert.equal(b.data.maxSeconds, 20, 'only the rest of the allowance is given');
  const c = await start();
  assert.equal(c.status, 429, 'allowance is fully reserved');
  // first call ends after 10 seconds according to the provider; the rest of its reservation is returned
  const now = Math.floor(Date.now() / 1000);
  xiState.conversations.set('conv_a', { conversation_id: 'conv_a', agent_id: me.workspace.agentId, status: 'done', metadata: { call_duration_secs: 10, start_time_unix_secs: now } });
  assert.equal((await req('/api/call/end', { method: 'POST', body: { sessionId: a.data.sessionId, conversationId: 'conv_a' } })).status, 200);
  assert.ok(await until(async () => (await req('/api/me', { cookie: r.cookie })).data.usage.usedSeconds === 30), 'usage = 10 settled + 20 still reserved');
  // reporting the same conversation for another call does not count twice
  assert.equal((await req('/api/call/end', { method: 'POST', body: { sessionId: b.data.sessionId, conversationId: 'conv_a' } })).status, 200);
  const d = await start();
  assert.equal(d.status, 200, 'freed time can be used');
  assert.equal(d.data.maxSeconds, 30);
  const e = await start();
  assert.equal(e.status, 429, 'per-workspace concurrency (2 open calls) is enforced');
  // text chat needs the owner's login
  assert.equal((await req('/api/call/start', { method: 'POST', body: { workspaceId: wid, kind: 'text' }, headers: { origin } })).status, 403);
  assert.equal((await req('/api/call/start', { method: 'POST', body: { workspaceId: wid, kind: 'text' }, headers: { origin }, cookie: r.cookie })).status, 200);
});

test('data survives a restart; logout ends the session', async () => {
  const r = await req('/api/signup', { method: 'POST', body: account() });
  await settled(r.cookie);
  const patched = await req('/api/workspace/agent', { method: 'PATCH', cookie: r.cookie, body: { agentName: 'Restart Ava' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  await stopApp(); await startApp();
  const me = await req('/api/me', { cookie: r.cookie });
  assert.equal(me.data.workspace.agentName, 'Restart Ava');
  assert.equal(me.data.user.hash, undefined);
  await req('/api/logout', { method: 'POST', cookie: r.cookie });
  assert.equal((await req('/api/me', { cookie: r.cookie })).status, 401);
});

test('two accounts cannot see each other', async () => {
  const a = await req('/api/signup', { method: 'POST', body: account() });
  const b = await req('/api/signup', { method: 'POST', body: account() });
  const ma = await settled(a.cookie), mb = await settled(b.cookie);
  assert.notEqual(ma.workspace.id, mb.workspace.id);
  xiState.conversations.set('c_a', { conversation_id: 'c_a', agent_id: ma.workspace.agentId, status: 'done', transcript: [] });
  assert.equal((await req('/api/conversations/c_a', { cookie: b.cookie })).status, 404);
});

test('agents made before the fixes are updated to require server-approved calls at start-up', async () => {
  const r = await req('/api/signup', { method: 'POST', body: account() });
  const me = await settled(r.cookie);
  await stopApp();
  // make it look like an agent from the old version: no auth, no call cap, no version mark
  const file = path.join(TMP, 'db.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const old = data.workspaces.find(w => w.id === me.workspace.id);
  delete old.agentConfigVersion; delete old.goal; delete old.collect; // made before version marks and use cases existed
  fs.writeFileSync(file, JSON.stringify(data));
  const agent = xiState.agents.get(me.workspace.agentId);
  agent.platform_settings = {}; agent.conversation_config = {};
  await startApp();
  assert.ok(await until(() => agent.platform_settings?.auth?.enable_auth === true, 8000), 'the old agent now needs signed calls');
  assert.equal(agent.conversation_config.conversation.max_duration_seconds, 40);
  assert.ok(await until(async () => JSON.parse(fs.readFileSync(file, 'utf8')).workspaces.find(w => w.id === me.workspace.id).agentConfigVersion === 1, 5000));
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).workspaces.find(w => w.id === me.workspace.id).goal, 'a default use case was given');
  assert.equal((await req('/api/me', { cookie: r.cookie })).data.workspace.status, 'ready');
});

test('sign-up and login are rate limited', async () => {
  await stopApp(); await startApp({ LV_TEST_NO_RATE_LIMIT: '0' });
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await req('/api/login', { method: 'POST', body: { email: 'nobody@qa.test', password: 'wrong-password' } })).status);
  assert.ok(codes.includes(429));
  assert.equal(codes.filter(c => c === 400).length, 10);
});

test('provider sign-in is off unless configured', async () => {
  const c = await req('/api/config');
  assert.deepEqual(c.data.signIn, []);
  const r = await fetch(origin + '/auth/google/start', { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/login');
});

test('privacy policy and terms pages are public and linked from every page', async () => {
  for (const [p, title] of [['/privacy', 'Privacy policy'], ['/terms', 'Terms of service']]) {
    const r = await fetch(origin + p);
    assert.equal(r.status, 200, p);
    assert.match(await r.text(), new RegExp(`<h1>${title}</h1>`));
  }
  const common = await (await fetch(origin + '/common.js')).text();
  assert.match(common, /href="\/privacy"/);
  assert.match(common, /href="\/terms"/);
  assert.match(await (await fetch(origin + '/signup')).text(), /you agree to our <a href="\/terms">/);
});
