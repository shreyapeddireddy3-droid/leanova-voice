// "Sign in with Microsoft" against a local fake Microsoft (no real Microsoft account is used).
// Also checks Leanova stays separate from HKAIVERSE: tokens made for HKAIVERSE are refused.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-signin-'));
const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const LEANOVA_CLIENT = 'leanova-voice-client', HKAIVERSE_CLIENT = 'hkaiverse-client', TENANT = 'tenant-leanova';

// ---------- fake Microsoft ----------
let idpPort, idpKeys;
const codes = new Map();
// who signs in next, and how the token is made (to test tokens meant for other apps)
let nextUser = {}, nextToken = {};
const idp = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${idpPort}`);
  const issuer = `http://127.0.0.1:${idpPort}/ms`;
  const rest = u.pathname.replace(/^\/ms\/?/, '');
  let body = ''; for await (const c of req) body += c;
  const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (rest === '.well-known/openid-configuration') return json(200, { issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks' });
  if (rest === 'jwks') return json(200, { keys: [{ ...(await exportJWK(idpKeys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
  if (rest === 'authorize') {
    const q = u.searchParams, code = crypto.randomBytes(8).toString('hex');
    codes.set(code, { user: nextUser, nonce: q.get('nonce'), challenge: q.get('code_challenge'), redirect: q.get('redirect_uri'), clientId: q.get('client_id') });
    res.writeHead(302, { location: `${q.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(q.get('state'))}` }); return res.end();
  }
  if (rest === 'token') {
    const f = new URLSearchParams(body), c = codes.get(f.get('code'));
    codes.delete(f.get('code'));
    if (!c || f.get('redirect_uri') !== c.redirect) return json(400, { error: 'invalid_grant' });
    if (crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) return json(400, { error: 'pkce' });
    if (f.get('client_secret') !== 'leanova-secret') return json(401, { error: 'invalid_client' });
    const id_token = await new SignJWT({ nonce: c.nonce, email: c.user.email, name: c.user.name, tid: nextToken.tid || TENANT })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(nextToken.issuer || issuer).setAudience(nextToken.audience || c.clientId)
      .setSubject(c.user.sub).setIssuedAt().setExpirationTime('5m').sign(idpKeys.privateKey);
    return json(200, { id_token, access_token: 'x', token_type: 'Bearer' });
  }
  json(404, {});
});

// a tiny website so sign-up can finish
let sitePort;
const site = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<html><head><title>Signin Co</title></head><body><p>We make boxes.</p></body></html>'); });

// ---------- app ----------
let proc, origin;
function appEnv(port, extra = {}) {
  return {
    ...process.env, NODE_ENV: 'test', PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: '', DB_FILE: path.join(TMP, 'db.json'),
    LV_TEST_SITE_HOST: 'site.leanova.test', LV_TEST_NO_RATE_LIMIT: '1', ELEVENLABS_API_KEY: '',
    MICROSOFT_ISSUER: `http://127.0.0.1:${idpPort}/ms`, MICROSOFT_CLIENT_ID: LEANOVA_CLIENT, MICROSOFT_CLIENT_SECRET: 'leanova-secret',
    MICROSOFT_ALLOWED_TENANTS: TENANT, MICROSOFT_BLOCKED_CLIENT_IDS: HKAIVERSE_CLIENT, OIDC_ISSUER: '', OIDC_CLIENT_ID: '', ...extra,
  };
}
async function freePort() { const p = http.createServer(); const port = await listen(p); await new Promise(r => p.close(r)); return port; }
async function startApp() {
  const port = await freePort(); let logs = '';
  origin = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: appEnv(port) });
  proc.stdout.on('data', b => (logs += b)); proc.stderr.on('data', b => (logs += b));
  for (let i = 0; i < 200; i++) { try { if ((await fetch(origin + '/api/config')).ok) return; } catch {} await new Promise(r => setTimeout(r, 50)); }
  throw new Error('server did not start\n' + logs);
}

// a tiny browser: keeps cookies, follows nothing automatically
class Browser {
  jar = new Map();
  cookie() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '); }
  keep(r) { for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (/Max-Age=0/.test(c)) this.jar.delete(k); else this.jar.set(k, v); } return r; }
  async go(url, opts = {}) { return this.keep(await fetch(url.startsWith('http') ? url : origin + url, { redirect: 'manual', ...opts, headers: { ...(opts.headers || {}), cookie: this.cookie() } })); }
  async json(url, body) { const r = await this.go(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }); return { status: r.status, data: await r.json().catch(() => ({})) }; }
  // start "Sign in with Microsoft" and come back to the app; returns where the app sent us
  async signIn(query = '', tamper = false) {
    const start = await this.go(`/auth/microsoft/start${query}`);
    assert.equal(start.status, 302);
    const auth = await fetch(start.headers.get('location'), { redirect: 'manual' });
    let loc = auth.headers.get('location');
    if (tamper) loc = loc.replace(/state=[^&]+/, 'state=forged');
    return decodeURIComponent((await this.go(loc)).headers.get('location'));
  }
}
let n = 0;
const company = () => ({ name: 'Owner', company: 'Signin Co ' + ++n, website: `http://site.leanova.test:${sitePort}/`, industry: 'packaging' });

before(async () => {
  idpKeys = await generateKeyPair('RS256');
  idpPort = await listen(idp); sitePort = await listen(site);
  await startApp();
});
after(async () => { if (proc) { const d = new Promise(r => proc.once('exit', r)); proc.kill(); await d; } idp.close(); site.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

test('only "Sign in with Microsoft" is offered', async () => {
  const c = await (await fetch(origin + '/api/config')).json();
  assert.deepEqual(c.signIn, [{ key: 'microsoft', label: 'Microsoft' }]);
  for (const other of ['google', 'apple']) assert.equal((await new Browser().go(`/auth/${other}/start`)).headers.get('location'), '/login');
});

test('a new person signs up with Microsoft, without a password, and signs back in', async () => {
  const b = new Browser();
  nextUser = { sub: 'ms-1', email: 'owner1@qa.test', name: 'First Owner' }; nextToken = {};
  assert.equal(await b.signIn(), '/signup?provider=microsoft');
  const pend = await (await b.go('/api/signup/pending')).json();
  assert.equal(pend.email, 'owner1@qa.test');
  assert.equal(pend.label, 'Microsoft');
  const r = await b.json('/api/signup', company());
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const me = await (await b.go('/api/me')).json();
  assert.deepEqual(me.signIn.connected, ['microsoft']);
  assert.equal(me.signIn.hasPassword, false);
  await b.json('/api/logout', {});
  assert.equal((await b.go('/api/me')).status, 401);
  assert.equal(await b.signIn(), '/app', 'a returning person goes straight to the dashboard');
  assert.equal((await b.go('/api/me')).status, 200);
  assert.equal((await new Browser().json('/api/login', { email: 'owner1@qa.test', password: 'anything-123' })).status, 400, 'no password login for this account');
});

test('separate from HKAIVERSE: tokens made for HKAIVERSE, another issuer or another tenant are refused', async () => {
  for (const [token, why] of [
    [{ audience: HKAIVERSE_CLIENT }, 'token issued to the HKAIVERSE app'],
    [{ issuer: 'https://hkaiverse.example/v2.0' }, 'token from another issuer'],
    [{ tid: 'tenant-hkaiverse' }, 'person from another Microsoft tenant'],
  ]) {
    const b = new Browser();
    nextUser = { sub: 'ms-hk-' + why.length, email: 'hk.person@qa.test', name: 'HK Person' }; nextToken = token;
    const where = await b.signIn();
    assert.match(where, /^\/login\?error=/, why);
    assert.equal((await b.go('/api/me')).status, 401, why);
    assert.deepEqual(await (await b.go('/api/signup/pending')).json(), {}, why + ': nothing is remembered');
  }
  nextToken = {};
});

test('the app refuses to start with the HKAIVERSE registration', async () => {
  const port = await freePort();
  const p = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: appEnv(port, { MICROSOFT_CLIENT_ID: HKAIVERSE_CLIENT }) });
  let out = ''; p.stderr.on('data', b => (out += b)); p.stdout.on('data', b => (out += b));
  const code = await new Promise(r => p.once('exit', r));
  assert.notEqual(code, 0);
  assert.match(out, /another product's registration/);
});

test('Microsoft is never joined to an existing account by email; the owner connects it after logging in', async () => {
  const owner = new Browser();
  const r = await owner.json('/api/signup', { ...company(), email: 'pw.owner@qa.test', password: 'password-123' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const other = new Browser();
  nextUser = { sub: 'ms-other', email: 'pw.owner@qa.test', name: 'Same Email' }; nextToken = {};
  assert.match(await other.signIn(), /already exists/);
  assert.equal((await other.go('/api/me')).status, 401);
  nextUser = { sub: 'ms-owner', email: 'pw.owner@qa.test', name: 'Owner' };
  assert.equal(await owner.signIn('?link=1'), '/app?connected=microsoft');
  assert.deepEqual((await (await owner.go('/api/me')).json()).signIn.connected, ['microsoft']);
  const again = new Browser();
  assert.equal(await again.signIn(), '/app');
  assert.equal((await (await again.go('/api/me')).json()).user.email, 'pw.owner@qa.test');
  assert.match(decodeURIComponent((await new Browser().go('/auth/microsoft/start?link=1')).headers.get('location')), /log in first/i);
});

test('forged or expired sign-in answers are refused', async () => {
  const b = new Browser();
  nextUser = { sub: 'ms-forged', email: 'forged@qa.test', name: 'X' }; nextToken = {};
  assert.match(await b.signIn('', true), /expired/i);
  const r = await new Browser().go('/auth/microsoft/callback?code=abc&state=xyz');
  assert.match(decodeURIComponent(r.headers.get('location')), /expired/i);
  assert.equal((await b.go('/api/me')).status, 401);
});
