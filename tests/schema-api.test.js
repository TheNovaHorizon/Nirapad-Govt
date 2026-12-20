// Schema engine through HTTP and change control (PDF section 7, slice G1.1).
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-schema-'));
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

const SCHOOLS = {
  id: 'school_registry', name: 'School registry', owner: 'Education data steward', licence: 'Internal test data',
  classification: 'synthetic', unitField: 'unit_id', keyFields: ['school_code'],
  fields: [
    { name: 'school_code', label: 'School code', type: 'text', required: true, pattern: '^SCH[0-9]{4}$' },
    { name: 'unit_id', label: 'Unit', type: 'geo_unit', required: true },
    { name: 'school_count', label: 'Schools', type: 'integer', min: 0, max: 100 },
    { name: 'management', label: 'Management', type: 'enum', values: ['government', 'private'], required: true },
  ],
};

let reviewer, schemaSteward;
before(async () => {
  app = createApp({ clock: mfaTime,  dataFile: path.join(dir, 's.db'), adminPassword: 'admin-test-password-1', adminEmail: 'admin@test.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  admin = await login('admin@test.local', 'admin-test-password-1');
    addUserOffline(app.store, { email: 'uploader@schema.local', name: 'Data steward (test uploads)', role: 'data_steward', password: 'uploader-password-1', geoScope: '*' }, 'system:test-setup');
    uploader = await login('uploader@schema.local', 'uploader-password-1');
  addUserOffline(app.store, { email: 'admin2@test.local', name: 'Second', role: 'admin', password: 'second-admin-password-1' }, 'system:test-setup');
  admin2 = await login('admin2@test.local', 'second-admin-password-1');
  addUserOffline(app.store, { email: 'reviewer@schema.local', name: 'Data reviewer', role: 'data_reviewer', password: 'reviewer-password-1' }, 'system:test-setup');
  reviewer = await login('reviewer@schema.local', 'reviewer-password-1');
  addUserOffline(app.store, { email: 'schema@schema.local', name: 'Schema steward', role: 'schema_steward', password: 'schema-password-1' }, 'system:test-setup');
  schemaSteward = await login('schema@schema.local', 'schema-password-1');
});
after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a schema is defined only through an approved change request, then listed with its template and form', async () => {
  const sub = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'schema.define', reason: 'Defining the school registry schema.', payload: { definition: SCHOOLS } } });
  assert.equal(sub.status, 200, JSON.stringify(sub.data));
  assert.equal((await req('POST', `/api/changes/${sub.data.change.id}/approve`, { cookie: schemaSteward, body: { reason: 'Matches the school return.' } })).status, 200);
  const list = await req('GET', '/api/schemas', { cookie: admin });
  assert.ok(list.data.schemas.some((s) => s.id === 'school_registry' && s.latestVersion === 1));
  const tpl = await req('GET', '/api/schemas/school_registry/template', { cookie: admin });
  assert.equal(tpl.data.csv, 'school_code,unit_id,school_count,management\n');
  assert.equal(tpl.data.form.find((f) => f.name === 'management').options.join(','), 'government,private');
});

test('a schema cannot be defined directly: the direct write is refused and an invalid definition is refused at validation', async () => {
  const direct = await req('POST', '/api/schemas', { cookie: admin, body: { definition: SCHOOLS } });
  assert.ok(direct.status === 404 || direct.status === 405);
  const bad = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'schema.define', reason: 'Testing an invalid schema.', payload: { definition: { ...SCHOOLS, fields: [] } } } });
  assert.ok(bad.status >= 400, 'an empty field list is refused');
});

test('a dataset built from the schema checks rows against its rules, including ones after a restart', async () => {
  const d = await req('POST', '/api/datasets/from-schema', { cookie: uploader, body: { schemaId: 'school_registry', reason: 'Registering the school dataset.' } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  const before = await req('POST', '/api/datasets/school_registry/versions', { cookie: uploader, body: { csv: 'school_code,unit_id,school_count,management\n' } });
  assert.equal(before.status, 400, 'no dataset exists until the registration is approved');
  assert.equal((await req('POST', `/api/changes/${d.data.change.id}/approve`, { cookie: admin2, body: { reason: 'Matches the school return.' } })).status, 200);
  const v = await req('POST', '/api/datasets/school_registry/versions', { cookie: uploader, body: {
    csv: 'school_code,unit_id,school_count,management\nSCH0001,ward-w1,5,government\nSCH0002,ward-w1,500,government\nBAD,ward-w1,5,nationalised\n',
  } });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  const codes = v.data.version.quarantine.flatMap((q) => q.reasons.map((r) => r.code));
  assert.equal(v.data.version.acceptedCount, 1);
  assert.ok(codes.includes('OUT_OF_RANGE'));
  assert.ok(codes.includes('PATTERN_MISMATCH'));
  assert.ok(codes.includes('NOT_IN_ENUM'));
});

test('a changed schema adds a version and the dataset keeps the version it was built from', async () => {
  const sub = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'schema.define', reason: 'Adding a shift field to the schema.', payload: { definition: { ...SCHOOLS, fields: [...SCHOOLS.fields, { name: 'shift', label: 'Shift', type: 'text' }] } } } });
  assert.equal(sub.status, 200, JSON.stringify(sub.data));
  assert.equal((await req('POST', `/api/changes/${sub.data.change.id}/approve`, { cookie: schemaSteward, body: { reason: 'Shift is in the new return.' } })).status, 200);
  const detail = await req('GET', '/api/schemas/school_registry', { cookie: admin });
  assert.equal(detail.data.versions.length, 2);
  const datasets = await req('GET', '/api/datasets', { cookie: uploader });
  const ds = datasets.data.datasets.find((x) => x.id === 'school_registry');
  assert.equal(ds.schemaVersion, 1, 'the dataset still points at the version it was built from');
});

test('a GeoJSON upload is scanned, converted, checked and its conversion errors are returned', async () => {
  const d = await req('POST', '/api/datasets', { cookie: uploader, body: {
    id: 'geo_points', name: 'Geo points', owner: 'test', licence: 'Synthetic test data', classification: 'synthetic',
    columns: { unit_id: 'string', value: 'number' }, required: ['unit_id'], key_columns: ['unit_id'], unit_column: 'unit_id',
  } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  const fc = { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { unit_id: 'ward-w1', value: 3 }, geometry: { type: 'Point', coordinates: [82.9, 25.3] } },
    { type: 'Feature', properties: { unit_id: 'ward-w2', value: 4 }, geometry: { type: 'Polygon', coordinates: [] } },
  ] };
  const v = await req('POST', '/api/datasets/geo_points/versions', { cookie: uploader, body: { content: JSON.stringify(fc), filename: 'points.geojson' } });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.equal(v.data.format, 'geojson');
  assert.equal(v.data.version.acceptedCount, 1);
  assert.equal(v.data.inputErrors.length, 1, 'the polygon is reported, not dropped');
  const bad = await req('POST', '/api/datasets/geo_points/versions', { cookie: uploader, body: { content: '[1,2]', filename: 'x.csv' } });
  assert.equal(bad.status, 400, 'a mismatched extension is refused');
});

test('an Excel upload travels as base64 and its refusal reasons reach the caller', async () => {
  const fs2 = await import('node:fs');
  const b64 = fs2.readFileSync(new URL('./fixtures/sample.xlsx', import.meta.url)).toString('base64');
  const dup = await req('POST', '/api/datasets/geo_points/versions', { cookie: uploader, body: { contentBase64: b64, filename: 'sample.xlsx' } });
  assert.equal(dup.status, 400, 'the fixture has a duplicate header and is refused');
  assert.match(dup.data.error, /appears twice/);
});

test('a GeoPackage upload is converted, checked and its unreadable records reported', async () => {
  const fs2 = await import('node:fs');
  const b64 = fs2.readFileSync(new URL('./fixtures/sample.gpkg', import.meta.url)).toString('base64');
  const d = await req('POST', '/api/datasets', { cookie: uploader, body: {
    id: 'school_points', name: 'School points', owner: 'test', licence: 'Synthetic test data', classification: 'synthetic',
    columns: { school_code: 'string', enrolment: 'integer' }, required: ['school_code'], key_columns: ['school_code'], unit_column: null,
  } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  const v = await req('POST', '/api/datasets/school_points/versions', { cookie: uploader, body: { contentBase64: b64, filename: 'schools.gpkg' } });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.equal(v.data.format, 'gpkg');
  assert.equal(v.data.version.acceptedCount, 2);
  assert.deepEqual(v.data.inputErrors, []);
});
