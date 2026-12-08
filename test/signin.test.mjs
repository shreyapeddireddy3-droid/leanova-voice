// Sign in with Google / Apple against a local fake provider (no real Google or Apple account is used).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SignJWT, exportJWK, generateKeyPair, jwtVerify, importSPKI } from 'jose';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-signin-'));
const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

// ---------- fake identity provider: /google and /apple ----------
let idpPort, idpKeys, appleKey;
const codes = new Map();
let nextUser = { sub: 'g-1', email: 'g1@qa.test', name: 'Google Person' };
const idp = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${idpPort}`);
  const [, prov, rest] = u.pathname.split('/');
  const issuer = `http://127.0.0.1:${idpPort}/${prov}`;
  let body = ''; for await (const c of req) body += c;
  const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (rest === '.well-known') return json(200, { issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks' });
  if (rest === 'jwks') return json(200, { keys: [{ ...(await exportJWK(idpKeys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
  if (rest === 'authorize') {
    const q = u.searchParams, code = crypto.randomBytes(8).toString('hex');
    codes.set(code, { prov, user: nextUser, nonce: q.get('nonce'), challenge: q.get('code_challenge'), redirect: q.get('redirect_uri'), clientId: q.get('client_id') });
    if (q.get('response_mode') === 'form_post') return json(200, { formPost: true, action: q.get('redirect_uri'), code, state: q.get('state') }); // the test posts it
    res.writeHead(302, { location: `${q.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(q.get('state'))}` }); return res.end();
  }
  if (rest === 'token') {
    const f = new URLSearchParams(body), c = codes.get(f.get('code'));
    codes.delete(f.get('code'));
    if (!c || f.get('redirect_uri') !== c.redirect) return json(400, { error: 'invalid_grant' });
    if (c.challenge && crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) return json(400, { error: 'pkce' });
    if (prov === 'apple') { // Apple's client secret is a token signed with the Apple key
      try { await jwtVerify(f.get('client_secret'), appleKey.publicKey, { issuer: 'TEAM123', subject: 'com.leanova.voice.web', audience: issuer }); }
      catch { return json(401, { error: 'invalid_client' }); }
    } else if (f.get('client_secret') !== 'google-secret') return json(401, { error: 'invalid_client' });
    const id_token = await new SignJWT({ nonce: c.nonce, email: c.user.email, email_verified: true, ...(prov === 'apple' ? {} : { name: c.user.name }) })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(issuer).setAudience(c.clientId).setSubject(c.user.sub).setIssuedAt().setExpirationTime('5m').sign(idpKeys.privateKey);
    return json(200, { id_token, access_token: 'x', token_type: 'Bearer' });
  }
  json(404, {});
});

// ---------- app ----------
let proc, origin, logs = '';
async function startApp() {
  const probe = http.createServer(); const port = await listen(probe); await new Promise(r => probe.close(r));
  origin = `http://127.0.0.1:${port}`;
  const pem = appleKey.privateKey.export({ type: 'pkcs8', format: 'pem' });
  proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: {
    ...process.env, NODE_ENV: 'test', PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: '', DB_FILE: path.join(TMP, 'db.json'),
    LV_TEST_SITE_HOST: 'site.leanova.test', LV_TEST_NO_RATE_LIMIT: '1', ELEVENLABS_API_KEY: '',
    GOOGLE_CLIENT_ID: 'google-client', GOOGLE_CLIENT_SECRET: 'google-secret', GOOGLE_ISSUER: `http://127.0.0.1:${idpPort}/google`,
    APPLE_CLIENT_ID: 'com.leanova.voice.web', APPLE_TEAM_ID: 'TEAM123', APPLE_KEY_ID: 'KEY123', APPLE_PRIVATE_KEY: pem.replace(/\n/g, '\\n'),
    APPLE_ISSUER: `http://127.0.0.1:${idpPort}/apple`, MICROSOFT_ISSUER: '', OIDC_ISSUER: '',
  } });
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
  // start a sign-in and come back to the app; returns where the app sent us
  async signIn(provider, query = '', tamper = false) {
    const start = await this.go(`/auth/${provider}/start${query}`);
    assert.equal(start.status, 302);
    const auth = await fetch(start.headers.get('location'), { redirect: 'manual' });
    let back;
    if (auth.status === 302) {
      let loc = auth.headers.get('location');
      if (tamper) loc = loc.replace(/state=[^&]+/, 'state=forged');
      back = await this.go(loc);
    } else { // Apple: the provider posts the answer back as a form
      const f = await auth.json();
      const form = new URLSearchParams({ code: f.code, state: tamper ? 'forged' : f.state, user: JSON.stringify({ name: { firstName: 'Apple', lastName: 'Person' } }) });
      back = await this.go(f.action.replace(/^https?:\/\/[^/]+/, ''), { method: 'POST', body: form, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    }
    return back.headers.get('location');
  }
}
const company = n => ({ name: 'Owner', company: 'Signin Co ' + n, website: 'https://unreachable.invalid', industry: 'packaging' });

before(async () => {
  idpKeys = await generateKeyPair('RS256');
  appleKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  idpPort = await listen(idp);
  await startApp();
});
after(async () => { if (proc) { const d = new Promise(r => proc.once('exit', r)); proc.kill(); await d; } idp.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

test('only switched-on providers are offered', async () => {
  const c = await (await fetch(origin + '/api/config')).json();
  assert.deepEqual(c.signIn.map(p => p.key).sort(), ['apple', 'google']);
});

test('Google sign-up shows the email from Google and asks for no password', async () => {
  const b = new Browser();
  nextUser = { sub: 'g-new', email: 'new.google@qa.test', name: 'Google Person' };
  assert.equal(await b.signIn('google'), '/signup?provider=google');
  const pend = await (await b.go('/api/signup/pending')).json();
  assert.equal(pend.email, 'new.google@qa.test');
  assert.equal(pend.label, 'Google');
  // no website is served here, so only the website field may fail
  const r = await b.json('/api/signup', { ...company(1), website: 'site.leanova.test' });
  assert.ok([200, 400].includes(r.status));
  if (r.status === 400) assert.equal(r.data.field, 'website', 'only the website can fail; no password is asked for');
});

test('sign-up completes and Google signs the same person back in', async () => {
  // serve a tiny website so sign-up can finish
  const site = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<html><head><title>Signin Co</title></head><body><p>We make boxes.</p></body></html>'); });
  const sp = await listen(site);
  try {
    const b = new Browser();
    nextUser = { sub: 'g-2', email: 'owner2@qa.test', name: 'Second Owner' };
    assert.equal(await b.signIn('google'), '/signup?provider=google');
    const r = await b.json('/api/signup', { ...company(2), website: `http://site.leanova.test:${sp}/` });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const me = await (await b.go('/api/me')).json();
    assert.equal(me.user.email, 'owner2@qa.test');
    assert.deepEqual(me.signIn.connected, ['google']);
    assert.equal(me.signIn.hasPassword, false);
    await b.json('/api/logout', {});
    assert.equal((await b.go('/api/me')).status, 401);
    assert.equal(await b.signIn('google'), '/app', 'returning person goes straight to the dashboard');
    assert.equal((await b.go('/api/me')).status, 200);
    // password login is refused for an account without a password
    const pw = await new Browser().json('/api/login', { email: 'owner2@qa.test', password: 'anything-123' });
    assert.equal(pw.status, 400);
  } finally { site.close(); }
});

test('Apple sign-in (form post, signed client secret) works and keeps the name Apple sends once', async () => {
  const b = new Browser();
  nextUser = { sub: 'apple-1', email: 'abc123@privaterelay.appleid.com' };
  assert.equal(await b.signIn('apple'), '/signup?provider=apple');
  const pend = await (await b.go('/api/signup/pending')).json();
  assert.equal(pend.name, 'Apple Person');
  assert.equal(pend.label, 'Apple');
});

test('a sign-in is never joined to an existing account by email; the owner connects it after logging in', async () => {
  const site = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<html><head><title>X</title></head><body><p>Hello</p></body></html>'); });
  const sp = await listen(site);
  try {
    const owner = new Browser();
    const r = await owner.json('/api/signup', { ...company(3), email: 'pw.owner@qa.test', password: 'password-123', website: `http://site.leanova.test:${sp}/` });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    // someone signs in with Google using the same email: refused, not logged into the owner's account
    const other = new Browser();
    nextUser = { sub: 'g-attacker', email: 'pw.owner@qa.test', name: 'Same Email' };
    const where = await other.signIn('google');
    assert.match(decodeURIComponent(where), /already exists/);
    assert.equal((await other.go('/api/me')).status, 401);
    // the logged-in owner connects Google
    nextUser = { sub: 'g-owner', email: 'pw.owner@qa.test', name: 'Owner' };
    assert.equal(await owner.signIn('google', '?link=1'), '/app?connected=google');
    const me = await (await owner.go('/api/me')).json();
    assert.deepEqual(me.signIn.connected, ['google']);
    // now Google logs the owner in
    const again = new Browser();
    assert.equal(await again.signIn('google'), '/app');
    assert.equal((await (await again.go('/api/me')).json()).user.email, 'pw.owner@qa.test');
    // connecting without being logged in is refused
    const anon = new Browser();
    const s = await anon.go('/auth/google/start?link=1');
    assert.match(decodeURIComponent(s.headers.get('location')), /log in first/i);
  } finally { site.close(); }
});

test('forged or expired sign-in answers are refused', async () => {
  const b = new Browser();
  nextUser = { sub: 'g-forged', email: 'forged@qa.test', name: 'X' };
  assert.match(decodeURIComponent(await b.signIn('google', '', true)), /expired/i);
  assert.match(decodeURIComponent(await b.signIn('apple', '', true)), /expired/i);
  const none = new Browser();
  const r = await none.go('/auth/google/callback?code=abc&state=xyz');
  assert.match(decodeURIComponent(r.headers.get('location')), /expired/i);
  assert.equal((await b.go('/api/me')).status, 401);
  assert.equal((await new Browser().go('/auth/unknown/start')).headers.get('location'), '/login');
});
