// Decisions 9, 11, 14 (docs/DEPLOYMENT.md): upload is for designated Data Stewards only; the second initial administrator is
// created idempotently from configuration, never overwrites credentials and refuses conflicting accounts; production bootstrap
// credentials must be rotated before anything else.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { codeAt } from '../services/api/mfa.js';
import { addUserOffline } from '../services/api/offline.js';
import { verifyPassword } from '../services/api/auth.js';

const RP_ENV = { NIRAPAD_RP_ID: 'localhost', NIRAPAD_PUBLIC_ORIGIN: 'http://localhost:3000', NIRAPAD_PASSKEY_ATTESTATION: 'off' };
const servers = [];
after(() => { for (const s of servers) s.close(); });
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-boot-')), 'b.db');

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally {
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
function boot(dataFile, extra = {}, env = {}) {
  return withEnv({ ...RP_ENV, ...env }, () => createApp({
    dataFile, adminEmail: 'owner@boot.local', adminPassword: 'owner-password-1234', log: () => {},
    evalIntervalSec: 0, outboxIntervalSec: 0, stepUp: 'enforce', ...extra,
  }));
}
async function serve(app) {
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  servers.push(app.server);
  return `http://127.0.0.1:${app.server.address().port}`;
}
const post = (base, p, body, cookie) => fetch(base + p, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body),
});
const get = (base, p, cookie) => fetch(base + p, { headers: { 'X-Requested-With': 'nirapad', Cookie: cookie } });
// A one-time code can be used once: a second sign-in inside the same 30-second step must wait for the next step.
const lastStep = new Map();
async function freshCode(email, secret) {
  let step = Math.floor(Date.now() / 30000);
  if (lastStep.get(email) === step) {
    await new Promise((r) => setTimeout(r, (step + 1) * 30000 - Date.now() + 50));
    step = Math.floor(Date.now() / 30000);
  }
  lastStep.set(email, step);
  return codeAt(secret, step);
}
async function signIn(base, app, email, password) {
  let r = await post(base, '/api/auth/login', { email, password, otp: '' });
  let body = await r.json();
  if (r.ok) return { status: r.status, body, cookie: (r.headers.get('set-cookie') || '').split(';')[0] || null };
  const secret = body.mfaSecret || app.store.data.users.find((u) => u.email === email)?.mfa?.secret;
  if (!secret) return { status: r.status, body, cookie: null };
  r = await post(base, '/api/auth/login', { email, password, otp: await freshCode(email, secret) });
  body = await r.json();
  return { status: r.status, body, cookie: (r.headers.get('set-cookie') || '').split(';')[0] || null };
}

test('administrators are refused data upload, viewers are refused, and a designated data steward is allowed', async () => {
  const app = boot(tmpFile(), { stepUp: 'off' });
  addUserOffline(app.store, { email: 'steward@boot.local', name: 'Steward', role: 'data_steward', password: 'steward-password-1', geoScope: '*' }, 'system:test-setup');
  addUserOffline(app.store, { email: 'viewer@boot.local', name: 'Viewer', role: 'viewer', password: 'viewer-password-1', geoScope: '*' }, 'system:test-setup');
  const base = await serve(app);
  const body = { kind: 'readings', csv: 'unit_id,observed_at,stage_m,data_class\n', filename: 'perm.csv', reason: 'Permission test for the upload route.' };
  const admin = await signIn(base, app, 'owner@boot.local', 'owner-password-1234');
  const steward = await signIn(base, app, 'steward@boot.local', 'steward-password-1');
  const viewer = await signIn(base, app, 'viewer@boot.local', 'viewer-password-1');
  const a = await post(base, '/api/data/upload', body, admin.cookie);
  assert.equal(a.status, 403, 'an administrator cannot upload');
  assert.match((await a.json()).error, /data:upload/);
  assert.equal((await post(base, '/api/data/upload', body, viewer.cookie)).status, 403, 'a viewer cannot upload');
  const s = await post(base, '/api/data/upload', body, steward.cookie);
  assert.notEqual(s.status, 403, 'a designated data steward may upload');
  assert.notEqual(s.status, 401);
});

test('a second boot on the same data never duplicates the second administrator or overwrites its credentials', () => {
  const file = tmpFile();
  const first = boot(file, { admin2Email: 'second@boot.local', admin2Password: 'second-password-1234' });
  first.store.close();
  const second = boot(file, { admin2Email: 'second@boot.local', admin2Password: 'a-different-password-9' });
  const admins = second.store.data.users.filter((u) => u.email === 'second@boot.local');
  assert.equal(admins.length, 1, 'no duplicate account');
  assert.equal(verifyPassword('second-password-1234', admins[0].passwordHash), true, 'original credentials kept');
  assert.equal(verifyPassword('a-different-password-9', admins[0].passwordHash), false, 'configuration cannot overwrite credentials');
  second.store.close();
});

test('a configured second administrator that matches an existing non-administrator stops start-up', () => {
  const file = tmpFile();
  const seed = boot(file);
  addUserOffline(seed.store, { email: 'taken@boot.local', name: 'Viewer', role: 'viewer', password: 'viewer-password-1', geoScope: '*' }, 'system:test-setup');
  seed.store.close();
  assert.throws(() => boot(file, { admin2Email: 'taken@boot.local', admin2Password: 'second-password-1234' }), /not an active administrator/);
});

test('in production the bootstrap administrators must change their password before anything else, and then sign-in works with the new one', async () => {
  const app = boot(tmpFile(), { admin2Email: 'rotate@boot.local', admin2Password: 'rotate-password-1234' }, { NODE_ENV: 'production' });
  const base = await serve(app);
  const first = await signIn(base, app, 'rotate@boot.local', 'rotate-password-1234');
  assert.equal(first.body.passwordChangeRequired, true, 'the login reply says a change is due');
  let r = await get(base, '/api/units', first.cookie);
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /change your password/);
  r = await post(base, '/api/me/password', { currentPassword: 'wrong-current-pass', newPassword: 'brand-new-password-7' }, first.cookie);
  assert.equal(r.status, 401, 'the current password is checked');
  r = await post(base, '/api/me/password', { currentPassword: 'rotate-password-1234', newPassword: 'brand-new-password-7' }, first.cookie);
  assert.equal(r.status, 200);
  r = await get(base, '/api/units', first.cookie);
  assert.match((await r.json()).error || '', /passkey/, 'after the change, the passkey requirement still applies');
  assert.equal((await signIn(base, app, 'rotate@boot.local', 'rotate-password-1234')).status, 401, 'the old password no longer signs in');
  const again = await signIn(base, app, 'rotate@boot.local', 'brand-new-password-7');
  assert.equal(again.body.passwordChangeRequired, false);
});
