// Outbox and subsystem contract routes over real HTTP: a publication is recorded as an event, replay is
// administrative and audited, and contracts are public.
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
const PW = 'outbox-admin-password-1';
const PW2 = 'outbox-admin-password-2';
const STEWARD_PW = 'outbox-steward-password-1';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-outbox-api-'));
let reviewer;
let app;
let base;
let admin;
let admin2;
let steward;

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

before(async () => {
  app = createApp({ clock: mfaTime, dataFile: path.join(dir, 'test.db'), adminPassword: PW, adminEmail: 'admin@outbox.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  admin = await login('admin@outbox.local', PW);
    addUserOffline(app.store, { email: 'uploader@outbox.local', name: 'Data steward (test uploads)', role: 'data_steward', password: 'uploader-password-1', geoScope: '*' }, 'system:test-setup');
    uploader = await login('uploader@outbox.local', 'uploader-password-1');
  addUserOffline(app.store, { email: 'admin2@outbox.local', name: 'Second administrator', role: 'admin', password: PW2 }, 'system:test-setup');
  admin2 = await login('admin2@outbox.local', PW2);
  addUserOffline(app.store, { email: 'steward@outbox.local', name: 'Steward', role: 'data_steward', password: STEWARD_PW, geoScope: '*' }, 'system:test-setup');
  steward = await login('steward@outbox.local', STEWARD_PW);
  addUserOffline(app.store, { email: 'reviewer@outbox.local', name: 'Data reviewer', role: 'data_reviewer', password: 'reviewer-password-1' }, 'system:test-setup');
  reviewer = await login('reviewer@outbox.local', 'reviewer-password-1');
});

after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('publishing a dataset records a dataset.version.published event that is delivered', async () => {
  const d = await req('POST', '/api/datasets', { cookie: uploader, body: {
    id: 'outbox_ds', name: 'Outbox test', owner: 'test', licence: 'Synthetic test data', classification: 'synthetic',
    columns: { unit_id: 'string', value: 'number' }, required: ['unit_id'], key_columns: ['unit_id'], unit_column: 'unit_id',
  } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  const v = await req('POST', '/api/datasets/outbox_ds/versions', { cookie: uploader, body: { csv: 'unit_id,value\nward-w1,1\n' } });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  const pub = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'dataset.publish', reason: 'Publishing for the outbox test.', payload: { versionId: v.data.version.id } } });
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  const ap = await req('POST', `/api/changes/${pub.data.change.id}/approve`, { cookie: reviewer, body: { reason: 'Checked for the outbox test.' } });
  assert.equal(ap.status, 200, JSON.stringify(ap.data));
  assert.equal(ap.data.change.status, 'verified', JSON.stringify(ap.data.change));

  const list = await req('GET', '/api/outbox', { cookie: admin });
  assert.equal(list.status, 200);
  const ev = list.data.events.find((e) => e.type === 'dataset.version.published' && e.key.includes('outbox_ds'));
  assert.ok(ev, 'the publication is in the outbox');
  assert.equal(ev.status, 'delivered');
  assert.equal(ev.payload, undefined, 'payloads are not returned to readers');
  assert.ok(list.data.summary.counts.delivered >= 1);
});

test('the outbox list is for auditors and administrators; drain and replay are administrative only', async () => {
  assert.equal((await req('GET', '/api/outbox')).status, 401, 'anonymous callers are refused');
  assert.equal((await req('GET', '/api/outbox', { cookie: steward })).status, 403, 'a steward has no audit read');
  assert.equal((await req('GET', '/api/outbox', { cookie: admin })).status, 200);
  assert.equal((await req('POST', '/api/outbox/drain', { cookie: steward })).status, 403, 'a steward cannot drain');
  assert.equal((await req('GET', '/api/outbox/dead', { cookie: steward })).status, 403, 'a steward cannot read dead letters');
  assert.equal((await req('POST', '/api/outbox/evt-1/replay', { cookie: steward })).status, 403, 'a steward cannot replay');
});

test('a dead event can be replayed by an administrator once, and the replay is audited', async () => {
  // Seed a dead event directly, as a failed delivery would leave it.
  app.store.data.outbox.push({
    id: 'evt-dead-1', type: 'dataset.version.published', key: 'seed#dead', payload: null, status: 'dead', attempts: 5, maxAttempts: 5,
    nextAttemptAt: null, createdAt: '2026-12-18T00:00:00.000Z', deliveredAt: null, deadAt: '2026-12-18T00:01:00.000Z',
    lastError: 'simulated', result: null, history: [],
  });
  const dead = await req('GET', '/api/outbox/dead', { cookie: admin });
  assert.equal(dead.status, 200);
  assert.ok(dead.data.dead.some((e) => e.id === 'evt-dead-1'));

  const rp = await req('POST', '/api/outbox/evt-dead-1/replay', { cookie: admin });
  assert.equal(rp.status, 200, JSON.stringify(rp.data));
  assert.equal(rp.data.event.status, 'pending');

  const again = await req('POST', '/api/outbox/evt-dead-1/replay', { cookie: admin });
  assert.equal(again.status, 409, 'a pending event cannot be replayed again');
  assert.match(String(again.data.error ?? again.data), /only dead events/, 'the refusal says why');

  const missing = await req('POST', '/api/outbox/evt-999/replay', { cookie: admin });
  assert.equal(missing.status, 409, 'an unknown event is refused, not silently ignored');

  assert.ok(app.store.data.audit.some((a) => a.action === 'outbox.replay'), 'the replay is in the audit log');
});

test('drain runs due events and reports what it did', async () => {
  const r = await req('POST', '/api/outbox/drain', { cookie: admin });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(typeof r.data.summary.attempted, 'number');
  assert.ok(app.store.data.audit.some((a) => a.action === 'outbox.drain'), 'the drain is audited');
});

test('subsystem contracts are public, complete for the engine, and unknown names are not invented', async () => {
  const list = await req('GET', '/api/subsystems', { cookie: admin });
  assert.equal(list.status, 200);
  assert.ok(list.data.handled.includes('GAMYA'));
  assert.ok(list.data.contracts.every((c) => c.validated === false), 'no contract claims validation');

  const one = await req('GET', '/api/subsystems/GAMYA/contract', { cookie: admin });
  assert.equal(one.status, 200);
  assert.equal(one.data.contract.id, 'GAMYA');
  assert.equal(one.data.contract.status, 'computing');

  assert.equal((await req('GET', '/api/subsystems/NOPE/contract', { cookie: admin })).status, 404);
  assert.equal((await req('GET', '/api/subsystems')).status, 401, 'contracts still need a signed-in caller');
});
