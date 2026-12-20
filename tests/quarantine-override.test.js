// Quarantine override (spec: fresh passkey, separate explicit authorisation, never imports or publishes).
import { test } from 'node:test';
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
const PW = 'override-admin-password-1';

async function boot() {
  const saved = { rp: process.env.NIRAPAD_RP_ID, origin: process.env.NIRAPAD_PUBLIC_ORIGIN, att: process.env.NIRAPAD_PASSKEY_ATTESTATION };
  process.env.NIRAPAD_RP_ID = RP; process.env.NIRAPAD_PUBLIC_ORIGIN = ORIGIN; process.env.NIRAPAD_PASSKEY_ATTESTATION = 'off';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-ovr-'));
  const app = createApp({ dataFile: path.join(dir, 'o.db'), adminEmail: 'a1@ovr.local', adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, stepUp: 'enforce' });
  for (const [k, v] of [['NIRAPAD_RP_ID', saved.rp], ['NIRAPAD_PUBLIC_ORIGIN', saved.origin], ['NIRAPAD_PASSKEY_ATTESTATION', saved.att]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  const call = (method, p, body, cookie) => fetch(base + p, {
    method, headers: { ...H, ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
  });
  const signIn = async (email, password) => {
    let r = await call('POST', '/api/auth/login', { email, password, otp: '' });
    const secret = (await r.json()).mfaSecret;
    r = await call('POST', '/api/auth/login', { email, password, otp: codeAt(secret, Math.floor(Date.now() / 30000)) });
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.includes('nirapad_session='), `${email} signed in`);
    return cookie;
  };
  // Each administrator enrols a passkey (privileged roles need one before they can act).
  const enrol = async (cookie) => {
    const auth = createSoftwareAuthenticator();
    const o = await (await call('POST', '/api/passkeys/register/options', {}, cookie)).json();
    const r = await call('POST', '/api/passkeys/register/verify', { key: o.key, response: auth.register({ challenge: o.options.challenge, origin: ORIGIN, rpId: RP }), name: 'Test key' }, cookie);
    assert.equal(r.status, 200, 'passkey registered');
    return auth;
  };
  const admins = {};
  const cookie1 = await signIn('a1@ovr.local', PW);
  admins.a1 = { cookie: cookie1, auth: await enrol(cookie1) };
  for (const [key, email] of [['a2', 'a2@ovr.local'], ['a3', 'a3@ovr.local']]) {
    addUserOffline(app.store, { email, name: key, role: 'admin', password: PW }, 'system:test-setup');
    const c = await signIn(email, PW);
    admins[key] = { cookie: c, auth: await enrol(c) };
  }
  // Fresh passkey check for an action; each check is single use, so the counter must keep rising per admin.
  const counters = { a1: 0, a2: 0, a3: 0 };
  const fresh = async (who, action) => {
    const a = admins[who];
    const { key, options } = await (await call('POST', '/api/passkeys/stepup/options', { action }, a.cookie)).json();
    counters[who] += 1;
    const response = a.auth.assert({ challenge: options.challenge, origin: ORIGIN, rpId: RP, counter: counters[who] });
    return call('POST', '/api/passkeys/stepup/verify', { key, action, response }, a.cookie);
  };
  return { app, call, admins, fresh };
}

test('a quarantined row can be overridden only with a fresh passkey, and only two other administrators approve it; nothing is imported or published', async () => {
  const env = await boot();
  const { app, call, admins, fresh } = env;
  app.store.data.quarantine.push(
    { id: 'q-ovr-1', uploadId: 'up-x', kind: 'readings', line: 4, reason: 'value out of range', guard: false, row: { unit: 'reach-s01' }, at: new Date().toISOString(), resolved: false },
    { id: 'q-guard-1', uploadId: 'up-x', kind: 'readings', line: 5, reason: 'Phase 0 guard: class not permitted', guard: true, row: { unit: 'x' }, at: new Date().toISOString(), resolved: false },
  );
  const before = JSON.stringify({ units: app.store.data.units, readings: app.store.data.readings ?? null, datasets: app.store.data.datasets ?? null });
  const body = { type: 'quarantine.override', reason: 'Checked against the field register; value is a known sensor reset.', payload: { quarantineId: 'q-ovr-1' } };

  // 1. No fresh passkey check: refused.
  let r = await call('POST', '/api/changes', body, admins.a1.cookie);
  assert.equal(r.status, 403, 'submission needs a fresh passkey check');
  assert.match((await r.json()).error, /passkey confirmation required/);

  // 2. Phase 0 guard rows can never be overridden, even with a fresh check.
  assert.equal((await fresh('a1', 'quarantine.override')).status, 200);
  r = await call('POST', '/api/changes', { ...body, payload: { quarantineId: 'q-guard-1' } }, admins.a1.cookie);
  assert.equal(r.status, 400, 'guard row refused');

  // 3. A fresh check, then submission: a change request is created and waits for approval.
  assert.equal((await fresh('a1', 'quarantine.override')).status, 200);
  r = await call('POST', '/api/changes', body, admins.a1.cookie);
  assert.equal(r.status, 200, 'submitted with a fresh check');
  const id = (await r.json()).change.id;
  assert.equal((await call('POST', '/api/changes', body, admins.a1.cookie)).status, 403, 'the check was single use');

  // 4. The requester cannot approve their own override.
  assert.equal((await fresh('a1', 'change.approve')).status, 200);
  r = await call('POST', `/api/changes/${id}/approve`, { reason: 'self approval attempt' }, admins.a1.cookie);
  assert.equal(r.status, 403, 'requester cannot approve');

  // 5. An approval without a fresh check is refused.
  r = await call('POST', `/api/changes/${id}/approve`, { reason: 'first approval' }, admins.a2.cookie);
  assert.equal(r.status, 403, 'approval needs a fresh passkey check');

  // 6. One approval is not enough (high risk needs two different approvers).
  assert.equal((await fresh('a2', 'change.approve')).status, 200);
  r = await call('POST', `/api/changes/${id}/approve`, { reason: 'first approval' }, admins.a2.cookie);
  assert.equal(r.status, 200);
  assert.equal(app.store.data.quarantine.find((q) => q.id === 'q-ovr-1').override, undefined, 'not applied after one approval');

  // 7. A second, different administrator approves with a fresh check: the decision is recorded.
  assert.equal((await fresh('a3', 'change.approve')).status, 200);
  r = await call('POST', `/api/changes/${id}/approve`, { reason: 'second approval' }, admins.a3.cookie);
  assert.equal(r.status, 200);
  const row = app.store.data.quarantine.find((q) => q.id === 'q-ovr-1');
  assert.ok(row.override, 'decision recorded on the row');
  assert.equal(row.override.imported, false);
  assert.equal(row.override.published, false);
  assert.equal(row.resolved, false, 'the row stays quarantined');

  // 8. Nothing else changed: accepted data, units and readings are untouched.
  const after = JSON.stringify({ units: app.store.data.units, readings: app.store.data.readings ?? null, datasets: app.store.data.datasets ?? null });
  assert.equal(after, before, 'no import or publication');

  app.server.close();
});
