// SANKHNAD alert approval and shadow dispatch; content-addressed blob store integrity. Pure and local. Not run here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import * as s from '../services/api/sankhnad.js';
import { FsBlobStore, BlobError } from '../services/api/blobstore.js';

const fresh = () => ({ dispatchAlerts: [], dispatchTemplates: [], events: [] });
const T = (to, key) => ({ unitId: 'reach-a', from: 'NORMAL', to, idempotencyKey: key, stage: 'test' });
function withTemplates(data) {
  s.registerTemplate(data, { id: 'watch-1', level: 'WATCH', text: 'Watch in {unit}', approvedBy: 'owner', approvedRole: 'alert_approver' });
  s.registerTemplate(data, { id: 'warn-1', level: 'WARNING', text: 'Warning in {unit}', approvedBy: 'owner', approvedRole: 'alert_approver' });
  s.registerTemplate(data, { id: 'emerg-1', level: 'EMERGENCY', text: 'Emergency in {unit}', approvedBy: 'owner', approvedRole: 'alert_approver' });
  return data;
}

test('templates must be approved by a confirmer role and have bounded text', () => {
  const d = fresh();
  assert.throws(() => s.registerTemplate(d, { id: 'x-1', level: 'WATCH', text: 'hi', approvedBy: 'a', approvedRole: 'analyst' }), /needs an alert approver/);
  assert.throws(() => s.registerTemplate(d, { id: 'x-1', level: 'WATCH', text: 'x'.repeat(500), approvedBy: 'a', approvedRole: 'alert_approver' }), /1 to 480/);
});

test('a transition is raised once; a repeat returns the same alert', () => {
  const d = withTemplates(fresh());
  const a = s.raiseAlert(d, T('WATCH', 'k1'));
  const b = s.raiseAlert(d, T('WATCH', 'k1'));
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(d.dispatchAlerts.length, 1);
});

test('a level with no approved template is blocked, not sent with free text', () => {
  const d = fresh();
  const r = s.raiseAlert(d, T('WARNING', 'k2'));
  assert.equal(r.alert.status, 'blocked_no_template');
  assert.equal(r.alert.text, null);
  assert.throws(() => s.confirmAlert(d, r.alert.id, { actor: 'a', role: 'alert_approver' }), /no approved template/);
});

test('WARNING needs one confirmer; EMERGENCY needs two different ones', () => {
  const d = withTemplates(fresh());
  const w = s.raiseAlert(d, T('WARNING', 'w')).alert;
  assert.equal(w.status, 'awaiting_confirmation');
  assert.throws(() => s.dispatchAlert(d, w.id), /only ready/);
  s.confirmAlert(d, w.id, { actor: 'dist-admin', role: 'alert_approver' });
  assert.equal(w.status, 'ready');

  const e = s.raiseAlert(d, T('EMERGENCY', 'e')).alert;
  s.confirmAlert(d, e.id, { actor: 'dist-admin', role: 'alert_approver' });
  assert.equal(e.status, 'awaiting_confirmation');
  assert.throws(() => s.confirmAlert(d, e.id, { actor: 'dist-admin', role: 'alert_approver' }), /already confirmed/);
  s.confirmAlert(d, e.id, { actor: 'owner', role: 'alert_approver' });
  assert.equal(e.status, 'ready');
});

test('dispatch in Phase 0 is shadow only: simulated receipts per channel, nothing external', () => {
  const d = withTemplates(fresh());
  const a = s.raiseAlert(d, T('WATCH', 'k3')).alert;
  s.dispatchAlert(d, a.id, { phase: '0' }, '2026-07-01T00:00:00Z');
  assert.equal(a.status, 'shadow_dispatched');
  assert.deepEqual(a.receipts.map((r) => r.channel), s.CHANNEL_ORDER);
  assert.ok(a.receipts.every((r) => r.mode === 'shadow' && r.status === 'simulated'));
  assert.throws(() => s.dispatchAlert(d, a.id, { phase: '1' }), /not built/);
});

test('an unacknowledged alert escalates once after its level timer', () => {
  const d = withTemplates(fresh());
  const a = s.raiseAlert(d, T('WATCH', 'k4')).alert;
  s.dispatchAlert(d, a.id, { phase: '0' }, '2026-07-01T00:00:00Z');
  assert.deepEqual(s.escalationsDue(d, '2026-07-01T01:00:00Z'), []);
  assert.deepEqual(s.escalationsDue(d, '2026-07-01T02:30:00Z'), [a.id]);
  assert.deepEqual(s.escalationsDue(d, '2026-07-01T05:00:00Z'), []);
});

test('acknowledgement stops escalation', () => {
  const d = withTemplates(fresh());
  const a = s.raiseAlert(d, T('WATCH', 'k5')).alert;
  s.dispatchAlert(d, a.id, { phase: '0' }, '2026-07-01T00:00:00Z');
  s.acknowledgeAlert(d, a.id, { actor: 'control-room' }, '2026-07-01T00:30:00Z');
  assert.equal(a.status, 'acknowledged');
  assert.deepEqual(s.escalationsDue(d, '2026-07-01T06:00:00Z'), []);
});

test('blob store keys are content hashes and reads are verified', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-blob-'));
  const store = new FsBlobStore(root);
  const { key, bytes } = store.put('hello blob');
  assert.equal(bytes, 10);
  assert.equal(store.put('hello blob').key, key, 'same content, same key');
  assert.equal(store.get(key).toString('utf8'), 'hello blob');
  fs.writeFileSync(path.join(root, key.slice(0, 2), key), 'tampered');
  assert.throws(() => store.get(key), BlobError);
  assert.throws(() => store.get('not-a-key'), /64-character/);
});
