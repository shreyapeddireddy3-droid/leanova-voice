// "Sign in with Google / Microsoft / Apple" (OpenID Connect, authorization code flow).
// One click, no password. Each provider is off until its settings are present (see .env.example).
//
// Each product has its OWN separate login: Leanova Voice uses its own app registration with every provider
// (its own Google OAuth client, its own Microsoft app, its own Apple Services ID). Only tokens issued to
// Leanova Voice's client ID by the expected issuer are accepted, and accounts live only in Leanova Voice's
// database. So signing in to HKAIVERSE, Practice Studio or any other product never opens Leanova Voice,
// and the other way round.
import crypto from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, SignJWT, importPKCS8 } from 'jose';

const b64u = b => Buffer.from(b).toString('base64url');
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const list = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);

// Reads the settings for every provider that is switched on.
export function providerConfigs(env = process.env) {
  const out = [];
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) out.push({
    key: 'google', label: 'Google',
    issuer: env.GOOGLE_ISSUER || 'https://accounts.google.com',
    // Google signs ID tokens with either form of its issuer
    extraIssuers: env.GOOGLE_ISSUER ? [] : ['accounts.google.com'],
    clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
    scopes: 'openid email profile', pkce: true, authParams: { prompt: 'select_account' },
  });
  // Microsoft Entra (External ID or a work tenant). The older OIDC_* names still work.
  const msIssuer = env.MICROSOFT_ISSUER || env.OIDC_ISSUER, msClient = env.MICROSOFT_CLIENT_ID || env.OIDC_CLIENT_ID;
  if (msIssuer && msClient) out.push({
    key: 'microsoft', label: 'Microsoft', issuer: msIssuer, clientId: msClient,
    clientSecret: env.MICROSOFT_CLIENT_SECRET || env.OIDC_CLIENT_SECRET || '',
    requiredRole: env.MICROSOFT_REQUIRED_ROLE || env.OIDC_REQUIRED_ROLE || '',
    // optional: only people from these Microsoft tenants (directory IDs) may sign in
    allowedTenants: list(env.MICROSOFT_ALLOWED_TENANTS),
    scopes: 'openid profile email', pkce: true, authParams: { prompt: 'select_account' },
  });
  // Apple: needs an Apple Developer account (Services ID, Team ID, and a "Sign in with Apple" key)
  if (env.APPLE_CLIENT_ID && env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY) out.push({
    key: 'apple', label: 'Apple',
    issuer: env.APPLE_ISSUER || 'https://appleid.apple.com',
    clientId: env.APPLE_CLIENT_ID, teamId: env.APPLE_TEAM_ID, keyId: env.APPLE_KEY_ID,
    privateKey: env.APPLE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    // Apple sends the answer (and the name, first time only) back as a form POST from appleid.apple.com
    scopes: 'name email', pkce: false, formPost: true,
  });
  for (const p of out) {
    const K = p.key.toUpperCase();
    p.issuer = p.issuer.replace(/\/$/, '');
    p.redirectUri = env[`${K}_REDIRECT_URI`] || '';
    p.allowedTenants ||= [];
    // another product's registration (HKAIVERSE, Practice Studio, ...) must never be used here
    if (list(env[`${K}_BLOCKED_CLIENT_IDS`]).includes(p.clientId))
      throw new Error(`${K}_CLIENT_ID is another product's registration (for example HKAIVERSE). Leanova Voice must use its own.`);
  }
  return out;
}

export function createProvider(cfg) {
  let meta = null, jwks = null;
  async function discover() {
    if (meta) return meta;
    const r = await fetch(cfg.issuer + '/.well-known/openid-configuration', { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`${cfg.label} sign-in is not reachable right now.`);
    meta = await r.json();
    jwks = createRemoteJWKSet(new URL(meta.jwks_uri));
    return meta;
  }
  // Apple's "client secret" is a short-lived token signed with Leanova's Apple key
  async function clientSecret() {
    if (!cfg.privateKey) return cfg.clientSecret;
    const key = await importPKCS8(cfg.privateKey, 'ES256');
    return new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: cfg.keyId })
      .setIssuer(cfg.teamId).setSubject(cfg.clientId).setAudience(cfg.issuer)
      .setIssuedAt().setExpirationTime('10m').sign(key);
  }
  return {
    key: cfg.key, label: cfg.label, formPost: !!cfg.formPost, configuredRedirect: cfg.redirectUri,
    async begin(redirectUri) {
      const m = await discover();
      const state = b64u(crypto.randomBytes(16)), nonce = b64u(crypto.randomBytes(16)), verifier = b64u(crypto.randomBytes(32));
      const q = { client_id: cfg.clientId, response_type: 'code', redirect_uri: redirectUri, scope: cfg.scopes, state, nonce, ...(cfg.authParams || {}) };
      if (cfg.pkce) Object.assign(q, { code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
      if (cfg.formPost) q.response_mode = 'form_post';
      const u = new URL(m.authorization_endpoint);
      u.search = new URLSearchParams(q);
      return { url: u.href, state, nonce, verifier };
    },
    // checks the provider's answer and returns who signed in: { iss, sub, email, name }
    async finish(params, t) {
      if (params.error) throw new Error(`${cfg.label} sign-in was cancelled.`);
      if (!t || !params.state || params.state !== t.state || t.provider !== cfg.key) throw new Error('Sign-in expired. Please try again.');
      const m = await discover();
      const body = new URLSearchParams({ grant_type: 'authorization_code', code: String(params.code || ''), redirect_uri: t.redirectUri, client_id: cfg.clientId });
      const secret = await clientSecret();
      if (secret) body.set('client_secret', secret);
      if (cfg.pkce) body.set('code_verifier', t.verifier);
      const r = await fetch(m.token_endpoint, { method: 'POST', body, signal: AbortSignal.timeout(10000) });
      const tok = await r.json().catch(() => ({}));
      if (!r.ok || !tok.id_token) throw new Error(`${cfg.label} sign-in could not be completed.`);
      // signature, issuer and audience: a token made for HKAIVERSE (or any other product) fails here
      // Microsoft "any account" (…/common/v2.0 or …/organizations/v2.0) publishes its issuer as a template,
      // https://login.microsoftonline.com/{tenantid}/v2.0: the token's issuer must be that template filled
      // with the token's own tenant ID.
      const multiTenant = m.issuer.includes('{tenantid}');
      const { payload } = await jwtVerify(tok.id_token, jwks, { ...(multiTenant ? {} : { issuer: [m.issuer, ...(cfg.extraIssuers || [])] }), audience: cfg.clientId });
      if (multiTenant && !(GUID.test(String(payload.tid || '')) && payload.iss === m.issuer.replace('{tenantid}', payload.tid)))
        throw new Error('Sign-in could not be verified.');
      if (payload.nonce !== t.nonce) throw new Error('Sign-in could not be verified.');
      if (cfg.allowedTenants.length && !cfg.allowedTenants.includes(payload.tid)) throw new Error('Your organisation does not have access to Leanova Voice.');
      if (cfg.requiredRole && !(payload.roles || []).includes(cfg.requiredRole)) throw new Error('Your account does not have access to Leanova Voice.');
      let email = String(payload.email || '').toLowerCase();
      if (!email && cfg.key === 'microsoft' && /@/.test(payload.preferred_username || '')) email = String(payload.preferred_username).toLowerCase();
      // an email the provider says is NOT verified is not used (Google and Apple report this)
      const ev = payload.email_verified;
      if (ev === false || ev === 'false') email = '';
      let name = String(payload.name || '');
      if (!name && params.user) { try { const u = JSON.parse(params.user); name = [u.name?.firstName, u.name?.lastName].filter(Boolean).join(' '); } catch {} } // Apple, first sign-in only
      return { iss: payload.iss, sub: String(payload.sub), email, name };
    },
  };
}

// small signed values for cookies (sign-in in progress, new account waiting for company details)
export function signer(secret) {
  const mac = p => crypto.createHmac('sha256', secret).update(p).digest('base64url');
  return {
    sign: obj => { const p = b64u(JSON.stringify(obj)); return p + '.' + mac(p); },
    unsign: v => {
      const [p, s] = String(v || '').split('.');
      if (!p || !s) return null;
      const want = mac(p);
      if (want.length !== s.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(s))) return null;
      try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch { return null; }
    },
  };
}
