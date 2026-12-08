// "Sign in with Microsoft" for ANY Microsoft account (…/common/v2.0): the issuer is a template,
// https://<host>/{tenantid}/v2.0, which must match the token's own tenant. Uses a local fake Microsoft.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createProvider, providerConfigs } from '../lib/oidc.js';

const CLIENT = 'leanova-voice-ms', SECRET = 's3cret';
const WORK_TENANT = '11111111-2222-3333-4444-555555555555';
const PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad'; // Microsoft's tenant for personal accounts
let port, keys, base, next = {};
const codes = new Map();
const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, base);
  let body = ''; for await (const c of req) body += c;
  const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/common/v2.0/.well-known/openid-configuration')
    return json(200, { issuer: `${base}/{tenantid}/v2.0`, authorization_endpoint: `${base}/common/authorize`, token_endpoint: `${base}/common/token`, jwks_uri: `${base}/common/keys` });
  if (u.pathname === '/common/keys') return json(200, { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] });
  if (u.pathname === '/common/token') {
    const f = new URLSearchParams(body), c = codes.get(f.get('code'));
    if (!c || f.get('client_secret') !== SECRET) return json(400, { error: 'invalid_grant' });
    const tid = next.tid, iss = next.iss || `${base}/${tid}/v2.0`;
    const id_token = await new SignJWT({ nonce: c.nonce, tid, preferred_username: next.email, name: 'Some Person' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(iss).setAudience(next.aud || CLIENT)
      .setSubject(next.sub || 'user-1').setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
    return json(200, { id_token });
  }
  json(404, {});
});

before(async () => {
  keys = await generateKeyPair('RS256');
  port = await new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  base = `http://127.0.0.1:${port}`;
});
after(() => srv.close());

async function signIn(provider, claims) {
  next = claims;
  const b = await provider.begin('https://app.example/auth/microsoft/callback');
  const code = crypto.randomUUID();
  codes.set(code, { nonce: b.nonce });
  return provider.finish({ code, state: b.state }, { provider: 'microsoft', state: b.state, nonce: b.nonce, verifier: b.verifier, redirectUri: 'https://app.example/auth/microsoft/callback' });
}
const msProvider = (extra = {}) => createProvider(providerConfigs({ MICROSOFT_ISSUER: `${base}/common/v2.0`, MICROSOFT_CLIENT_ID: CLIENT, MICROSOFT_CLIENT_SECRET: SECRET, ...extra })[0]);

test('any Microsoft account: work and personal accounts sign in', async () => {
  const p = msProvider();
  const work = await signIn(p, { tid: WORK_TENANT, email: 'a@contoso.example', sub: 'w1' });
  assert.equal(work.iss, `${base}/${WORK_TENANT}/v2.0`);
  assert.equal(work.email, 'a@contoso.example');
  const personal = await signIn(p, { tid: PERSONAL_TENANT, email: 'me@outlook.example', sub: 'p1' });
  assert.equal(personal.iss, `${base}/${PERSONAL_TENANT}/v2.0`);
});

test('any Microsoft account: issuer must match the token\'s own tenant, and the token must be for Leanova Voice', async () => {
  const p = msProvider();
  await assert.rejects(signIn(p, { tid: WORK_TENANT, iss: `${base}/${PERSONAL_TENANT}/v2.0`, email: 'x@y.example' }), /could not be verified/);
  await assert.rejects(signIn(p, { tid: 'not-a-guid', iss: `${base}/not-a-guid/v2.0`, email: 'x@y.example' }), /could not be verified/);
  await assert.rejects(signIn(p, { tid: WORK_TENANT, iss: `https://evil.example/${WORK_TENANT}/v2.0`, email: 'x@y.example' }), /could not be verified/);
  await assert.rejects(signIn(p, { tid: WORK_TENANT, aud: 'hkaiverse-client', email: 'x@y.example' }), /aud/);
});

test('any Microsoft account: optional tenant allowlist still applies', async () => {
  const p = msProvider({ MICROSOFT_ALLOWED_TENANTS: WORK_TENANT });
  assert.equal((await signIn(p, { tid: WORK_TENANT, email: 'a@contoso.example' })).email, 'a@contoso.example');
  await assert.rejects(signIn(p, { tid: PERSONAL_TENANT, email: 'me@outlook.example' }), /organisation does not have access/);
});
