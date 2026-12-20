// Passkeys (WebAuthn). The library @simplewebauthn/server (pinned, audited) performs the cryptographic checks only;
// everything around it is here so the surface stays small:
//  - fails closed: nothing works until NIRAPAD_RP_ID and NIRAPAD_PUBLIC_ORIGIN are set;
//  - each challenge is single use, bound to its purpose (register or login), and expires after 5 minutes;
//  - user verification (PIN, biometric or device unlock) is required on every ceremony;
//  - a signature counter that does not increase is refused, which blocks cloned authenticators;
//  - credential ids are looked up exactly, never by prefix.
import crypto from 'node:crypto';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';

const TTL_MS = 5 * 60e3;
const MAX_PENDING = 2000;

export const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => new Uint8Array(Buffer.from(String(s), 'base64url'));

/**
 * Passkey registration policy (Option A: device-native passkeys).
 *
 * Registration asks for attestation "none": the device proves possession of its private key and performs local user
 * verification (biometric or PIN), but NIRAPAD does not collect device attestation and does not allowlist device models.
 * Cryptographic verification (challenge, origin, RP ID, signature) is always performed by the WebAuthn library, and user
 * verification is required on every ceremony. Attestation is an optional assurance layer; it is not a precondition
 * for using passkeys, and requiring it made registration impossible with the browser's attestation "none" request.
 *
 * NIRAPAD_PASSKEY_ATTESTATION accepts "none" (default). "off" is accepted as an alias for "none" so older local
 * environments keep starting. "enforce" is refused at start-up: that mode required a device-model allowlist and
 * conflicted with the browser request, so silently honouring it would only hide a broken registration path.
 */
export function attestationPolicy(env = process.env) {
  const mode = String(env.NIRAPAD_PASSKEY_ATTESTATION || 'none').toLowerCase();
  if (mode === 'enforce') {
    throw new Error('NIRAPAD_PASSKEY_ATTESTATION=enforce is no longer supported; set it to none (device-native passkeys)');
  }
  if (mode !== 'none' && mode !== 'off') throw new Error('NIRAPAD_PASSKEY_ATTESTATION must be none');
  return { mode: 'none' };
}

/** True when a verified registration is acceptable. Pure, so it can be tested without a device. User verification is
 *  mandatory: a credential created without it (presence only) is refused even though the library accepted the signature. */
export function attestationAllowed(info, policy) {
  if (!policy || policy.mode !== 'none') return false;
  return Boolean(info) && info.userVerified === true;
}

/** A normalised origin: https (or http on localhost), a host, and nothing else. No path, query, fragment or credentials, and no trailing slash. */
export function isNormalizedOrigin(origin) {
  if (typeof origin !== 'string') return false;
  let u;
  try { u = new URL(origin); } catch { return false; }
  const secure = u.protocol === 'https:';
  const loopback = u.protocol === 'http:' && u.hostname === 'localhost';
  if (!secure && !loopback) return false;
  if (u.username || u.password || u.search || u.hash) return false;
  return origin === u.origin;
}

export function createPasskeyService({ rpID, origin, rpName = 'NIRAPAD', clock = () => Date.now(), env = process.env }) {
  const policy = attestationPolicy(env);
  const configured = Boolean(rpID && isNormalizedOrigin(origin));
  const pending = new Map();

  const prune = () => {
    const t = clock();
    for (const [k, v] of pending) if (v.expires <= t) pending.delete(k);
    while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
  };
  const remember = (purpose, challenge, userId = null, extra = null) => {
    prune();
    const key = crypto.randomBytes(24).toString('base64url');
    pending.set(key, { purpose, challenge, userId, extra, expires: clock() + TTL_MS });
    return key;
  };
  // Removed the moment it is read, whether or not the check later passes: a challenge can never be replayed.
  const take = (key, purpose) => {
    const p = pending.get(String(key));
    pending.delete(String(key));
    if (!p || p.purpose !== purpose || p.expires <= clock()) return null;
    return p;
  };

  return {
    configured,
    async registrationOptions(user, existing) {
      const options = await generateRegistrationOptions({
        rpName,
        rpID,
        userName: user.email,
        userDisplayName: user.name,
        userID: new TextEncoder().encode(user.id),
        attestationType: 'none',
        excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      return { key: remember('register', options.challenge, user.id), options };
    },
    async verifyRegistration(user, key, response) {
      const p = take(key, 'register');
      if (!p || p.userId !== user.id) return null;
      const v = await verifyRegistrationResponse({
        response,
        expectedChallenge: p.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
      if (!v.verified || !v.registrationInfo) return null;
      if (!attestationAllowed(v.registrationInfo, policy)) return null;
      const c = v.registrationInfo.credential;
      return { id: c.id, publicKey: b64u(c.publicKey), counter: c.counter, transports: c.transports ?? [] };
    },
    /** Fresh passkey check for one protected action. Only this account's passkeys are offered. */
    async stepUpOptions(userId, credentials, action) {
      const options = await generateAuthenticationOptions({
        rpID,
        userVerification: 'required',
        allowCredentials: credentials.map((c) => ({ id: c.id, transports: c.transports })),
      });
      return { key: remember('stepup', options.challenge, userId, { action }), options };
    },
    /** Verifies the step-up assertion: the challenge must have been issued for this action and this account. */
    async verifyStepUp(key, response, credentials, action) {
      const p = take(key, 'stepup');
      if (!p || !response || typeof response.id !== 'string' || !p.extra || p.extra.action !== action) return null;
      const stored = credentials.find((c) => c.id === response.id);
      if (!stored) return null;
      const v = await verifyAuthenticationResponse({
        response,
        expectedChallenge: p.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: { id: stored.id, publicKey: fromB64u(stored.publicKey), counter: stored.counter, transports: stored.transports },
      });
      if (!v.verified) return null;
      const next = v.authenticationInfo.newCounter;
      if (next !== 0 && next <= stored.counter) return null;
      return { credentialId: stored.id, newCounter: next };
    },
    async loginOptions() {
      const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
      return { key: remember('login', options.challenge), options };
    },
    /** Login challenge limited to the given credential ids and bound to one account (or to none, for unknown numbers). */
    async loginOptionsFor(credentialIds, userId) {
      const options = await generateAuthenticationOptions({
        rpID,
        userVerification: 'required',
        allowCredentials: credentialIds.map((id) => ({ id, type: 'public-key' })),
      });
      return { key: remember('login', options.challenge, userId), options };
    },
    /** Returns the new signature counter, or null when the response is not acceptable. */
    async verifyLogin(key, response, findCredential) {
      const p = take(key, 'login');
      if (!p || !response || typeof response.id !== 'string') return null;
      const stored = findCredential(response.id);
      if (!stored) return null;
      const v = await verifyAuthenticationResponse({
        response,
        expectedChallenge: p.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: { id: stored.id, publicKey: fromB64u(stored.publicKey), counter: stored.counter, transports: stored.transports },
      });
      if (!v.verified) return null;
      const next = v.authenticationInfo.newCounter;
      if (next !== 0 && next <= stored.counter) return null; // cloned-authenticator guard
      return { credentialId: stored.id, newCounter: next, userId: p.userId };
    },
  };
}
