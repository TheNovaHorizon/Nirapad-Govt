// Cloudflare Access token verification (services/api/cloudflare-access.js) against real RS256 signatures.
// Keys are generated per run; the team's key endpoint is a local stub, so no network is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createAccessVerifier, AccessError } from '../services/api/cloudflare-access.js';

const TEAM = 'nirapad-test';
const AUD = 'aud-tag-0123456789abcdef';
const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const b64u = (buf) => Buffer.from(buf).toString('base64url');

function makeKey(kid) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

function sign(key, claims, header = {}) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...header }));
  const p = b64u(JSON.stringify(claims));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key.privateKey);
  return `${h}.${p}.${b64u(sig)}`;
}

function harness({ keys, nowMs = 1_800_000_000_000 }) {
  let current = keys;
  let fetches = 0;
  const fetchImpl = async (url) => {
    fetches += 1;
    if (url !== `${ISSUER}/cdn-cgi/access/certs`) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ keys: current.map((k) => k.jwk) }) };
  };
  let clock = nowMs;
  const verify = createAccessVerifier({ team: TEAM, aud: AUD, fetchImpl, now: () => clock });
  return {
    verify,
    setKeys: (k) => { current = k; },
    advance: (ms) => { clock += ms; },
    fetches: () => fetches,
    nowS: () => Math.floor(clock / 1000),
  };
}

const claims = (h, extra = {}) => ({ iss: ISSUER, aud: [AUD], exp: h.nowS() + 3600, nbf: h.nowS() - 10, email: 'Officer@Example.gov', sub: 'sub-1', ...extra });

test('a valid token from the team is accepted and the email is normalised', async () => {
  const key = makeKey('k1');
  const h = harness({ keys: [key] });
  const who = await h.verify(sign(key, claims(h)));
  assert.equal(who.email, 'officer@example.gov');
  assert.equal(who.sub, 'sub-1');
});

test('a token signed by a key the team does not publish is refused', async () => {
  const trusted = makeKey('k1');
  const attacker = makeKey('k1');
  const h = harness({ keys: [trusted] });
  await assert.rejects(h.verify(sign(attacker, claims(h))), (e) => e instanceof AccessError && /bad signature/.test(e.message));
});

test('a tampered payload fails the signature check', async () => {
  const key = makeKey('k1');
  const h = harness({ keys: [key] });
  const token = sign(key, claims(h));
  const [head, , sig] = token.split('.');
  const forged = b64u(JSON.stringify(claims(h, { email: 'admin@example.gov' })));
  await assert.rejects(h.verify(`${head}.${forged}.${sig}`), /bad signature/);
});

test('an alg other than RS256 is refused before any key lookup', async () => {
  const key = makeKey('k1');
  const h = harness({ keys: [key] });
  const h2 = b64u(JSON.stringify({ alg: 'none', kid: 'k1' }));
  const p = b64u(JSON.stringify(claims(h)));
  await assert.rejects(h.verify(`${h2}.${p}.AAAA`), /unsupported algorithm/);
});

test('wrong issuer, wrong audience, expired and not-yet-valid tokens are each refused', async () => {
  const key = makeKey('k1');
  const h = harness({ keys: [key] });
  await assert.rejects(h.verify(sign(key, claims(h, { iss: 'https://evil.cloudflareaccess.com' }))), /issuer mismatch/);
  await assert.rejects(h.verify(sign(key, claims(h, { aud: ['some-other-app'] }))), /audience mismatch/);
  await assert.rejects(h.verify(sign(key, claims(h, { exp: h.nowS() - 3600 }))), /token expired/);
  await assert.rejects(h.verify(sign(key, claims(h, { nbf: h.nowS() + 3600 }))), /not yet valid/);
});

test('a token without an email claim is refused even when everything else is valid', async () => {
  const key = makeKey('k1');
  const h = harness({ keys: [key] });
  const c = claims(h);
  delete c.email;
  await assert.rejects(h.verify(sign(key, c)), /no email claim/);
});

test('malformed tokens are refused without throwing a raw parse error', async () => {
  const h = harness({ keys: [makeKey('k1')] });
  await assert.rejects(h.verify('not-a-token'), /malformed token/);
  await assert.rejects(h.verify(''), /malformed token/);
  await assert.rejects(h.verify('a.b.c'), /malformed token/);
});

test('keys are cached for an hour, then refetched', async () => {
  const key = makeKey('k1');
  const h = harness({ keys: [key] });
  await h.verify(sign(key, claims(h)));
  await h.verify(sign(key, claims(h)));
  assert.equal(h.fetches(), 1, 'second verification reuses the cached key set');
  h.advance(61 * 60e3);
  await h.verify(sign(key, claims(h)));
  assert.equal(h.fetches(), 2, 'after the TTL the keys are fetched again');
});

test('a rotated key is picked up when a token carries an unknown kid', async () => {
  const old = makeKey('old');
  const h = harness({ keys: [old] });
  await h.verify(sign(old, claims(h)));
  const fresh = makeKey('new');
  h.setKeys([fresh]);
  const who = await h.verify(sign(fresh, claims(h)));
  assert.equal(who.email, 'officer@example.gov');
  assert.equal(h.fetches(), 2, 'the unknown kid forced exactly one refetch');
});

test('an unknown key id after rotation is still refused', async () => {
  const key = makeKey('k1');
  const h = harness({ keys: [key] });
  await assert.rejects(h.verify(sign(makeKey('k9'), claims(h))), /unknown signing key/);
});

test('an unreachable key endpoint is reported as an error, not a silent pass', async () => {
  const verify = createAccessVerifier({ team: TEAM, aud: AUD, fetchImpl: async () => ({ ok: false, status: 503 }) });
  const key = makeKey('k1');
  const token = sign(key, { iss: ISSUER, aud: [AUD], exp: Math.floor(Date.now() / 1000) + 60, email: 'a@b.c' });
  await assert.rejects(verify(token), /could not load Access signing keys \(HTTP 503\)/);
});

test('the team name must be a bare subdomain label', () => {
  assert.throws(() => createAccessVerifier({ team: 'evil.com/x', aud: AUD }), /team name only/);
  assert.throws(() => createAccessVerifier({ team: TEAM, aud: '' }), /AUD is required/);
});
