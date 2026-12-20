// Account recovery for a locked-out administrator (spec: addendum §6, §10). No single step signs anyone in, no password-only
// path exists for a privileged role, and two different administrators must approve, each with a fresh passkey.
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
const PW = 'recovery-admin-password-1';
const NEW_PW = 'brand-new-recovery-pass-2';

const servers = [];
after(() => { for (const s of servers) s.close(); });

async function boot() {
  const saved = { rp: process.env.NIRAPAD_RP_ID, origin: process.env.NIRAPAD_PUBLIC_ORIGIN, att: process.env.NIRAPAD_PASSKEY_ATTESTATION };
  process.env.NIRAPAD_RP_ID = RP; process.env.NIRAPAD_PUBLIC_ORIGIN = ORIGIN; process.env.NIRAPAD_PASSKEY_ATTESTATION = 'off';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-rec-'));
  const mail = [];
  const app = createApp({
    dataFile: path.join(dir, 'r.db'), adminEmail: 'a1@rec.local', adminPassword: PW, log: () => {},
    evalIntervalSec: 0, outboxIntervalSec: 0, stepUp: 'enforce',
    mailer: async (m) => { mail.push(m); return true; },
  });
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
  const signIn = async (email, password) => {
    let r = await call('POST', '/api/auth/login', { email, password, otp: '' });
    const secret = (await r.json()).mfaSecret;
    r = await call('POST', '/api/auth/login', { email, password, otp: codeAt(secret, Math.floor(Date.now() / 30000)) });
    return (r.headers.get('set-cookie') || '').split(';')[0];
  };
  const enrol = async (cookie) => {
    const auth = createSoftwareAuthenticator();
    const o = await (await call('POST', '/api/passkeys/register/options', {}, cookie)).json();
    const r = await call('POST', '/api/passkeys/register/verify', { key: o.key, response: auth.register({ challenge: o.options.challenge, origin: ORIGIN, rpId: RP }), name: 'Test key' }, cookie);
    assert.equal(r.status, 200, 'passkey registered');
    return auth;
  };
  const admins = {};
  const c1 = await signIn('a1@rec.local', PW);
  admins.a1 = { cookie: c1, auth: await enrol(c1) };
  for (const [key, email] of [['a2', 'a2@rec.local'], ['a3', 'a3@rec.local']]) {
    addUserOffline(app.store, { email, name: key, role: 'admin', password: PW }, 'system:test-setup');
    const c = await signIn(email, PW);
    admins[key] = { cookie: c, auth: await enrol(c) };
  }
  const counters = { a1: 0, a2: 0, a3: 0 };
  const fresh = async (who, action) => {
    const a = admins[who];
    const { key, options } = await (await call('POST', '/api/passkeys/stepup/options', { action }, a.cookie)).json();
    counters[who] += 1;
    const response = a.auth.assert({ challenge: options.challenge, origin: ORIGIN, rpId: RP, counter: counters[who] });
    return call('POST', '/api/passkeys/stepup/verify', { key, action, response }, a.cookie);
  };
  return { app, call, admins, fresh, mail, signIn };
}

const tokenIn = (mail, marker) => {
  const all = [...mail.map((x) => x.text).join('\n').matchAll(new RegExp(`${marker}=([A-Za-z0-9_-]+)`, 'g'))];
  return all.length ? all[all.length - 1][1] : null; // the latest mail wins
};

test('a locked-out administrator recovers only through confirmation and two other administrators; the old password stops working at once', async () => {
  const { app, call, admins, fresh, mail, signIn } = await boot();
  const user = () => app.store.data.users.find((u) => u.email === 'a3@rec.local');

  // 1. An unknown email gets the same reply and causes no mail or state change.
  let r = await call('POST', '/api/auth/recover/request', { email: 'nobody@rec.local' });
  assert.equal(r.status, 200);
  const generic = await r.json();
  assert.equal(mail.length, 0, 'nothing is mailed for an unknown account');

  // 2. The real account gets the same reply, and a confirmation link is mailed.
  r = await call('POST', '/api/auth/recover/request', { email: 'a3@rec.local' });
  assert.deepEqual(await r.json(), generic, 'reply does not reveal whether the account exists');
  const confirmToken = tokenIn(mail, 'recover-confirm');
  assert.ok(confirmToken, 'confirmation link mailed');

  // 3. A wrong or missing token is refused; the correct one opens a high-risk change.
  r = await call('POST', '/api/auth/recover/confirm', { token: 'not-a-token' });
  assert.equal(r.status, 400);
  r = await call('POST', '/api/auth/recover/confirm', { token: confirmToken });
  assert.equal(r.status, 200);
  const cr = app.store.data.changes.find((c) => c.type === 'account.recover');
  assert.ok(cr, 'a recovery change exists');
  assert.equal(cr.status, 'submitted');
  assert.equal(cr.risk, 'high');
  assert.equal(cr.requestedBy, 'a3@rec.local');
  // The same confirmation link cannot be used twice.
  r = await call('POST', '/api/auth/recover/confirm', { token: confirmToken });
  assert.equal(r.status, 400, 'confirmation link is single use');

  // 4. The locked-out administrator cannot approve their own recovery.
  r = await fresh('a3', 'change.approve');
  assert.equal(r.status, 200, 'a3 has a fresh passkey check');
  r = await call('POST', `/api/changes/${cr.id}/approve`, {}, admins.a3.cookie);
  assert.equal(r.status, 403, 'requester cannot approve');

  // 5. One approval is not enough; a second, different administrator completes it.
  r = await fresh('a1', 'change.approve');
  assert.equal(r.status, 200);
  r = await call('POST', `/api/changes/${cr.id}/approve`, {}, admins.a1.cookie);
  assert.equal(r.status, 200);
  assert.equal(app.store.data.changes.find((c) => c.id === cr.id).status, 'submitted', 'one approval does not apply');
  r = await fresh('a2', 'change.approve');
  assert.equal(r.status, 200);
  r = await call('POST', `/api/changes/${cr.id}/approve`, {}, admins.a2.cookie);
  assert.equal(r.status, 200);
  assert.equal(app.store.data.changes.find((c) => c.id === cr.id).status, 'verified', 'two approvals apply and verify the change');

  // 6. The account lost its password, two-step sign-in, passkeys and sessions; old sign-in fails.
  const u = user();
  assert.equal(u.passwordHash, null, 'password cleared');
  assert.equal(u.mfa, null, 'two-step sign-in cleared');
  assert.equal((u.passkeys || []).length, 0, 'passkeys cleared');
  assert.equal(app.store.data.sessions.filter((s) => s.userId === u.id).length, 0, 'sessions ended');
  r = await call('POST', '/api/auth/login', { email: 'a3@rec.local', password: PW, otp: '' });
  assert.equal(r.status, 401, 'old password no longer signs in');
  r = await call('GET', '/api/me', undefined, admins.a3.cookie);
  assert.equal(r.status, 401, 'old session no longer works');

  // 7. The completion link sets a new password; it is single use, and short passwords are refused.
  const completion = tokenIn(mail, 'recover');
  assert.ok(completion, 'completion link mailed after approval');
  r = await call('POST', '/api/auth/recover/complete', { token: completion, password: 'short' });
  assert.equal(r.status, 400, 'password must be at least 12 characters');
  r = await call('POST', '/api/auth/recover/complete', { token: completion, password: NEW_PW });
  assert.equal(r.status, 200);
  r = await call('POST', '/api/auth/recover/complete', { token: completion, password: NEW_PW });
  assert.equal(r.status, 400, 'completion link is single use');

  // 8. The new password is not enough: privileged sign-in asks for two-step set-up first.
  r = await call('POST', '/api/auth/login', { email: 'a3@rec.local', password: NEW_PW, otp: '' });
  assert.equal(r.status, 401);
  const setup = await r.json();
  assert.ok(setup.mfaSecret, 'two-step sign-in must be set up again, with no password-only session');

  // 9. After signing in again, every protected route is blocked until a passkey is added.
  const cookie = await signIn('a3@rec.local', NEW_PW);
  assert.ok(cookie.includes('nirapad_session='), 'signed in after set-up');
  r = await call('GET', '/api/units', undefined, cookie);
  assert.equal(r.status, 403, 'recovered administrator cannot act without a passkey');
  assert.match((await r.json()).error, /passkey/);
  assert.equal(app.store.data.users.find((x) => x.email === 'a3@rec.local').recovery.usedAt !== null, true);
});

test('an expired recovery link does nothing, and a recovery is refused while one is already awaiting approval', async () => {
  const { app, call, mail } = await boot();
  await call('POST', '/api/auth/recover/request', { email: 'a2@rec.local' });
  const token = tokenIn(mail, 'recover-confirm');
  const u = app.store.data.users.find((x) => x.email === 'a2@rec.local');
  u.recoveryRequest.expires = new Date(Date.now() - 1000).toISOString();
  let r = await call('POST', '/api/auth/recover/confirm', { token });
  assert.equal(r.status, 400, 'expired confirmation is refused');
  assert.equal(app.store.data.changes.filter((c) => c.type === 'account.recover').length, 0, 'no change raised');

  await call('POST', '/api/auth/recover/request', { email: 'a2@rec.local' });
  const again = tokenIn(mail, 'recover-confirm');
  r = await call('POST', '/api/auth/recover/confirm', { token: again });
  assert.equal(r.status, 200);
  await call('POST', '/api/auth/recover/request', { email: 'a2@rec.local' });
  const third = tokenIn(mail, 'recover-confirm');
  r = await call('POST', '/api/auth/recover/confirm', { token: third });
  assert.equal(r.status, 409, 'a second recovery waits for the first');
});
