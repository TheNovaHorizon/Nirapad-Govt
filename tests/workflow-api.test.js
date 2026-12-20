// Upload workflow driven by the change engine (PDF section 5): submit, approve, reject, publish. Real HTTP.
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-wf-'));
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
const versionState = async (id, number) => {
  const r = await req('GET', `/api/datasets/${id}/versions`, { cookie: uploader });
  const v = r.data.versions.find((x) => x.number === number);
  return v.workflow.at(-1).state;
};

let reviewer, schemaSteward;
before(async () => {
  app = createApp({ clock: mfaTime,  dataFile: path.join(dir, 'w.db'), adminPassword: 'admin-test-password-1', adminEmail: 'admin@test.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  admin = await login('admin@test.local', 'admin-test-password-1');
    addUserOffline(app.store, { email: 'uploader@workflow.local', name: 'Data steward (test uploads)', role: 'data_steward', password: 'uploader-password-1', geoScope: '*' }, 'system:test-setup');
    uploader = await login('uploader@workflow.local', 'uploader-password-1');
  addUserOffline(app.store, { email: 'admin2@test.local', name: 'Second', role: 'admin', password: 'second-admin-password-1' }, 'system:test-setup');
  admin2 = await login('admin2@test.local', 'second-admin-password-1');
  addUserOffline(app.store, { email: 'reviewer@workflow.local', name: 'Data reviewer', role: 'data_reviewer', password: 'reviewer-password-1' }, 'system:test-setup');
  reviewer = await login('reviewer@workflow.local', 'reviewer-password-1');
  const d = await req('POST', '/api/datasets', { cookie: uploader, body: {
    id: 'wf_api', name: 'Workflow API', owner: 'test', licence: 'Synthetic test data', classification: 'synthetic',
    columns: { unit_id: 'string', value: 'number' }, required: ['unit_id'], key_columns: ['unit_id'], unit_column: 'unit_id',
  } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
});
after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a version is submitted for publication, approved by a second person, and ends published', async () => {
  const v = await req('POST', '/api/datasets/wf_api/versions', { cookie: uploader, body: { csv: 'unit_id,value\nward-w1,1\n' } });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.equal(await versionState('wf_api', 1), 'ready_for_review');
  const pub = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'dataset.publish', reason: 'Publishing the first readings version.', payload: { versionId: v.data.version.id } } });
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  assert.equal(await versionState('wf_api', 1), 'submitted');
  const ap = await req('POST', `/api/changes/${pub.data.change.id}/approve`, { cookie: reviewer, body: { reason: 'Matches the source file.' } });
  assert.equal(ap.status, 200, JSON.stringify(ap.data));
  assert.equal(ap.data.change.status, 'verified', JSON.stringify(ap.data.change));
  assert.equal(await versionState('wf_api', 1), 'published');
});

test('a version whose publication is rejected ends in rejected, and its history keeps the submission', async () => {
  const v = await req('POST', '/api/datasets/wf_api/versions', { cookie: uploader, body: { csv: 'unit_id,value\nward-w2,5\n' } });
  const pub = await req('POST', '/api/changes', { cookie: uploader, body: { type: 'dataset.publish', reason: 'Publishing the second readings version.', payload: { versionId: v.data.version.id } } });
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  const rj = await req('POST', `/api/changes/${pub.data.change.id}/reject`, { cookie: reviewer, body: { reason: 'Values not yet checked against the source.' } });
  assert.equal(rj.status, 200, JSON.stringify(rj.data));
  const r = await req('GET', '/api/datasets/wf_api/versions', { cookie: uploader });
  const v2 = r.data.versions.find((x) => x.number === 2);
  assert.equal(v2.workflow.at(-1).state, 'rejected');
  assert.ok(v2.workflow.some((h) => h.state === 'submitted'), 'the submission stays in the history');
  assert.equal(v2.status, 'pending', 'a rejected version is never published');
});
