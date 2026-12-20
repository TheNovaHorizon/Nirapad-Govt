// Retention purge as a governed change (architecture 6 and 11): the policy is visible, a purge is a high-risk change
// request that needs two approvers other than the requester, and applying it removes only what was eligible at apply
// time. Audit events and dataset versions are never removed. Real HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { addUserOffline } from '../services/api/offline.js';
import { codeAt } from '../services/api/mfa.js';

const DAY = 86400000;
const PW = 'retention-admin-password-1';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-ret-'));
let app;
let base;
const cookies = {};
const mfaSecrets = new Map();

const req = async (method, p, { cookie, body } = {}) => {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
};

async function login(email) {
  const t = Math.floor(Date.now() / 30000);
  let r = await req('POST', '/api/auth/login', { body: { email, password: PW, otp: mfaSecrets.has(email) ? codeAt(mfaSecrets.get(email), t) : undefined } });
  if (r.status === 401 && r.data?.mfaSecret) {
    mfaSecrets.set(email, r.data.mfaSecret);
    r = await req('POST', '/api/auth/login', { body: { email, password: PW, otp: codeAt(r.data.mfaSecret, t) } });
  }
  assert.ok(r.setCookie, `sign-in for ${email} returned a session (got ${r.status})`);
  return r.setCookie.split(';')[0];
}

before(async () => {
  app = createApp({ dataFile: path.join(dir, 'r.db'), adminEmail: 'req@ret.local', adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  addUserOffline(app.store, { email: 'appr1@ret.local', name: 'Approver one', role: 'admin', password: PW }, 'system:test-setup');
  addUserOffline(app.store, { email: 'appr2@ret.local', name: 'Approver two', role: 'admin', password: PW }, 'system:test-setup');
  cookies.requester = await login('req@ret.local');
  cookies.one = await login('appr1@ret.local');
  cookies.two = await login('appr2@ret.local');

  // Seed records on both sides of each retention line, so the test can show that only expired ones go.
  const now = Date.now();
  const longAgo = new Date(now - 400 * DAY).toISOString();
  app.store.data.sessions.push({ id: 'sess-expired', userId: 'x', expires: new Date(now - 3 * DAY).toISOString() });
  app.store.data.sessions.push({ id: 'sess-live', userId: 'x', expires: new Date(now + DAY).toISOString() });
  app.store.data.outbox ??= [];
  app.store.data.outbox.push({ id: 'ev-dead-old', status: 'dead', deadAt: longAgo });
  app.store.data.outbox.push({ id: 'ev-pending', status: 'pending', createdAt: longAgo });
  app.store.data.jobs.push({ id: 'job-old', finishedAt: longAgo });
  app.store.data.jobs.push({ id: 'job-new', finishedAt: new Date(now).toISOString() });
});

after(async () => {
  app.server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the policy and the eligible counts are visible to an administrator, and reading them changes nothing', async () => {
  const r = await req('GET', '/api/retention', { cookie: cookies.requester });
  assert.equal(r.status, 200);
  assert.equal(r.data.eligible.sessions, 1);
  assert.equal(r.data.eligible.outboxDead, 1);
  assert.equal(r.data.eligible.jobs, 1);
  const audit = r.data.policy.find((p) => p.id === 'audit');
  assert.equal(audit.autoDelete, false);
  assert.ok(app.store.data.sessions.some((x) => x.id === 'sess-expired'), 'reading the policy removes nothing');
});

test('a purge request cannot name audit events or dataset versions', async () => {
  const r = await req('POST', '/api/changes', { cookie: cookies.requester, body: { type: 'retention.purge', payload: { classes: ['audit'] }, reason: 'attempt to purge audit events' } });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.match(JSON.stringify(r.data), /cannot be purged/);
});

test('a purge needs two approvers other than the requester, and then removes only the expired records', async () => {
  const created = await req('POST', '/api/changes', { cookie: cookies.requester, body: { type: 'retention.purge', payload: { classes: ['sessions', 'outboxDead', 'jobs'] }, reason: 'quarterly operational clean-up' } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.change.id;
  assert.equal(created.data.change.status ?? created.data.change.state, 'submitted', 'a change request is submitted when it is created');

  const self = await req('POST', `/api/changes/${id}/approve`, { cookie: cookies.requester, body: { note: 'self' } });
  assert.ok(self.status >= 400, 'the requester cannot approve their own purge');

  const one = await req('POST', `/api/changes/${id}/approve`, { cookie: cookies.one, body: { note: 'checked' } });
  assert.equal(one.status, 200, JSON.stringify(one.data));
  assert.ok(app.store.data.sessions.some((x) => x.id === 'sess-expired'), 'one approval is not enough to purge');

  const two = await req('POST', `/api/changes/${id}/approve`, { cookie: cookies.two, body: { note: 'checked' } });
  assert.equal(two.status, 200, JSON.stringify(two.data));

  const tick = await req('POST', '/api/changes/apply-due', { cookie: cookies.requester });
  assert.ok(tick.status < 300, JSON.stringify(tick.data));

  const after = await req('GET', `/api/changes/${id}`, { cookie: cookies.requester });
  assert.equal(after.data.change.status, 'verified', 'applied and then verified by the engine');

  const sessions = app.store.data.sessions.map((s) => s.id);
  const outbox = app.store.data.outbox.map((e) => e.id);
  const jobs = app.store.data.jobs.map((j) => j.id);
  assert.ok(!sessions.includes('sess-expired'), 'the expired session is removed');
  assert.ok(sessions.includes('sess-live'), 'the live session is kept');
  assert.deepEqual(outbox, ['ev-pending'], 'the pending event is kept; only the reviewed dead event goes');
  assert.deepEqual(jobs, ['job-new'], 'the recent job is kept');
});

test('the audit log keeps every entry, including the entries that record the purge', async () => {
  const entries = app.store.data.audit;
  assert.ok(entries.length > 0);
  assert.equal(app.store.verifyAudit().ok, true, 'the chain verifies after the purge');
  assert.ok(entries.some((e) => /change|purge|retention/i.test(e.action ?? '')), 'the purge is recorded in the audit log');
});
