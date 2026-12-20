// Integration tests: real HTTP server, temporary data file, role and guard behaviour end to end.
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-test-'));
const PW = 'admin-test-password-1';
let app;
let base;
let adminCookie;

let uploader; // a designated Data Steward: the only role that may upload data (decision 14)

const req = async (method, p, { cookie, body, csrf = true } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (csrf) headers['X-Requested-With'] = 'nirapad';
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
};

const PW2 = 'second-admin-password-1';
const PW3 = 'third-admin-password-1';
let admin2Cookie;
let admin3Cookie;
let stewardCookie;
let modelCookie;
let model2Cookie;
const WEIGHTS = { version: 'v2', components: { service_access: 0.3, hazard_exposure: 0.2, environmental_quality: 0.1, agricultural_stability: 0.1, urban_environment: 0.15, climate_vulnerability: 0.15 } };


// Submit a change as a session; the request must be accepted.
async function propose(cookie, type, payload, reason = 'Test change for the approval path.') {
  const r = await req('POST', '/api/changes', { cookie, body: { type, payload, reason } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.change;
}
const approve = (cookie, id, body = {}) => req('POST', `/api/changes/${id}/approve`, { cookie, body });

// An account created through a change request. Granting a role is high risk, so two other administrators approve.
async function makeUser(email, role, password, geoScope = '*') {
  const cr = await propose(adminCookie, 'user.create', { email, name: email, role, geoScope, password }, 'Account needed for the approval tests.');
  assert.equal((await approve(admin2Cookie, cr.id)).data.change.status, 'submitted');
  const ap = await approve(admin3Cookie, cr.id);
  assert.equal(ap.data.change.status, 'verified', JSON.stringify(ap.data));
  return login(email, password);
}

// Upload as a session, then approve with each approver in turn. Returns the final change request.
async function uploadApproved(kind, csv, approvers, filename = 'test.csv', cookie = uploader) {
  const up = await req('POST', '/api/data/upload', { cookie, body: { kind, csv, filename, reason: 'Test upload for the approval path.' } });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  let last = up.data.change;
  for (const a of approvers) {
    const r = await approve(a, last.id);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    last = r.data.change;
  }
  return last;
}

before(async () => {
  app = createApp({ clock: mfaTime,  dataFile: path.join(dir, 'test.db'), adminPassword: PW, adminEmail: 'admin@test.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  adminCookie = await login('admin@test.local', PW);
    addUserOffline(app.store, { email: 'uploader@api.local', name: 'Data steward (test uploads)', role: 'data_steward', password: 'uploader-password-1', geoScope: '*' }, 'system:test-setup');
    uploader = await login('uploader@api.local', 'uploader-password-1');
  // The second administrator is created by the break-glass helper, audited as such.
  addUserOffline(app.store, { email: 'admin2@test.local', name: 'Second administrator', role: 'admin', password: PW2 }, 'system:test-setup');
  admin2Cookie = await login('admin2@test.local', PW2);
  addUserOffline(app.store, { email: 'admin3@test.local', name: 'Third administrator', role: 'admin', password: PW3 }, 'system:test-setup');
  admin3Cookie = await login('admin3@test.local', PW3);
  stewardCookie = await makeUser('steward@test.local', 'data_steward', 'steward-password-1');
  modelCookie = await makeUser('model@test.local', 'model_steward', 'model-password-1');
  model2Cookie = await makeUser('model2@test.local', 'model_steward', 'model-password-2');
});

after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('health is public and reports shadow mode', async () => {
  const r = await req('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.data.shadowMode, true);
});

test('protected endpoints refuse anonymous callers', async () => {
  assert.equal((await req('GET', '/api/units')).status, 401);
  assert.equal((await req('GET', '/api/users')).status, 401);
});

test('wrong password is refused without saying which part was wrong', async () => {
  const r = await req('POST', '/api/auth/login', { body: { email: 'admin@test.local', password: 'nope-nope-nope' } });
  assert.equal(r.status, 401);
  assert.equal(r.data.error, 'invalid email or password');
});

test('state-changing requests without the CSRF header are refused', async () => {
  const r = await req('POST', '/api/evaluate', { cookie: adminCookie, csrf: false });
  assert.equal(r.status, 403);
});

test('synthetic demo loads with insufficient-data and partial index cases', async () => {
  const r = await req('GET', '/api/units', { cookie: adminCookie });
  const byId = Object.fromEntries(r.data.units.map((u) => [u.unit_id, u]));
  assert.equal(byId['ward-w4'].index.status, 'insufficient_data');
  assert.equal(byId['ward-w3'].index.status, 'partial');
  assert.equal(byId['ward-w1'].index.status, 'complete');
  assert.ok(byId['reach-s01'].thresholds.WATCH);
});

test('Phase 0 guard quarantines restricted data and the item cannot be released', async () => {
  const csv = 'unit_id,observed_at,stage_m,rainfall_mm,source,data_class\nreach-s01,2026-07-20T00:00:00Z,70.1,0,cwc,restricted\n';
  const done = await uploadApproved('readings', csv, [stewardCookie], 'bad.csv');
  assert.equal(done.status, 'verified');
  const up = app.store.data.uploads.find((u) => u.filename === 'bad.csv');
  assert.equal(up.quarantined, 1);
  const q = await req('GET', '/api/data/quarantine', { cookie: uploader });
  const item = q.data.items.find((x) => x.guard);
  assert.ok(item, 'guard item present');
  const d = await req('POST', `/api/data/quarantine/${item.id}/discard`, { cookie: uploader });
  assert.equal(d.status, 409);
});

test('a sustained rise raises a shadow alert that waits for approval, then is approved without dispatch', async () => {
  const rows = ['unit_id,observed_at,stage_m,rainfall_mm,source,data_class'];
  for (let h = 0; h < 6; h++) rows.push(`reach-s02,2026-08-01T${String(h).padStart(2, '0')}:00:00Z,71.5,0,test,synthetic`);
  const done = await uploadApproved('readings', rows.join('\n'), [stewardCookie], 'surge.csv');
  assert.equal(done.status, 'verified');
  const alerts = (await req('GET', '/api/alerts', { cookie: adminCookie })).data.alerts;
  const warn = alerts.find((a) => a.unitId === 'reach-s02' && a.level === 'WARNING');
  assert.ok(warn, 'WARNING alert exists');
  assert.equal(warn.status, 'pending_approval');
  const ap = await req('POST', `/api/alerts/${warn.id}/approve`, { cookie: adminCookie });
  assert.equal(ap.status, 200);
  assert.equal(ap.data.alert.status, 'shadow_approved');
  assert.match(ap.data.alert.decision.by, /admin@test\.local/);
  const again = await req('POST', `/api/alerts/${warn.id}/approve`, { cookie: adminCookie });
  assert.equal(again.status, 409);
});

test('weight changes need two approvers from different roles; the proposer cannot approve', async () => {
  const cr = await propose(modelCookie, 'weights.change', { weights: WEIGHTS, rationale: 'Raise service access weight after review.' });
  assert.equal((await approve(modelCookie, cr.id)).status, 403);
  const first = await approve(adminCookie, cr.id);
  assert.equal(first.status, 200);
  assert.equal(first.data.change.status, 'submitted');
  const sameRole = await approve(admin2Cookie, cr.id);
  assert.equal(sameRole.status, 409);
  assert.match(sameRole.data.error, /different role/);
  const last = await approve(model2Cookie, cr.id);
  assert.equal(last.data.change.status, 'verified');
  const w = await req('GET', '/api/weights', { cookie: adminCookie });
  assert.equal(w.data.active.version, 'v2');
});

test('an account created through a change request; the viewer can read but not upload', async () => {
  const vc = await makeUser('v@test.local', 'viewer', 'viewer-password-123', 'pilot-varanasi');
  assert.equal((await req('GET', '/api/units', { cookie: vc })).status, 200);
  const up = await req('POST', '/api/data/upload', { cookie: vc, body: { kind: 'readings', csv: 'unit_id,observed_at,stage_m,data_class\n', reason: 'Viewer attempting an upload.' } });
  assert.equal(up.status, 403);
});

test('an administrator cannot demote or disable themselves; the request is refused before it is recorded', async () => {
  const me = (await req('GET', '/api/me', { cookie: adminCookie })).data.user;
  const before = app.store.data.changes.length;
  const r1 = await req('POST', '/api/changes', { cookie: adminCookie, body: { type: 'user.update', payload: { target: me.id, changes: { role: 'viewer' } }, reason: 'Testing self demotion refusal.' } });
  assert.equal(r1.status, 400);
  assert.match(r1.data.error, /own administrator role/);
  const r2 = await req('POST', '/api/changes', { cookie: adminCookie, body: { type: 'user.update', payload: { target: me.id, changes: { active: false } }, reason: 'Testing self deactivation refusal.' } });
  assert.equal(r2.status, 400);
  assert.equal(app.store.data.changes.length, before);
});

test('replay runs on synthetic events and is labelled as such', async () => {
  const r = await req('POST', '/api/replay', { cookie: adminCookie, body: { event: 'synthetic-event-a' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.run.dataClass, 'synthetic');
  assert.equal(r.data.run.metrics.POD, 1);
});

test('replay rejects path traversal in event names', async () => {
  assert.equal((await req('POST', '/api/replay', { cookie: adminCookie, body: { event: '../../etc' } })).status, 400);
});

test('audit chain verifies after activity', async () => {
  const r = await req('GET', '/api/audit/verify', { cookie: adminCookie });
  assert.equal(r.data.ok, true);
});

test('admin export excludes password hashes', async () => {
  const r = await req('GET', '/api/admin/export', { cookie: adminCookie });
  assert.equal(r.status, 200);
  assert.ok(!JSON.stringify(r.data).includes('scrypt$'));
});

test('admin dashboard is refused to viewers; control room needs a session', async () => {
  const anon = await fetch(base + '/control-room/', { redirect: 'manual' });
  assert.equal(anon.status, 302);
  const pg = await fetch(base + '/admin/', { headers: { Cookie: adminCookie } });
  assert.equal(pg.status, 200);
  const trav = await fetch(base + '/shared/../../package.json', { headers: { Cookie: adminCookie } });
  assert.notEqual(trav.status, 200);
});

test('unit CSV export carries provenance and a Phase 0 note', async () => {
  const r = await fetch(base + '/api/units/reach-s01/export.csv', { headers: { Cookie: adminCookie } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  const text = await r.text();
  assert.match(text, /^# NIRAPAD Phase 0 export \(shadow mode/);
  assert.match(text, /unit_id,observed_at,stage_m,rainfall_mm,data_class,source,upload_id,index_status/);
});

test('CSV export neutralises spreadsheet formula injection in alert text', async () => {
  const r = await fetch(base + '/api/alerts/export.csv', { headers: { Cookie: adminCookie } });
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.doesNotMatch(text, /(^|,)=/m);
});

test('CSV export is scope-checked: a district user cannot download another district', async () => {
  const oc = await makeUser('other@test.local', 'viewer', 'other-district-pass-1', 'other-district');
  const r = await fetch(base + '/api/units/reach-s01/export.csv', { headers: { Cookie: oc } });
  assert.equal(r.status, 404);
});

test('route parameters with dots are matched literally', async () => {
  const r = await req('GET', '/api/unitsXexport.csv', { cookie: adminCookie });
  assert.equal(r.status, 404);
});

// ---------- Upload guide, dry-run check, coordinates, stored replay, feedback ----------

test('format spec is served to data stewards and lists every upload kind with its rules', async () => {
  const r = await req('GET', '/api/data/spec', { cookie: uploader });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.order, ['units', 'readings', 'warnings', 'components']);
  const src = r.data.kinds.warnings.columns.find((c) => c.name === 'source');
  assert.equal(src.required, true);
  assert.ok(r.data.maxBytes > 0);
});

test('dry-run check reports every problem and stores nothing', async () => {
  const before = await req('GET', '/api/data/uploads', { cookie: uploader });
  const csv = 'unit_id,observed_at,stage_m,data_class\nno-such-unit,2026-07-01T00:00:00Z,70,synthetic\nreach-s01,not-a-time,70,synthetic\n';
  const r = await req('POST', '/api/data/validate', { cookie: uploader, body: { kind: 'readings', csv } });
  assert.equal(r.status, 200);
  assert.equal(r.data.dryRun, true);
  assert.equal(r.data.quarantined, 2);
  assert.ok(r.data.problems[0].errors.some((e) => e.includes('unknown unit_id')));
  assert.ok(r.data.problems[1].errors.some((e) => e.includes('observed_at')));
  const after = await req('GET', '/api/data/uploads', { cookie: uploader });
  assert.equal(after.data.uploads.length, before.data.uploads.length);
});

test('dry-run reports missing columns before any row is checked', async () => {
  const r = await req('POST', '/api/data/validate', { cookie: uploader, body: { kind: 'warnings', csv: 'unit_id,issued_at\nreach-s01,2026-07-01T00:00:00Z\n' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.missingColumns, ['source', 'data_class']);
  assert.equal(r.data.accepted, 0);
});

test('units accept optional coordinates; half a coordinate pair is refused', async () => {
  const done = await uploadApproved('units', 'unit_id,name,kind,district,data_class,lat,lon\nward-geo-a,Geo ward A,ward,pilot-varanasi,synthetic,0.20,0.21\n', [stewardCookie, admin2Cookie], 'geo.csv');
  assert.equal(done.status, 'verified');
  const units = await req('GET', '/api/units', { cookie: adminCookie });
  const u = units.data.units.find((x) => x.unit_id === 'ward-geo-a');
  assert.equal(u.lat, 0.2);
  assert.equal(u.lon, 0.21);
  const bad = await req('POST', '/api/data/validate', {
    cookie: uploader,
    body: { kind: 'units', csv: 'unit_id,name,kind,district,data_class,lat\nward-geo-b,B,ward,pilot-varanasi,synthetic,20\n' },
  });
  assert.equal(bad.data.quarantined, 1);
  assert.ok(bad.data.problems[0].errors.some((e) => e.includes('lat and lon must be given together')));
});

test('replay on stored data scores uploaded readings against uploaded official warnings', async () => {
  const units = 'unit_id,name,kind,district,watch_m,warning_m,emergency_m,data_class\nreach-rp1,Replay reach,reach,pilot-varanasi,70.5,71.2,71.8,historical\n';
  assert.equal((await uploadApproved('units', units, [stewardCookie, admin2Cookie], 'units-rp.csv')).status, 'verified');

  // A rise to 71.5 m from hour 8 to hour 20 on 1 August 2026, UTC.
  const start = Date.UTC(2026, 7, 1);
  const rows = ['unit_id,observed_at,stage_m,data_class'];
  for (let h = 0; h < 30; h++) {
    const stage = h >= 8 && h < 20 ? 71.5 : 69.0;
    rows.push(`reach-rp1,${new Date(start + h * 3600e3).toISOString()},${stage},historical`);
  }
  assert.equal((await uploadApproved('readings', rows.join('\n') + '\n', [stewardCookie], 'rp-readings.csv')).status, 'verified');

  // Without warnings the replay is refused, with the reason.
  const early = await req('POST', '/api/replay/stored', { cookie: adminCookie, body: { unit_id: 'reach-rp1' } });
  assert.equal(early.status, 400);
  assert.match(early.data.error, /warnings/);

  const warn = 'unit_id,issued_at,source,data_class\nreach-rp1,2026-08-01T06:00:00Z,test-bulletin-1,historical\n';
  assert.equal((await uploadApproved('warnings', warn, [stewardCookie], 'rp-warn.csv')).status, 'verified');

  const run = await req('POST', '/api/replay/stored', { cookie: adminCookie, body: { unit_id: 'reach-rp1' } });
  assert.equal(run.status, 200);
  assert.equal(run.data.run.metrics.officialWarnings, 1);
  assert.equal(run.data.run.dataClass, 'historical');
  assert.ok(run.data.run.metrics.alerts >= 1, 'the sustained rise should raise a shadow alert');
  assert.equal(run.data.run.metrics.detected, 1);
});

test('officers can send feedback; ratings are checked; only administrators read it', async () => {
  const vc = await makeUser('fb-viewer@test.local', 'viewer', 'feedback-viewer-pass-1', 'pilot-varanasi');
  const ok = await req('POST', '/api/feedback', { cookie: vc, body: { clarity: 4, usefulness: 3, trust: 5, area: 'map', comment: 'Map is clear' } });
  assert.equal(ok.status, 200);
  const bad = await req('POST', '/api/feedback', { cookie: vc, body: { clarity: 9, usefulness: 3, trust: 5 } });
  assert.equal(bad.status, 400);
  assert.equal((await req('GET', '/api/feedback', { cookie: vc })).status, 403);
  const list = await req('GET', '/api/feedback', { cookie: adminCookie });
  assert.ok(list.data.feedback.some((f) => f.comment === 'Map is clear' && f.area === 'map' && f.role === 'viewer'));
  const csv = await fetch(base + '/api/feedback/export.csv', { headers: { Cookie: adminCookie } });
  assert.match(await csv.text(), /Map is clear/);
});

// ---------- Change control (architecture 17.2) ----------

const readingsCsv = (day, unit = 'reach-s01', stage = 69.0) =>
  `unit_id,observed_at,stage_m,data_class\n${unit},${day}T00:00:00Z,${stage},synthetic\n`;

test('an upload is not stored until an approver applies it', async () => {
  const before = app.store.data.readings.length;
  const up = await req('POST', '/api/data/upload', { cookie: uploader, body: { kind: 'readings', csv: readingsCsv('2025-01-01'), filename: 'pending.csv', reason: 'Pending upload not yet approved.' } });
  assert.equal(up.data.change.status, 'submitted');
  assert.equal(app.store.data.readings.length, before);
  const done = await approve(stewardCookie, up.data.change.id);
  assert.equal(done.data.change.status, 'verified');
  assert.equal(app.store.data.readings.length, before + 1);
});

test('the requester cannot approve their own change, and approvers must hold the required role', async () => {
  const up = await req('POST', '/api/data/upload', { cookie: stewardCookie, body: { kind: 'readings', csv: readingsCsv('2025-01-02'), filename: 'role.csv', reason: 'Steward upload for the role test.' } });
  const id = up.data.change.id;
  assert.equal((await approve(stewardCookie, id)).status, 403);
  assert.equal((await approve(modelCookie, id)).status, 403);
  assert.equal((await approve(adminCookie, id)).data.change.status, 'verified');
});

test('a rejected change is never applied and the reason is kept', async () => {
  const up = await req('POST', '/api/data/upload', { cookie: uploader, body: { kind: 'readings', csv: readingsCsv('2025-01-03'), filename: 'rej.csv', reason: 'Upload to be rejected in review.' } });
  const id = up.data.change.id;
  const r = await req('POST', `/api/changes/${id}/reject`, { cookie: stewardCookie, body: { reason: 'Timestamps are in local time, not UTC.' } });
  assert.equal(r.data.change.status, 'rejected');
  assert.equal(r.data.change.rejection.reason, 'Timestamps are in local time, not UTC.');
  assert.ok(!app.store.data.readings.some((x) => x.observed_at.startsWith('2025-01-03')));
  assert.equal((await approve(stewardCookie, id)).status, 409);
});

test('a withdrawn change cannot be approved afterwards', async () => {
  const up = await req('POST', '/api/data/upload', { cookie: uploader, body: { kind: 'readings', csv: readingsCsv('2025-01-04'), filename: 'wd.csv', reason: 'Upload withdrawn by its author.' } });
  const id = up.data.change.id;
  assert.equal((await req('POST', `/api/changes/${id}/withdraw`, { cookie: stewardCookie, body: {} })).status, 403);
  assert.equal((await req('POST', `/api/changes/${id}/withdraw`, { cookie: uploader, body: {} })).data.change.status, 'withdrawn'); // the author withdraws
  assert.equal((await approve(stewardCookie, id)).status, 409);
});

test('an approval window expires and an expired change must be resubmitted', async () => {
  const up = await req('POST', '/api/data/upload', { cookie: uploader, body: { kind: 'readings', csv: readingsCsv('2025-01-05'), filename: 'exp.csv', reason: 'Upload left too long for review.' } });
  const id = up.data.change.id;
  app.store.data.changes.find((c) => c.id === id).expiresAt = new Date(Date.now() - 1000).toISOString();
  const r = await approve(stewardCookie, id);
  assert.equal(r.status, 409);
  assert.match(r.data.error, /expired/);
  assert.equal(app.store.data.changes.find((c) => c.id === id).status, 'expired');
});

test('a scheduled change is applied only once its effective time has passed', async () => {
  const later = new Date(Date.now() + 3600e3).toISOString();
  const r = await req('POST', '/api/data/upload', { cookie: uploader, body: { kind: 'readings', csv: readingsCsv('2025-01-06'), filename: 'later.csv', reason: 'Scheduled upload for the timing test.', effectiveAt: later } });
  const id = r.data.change.id;
  const ap = await approve(stewardCookie, id);
  assert.equal(ap.data.change.status, 'scheduled');
  assert.ok(!app.store.data.readings.some((x) => x.observed_at.startsWith('2025-01-06')));
  const early = await req('POST', '/api/changes/apply-due', { cookie: adminCookie, body: {} });
  assert.equal(early.data.applied, 0);
  app.store.data.changes.find((c) => c.id === id).effectiveAt = new Date(Date.now() - 1000).toISOString();
  const due = await req('POST', '/api/changes/apply-due', { cookie: adminCookie, body: {} });
  assert.equal(due.data.applied, 1);
  assert.equal(app.store.data.changes.find((c) => c.id === id).status, 'verified');
  assert.ok(app.store.data.readings.some((x) => x.observed_at.startsWith('2025-01-06')));
});

test('a failed apply is recorded with its reason and is not retried silently', async () => {
  await makeUser('gone@test.local', 'viewer', 'gone-password-123');
  const cr = await propose(adminCookie, 'user.update', { target: app.store.data.users.find((u) => u.email === 'gone@test.local').id, changes: { name: 'Renamed' } });
  app.store.data.users = app.store.data.users.filter((u) => u.email !== 'gone@test.local');
  const ap = await approve(admin2Cookie, cr.id);
  assert.equal(ap.data.change.status, 'failed');
  assert.match(ap.data.change.error, /user not found/);
  await req('POST', '/api/changes/apply-due', { cookie: adminCookie, body: {} });
  assert.equal(app.store.data.changes.find((c) => c.id === cr.id).status, 'failed');
});

test('a rollback is itself a change request and restores exactly what the upload changed', async () => {
  const countFor = () => app.store.data.readings.filter((r) => r.unit_id === 'reach-s01' && r.observed_at.startsWith('2025-02-01')).length;
  const csv = 'unit_id,observed_at,stage_m,data_class\nreach-s01,2025-02-01T00:00:00Z,69.5,synthetic\nreach-s01,2025-02-01T01:00:00Z,69.6,synthetic\n';
  const up = await req('POST', '/api/data/upload', { cookie: uploader, body: { kind: 'readings', csv, filename: 'feb.csv', reason: 'Two readings for the rollback test.' } });
  await approve(stewardCookie, up.data.change.id);
  assert.equal(countFor(), 2);
  const rb = await req('POST', `/api/changes/${up.data.change.id}/rollback`, { cookie: stewardCookie, body: { reason: 'Test readings were entered in error.' } });
  assert.equal(rb.status, 200);
  assert.equal(rb.data.change.type, 'change.rollback');
  assert.equal(rb.data.change.status, 'submitted');
  assert.equal((await approve(adminCookie, rb.data.change.id)).data.change.status, 'verified');
  assert.equal(countFor(), 0);
  assert.equal((await req('GET', `/api/changes/${up.data.change.id}`, { cookie: adminCookie })).data.change.status, 'rolled_back');
});

test('a rollback is refused while a later applied change touches the same scope', async () => {
  const a = await req('POST', '/api/data/upload', { cookie: uploader, body: { kind: 'readings', csv: readingsCsv('2025-03-01'), filename: 'a.csv', reason: 'First of two uploads.' } });
  await approve(stewardCookie, a.data.change.id);
  const b = await req('POST', '/api/data/upload', { cookie: uploader, body: { kind: 'readings', csv: readingsCsv('2025-03-02'), filename: 'b.csv', reason: 'Second of two uploads.' } });
  await approve(stewardCookie, b.data.change.id);
  const rb = await req('POST', `/api/changes/${a.data.change.id}/rollback`, { cookie: adminCookie, body: { reason: 'Rolling back the first upload.' } });
  assert.equal(rb.status, 409);
  assert.match(rb.data.error, /later applied change/);
});

test('a high-risk upload needs approval from two different roles; two administrators are not enough', async () => {
  const up = await req('POST', '/api/data/upload', { cookie: uploader, body: { kind: 'units', csv: 'unit_id,name,kind,district,data_class\nward-div,Diversity ward,ward,pilot-varanasi,synthetic\n', filename: 'div.csv', reason: 'Units upload for the diversity test.' } });
  const id = up.data.change.id;
  assert.equal(up.data.change.risk, 'high');
  const first = await approve(admin2Cookie, id);
  assert.equal(first.data.change.status, 'submitted');
  const sameRole = await approve(admin3Cookie, id);
  assert.equal(sameRole.status, 409);
  assert.match(sameRole.data.error, /different role/);
  assert.equal((await approve(stewardCookie, id)).data.change.status, 'verified');
});

test('passwords are never stored or shown in plain text in change requests or the export', async () => {
  const r = await req('GET', '/api/changes', { cookie: adminCookie });
  const text = JSON.stringify(r.data);
  assert.ok(!text.includes('viewer-password-123'));
  assert.ok(!text.includes('scrypt$'));
  const exp = await req('GET', '/api/admin/export', { cookie: adminCookie });
  assert.ok(!JSON.stringify(exp.data).includes('scrypt$'));
});

test('every applied change is in the audit log with its change identifier, and the chain still verifies', async () => {
  const a = await req('GET', '/api/audit?limit=500', { cookie: adminCookie });
  assert.ok(a.data.entries.some((e) => e.action === 'change.apply' && e.detail.crId));
  assert.ok(a.data.entries.some((e) => e.action === 'user.create.offline'));
  assert.equal((await req('GET', '/api/audit/verify', { cookie: adminCookie })).data.ok, true);
});
