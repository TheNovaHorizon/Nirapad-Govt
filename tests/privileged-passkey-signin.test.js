// Privileged sign-in uses the passkey once one is enrolled (spec addendum §5). Password alone is refused for such an account.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { codeAt } from '../services/api/mfa.js';
import { addUserOffline } from '../services/api/offline.js';
import { createSoftwareAuthenticator } from './helpers/software-authenticator.js';

const ORIGIN = 'http://localhost:3000';
const RP = 'localhost';
const PW = 'passkey-signin-admin-pw-1';
const servers = [];
after(() => { for (const s of servers) s.close(); });

async function boot() {
  const saved = { rp: process.env.NIRAPAD_RP_ID, origin: process.env.NIRAPAD_PUBLIC_ORIGIN, att: process.env.NIRAPAD_PASSKEY_ATTESTATION };
  process.env.NIRAPAD_RP_ID = RP; process.env.NIRAPAD_PUBLIC_ORIGIN = ORIGIN; process.env.NIRAPAD_PASSKEY_ATTESTATION = 'off';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-pks-'));
  const app = createApp({ dataFile: path.join(dir, 'p.db'), adminEmail: 'p1@pks.local', adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, stepUp: 'enforce' });
  for (const [k, v] of [['NIRAPAD_RP_ID', saved.rp], ['NIRAPAD_PUBLIC_ORIGIN', saved.origin], ['NIRAPAD_PASSKEY_ATTESTATION', saved.att]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  servers.push(app.server);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  const call = (method, p, body, cookie) => fetch(base + p, {
    method, headers: { ...H, ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
  });
  const totpSignIn = async (email) => {
    let r = await call('POST', '/api/auth/login', { email, password: PW, otp: '' });
    const secret = (await r.json()).mfaSecret;
    r = await call('POST', '/api/auth/login', { email, password: PW, otp: codeAt(secret, Math.floor(Date.now() / 30000)) });
    return (r.headers.get('set-cookie') || '').split(';')[0];
  };
  return { app, call, totpSignIn };
}

test('an administrator with a passkey signs in with the passkey, not the password; without one the enrolment path still applies', async () => {
  const { app, call, totpSignIn } = await boot();
  const cookie = await totpSignIn('p1@pks.local');
  const auth = createSoftwareAuthenticator();
  const o = await (await call('POST', '/api/passkeys/register/options', {}, cookie)).json();
  let r = await call('POST', '/api/passkeys/register/verify', { key: o.key, response: auth.register({ challenge: o.options.challenge, origin: ORIGIN, rpId: RP }), name: 'Main key' }, cookie);
  assert.equal(r.status, 200);

  // Password alone is refused, with no session issued.
  r = await call('POST', '/api/auth/login', { email: 'p1@pks.local', password: PW, otp: '' });
  assert.equal(r.status, 401);
  const refused = await r.json();
  assert.equal(refused.passkeyRequired, true);
  assert.equal(r.headers.get('set-cookie'), null, 'no session from the password path');

  // The passkey signs in.
  const lo = await (await call('POST', '/api/passkeys/login/options', {})).json();
  const response = auth.assert({ challenge: lo.options.challenge, origin: ORIGIN, rpId: RP, counter: 1 });
  r = await call('POST', '/api/passkeys/login/verify', { key: lo.key, response });
  assert.equal(r.status, 200, 'passkey sign-in succeeds');
  assert.ok((r.headers.get('set-cookie') || '').includes('nirapad_session='));

  // An administrator with no passkey still goes through password + two-step sign-in.
  addUserOffline(app.store, { email: 'p2@pks.local', name: 'p2', role: 'admin', password: PW }, 'system:test-setup');
  r = await call('POST', '/api/auth/login', { email: 'p2@pks.local', password: PW, otp: '' });
  assert.equal(r.status, 401);
  const body = await r.json();
  assert.ok(body.mfaSecret && !body.passkeyRequired, 'no passkey yet: two-step set-up, not a passkey refusal');
});

test('a privileged account with no passkey gets an enrolment-only session, and nothing works on a server without passkeys', async () => {
  const { app, call, totpSignIn } = await boot();
  addUserOffline(app.store, { email: 'p3@pks.local', name: 'p3', role: 'data_steward', password: PW }, 'system:test-setup');
  let r = await call('POST', '/api/auth/login', { email: 'p3@pks.local', password: PW, otp: '' });
  const secret = (await r.json()).mfaSecret;
  r = await call('POST', '/api/auth/login', { email: 'p3@pks.local', password: PW, otp: codeAt(secret, Math.floor(Date.now() / 30000)) });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  const body = await r.json();
  assert.equal(body.passkeyEnrolmentRequired, true, 'the session is flagged as enrolment-only');
  assert.equal((await call('GET', '/api/units', undefined, cookie)).status, 403, 'nothing but passkey enrolment is open');
  assert.equal((await call('POST', '/api/passkeys/register/options', {}, cookie)).status, 200, 'enrolment is open');
  void totpSignIn;
});
