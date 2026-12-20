// No account response carries second-factor seeds, passkey key material, password hashes or recovery state (defect H1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicUser } from '../services/api/auth.js';

const account = () => ({
  id: 'u1', email: 'admin@example.test', role: 'admin', active: true,
  passwordHash: 'scrypt$secret-hash',
  mfa: { secret: 'JBSWY3DPEHPK3PXP', lastStep: 42, enabledAt: '2026-01-01T00:00:00Z' },
  mfaPending: { secret: 'PENDINGSEEDVALUE' },
  passkeys: [{ id: 'cred1', publicKey: 'AAAA', counter: 3, name: 'Laptop' }],
  recovery: { change: 'cr-9', token: 'recovery-token-value' },
  resetToken: 'reset-value',
});

test('publicUser removes every secret and keeps the facts a screen needs', () => {
  const out = publicUser(account());
  const text = JSON.stringify(out);
  for (const leaked of ['JBSWY3DPEHPK3PXP', 'PENDINGSEEDVALUE', 'AAAA', 'secret-hash', 'recovery-token-value', 'reset-value', 'cr-9']) {
    assert.equal(text.includes(leaked), false, `response leaked ${leaked}`);
  }
  for (const key of ['mfa', 'mfaPending', 'passkeys', 'passwordHash', 'recovery', 'resetToken']) {
    assert.equal(key in out, false, `${key} must not be present`);
  }
  assert.equal(out.email, 'admin@example.test');
  assert.equal(out.mfaEnabled, true);
  assert.equal(out.passkeyCount, 1);
});

test('an account with no second factor reports it as off, with no passkeys', () => {
  const out = publicUser({ id: 'u2', email: 'a@example.test', role: 'viewer', active: true });
  assert.equal(out.mfaEnabled, false);
  assert.equal(out.passkeyCount, 0);
});
