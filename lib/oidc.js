// "Sign in with Microsoft" (OpenID Connect, authorization code + PKCE).
// Same kind of sign-in HKAIVERSE uses (Microsoft Entra), but Leanova has its OWN app registration:
//  - only tokens issued to Leanova's client ID (audience) by the configured issuer are accepted,
//  - Leanova accounts and permissions live only in Leanova's database,
// so signing in to HKAIVERSE never gives access to Leanova, and the other way round.
// Off until MICROSOFT_ISSUER and MICROSOFT_CLIENT_ID are set (see .env.example).
import crypto from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const b64u = b => Buffer.from(b).toString('base64url');

export function providerConfigs(env = process.env) {
  const issuer = env.MICROSOFT_ISSUER || env.OIDC_ISSUER; // OIDC_* are older names for the same settings
  const clientId = env.MICROSOFT_CLIENT_ID || env.OIDC_CLIENT_ID;
  if (!issuer || !clientId) return [];
  const blocked = String(env.MICROSOFT_BLOCKED_CLIENT_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (blocked.includes(clientId)) throw new Error('MICROSOFT_CLIENT_ID is another product\'s registration (for example HKAIVERSE). Leanova must use its own.');
  return [{
    key: 'microsoft', label: 'Microsoft',
    issuer: issuer.replace(/\/$/, ''), clientId,
    clientSecret: env.MICROSOFT_CLIENT_SECRET || env.OIDC_CLIENT_SECRET || '',
    requiredRole: env.MICROSOFT_REQUIRED_ROLE || env.OIDC_REQUIRED_ROLE || '',
    // optional: only people from these Microsoft tenants (directory IDs) may sign in
    allowedTenants: String(env.MICROSOFT_ALLOWED_TENANTS || '').split(',').map(s => s.trim()).filter(Boolean),
    scopes: 'openid profile email',
    redirectUri: env.MICROSOFT_REDIRECT_URI || '',
  }];
}

export function createProvider(cfg) {
  let meta = null, jwks = null;
  async function discover() {
    if (meta) return meta;
    const r = await fetch(cfg.issuer + '/.well-known/openid-configuration', { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('Microsoft sign-in is not reachable right now.');
    meta = await r.json();
    jwks = createRemoteJWKSet(new URL(meta.jwks_uri));
    return meta;
  }
  return {
    key: cfg.key, label: cfg.label, configuredRedirect: cfg.redirectUri,
    async begin(redirectUri) {
      const m = await discover();
      const state = b64u(crypto.randomBytes(16)), nonce = b64u(crypto.randomBytes(16)), verifier = b64u(crypto.randomBytes(32));
      const u = new URL(m.authorization_endpoint);
      u.search = new URLSearchParams({
        client_id: cfg.clientId, response_type: 'code', redirect_uri: redirectUri, scope: cfg.scopes, state, nonce,
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', prompt: 'select_account',
      });
      return { url: u.href, state, nonce, verifier };
    },
    // checks Microsoft's answer and returns who signed in: { iss, sub, email, name }
    async finish(params, t) {
      if (params.error) throw new Error('Microsoft sign-in was cancelled.');
      if (!t || !params.state || params.state !== t.state || t.provider !== cfg.key) throw new Error('Sign-in expired. Please try again.');
      const m = await discover();
      const body = new URLSearchParams({ grant_type: 'authorization_code', code: String(params.code || ''), redirect_uri: t.redirectUri, client_id: cfg.clientId, code_verifier: t.verifier });
      if (cfg.clientSecret) body.set('client_secret', cfg.clientSecret);
      const r = await fetch(m.token_endpoint, { method: 'POST', body, signal: AbortSignal.timeout(10000) });
      const tok = await r.json().catch(() => ({}));
      if (!r.ok || !tok.id_token) throw new Error('Microsoft sign-in could not be completed.');
      // signature, issuer and audience: a token made for HKAIVERSE (or any other app) fails here
      const { payload } = await jwtVerify(tok.id_token, jwks, { issuer: m.issuer, audience: cfg.clientId });
      if (payload.nonce !== t.nonce) throw new Error('Sign-in could not be verified.');
      if (cfg.allowedTenants.length && !cfg.allowedTenants.includes(payload.tid)) throw new Error('Your organisation does not have access to Leanova Voice.');
      if (cfg.requiredRole && !(payload.roles || []).includes(cfg.requiredRole)) throw new Error('Your account does not have access to Leanova Voice.');
      let email = String(payload.email || '').toLowerCase();
      if (!email && /@/.test(payload.preferred_username || '')) email = String(payload.preferred_username).toLowerCase();
      return { iss: payload.iss, sub: String(payload.sub), email, name: String(payload.name || '') };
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
