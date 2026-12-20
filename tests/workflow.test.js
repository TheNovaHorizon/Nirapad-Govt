// Upload workflow states (PDF section 5). Pure state machine plus the real publish and rollback paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as wf from '../services/api/workflow.js';
import * as udbhav from '../services/api/udbhav.js';

const SPEC = { id: 'wf_readings', name: 'Readings', owner: 't', licence: 'test', classification: 'synthetic',
  columns: { unit_id: 'string', value: 'number' }, required: ['unit_id'], key_columns: ['unit_id'], unit_column: 'unit_id' };

function fresh() {
  const d = { datasets: {}, datasetVersions: [], dependencies: [], events: [], units: {} };
  udbhav.registerDataset(d, SPEC, 'admin');
  return d;
}

test('a clean upload runs uploaded, scanning, schema mapping, validation and ends ready for review', () => {
  const d = fresh();
  const v = udbhav.createVersion(d, 'wf_readings', 'unit_id,value\nward-a,1\n', { uploadedBy: 's', unitIds: new Set(['ward-a']), at: '2026-07-01T00:00:00Z' });
  assert.deepEqual(v.workflow.map((h) => h.state), ['uploaded', 'scanning', 'schema_mapping', 'validation', 'ready_for_review']);
  assert.equal(wf.currentState(v), 'ready_for_review');
});

test('an upload with quarantined rows is quarantined, and the reason is kept in its history', () => {
  const d = fresh();
  const v = udbhav.createVersion(d, 'wf_readings', 'unit_id,value\nward-a,1\nghost,2\n', { uploadedBy: 's', unitIds: new Set(['ward-a']) });
  assert.equal(wf.currentState(v), 'quarantined');
  assert.match(v.workflow.at(-1).reason, /1 row\(s\) quarantined/);
});

test('an illegal move is refused and the history is unchanged', () => {
  const d = fresh();
  const v = udbhav.createVersion(d, 'wf_readings', 'unit_id,value\nward-a,1\n', { uploadedBy: 's', unitIds: new Set(['ward-a']) });
  const before = v.workflow.length;
  assert.throws(() => wf.move(v, 'published', { at: 'x' }), /cannot move from ready_for_review to published/);
  assert.equal(v.workflow.length, before);
});

test('rejected and withdrawn are terminal: nothing moves out of them', () => {
  assert.equal(wf.canMove('rejected', 'uploaded'), false);
  assert.equal(wf.canMove('withdrawn', 'submitted'), false);
  assert.equal(wf.canMove('rolled_back', 'published'), false);
});

test('publishing walks processing then published, supersedes the old version, and keeps both histories', () => {
  const d = fresh();
  const v1 = udbhav.createVersion(d, 'wf_readings', 'unit_id,value\nward-a,1\n', { uploadedBy: 's', unitIds: new Set(['ward-a']) });
  udbhav.publishVersion(d, v1.id, 'change:1', '2026-07-02T00:00:00Z');
  assert.equal(wf.currentState(v1), 'published');
  const v2 = udbhav.createVersion(d, 'wf_readings', 'unit_id,value\nward-a,2\n', { uploadedBy: 's', unitIds: new Set(['ward-a']) });
  udbhav.publishVersion(d, v2.id, 'change:2', '2026-07-03T00:00:00Z');
  assert.equal(wf.currentState(v2), 'published');
  assert.equal(wf.currentState(v1), 'superseded');
  assert.ok(v1.workflow.some((h) => h.state === 'published'), 'the superseded version keeps its published record');
});

test('rolling back reactivates an earlier version through the workflow', () => {
  const d = fresh();
  const v1 = udbhav.createVersion(d, 'wf_readings', 'unit_id,value\nward-a,1\n', { uploadedBy: 's', unitIds: new Set(['ward-a']) });
  udbhav.publishVersion(d, v1.id, 'change:1', '2026-07-02T00:00:00Z');
  const v2 = udbhav.createVersion(d, 'wf_readings', 'unit_id,value\nward-a,2\n', { uploadedBy: 's', unitIds: new Set(['ward-a']) });
  udbhav.publishVersion(d, v2.id, 'change:2', '2026-07-03T00:00:00Z');
  udbhav.rollbackTo(d, 'wf_readings', 1, '2026-07-04T00:00:00Z');
  assert.equal(wf.currentState(v1), 'published');
  assert.equal(wf.currentState(v2), 'superseded');
});

test('a version that was never checked cannot be published', () => {
  const v = { workflow: [{ state: 'uploaded' }] };
  assert.throws(() => wf.publish(v, { at: 'x' }), /cannot be published/);
});
