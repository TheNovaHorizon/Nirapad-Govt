// Monitored areas and facilities over HTTP. A threshold edit is a change request: invalid values are refused,
// valid values are recorded as a pending change and do not change the live threshold until approved.
import { addUserOffline } from '../services/api/offline.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-mon-'));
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
  app = createApp({ clock: mfaTime,  dataFile: path.join(dir, 'm.db'), adminPassword: 'admin-test-password-2', adminEmail: 'admin@test.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  admin = await login('admin@test.local', 'admin-test-password-2');
    addUserOffline(app.store, { email: 'uploader@monitored.local', name: 'Data steward (test uploads)', role: 'data_steward', password: 'uploader-password-1', geoScope: '*' }, 'system:test-setup');
    uploader = await login('uploader@monitored.local', 'uploader-password-1');
});
after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('monitored areas are listed with effective thresholds', async () => {
  const r = await req('GET', '/api/monitored-areas', { cookie: admin });
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.data.areas));
  for (const a of r.data.areas) {
    assert.ok(a.thresholds.WATCH < a.thresholds.WARNING && a.thresholds.WARNING < a.thresholds.EMERGENCY);
  }
});

test('facilities endpoint returns the version, rows and a rejected count', async () => {
  const r = await req('GET', '/api/facilities', { cookie: admin });
  assert.equal(r.status, 200);
  assert.ok('rows' in r.data && 'rejectedCount' in r.data && 'version' in r.data);
});

test('an unordered threshold request is refused and creates no change', async () => {
  const areas = (await req('GET', '/api/monitored-areas', { cookie: admin })).data.areas;
  if (!areas.length) return;
  const before = (await req('GET', '/api/changes', { cookie: admin })).data;
  const r = await req('POST', '/api/changes', { cookie: admin, body: {
    type: 'unit.thresholds.set', reason: 'test refusal',
    payload: { unit_id: areas[0].unit_id, thresholds: { WATCH: 72, WARNING: 71, EMERGENCY: 70 } },
  } });
  assert.notEqual(r.status, 200, JSON.stringify(r.data));
  const after = (await req('GET', '/api/changes', { cookie: admin })).data;
  assert.equal(JSON.stringify(after).length, JSON.stringify(before).length);
});

test('a valid threshold request is recorded as a pending change and the live threshold is unchanged', async () => {
  const areas = (await req('GET', '/api/monitored-areas', { cookie: admin })).data.areas;
  if (!areas.length) return;
  const a = areas[0];
  const r = await req('POST', '/api/changes', { cookie: admin, body: {
    type: 'unit.thresholds.set', reason: 'test pending',
    payload: { unit_id: a.unit_id, thresholds: { WATCH: a.thresholds.WATCH + 0.1, WARNING: a.thresholds.WARNING + 0.1, EMERGENCY: a.thresholds.EMERGENCY + 0.1 } },
  } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const now = (await req('GET', '/api/monitored-areas', { cookie: admin })).data.areas.find((x) => x.unit_id === a.unit_id);
  assert.equal(now.thresholds.WATCH, a.thresholds.WATCH, 'live threshold must not move before approval');
});
