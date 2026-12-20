// Quarantine review (PDF section 5): a quarantined version is decided through a change request. Real HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { addUserOffline } from '../services/api/offline.js';
import { codeAt } from '../services/api/mfa.js';
let mfaT = Date.now();
const mfaTime = () => mfaT;
const mfaSecrets = new Map();
const login = async (email, password) => {
  mfaT += 31000;
  let r = await req('POST', '/api/auth/login', { body: { email, password, otp: mfaSecrets.has(email) ? codeAt(mfaSecrets.get(email), Math.floor(mfaT / 30000)) : undefined } });
  if (r.status === 401 && r.data?.mfaSecret) {
    mfaSecrets.set(email, r.data.mfaSecret);
    r = await req('POST', '/api/auth/login', { body: { email, password, otp: codeAt(r.data.mfaSecret, Math.floor(mfaT / 30000)) } });
  }
  assert.ok(r.setCookie, 'sign-in returned a session cookie; got ' + r.status + ' ' + JSON.stringify(r.data));
  return r.setCookie.split(';')[0];
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-qr-'));
let app, base, admin, admin2;

let uploader; // a designated Data Steward: the only role that may upload data (decision 14)

const req = async (method, p, { cookie, body } = {}) => {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
};

before(async () => {
  app = createApp({ clock: mfaTime,  dataFile: path.join(dir, 'q.db'), adminPassword: 'admin-test-password-1', adminEmail: 'admin@test.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  admin = await login('admin@test.local', 'admin-test-password-1');
    addUserOffline(app.store, { email: 'uploader@quarantine.local', name: 'Data steward (test uploads)', role: 'data_steward', password: 'uploader-password-1', geoScope: '*' }, 'system:test-setup');
    uploader = await login('uploader@quarantine.local', 'uploader-password-1');
  addUserOffline(app.store, { email: 'admin2@test.local', name: 'Second', role: 'admin', password: 'second-admin-password-1' }, 'system:test-setup');
  admin2 = await login('admin2@test.local', 'second-admin-password-1');
  const d = await req('POST', '/api/datasets', { cookie: uploader, body: {
    id: 'qr_readings', name: 'Quarantine readings', owner: 'test', licence: 'Synthetic test data', classification: 'synthetic',
    columns: { unit_id: 'string', value: 'number' }, required: ['unit_id'], key_columns: ['unit_id'], unit_column: 'unit_id',
  } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
});
after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const stateOf = async (n) => {
  const r = await req('GET', '/api/datasets/qr_readings/versions', { cookie: uploader });
  return r.data.versions.find((v) => v.number === n).workflow.at(-1).state;
};

test('a quarantined version is accepted as a labelled partial import only after a review change is approved', async () => {
  const v = await req('POST', '/api/datasets/qr_readings/versions', { cookie: uploader, body: { csv: 'unit_id,value\nward-w1,1\nghost,2\n' } });
  assert.equal(await stateOf(1), 'quarantined');
  const sub = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'upload.review', reason: 'One unknown unit; the other row is correct.', payload: { versionId: v.data.version.id, decision: 'accept_partial' } } });
  assert.equal(sub.status, 200, JSON.stringify(sub.data));
  assert.equal(await stateOf(1), 'quarantined', 'nothing moves until approval');
  assert.equal((await req('POST', `/api/changes/${sub.data.change.id}/approve`, { cookie: admin2, body: { reason: 'Checked the ghost row against the source.' } })).status, 200);
  assert.equal(await stateOf(1), 'ready_for_review');
  const r = await req('GET', '/api/datasets/qr_readings/versions', { cookie: uploader });
  const reason = r.data.versions[0].workflow.at(-1).reason;
  assert.match(reason, /accepted as a labelled partial import/);
  assert.equal(r.data.versions[0].quarantineCount, 1, 'the quarantined row is still on record');
});

test('a quarantined version can be rejected, and then it can never be published', async () => {
  const v = await req('POST', '/api/datasets/qr_readings/versions', { cookie: uploader, body: { csv: 'unit_id,value\nghost,3\n' } });
  assert.equal(await stateOf(2), 'quarantined');
  const sub = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'upload.review', reason: 'Every row is an unknown unit.', payload: { versionId: v.data.version.id, decision: 'reject' } } });
  assert.equal((await req('POST', `/api/changes/${sub.data.change.id}/approve`, { cookie: admin2, body: { reason: 'Confirmed: no known units.' } })).status, 200);
  assert.equal(await stateOf(2), 'rejected');
  const pub = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'dataset.publish', reason: 'Trying to publish a rejected version.', payload: { versionId: v.data.version.id } } });
  assert.ok(pub.status >= 400, 'a rejected version cannot be proposed for publication');
});

test('a version that is not quarantined cannot be sent to quarantine review', async () => {
  const v = await req('POST', '/api/datasets/qr_readings/versions', { cookie: uploader, body: { csv: 'unit_id,value\n' } });
  const r = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'upload.review', reason: 'Trying review on a clean version.', payload: { versionId: v.data.version.id, decision: 'accept_partial' } } });
  assert.ok(r.status >= 400, 'review needs a quarantined version');
});

test('a retried upload with the same idempotency key returns the version it made, not a second one', async () => {
  const body = { csv: 'unit_id,value\nward-w1,4\n', idempotencyKey: 'field-batch-2026-07-05-001' };
  const first = await req('POST', '/api/datasets/qr_readings/versions', { cookie: uploader, body });
  const again = await req('POST', '/api/datasets/qr_readings/versions', { cookie: uploader, body });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(again.status, 200);
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.version.id, first.data.version.id);
  const all = await req('GET', '/api/datasets/qr_readings/versions', { cookie: uploader });
  assert.equal(all.data.versions.filter((v) => v.idempotencyKey === 'field-batch-2026-07-05-001').length, 1);
});
