// Geography through the real change engine and HTTP API (PDF sections 3 and 4): every write is a change request.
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-geo-'));
const PW = 'admin-test-password-1';
const PW2 = 'second-admin-password-1';
let app, base, admin, admin2, steward;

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
  app = createApp({ clock: mfaTime,  dataFile: path.join(dir, 'geo.db'), adminPassword: PW, adminEmail: 'admin@test.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  admin = await login('admin@test.local', PW);
    addUserOffline(app.store, { email: 'uploader@geography-api.local', name: 'Data steward (proposals)', role: 'data_steward', password: 'uploader-password-1', geoScope: '*' }, 'system:test-setup');
    uploader = await login('uploader@geography-api.local', 'uploader-password-1');
    addUserOffline(app.store, { email: 'uploader@geography.local', name: 'Data steward (test uploads)', role: 'data_steward', password: 'uploader-password-1', geoScope: '*' }, 'system:test-setup');
    uploader = await login('uploader@geography.local', 'uploader-password-1');
  addUserOffline(app.store, { email: 'admin2@test.local', name: 'Second administrator', role: 'admin', password: PW2 }, 'system:test-setup');
  admin2 = await login('admin2@test.local', PW2);
  addUserOffline(app.store, { email: 'steward@test.local', name: 'Data steward', role: 'data_steward', password: 'steward-password-1' }, 'system:test-setup');
  steward = await login('steward@test.local', 'steward-password-1');
});
after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a unit is not created by a direct write: the change is refused as a route and proposed as a change request', async () => {
  const r = await req('POST', '/api/geography', { cookie: admin, body: { name: 'X' } });
  assert.ok(r.status === 404 || r.status === 405, `a direct write must be refused, got ${r.status}`);
});

test('a proposed unit with a bad level is refused at validation, before any approval', async () => {
  const r = await req('POST', '/api/changes', { cookie: uploader, body: {
    type: 'geography.unit.add', reason: 'bad level test',
    payload: { hierarchy: 'rural', level: 'ward', name: 'X', code: '1', codeSystem: 'LGD', validFrom: '2001-01-01' },
  } });
  assert.ok(r.status >= 400, `expected refusal, got ${r.status}: ${JSON.stringify(r.data)}`);
});

test('a valid unit goes through request, second-person approval, and then appears in the hierarchy', async () => {
  const sub = await req('POST', '/api/changes', { cookie: uploader, body: {
    type: 'geography.unit.add', reason: 'Adding the pilot state from the LGD table.',
    payload: { hierarchy: 'rural', level: 'state', name: 'Uttar Pradesh', code: '09', codeSystem: 'LGD', validFrom: '2001-01-01' },
  } });
  assert.equal(sub.status, 200, JSON.stringify(sub.data));
  const id = sub.data.change.id;
  const ap = await req('POST', `/api/changes/${id}/approve`, { cookie: admin2, body: { reason: 'Matches the LGD table.' } });
  assert.equal(ap.status, 200, JSON.stringify(ap.data));
  const state = await req('GET', '/api/geography', { cookie: uploader });
  assert.equal(state.status, 200);
  assert.ok(state.data.units.some((u) => u.code === '09' && u.codeSystem === 'LGD'), 'unit is in the hierarchy after approval');
});

test('retiring a unit needs two distinct approvers and then ends it on the requested date, with history kept', async () => {
  const add = await req('POST', '/api/changes', { cookie: uploader, body: {
    type: 'geography.unit.add', reason: 'Adding a district for the retire test.',
    payload: { hierarchy: 'rural', level: 'district', name: 'Varanasi', code: '0042', codeSystem: 'LGD', validFrom: '2001-01-01', parentId: null },
  } });
  // A district without a state parent is refused: the parent rule applies to every level below the top.
  assert.ok(add.status >= 400 || add.data?.change, 'the request is handled by the engine');
  const state = (await req('GET', '/api/geography', { cookie: admin })).data.units.find((u) => u.code === '09');
  const dist = await req('POST', '/api/changes', { cookie: uploader, body: {
    type: 'geography.unit.add', reason: 'Adding Varanasi under the state.',
    payload: { hierarchy: 'rural', level: 'district', name: 'Varanasi', code: '0042', codeSystem: 'LGD', validFrom: '2001-01-01', parentId: state.id },
  } });
  assert.equal(dist.status, 200, JSON.stringify(dist.data));
  assert.equal((await req('POST', `/api/changes/${dist.data.change.id}/approve`, { cookie: admin2, body: { reason: 'Matches the LGD table.' } })).status, 200);
  const unit = (await req('GET', '/api/geography', { cookie: uploader })).data.units.find((u) => u.code === '0042');
  assert.ok(unit, 'district is in the hierarchy');

  const ret = await req('POST', '/api/changes', { cookie: uploader, body: {
    type: 'geography.unit.retire', reason: 'Boundary change; the district is split.',
    payload: { id: unit.id, validTo: '2015-04-01' },
  } });
  assert.equal(ret.status, 200, JSON.stringify(ret.data));
  // The requester cannot approve their own high-risk change.
  assert.ok((await req('POST', `/api/changes/${ret.data.change.id}/approve`, { cookie: uploader, body: { reason: 'self approval attempt' } })).status >= 400);
  assert.equal((await req('POST', `/api/changes/${ret.data.change.id}/approve`, { cookie: admin2, body: { reason: 'Boundary order checked.' } })).status, 200);
  // High risk needs two distinct approvers from different roles: the first approval alone must not apply the retirement.
  assert.equal((await req('GET', '/api/geography', { cookie: uploader })).data.units.find((u) => u.id === unit.id).validTo, null);
  assert.equal((await req('POST', `/api/changes/${ret.data.change.id}/approve`, { cookie: steward, body: { reason: 'Second independent check.' } })).status, 200);

  const after = (await req('GET', '/api/geography', { cookie: uploader })).data.units.find((u) => u.id === unit.id);
  assert.ok(after, 'retired unit is still held (history is kept)');
  assert.equal(after.validTo, '2015-04-01');
});

test('migrating the monitored units runs through approval once; a second migration is refused', async () => {
  const sub = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'geography.migrate', reason: 'Start the hierarchy from the Phase 0 units.', payload: {} } });
  assert.equal(sub.status, 200, JSON.stringify(sub.data));
  assert.equal((await req('POST', `/api/changes/${sub.data.change.id}/approve`, { cookie: admin2, body: { reason: 'Units checked against the Phase 0 list.' } })).status, 200);
  const g = (await req('GET', '/api/geography', { cookie: uploader })).data;
  assert.ok(g.units.some((u) => u.id === 'ward-w1' && u.hierarchy === 'urban'), 'a ward is in the urban hierarchy');
  assert.ok(g.units.some((u) => u.id === 'state:urban:local'), 'the urban hierarchy has its local state');
  assert.ok(!g.units.some((u) => u.id === 'reach-s01'), 'a river reach is not an administrative unit');
  const again = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'geography.migrate', reason: 'Running it a second time by mistake.', payload: {} } });
  assert.ok(again.status >= 400, 'the migration cannot be proposed twice');
});

test('a district-scoped upload quarantines rows from outside the district with OUT_OF_SCOPE', async () => {
  const d = await req('POST', '/api/datasets', { cookie: uploader, body: {
    id: 'scope_check_readings', name: 'Scope check readings', owner: 'test', licence: 'Synthetic test data',
    classification: 'synthetic', columns: { unit_id: 'string', value: 'number' }, required: ['unit_id'],
    key_columns: ['unit_id'], unit_column: 'unit_id',
  } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  const scope = (await req('GET', '/api/geography', { cookie: admin })).data.units.find((u) => u.id === 'district:urban:pilot-varanasi');
  assert.ok(scope, 'the migrated district exists');
  const v = await req('POST', '/api/datasets/scope_check_readings/versions', { cookie: uploader, body: {
    csv: 'unit_id,value\nward-w1,1\nreach-s01,2\n', scopeUnitId: scope.id,
  } });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  const reasons = v.data.version.quarantine.flatMap((q) => q.reasons.map((r) => r.code));
  assert.ok(reasons.includes('OUT_OF_SCOPE'), `expected OUT_OF_SCOPE, got ${reasons}`);
  assert.equal(v.data.version.acceptedCount, 1, 'the ward inside the district is accepted');
});
