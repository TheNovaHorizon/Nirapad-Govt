// Cloudflare Access gate (architecture 9.1, Phase 0 identity). When NIRAPAD_ACCESS_TEAM and NIRAPAD_ACCESS_AUD are set,
// every request except /api/health must carry the Cf-Access-Jwt-Assertion token that Cloudflare Access issues after
// the user signs in (with MFA, as configured in the Access policy). This module verifies that token with node:crypto
// only: RS256 signature against the team's published keys, issuer, audience, expiry and not-before claims.
// The app still checks the email claim against its own user list, so a valid Access login with no local account gets nothing.
import crypto from 'node:crypto';

const KEY_TTL_MS = 60 * 60e3;
const CLOCK_SKEW_S = 60;

export class AccessError extends Error {}

const b64urlToBuffer = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/**
 * @param {object} o
 * @param {string} o.team         Access team name, e.g. "example" for example.cloudflareaccess.com
 * @param {string} o.aud          the Access application's audience tag
 * @param {Function} [o.fetchImpl] injectable fetch (tests)
 * @param {Function} [o.now]       injectable clock in ms (tests)
 * @returns {(token: string) => Promise<{ email: string, sub: string, exp: number }>}
 */
export function createAccessVerifier({ team, aud, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  if (!/^[a-z0-9-]{1,63}$/i.test(String(team || ''))) throw new Error('NIRAPAD_ACCESS_TEAM must be the team name only');
  if (!aud) throw new Error('NIRAPAD_ACCESS_AUD is required');
  const issuer = `https://${team}.cloudflareaccess.com`;
  let keys = null;
  let fetchedAt = 0;

  async function loadKeys(force = false) {
    if (!keys || force || now() - fetchedAt > KEY_TTL_MS) {
      const res = await fetchImpl(`${issuer}/cdn-cgi/access/certs`);
      if (!res.ok) throw new AccessError(`could not load Access signing keys (HTTP ${res.status})`);
      const body = await res.json();
      keys = new Map((body.keys || []).map((k) => [k.kid, k]));
      fetchedAt = now();
    }
    return keys;
  }

  return async function verify(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || !parts.every(Boolean)) throw new AccessError('malformed token');
    const [h, p, s] = parts;

    let header;
    let payload;
    try {
      header = JSON.parse(b64urlToBuffer(h).toString('utf8'));
      payload = JSON.parse(b64urlToBuffer(p).toString('utf8'));
    } catch {
      throw new AccessError('malformed token');
    }
    if (header.alg !== 'RS256') throw new AccessError('unsupported algorithm');

    let jwk = (await loadKeys()).get(header.kid);
    if (!jwk) jwk = (await loadKeys(true)).get(header.kid); // the team may have rotated its keys
    if (!jwk) throw new AccessError('unknown signing key');

    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const valid = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, b64urlToBuffer(s));
    if (!valid) throw new AccessError('bad signature');

    const t = Math.floor(now() / 1000);
    if (payload.iss !== issuer) throw new AccessError('issuer mismatch');
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(aud)) throw new AccessError('audience mismatch');
    if (typeof payload.exp !== 'number' || payload.exp < t - CLOCK_SKEW_S) throw new AccessError('token expired');
    if (typeof payload.nbf === 'number' && payload.nbf > t + CLOCK_SKEW_S) throw new AccessError('token not yet valid');
    if (!payload.email || typeof payload.email !== 'string') throw new AccessError('no email claim');

    return { email: payload.email.trim().toLowerCase(), sub: String(payload.sub || ''), exp: payload.exp };
  };
}
