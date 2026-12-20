// Field submissions to governed data (PDF Workflow C): accepted field observations are staged as an upload version.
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-fe-'));
let app, base, admin;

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
  app = createApp({ clock: mfaTime,  dataFile: path.join(dir, 'fe.db'), adminPassword: 'admin-test-password-1', adminEmail: 'admin@test.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  admin = await login('admin@test.local', 'admin-test-password-1');
    addUserOffline(app.store, { email: 'uploader@fieldexport.local', name: 'Data steward (test uploads)', role: 'data_steward', password: 'uploader-password-1', geoScope: '*' }, 'system:test-setup');
    uploader = await login('uploader@fieldexport.local', 'uploader-password-1');
  const d = await req('POST', '/api/datasets', { cookie: uploader, body: {
    id: 'field_ward_checks', name: 'Field ward checks', owner: 'test', licence: 'Synthetic test data', classification: 'synthetic',
    columns: { unit_id: 'string', observed_at: 'string', drain_blocked: 'string', note: 'string' }, required: ['unit_id'], key_columns: ['unit_id'], unit_column: 'unit_id',
  } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  // Two accepted and one pending field submission, put in the store directly as the field sync would.
  app.store.data.fieldSubmissions = [
    { id: 'fs-1', unitId: 'ward-w1', kind: 'ward_check', observedAt: '2026-07-05T09:00:00Z', status: 'accepted', payload: { drain_blocked: 'yes', note: 'Drain full, near the school' } },
    { id: 'fs-2', unitId: 'ward-w2', kind: 'ward_check', observedAt: '2026-07-05T10:00:00Z', status: 'accepted', payload: { drain_blocked: 'no', note: 'Clear' } },
    { id: 'fs-3', unitId: 'ward-w1', kind: 'ward_check', observedAt: '2026-07-05T11:00:00Z', status: 'pending_review', payload: { drain_blocked: 'yes' } },
  ];
});
after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('only accepted field submissions are exported, as one staged version with their observations', async () => {
  const r = await req('POST', '/api/field/export', { cookie: uploader, body: { datasetId: 'field_ward_checks' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.exported, 2);
  assert.equal(r.data.version.acceptedCount, 2);
  assert.equal(r.data.version.status, 'pending', 'staged, not published');
});

test('a repeat export of the same accepted set returns the same version and creates nothing new', async () => {
  const again = await req('POST', '/api/field/export', { cookie: uploader, body: { datasetId: 'field_ward_checks' } });
  assert.equal(again.data.duplicate, true);
  const all = await req('GET', '/api/datasets/field_ward_checks/versions', { cookie: uploader });
  assert.equal(all.data.versions.length, 1);
});

test('exporting with nothing accepted, or for an unknown dataset, is refused', async () => {
  const none = await req('POST', '/api/field/export', { cookie: uploader, body: { datasetId: 'field_ward_checks', kind: 'no_such_kind' } });
  assert.equal(none.status, 400);
  const unknown = await req('POST', '/api/field/export', { cookie: uploader, body: { datasetId: 'nope' } });
  assert.equal(unknown.status, 404);
});
