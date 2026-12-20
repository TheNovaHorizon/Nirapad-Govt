// Passkey registration policy under Option A: attestation none, user verification required, no device allowlist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attestationPolicy, attestationAllowed } from '../services/api/passkeys.js';

test('the default policy is attestation none, with no device allowlist', () => {
  const p = attestationPolicy({});
  assert.equal(p.mode, 'none');
});

test('off is accepted as an alias for none; enforce and unknown modes fail at start-up', () => {
  assert.equal(attestationPolicy({ NIRAPAD_PASSKEY_ATTESTATION: 'off' }).mode, 'none');
  assert.throws(() => attestationPolicy({ NIRAPAD_PASSKEY_ATTESTATION: 'enforce' }), /no longer supported/);
  assert.throws(() => attestationPolicy({ NIRAPAD_PASSKEY_ATTESTATION: 'maybe' }));
});

test('a device-native registration with user verification is accepted, whatever its attestation format', () => {
  const p = attestationPolicy({});
  assert.equal(attestationAllowed({ fmt: 'none', aaguid: '', userVerified: true }, p), true);
  assert.equal(attestationAllowed({ fmt: 'packed', aaguid: '8e3f2a10-1111-4222-8333-444455556666', userVerified: true }, p), true);
});

test('a registration without user verification is refused, even when the signature is valid', () => {
  const p = attestationPolicy({});
  assert.equal(attestationAllowed({ fmt: 'none', aaguid: '', userVerified: false }, p), false, 'presence only');
  assert.equal(attestationAllowed({ fmt: 'none', aaguid: '' }, p), false, 'UV not reported');
});

test('a missing verification result is refused', () => {
  assert.equal(attestationAllowed(undefined, attestationPolicy({})), false);
});
