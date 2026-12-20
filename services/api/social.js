// Sign-in with Google or Facebook (OAuth 2.0 authorisation code with PKCE). Off unless explicitly enabled.
// Enabled only with: NIRAPAD_SOCIAL_ENABLED=1, a public https origin, and each provider's client id and secret.
// Secrets stay on the server. Every login needs a state value (single use, 10-minute life) and a PKCE verifier.
// X (Twitter) is not offered: its login API is paid and does not return a verified email.
import crypto from 'node:crypto';

export const PROVIDERS = {
  google: {
    label: 'Google',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    scope: 'openid email profile',
    prefix: 'NIRAPAD_GOOGLE',
    normalise: (u) => ({ sub: String(u.sub || ''), email: String(u.email || '').toLowerCase(), emailVerified: u.email_verified === true, name: String(u.name || '') }),
  },
  facebook: {
    label: 'Facebook',
    authUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
    userUrl: 'https://graph.facebook.com/v21.0/me?fields=id,name,email',
    scope: 'email public_profile',
    prefix: 'NIRAPAD_FACEBOOK',
    // Facebook only returns an email that it has verified for the account.
    normalise: (u) => ({ sub: String(u.id || ''), email: String(u.email || '').toLowerCase(), emailVerified: Boolean(u.email), name: String(u.name || '') }),
  },
};

const TTL_MS = 10 * 60e3;
const MAX_PENDING = 2000;
const b64u = (buf) => Buffer.from(buf).toString('base64url');

export function createSocialService({ env = process.env, fetchImpl = fetch, clock = () => Date.now() } = {}) {
  const origin = env.NIRAPAD_PUBLIC_ORIGIN || '';
  const enabled = env.NIRAPAD_SOCIAL_ENABLED === '1' && /^https:\/\//.test(origin);
  const pending = new Map();

  const creds = (name) => {
    const p = PROVIDERS[name];
    if (!p) return null;
    const id = env[`${p.prefix}_CLIENT_ID`];
    const secret = env[`${p.prefix}_CLIENT_SECRET`];
    return id && secret ? { id, secret } : null;
  };
  const redirectUri = (name) => `${origin}/api/oauth/${name}/callback`;

  const prune = () => {
    const t = clock();
    for (const [k, v] of pending) if (v.expires <= t) pending.delete(k);
    while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
  };

  return {
    available(name) {
      return Boolean(enabled && creds(name));
    },
    /** Starts a login. Returns the provider URL to redirect the browser to. */
    start(name) {
      const c = creds(name);
      const p = PROVIDERS[name];
      if (!enabled || !c || !p) return null;
      prune();
      const state = crypto.randomBytes(32).toString('base64url');
      const verifier = crypto.randomBytes(48).toString('base64url');
      pending.set(state, { provider: name, verifier, expires: clock() + TTL_MS });
      const url = new URL(p.authUrl);
      url.search = new URLSearchParams({
        client_id: c.id,
        redirect_uri: redirectUri(name),
        response_type: 'code',
        scope: p.scope,
        state,
        code_challenge: b64u(crypto.createHash('sha256').update(verifier).digest()),
        code_challenge_method: 'S256',
      }).toString();
      return url.toString();
    },
    /** Completes a login. Returns { provider, sub, email, name } or null. The state is consumed either way. */
    async finish(name, state, code) {
      const p = PROVIDERS[name];
      const c = creds(name);
      const entry = pending.get(String(state));
      pending.delete(String(state));
      if (!enabled || !p || !c || !entry || entry.provider !== name || entry.expires <= clock() || !code) return null;
      const tokenRes = await fetchImpl(p.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, grant_type: 'authorization_code', code: String(code), redirect_uri: redirectUri(name), code_verifier: entry.verifier }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!tokenRes.ok) return null;
      const { access_token: token } = await tokenRes.json();
      if (!token) return null;
      const userRes = await fetchImpl(p.userUrl, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!userRes.ok) return null;
      const who = p.normalise(await userRes.json());
      if (!who.sub || !who.email || !who.emailVerified) return null;
      return { provider: name, ...who };
    },
  };
}
