// Step-up: protected actions need a fresh passkey check for that action. Uses a software authenticator (test only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { codeAt } from '../services/api/mfa.js';
import { createSoftwareAuthenticator } from './helpers/software-authenticator.js';

const PW = 'stepup-admin-pass-12345';
const ORIGIN = 'http://localhost:3000';
const RP = 'localhost';

async function boot() {
  const saved = { rp: process.env.NIRAPAD_RP_ID, origin: process.env.NIRAPAD_PUBLIC_ORIGIN, att: process.env.NIRAPAD_PASSKEY_ATTESTATION };
  process.env.NIRAPAD_RP_ID = RP; process.env.NIRAPAD_PUBLIC_ORIGIN = ORIGIN; process.env.NIRAPAD_PASSKEY_ATTESTATION = 'off';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-stepup-'));
  const app = createApp({ dataFile: path.join(dir, 's.db'), adminEmail: 'admin@stepup.local', adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, stepUp: 'enforce' });
  for (const [k, v] of [['NIRAPAD_RP_ID', saved.rp], ['NIRAPAD_PUBLIC_ORIGIN', saved.origin], ['NIRAPAD_PASSKEY_ATTESTATION', saved.att]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  const call = (method, p, body, cookie) => fetch(base + p, {
    method, headers: { ...H, ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
  });
  // Sign in as the administrator with the second factor, as the real login does.
  let r = await call('POST', '/api/auth/login', { email: 'admin@stepup.local', password: PW, otp: '' });
  const secret = (await r.json()).mfaSecret;
  r = await call('POST', '/api/auth/login', { email: 'admin@stepup.local', password: PW, otp: codeAt(secret, Math.floor(Date.now() / 30000)) });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie.includes('nirapad_session='), 'admin signed in');
  return { app, call, cookie };
}

async function registerPasskey(env, authenticator) {
  const { key, options } = await (await env.call('POST', '/api/passkeys/register/options', {}, env.cookie)).json();
  const response = authenticator.register({ challenge: options.challenge, origin: ORIGIN, rpId: RP });
  const r = await env.call('POST', '/api/passkeys/register/verify', { key, response, name: 'Test key' }, env.cookie);
  assert.equal(r.status, 200, 'passkey registered');
}

async function stepUp(env, authenticator, action, { signWith, counter = 1 } = {}) {
  const { key, options } = await (await env.call('POST', '/api/passkeys/stepup/options', { action }, env.cookie)).json();
  const response = authenticator.assert({ challenge: options.challenge, origin: ORIGIN, rpId: RP, counter, signWith });
  return env.call('POST', '/api/passkeys/stepup/verify', { key, action, response }, env.cookie);
}

test('a protected approval without a fresh passkey check is refused', async () => {
  const env = await boot();
  try {
    const auth = createSoftwareAuthenticator();
    await registerPasskey(env, auth);
    const r = await env.call('POST', '/api/alerts/none/approve', {}, env.cookie);
    assert.equal(r.status, 403);
    assert.match((await r.json()).error, /passkey confirmation required/);
  } finally { env.app.server.close(); }
});

test('step-up needs a registered passkey and a known action', async () => {
  const env = await boot();
  try {
    assert.equal((await env.call('POST', '/api/passkeys/stepup/options', { action: 'alert.approve' }, env.cookie)).status, 403, 'privileged role without a passkey');
    const auth = createSoftwareAuthenticator();
    await registerPasskey(env, auth);
    assert.equal((await env.call('POST', '/api/passkeys/stepup/options', { action: 'make.me.admin' }, env.cookie)).status, 400, 'unknown action');
  } finally { env.app.server.close(); }
});

test('a fresh check for one action approves that action once, and then it is used up', async () => {
  const env = await boot();
  try {
    const auth = createSoftwareAuthenticator();
    await registerPasskey(env, auth);
    const ok = await stepUp(env, auth, 'alert.approve', { counter: 1 });
    assert.equal(ok.status, 200);
    // The gate passes, so the handler runs and reports the missing alert.
    assert.equal((await env.call('POST', '/api/alerts/none/approve', {}, env.cookie)).status, 404);
    // Used up: the next attempt needs a new check.
    assert.equal((await env.call('POST', '/api/alerts/none/approve', {}, env.cookie)).status, 403);
  } finally { env.app.server.close(); }
});

test('a check for one action does not satisfy another', async () => {
  const env = await boot();
  try {
    const auth = createSoftwareAuthenticator();
    await registerPasskey(env, auth);
    assert.equal((await stepUp(env, auth, 'field.export', { counter: 1 })).status, 200);
    assert.equal((await env.call('POST', '/api/alerts/none/reject', { reason: 'test' }, env.cookie)).status, 403);
  } finally { env.app.server.close(); }
});

test('a wrong signature does not confirm the action', async () => {
  const env = await boot();
  try {
    const auth = createSoftwareAuthenticator();
    await registerPasskey(env, auth);
    const other = createSoftwareAuthenticator();
    const bad = await stepUp(env, auth, 'alert.approve', { signWith: other.key, counter: 1 });
    assert.equal(bad.status, 401);
    assert.equal((await env.call('POST', '/api/alerts/none/approve', {}, env.cookie)).status, 403);
  } finally { env.app.server.close(); }
});

test('reporting a passkey lost removes it and ends every session on the account', async () => {
  const env = await boot();
  try {
    const auth = createSoftwareAuthenticator();
    await registerPasskey(env, auth);
    const list = await (await env.call('GET', '/api/me/passkeys', undefined, env.cookie)).json();
    const id = list.passkeys[0].id;
    assert.equal((await env.call('POST', `/api/me/passkeys/${id}/lost`, {}, env.cookie)).status, 403, 'a passkey change needs a fresh confirmation');
    assert.equal((await stepUp(env, auth, 'passkey.remove')).status, 200, 'the confirmation is given with the passkey');
    assert.equal((await env.call('POST', `/api/me/passkeys/${id}/lost`, {}, env.cookie)).status, 200);
    assert.equal((await env.call('GET', '/api/me', undefined, env.cookie)).status, 401, 'the old session no longer works');
    const after = await (await env.call('GET', '/api/me/passkeys', undefined, env.cookie)).status;
    assert.equal(after, 401);
  } finally { env.app.server.close(); }
});

test('replay runs and quarantine discards also need a fresh check for that action', async () => {
  const env = await boot();
  try {
    const auth = createSoftwareAuthenticator();
    await registerPasskey(env, auth);
    assert.equal((await env.call('POST', '/api/replay', { /* replay without a fresh check */ }, env.cookie)).status, 403);
    assert.equal((await env.call('POST', '/api/data/quarantine/none/discard', {}, env.cookie)).status, 403);
    assert.equal((await stepUp(env, auth, 'replay.run', { counter: 1 })).status, 200);
    assert.notEqual((await env.call('POST', '/api/replay', {}, env.cookie)).status, 403, 'the replay check passes once confirmed');
  } finally { env.app.server.close(); }
});

test('privileged roles need a passkey before they can use the system; enrolment stays open', async () => {
  const env = await boot();
  try {
    const me = await (await env.call('GET', '/api/me', undefined, env.cookie)).json();
    assert.equal((await env.call('GET', '/api/me/sessions', undefined, env.cookie)).status, 403, 'blocked until a passkey exists');
    const auth = createSoftwareAuthenticator();
    await registerPasskey(env, auth);
    assert.equal((await env.call('GET', '/api/me/sessions', undefined, env.cookie)).status, 200, 'allowed once enrolled');
    assert.ok(me.user && me.user.id, 'signed-in administrator identified');
  } finally { env.app.server.close(); }
});

test('passkey reset is a change request: the direct route is gone and the requester cannot approve it', async () => {
  const env = await boot();
  try {
    const me = await (await env.call('GET', '/api/me', undefined, env.cookie)).json();
    const auth = createSoftwareAuthenticator();
    await registerPasskey(env, auth);
    assert.equal((await env.call('POST', `/api/admin/users/${me.user.id}/passkey-reset`, { reason: 'lost my phone today' }, env.cookie)).status, 404, 'no direct reset route');
    assert.equal((await env.call('POST', '/api/changes', { type: 'user.passkey_reset', payload: { userId: me.user.id }, reason: 'lost my phone today' }, env.cookie)).status, 400, 'self reset refused at submission');
    const sub = await env.call('POST', '/api/changes', { type: 'user.passkey_reset', payload: { userId: 'nobody' }, reason: 'lost my phone today' }, env.cookie);
    assert.equal(sub.status, 400, 'unknown user refused');
    assert.equal((await env.call('POST', '/api/changes', { type: 'user.passkey_reset', payload: { userId: me.user.id }, reason: 'short' }, env.cookie)).status, 400, 'reason required');
  } finally { env.app.server.close(); }
});
