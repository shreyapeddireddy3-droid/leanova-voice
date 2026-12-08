// "Sign in with Google / Microsoft / Apple" against local fake providers (no real accounts are used).
// Also checks each product keeps its own login: tokens made for HKAIVERSE (or any other app) are refused.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SignJWT, exportJWK, exportPKCS8, generateKeyPair, jwtVerify } from 'jose';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-signin-'));
const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const HKAIVERSE_CLIENT = 'hkaiverse-client', TENANT = 'tenant-leanova';
// Leanova Voice's own registration with each fake provider
const CLIENT = { microsoft: 'leanova-voice-ms', google: 'leanova-voice-google', apple: 'com.leanova.voice' };
const SECRET = { microsoft: 'leanova-ms-secret', google: 'leanova-google-secret' };
const APPLE_TEAM = 'TEAM123', APPLE_KEY = 'KEY123';

// ---------- fake Google / Microsoft / Apple, at /google, /ms and /apple ----------
let idpPort, idpKeys, appleKeys;
const codes = new Map();
// who signs in next, and how the token is made (to test tokens meant for other apps)
let nextUser = {}, nextToken = {};
const PREFIX = { ms: 'microsoft', google: 'google', apple: 'apple' };
const idp = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${idpPort}`);
  const [, pre, rest = ''] = u.pathname.match(/^\/(ms|google|apple)\/?(.*)$/) || [];
  const prov = PREFIX[pre], issuer = `http://127.0.0.1:${idpPort}/${pre}`;
  let body = ''; for await (const c of req) body += c;
  const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (!prov) return json(404, {});
  if (rest === '.well-known/openid-configuration') return json(200, { issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks' });
  if (rest === 'jwks') return json(200, { keys: [{ ...(await exportJWK(idpKeys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
  if (rest === 'authorize') {
    const q = u.searchParams, code = crypto.randomBytes(8).toString('hex');
    codes.set(code, { prov, user: nextUser, nonce: q.get('nonce'), challenge: q.get('code_challenge'), redirect: q.get('redirect_uri'), clientId: q.get('client_id') });
    // Apple: the browser POSTs the answer back (form_post); here the fake says what to post
    if (q.get('response_mode') === 'form_post') {
      const fields = { code, state: q.get('state') };
      if (nextUser.appleName) fields.user = JSON.stringify({ name: nextUser.appleName, email: nextUser.email });
      return json(200, { post: q.get('redirect_uri'), fields });
    }
    res.writeHead(302, { location: `${q.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(q.get('state'))}` }); return res.end();
  }
  if (rest === 'token') {
    const f = new URLSearchParams(body), c = codes.get(f.get('code'));
    codes.delete(f.get('code'));
    if (!c || c.prov !== prov || f.get('redirect_uri') !== c.redirect || f.get('client_id') !== CLIENT[prov]) return json(400, { error: 'invalid_grant' });
    if (prov === 'apple') {
      // Apple's client secret is a token signed with Leanova Voice's Apple key
      try {
        const { payload, protectedHeader } = await jwtVerify(f.get('client_secret') || '', appleKeys.publicKey, { issuer: APPLE_TEAM, subject: CLIENT.apple, audience: issuer });
        if (protectedHeader.kid !== APPLE_KEY || !payload.exp) throw new Error('kid');
      } catch { return json(401, { error: 'invalid_client' }); }
    } else {
      if (crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) return json(400, { error: 'pkce' });
      if (f.get('client_secret') !== SECRET[prov]) return json(401, { error: 'invalid_client' });
    }
    const claims = { nonce: c.nonce, email: c.user.email, tid: nextToken.tid || TENANT };
    if (prov !== 'apple') claims.name = c.user.name; // Apple never puts the name in the token
    if ('emailVerified' in c.user) claims.email_verified = c.user.emailVerified;
    const id_token = await new SignJWT(claims)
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
let proc, origin, applePem;
function appEnv(port, extra = {}) {
  const idp = pre => `http://127.0.0.1:${idpPort}/${pre}`;
  return {
    ...process.env, NODE_ENV: 'test', PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: '', DB_FILE: path.join(TMP, 'db.json'),
    LV_TEST_SITE_HOST: 'site.leanova.test', LV_TEST_NO_RATE_LIMIT: '1', ELEVENLABS_API_KEY: '',
    GOOGLE_ISSUER: idp('google'), GOOGLE_CLIENT_ID: CLIENT.google, GOOGLE_CLIENT_SECRET: SECRET.google, GOOGLE_BLOCKED_CLIENT_IDS: HKAIVERSE_CLIENT,
    MICROSOFT_ISSUER: idp('ms'), MICROSOFT_CLIENT_ID: CLIENT.microsoft, MICROSOFT_CLIENT_SECRET: SECRET.microsoft,
    MICROSOFT_ALLOWED_TENANTS: TENANT, MICROSOFT_BLOCKED_CLIENT_IDS: HKAIVERSE_CLIENT, OIDC_ISSUER: '', OIDC_CLIENT_ID: '',
    APPLE_ISSUER: idp('apple'), APPLE_CLIENT_ID: CLIENT.apple, APPLE_TEAM_ID: APPLE_TEAM, APPLE_KEY_ID: APPLE_KEY,
    APPLE_PRIVATE_KEY: applePem.replace(/\n/g, '\\n'), APPLE_BLOCKED_CLIENT_IDS: HKAIVERSE_CLIENT,
    ...extra,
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
  // press "Continue with <provider>" and come back to the app; returns where the app sent us
  async signIn(provider = 'microsoft', query = '', tamper = false) {
    const start = await this.go(`/auth/${provider}/start${query}`);
    assert.equal(start.status, 302);
    const auth = await fetch(start.headers.get('location'), { redirect: 'manual' });
    let back;
    if (auth.status === 200) { // Apple: form POST back to the app
      const { post, fields } = await auth.json();
      if (tamper) fields.state = 'forged';
      back = await this.go(post, { method: 'POST', body: new URLSearchParams(fields), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    } else {
      let loc = auth.headers.get('location');
      if (tamper) loc = loc.replace(/state=[^&]+/, 'state=forged');
      back = await this.go(loc);
    }
    return decodeURIComponent(back.headers.get('location'));
  }
}
let n = 0;
const company = () => ({ name: 'Owner', company: 'Signin Co ' + ++n, website: `http://site.leanova.test:${sitePort}/`, industry: 'packaging' });

before(async () => {
  idpKeys = await generateKeyPair('RS256');
  appleKeys = await generateKeyPair('ES256', { extractable: true });
  applePem = await exportPKCS8(appleKeys.privateKey);
  idpPort = await listen(idp); sitePort = await listen(site);
  await startApp();
});
after(async () => { if (proc) { const d = new Promise(r => proc.once('exit', r)); proc.kill(); await d; } idp.close(); site.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

test('Google, Microsoft and Apple are all offered; unknown providers are not', async () => {
  const c = await (await fetch(origin + '/api/config')).json();
  assert.deepEqual(c.signIn, [{ key: 'google', label: 'Google' }, { key: 'microsoft', label: 'Microsoft' }, { key: 'apple', label: 'Apple' }]);
  assert.equal((await new Browser().go('/auth/facebook/start')).headers.get('location'), '/login');
});

for (const [provider, label] of [['google', 'Google'], ['microsoft', 'Microsoft'], ['apple', 'Apple']]) {
  test(`a new person signs up with ${label} in one click, without a password, and signs back in`, async () => {
    const b = new Browser();
    nextUser = { sub: `${provider}-1`, email: `owner.${provider}@qa.test`, name: 'First Owner', appleName: { firstName: 'First', lastName: 'Owner' } }; nextToken = {};
    assert.equal(await b.signIn(provider), '/signup?provider=' + provider);
    const pend = await (await b.go('/api/signup/pending')).json();
    assert.equal(pend.email, `owner.${provider}@qa.test`);
    assert.equal(pend.label, label);
    assert.equal(pend.name, 'First Owner', 'name is passed on (Apple sends it only in the first answer)');
    const r = await b.json('/api/signup', company());
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const me = await (await b.go('/api/me')).json();
    assert.deepEqual(me.signIn.connected, [provider]);
    assert.equal(me.signIn.hasPassword, false);
    await b.json('/api/logout', {});
    assert.equal((await b.go('/api/me')).status, 401);
    nextUser = { ...nextUser, appleName: undefined };
    assert.equal(await b.signIn(provider), '/app', 'a returning person goes straight to the dashboard');
    assert.equal((await b.go('/api/me')).status, 200);
    assert.equal((await new Browser().json('/api/login', { email: `owner.${provider}@qa.test`, password: 'anything-123' })).status, 400, 'no password login for this account');
  });
}

test('the same person on two providers gets no access through the other by email', async () => {
  // owner.google@qa.test exists from the Google test; signing in with Microsoft under that email is not joined
  const b = new Browser();
  nextUser = { sub: 'ms-same-email', email: 'owner.google@qa.test', name: 'Same' }; nextToken = {};
  assert.match(await b.signIn('microsoft'), /already exists/);
  assert.equal((await b.go('/api/me')).status, 401);
});

test('separate login per product: tokens made for HKAIVERSE, another issuer or another tenant are refused', async () => {
  const cases = [];
  for (const provider of ['google', 'microsoft', 'apple']) {
    cases.push([provider, { audience: HKAIVERSE_CLIENT }, `${provider}: token issued to the HKAIVERSE app`]);
    cases.push([provider, { issuer: 'https://hkaiverse.example/v2.0' }, `${provider}: token from another issuer`]);
  }
  cases.push(['microsoft', { tid: 'tenant-hkaiverse' }, 'microsoft: person from another Microsoft tenant']);
  for (const [provider, token, why] of cases) {
    const b = new Browser();
    nextUser = { sub: 'hk-' + crypto.randomUUID(), email: 'hk.person@qa.test', name: 'HK Person' }; nextToken = token;
    const where = await b.signIn(provider);
    assert.match(where, /^\/login\?error=/, why);
    assert.equal((await b.go('/api/me')).status, 401, why);
    assert.deepEqual(await (await b.go('/api/signup/pending')).json(), {}, why + ': nothing is remembered');
  }
  nextToken = {};
});

test('an email the provider marks as unverified is not used', async () => {
  const b = new Browser();
  nextUser = { sub: 'google-unverified', email: 'unverified@qa.test', name: 'U', emailVerified: false }; nextToken = {};
  assert.match(await b.signIn('google'), /did not share an email/);
  assert.deepEqual(await (await b.go('/api/signup/pending')).json(), {});
});

test('the app refuses to start with another product\'s registration (any provider)', async () => {
  for (const extra of [{ MICROSOFT_CLIENT_ID: HKAIVERSE_CLIENT }, { GOOGLE_CLIENT_ID: HKAIVERSE_CLIENT }, { APPLE_CLIENT_ID: HKAIVERSE_CLIENT }]) {
    const port = await freePort();
    const p = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: appEnv(port, extra) });
    let out = ''; p.stderr.on('data', b => (out += b)); p.stdout.on('data', b => (out += b));
    const code = await new Promise(r => p.once('exit', r));
    assert.notEqual(code, 0, JSON.stringify(extra));
    assert.match(out, /another product's registration/);
  }
});

test('a sign-in is never joined to an existing account by email; the owner connects it after logging in', async () => {
  const owner = new Browser();
  const r = await owner.json('/api/signup', { ...company(), email: 'pw.owner@qa.test', password: 'password-123' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const other = new Browser();
  nextUser = { sub: 'g-other', email: 'pw.owner@qa.test', name: 'Same Email' }; nextToken = {};
  assert.match(await other.signIn('google'), /already exists/);
  assert.equal((await other.go('/api/me')).status, 401);
  nextUser = { sub: 'g-owner', email: 'pw.owner@qa.test', name: 'Owner' };
  assert.equal(await owner.signIn('google', '?link=1'), '/app?connected=google');
  nextUser = { sub: 'a-owner', email: 'relay@privaterelay.appleid.com', name: '' };
  assert.equal(await owner.signIn('apple', '?link=1'), '/app?connected=apple');
  assert.deepEqual((await (await owner.go('/api/me')).json()).signIn.connected.sort(), ['apple', 'google']);
  for (const [prov, sub] of [['google', 'g-owner'], ['apple', 'a-owner']]) {
    const again = new Browser();
    nextUser = { sub, email: 'whatever@qa.test', name: '' };
    assert.equal(await again.signIn(prov), '/app');
    assert.equal((await (await again.go('/api/me')).json()).user.email, 'pw.owner@qa.test');
  }
  assert.match(decodeURIComponent((await new Browser().go('/auth/microsoft/start?link=1')).headers.get('location')), /log in first/i);
});

test('forged or expired sign-in answers are refused, and each provider only answers the way it should', async () => {
  for (const provider of ['google', 'microsoft', 'apple']) {
    const b = new Browser();
    nextUser = { sub: `${provider}-forged`, email: 'forged@qa.test', name: 'X' }; nextToken = {};
    assert.match(await b.signIn(provider, '', true), /expired/i, provider);
    assert.equal((await b.go('/api/me')).status, 401);
  }
  const r = await new Browser().go('/auth/microsoft/callback?code=abc&state=xyz');
  assert.match(decodeURIComponent(r.headers.get('location')), /expired/i);
  // a POST answer is only accepted from Apple, a GET answer only from Google / Microsoft
  const post = await new Browser().go('/auth/google/callback', { method: 'POST', body: 'code=a&state=b', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(post.headers.get('location'), '/login');
  assert.equal((await new Browser().go('/auth/apple/callback?code=a&state=b')).headers.get('location'), '/login');
});

test('Apple\'s sign-in cookie works across its form POST (SameSite=None; Secure)', async () => {
  const start = await new Browser().go('/auth/apple/start');
  const c = start.headers.getSetCookie().find(x => x.startsWith('lv_signin='));
  assert.match(c, /SameSite=None/); assert.match(c, /Secure/);
  const g = (await new Browser().go('/auth/google/start')).headers.getSetCookie().find(x => x.startsWith('lv_signin='));
  assert.match(g, /SameSite=Lax/);
});
