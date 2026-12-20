// The data and governance decisions, pinned in code (D4 retention, D5 approvers, D6 escalation).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RETENTION_CLASSES } from '../services/api/retention.js';
import { overdueApprovals, ESCALATE_MINUTES } from '../services/api/sankhnad.js';
import { createApp } from '../services/api/index.js';
import { addUserOffline } from '../services/api/offline.js';
import { codeAt } from '../services/api/mfa.js';

test('D4: each retention class has the period in the decision table', () => {
  assert.equal(RETENTION_CLASSES.synthetic_data.days, null, 'synthetic data: indefinite');
  assert.equal(RETENTION_CLASSES.public_dataset.days, null, 'public datasets: per licence, versions kept');
  assert.equal(RETENTION_CLASSES.historical_dataset.days, null, 'historical datasets: per licence');
  assert.equal(RETENTION_CLASSES.quarantine_resolved.days, 180, 'quarantine: 180 days after resolution');
  assert.equal(RETENTION_CLASSES.field_observation.days, 1095, 'field observations: 3 years');
  assert.equal(RETENTION_CLASSES.citizen_recommendation.days, 365, 'citizen recommendations: 12 months');
  assert.equal(RETENTION_CLASSES.security_audit.minimumDays, 2555, 'security and audit: 7 years minimum');
  assert.equal(RETENTION_CLASSES.backup_encrypted.days, 30, 'encrypted backups: 30 days rolling');
});

test('D6: an alert waiting for approval is escalated only after its window, and approvals are not counted by escalation', () => {
  const now = '2026-06-01T12:00:00.000Z';
  const ago = (min) => new Date(Date.parse(now) - min * 60000).toISOString();
  const alerts = {
    emergencyLate: { id: 'e1', level: 'EMERGENCY', status: 'pending_approval', createdAt: ago(ESCALATE_MINUTES.EMERGENCY + 1), approvals: [{ by: 'x' }] },
    emergencyEarly: { id: 'e2', level: 'EMERGENCY', status: 'pending_approval', createdAt: ago(5) },
    warningLate: { id: 'w1', level: 'WARNING', status: 'pending_approval', createdAt: ago(ESCALATE_MINUTES.WARNING + 1) },
    alreadyEscalated: { id: 'e3', level: 'EMERGENCY', status: 'pending_approval', createdAt: ago(60), escalatedAt: ago(10) },
    approved: { id: 'e4', level: 'EMERGENCY', status: 'shadow_approved', createdAt: ago(60) },
  };
  const due = overdueApprovals(alerts, now).map((d) => d.id).sort();
  assert.deepEqual(due, ['e1', 'w1']);
  const e1 = overdueApprovals(alerts, now).find((d) => d.id === 'e1');
  assert.equal(e1.needed, 2, 'an EMERGENCY alert still needs two approvers');
  assert.equal(e1.approvals, 1);
});

let app; let dir; let base; let mfaT = Date.now();
const PW = 'decisions-admin-password-1';

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-decisions-'));
  process.env.NIRAPAD_STEP_UP = 'off';
  app = createApp({ dataFile: path.join(dir, 'p.db'), adminEmail: 'admin@dec.local', adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, clock: () => mfaT });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  addUserOffline(app.store, { email: 'uploader@dec.local', name: 'Steward', role: 'data_steward', password: PW, geoScope: '*' }, 'test');
  addUserOffline(app.store, { email: 'reviewer@dec.local', name: 'Reviewer', role: 'data_reviewer', password: PW, geoScope: '*' }, 'test');
  addUserOffline(app.store, { email: 'schema@dec.local', name: 'Schema', role: 'schema_steward', password: PW, geoScope: '*' }, 'test');
});
after(() => { app?.server.close(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

const req = async (method, p, { cookie, body } = {}) => {
  const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  if (cookie) h.cookie = cookie;
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data = null; try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
};
const secrets = new Map();
async function login(email) {
  mfaT += 31000;
  let r = await req('POST', '/api/auth/login', { body: { email, password: PW } });
  if (r.status === 401 && r.data?.mfaSecret) {
    secrets.set(email, r.data.mfaSecret);
    r = await req('POST', '/api/auth/login', { body: { email, password: PW, otp: codeAt(r.data.mfaSecret, Math.floor(mfaT / 30000)) } });
  } else if (secrets.has(email)) {
    r = await req('POST', '/api/auth/login', { body: { email, password: PW, otp: codeAt(secrets.get(email), Math.floor(mfaT / 30000)) } });
  }
  assert.ok(r.setCookie, `sign-in ${email}: ${r.status}`);
  return r.setCookie.split(';')[0];
}

test('D5: a schema change needs a schema steward; an administrator cannot approve it', async () => {
  const proposer = await login('uploader@dec.local');
  const create = await req('POST', '/api/changes', { cookie: proposer, body: { type: 'schema.define', payload: { definition: { id: 'dec-schema', name: 'Decision test schema', owner: 'Test owner', licence: 'Synthetic test data', classification: 'synthetic', fields: [{ name: 'a', label: 'A', type: 'text' }] } }, reason: 'Define a test schema for the review.' } });
  assert.ok([200, 201].includes(create.status), `schema change proposed: ${create.status} ${JSON.stringify(create.data)}`);
  const id = create.data.change.id;
  await req('POST', `/api/changes/${id}/submit`, { cookie: proposer, body: {} });
  const adminCookie = await login('admin@dec.local');
  const byAdmin = await req('POST', `/api/changes/${id}/approve`, { cookie: adminCookie, body: {} });
  assert.equal(byAdmin.status, 403, 'an administrator is not an approver for schema changes');
  const bySteward = await req('POST', `/api/changes/${id}/approve`, { cookie: await login('schema@dec.local'), body: {} });
  assert.equal(bySteward.status, 200);
  assert.ok(['applied', 'verified'].includes(bySteward.data.change.status), 'one independent approval applies a medium-risk change at once');
});

test('D5: dataset publication is approved by a data reviewer, not by an administrator', async () => {
  const uploader = await login('uploader@dec.local');
  // The approver role list is the contract: the reviewer is listed, the administrator is not.
  const listed = await req('GET', '/api/changes/types', { cookie: uploader });
  const publish = listed.data.types.find((t) => t.type === 'dataset.publish');
  assert.deepEqual(publish.approverRoles, ['data_reviewer']);
  const schemaType = listed.data.types.find((t) => t.type === 'schema.define');
  assert.deepEqual(schemaType.approverRoles, ['schema_steward']);
});

test('D7: the integrity job checks the audit chain, records each result, and reports a break without repairing it', async () => {
  const r = await app.runJobs('integrity');
  assert.equal(r.integrity.ok, true, 'an untouched chain verifies');
  const before = app.store.data.integrityChecks.length;
  assert.ok(before >= 1);
  // Alter one recorded entry: the next check must catch it.
  const target = app.store.data.audit[2];
  const original = target.actor;
  target.actor = 'someone-else@altered.local';
  const broken = await app.runJobs('integrity');
  assert.equal(broken.integrity.ok, false, 'an altered entry is detected');
  assert.equal(app.store.data.integrityChecks.at(-1).ok, false);
  assert.ok(app.store.data.audit.some((e) => e.action === 'integrity.failed'), 'the failure is audited');
  target.actor = original; // restore so later tests in this file see an intact chain
  assert.equal((await app.runJobs('integrity')).integrity.ok, true);
});
