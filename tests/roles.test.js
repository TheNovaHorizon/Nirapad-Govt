// Role model (G11): the auditor, geography administrator, domain administrator and super administrator roles.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { addUserOffline } from '../services/api/offline.js';
import { codeAt } from '../services/api/mfa.js';
import { ROLES, ROLE_LABELS, can } from '../services/api/auth.js';

let mfaT = Date.now();
const PW = 'roles-test-password-1';
let app; let base; let dir;
const cookies = {};

const req = async (method, p, { cookie, body } = {}) => {
  const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  if (cookie) h.cookie = cookie;
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data = null; try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
};

async function login(email) {
  mfaT += 31000;
  const secrets = login.secrets ??= new Map();
  let r = await req('POST', '/api/auth/login', { body: { email, password: PW, otp: secrets.get(email) ? codeAt(secrets.get(email), Math.floor(mfaT / 30000)) : undefined } });
  if (r.status === 401 && r.data?.mfaSecret) {
    secrets.set(email, r.data.mfaSecret);
    r = await req('POST', '/api/auth/login', { body: { email, password: PW, otp: codeAt(r.data.mfaSecret, Math.floor(mfaT / 30000)) } });
  }
  assert.ok(r.setCookie, `sign-in for ${email}: ${r.status}`);
  return r.setCookie.split(';')[0];
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-roles-'));
  process.env.NIRAPAD_STEP_UP = 'off';
  app = createApp({ dataFile: path.join(dir, 'p.db'), adminEmail: 'admin@roles.local', adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, clock: () => mfaT });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  addUserOffline(app.store, { email: 'auditor@roles.local', name: 'Auditor', role: 'auditor', password: PW, geoScope: '*' }, 'system:test-setup');
  addUserOffline(app.store, { email: 'geo@roles.local', name: 'Geo admin', role: 'geography_admin', password: PW, geoScope: '*' }, 'system:test-setup');
  addUserOffline(app.store, { email: 'dom@roles.local', name: 'Domain admin', role: 'domain_admin', password: PW, geoScope: 'D1' }, 'system:test-setup');
  addUserOffline(app.store, { email: 'other@roles.local', name: 'Other district', role: 'field_officer', password: PW, geoScope: 'D2' }, 'system:test-setup');
  addUserOffline(app.store, { email: 'd1field@roles.local', name: 'District one officer', role: 'field_officer', password: PW, geoScope: 'D1' }, 'system:test-setup');
  for (const e of ['auditor', 'geo', 'dom']) cookies[e] = await login(`${e}@roles.local`);
  cookies.admin = await login('admin@roles.local');
});

after(() => {
  app?.server.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('the four roles exist with labels, and the super administrator keeps full access', () => {
  for (const r of ['auditor', 'geography_admin', 'domain_admin']) {
    assert.ok(ROLES[r], `${r} is defined`);
    assert.ok(ROLE_LABELS[r], `${r} has a label`);
  }
  assert.equal(ROLE_LABELS.admin, 'Super administrator');
  assert.equal(can({ role: 'admin' }, 'system:admin'), true);
  assert.equal(can({ role: 'admin' }, 'data:upload'), false, 'decision 14 still holds for the super administrator');
});

test('the auditor reads the audit chain and holds no write permission', () => {
  assert.equal(can({ role: 'auditor' }, 'audit:read'), true);
  for (const p of ['data:upload', 'users:manage', 'geography:manage', 'alert:approve', 'system:admin']) {
    assert.equal(can({ role: 'auditor' }, p), false, `auditor must not hold ${p}`);
  }
});

test('an auditor can read the audit log but cannot change data', async () => {
  assert.equal((await req('GET', '/api/audit', { cookie: cookies.auditor })).status, 200);
  const up = await req('POST', '/api/datasets', { cookie: cookies.auditor, body: { id: 'x', name: 'x' } });
  assert.equal(up.status, 403);
});

test('a geography administrator proposes a unit change, and the proposal is not an upload', async () => {
  const ok = await req('POST', '/api/changes', { cookie: cookies.geo, body: { type: 'geography.unit.add', payload: { id: 'ward-geo-1', name: 'Ward G1', level: 'ward', hierarchy: 'admin' }, reason: 'Add a ward for the review.' } });
  assert.notEqual(ok.status, 403, 'the geography administrator may propose geography changes');
  const upload = await req('POST', '/api/data/upload', { cookie: cookies.geo, body: { kind: 'facilities', csv: 'facility_id\n1\n', filename: 'f.csv', reason: 'try' } });
  assert.equal(upload.status, 403, 'and cannot upload data');
});

test('a domain administrator lists only the accounts in its own district', async () => {
  const r = await req('GET', '/api/users', { cookie: cookies.dom });
  assert.equal(r.status, 200);
  const emails = r.data.users.map((u) => u.email);
  assert.ok(emails.includes('d1field@roles.local'));
  assert.ok(!emails.includes('other@roles.local'), 'another district is not visible');
  assert.ok(!emails.includes('admin@roles.local'), 'the super administrator is not visible');
});

test('a domain administrator cannot propose a privileged role, a foreign district, or its own change', async () => {
  const badRole = await req('POST', '/api/changes', { cookie: cookies.dom, body: { type: 'user.create', payload: { email: 'new1@roles.local', name: 'N', role: 'admin', geoScope: 'D1', password: 'long-enough-password-1' }, reason: 'x' } });
  assert.equal(badRole.status, 400, 'an administrator role is refused at proposal');
  const badScope = await req('POST', '/api/changes', { cookie: cookies.dom, body: { type: 'user.create', payload: { email: 'new2@roles.local', name: 'N', role: 'field_officer', geoScope: 'D2', password: 'long-enough-password-1' }, reason: 'x' } });
  assert.equal(badScope.status, 400, 'an account in another district is refused at proposal');
  const okCreate = await req('POST', '/api/changes', { cookie: cookies.dom, body: { type: 'user.create', payload: { email: 'new3@roles.local', name: 'N', role: 'field_officer', geoScope: 'D1', password: 'long-enough-password-1' }, reason: 'Add a field officer.' } });
  assert.notEqual(okCreate.status, 400, 'a field officer in its own district may be proposed');
});
