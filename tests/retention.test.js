import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eligibleForPurge, policySummary, RETENTION_CLASSES } from '../services/api/retention.js';

test('policy never marks audit or dataset versions for auto-delete', () => {
  assert.equal(RETENTION_CLASSES.audit.days, null);
  assert.equal(RETENTION_CLASSES.dataset_version.days, null);
  const summary = policySummary();
  assert.ok(summary.every((s) => s.autoDelete === false));
});

test('eligibleForPurge lists expired sessions only', () => {
  const at = '2026-12-18T12:00:00.000Z';
  const data = {
    sessions: [
      { id: 's1', expires: '2026-12-10T00:00:00.000Z' }, // >1 day past
      { id: 's2', expires: '2026-12-18T11:00:00.000Z' }, // still recent
    ],
    outbox: [],
    jobs: [],
  };
  const e = eligibleForPurge(data, at);
  assert.deepEqual(e.sessions, ['s1']);
  assert.equal(e.counts.sessions, 1);
});

test('eligibleForPurge lists dead outbox events older than 90 days', () => {
  const at = '2026-12-18T00:00:00.000Z';
  const data = {
    sessions: [],
    outbox: [
      { id: 'e1', status: 'dead', deadAt: '2026-01-01T00:00:00.000Z' },
      { id: 'e2', status: 'dead', deadAt: '2026-12-01T00:00:00.000Z' },
      { id: 'e3', status: 'delivered', deliveredAt: '2026-01-01T00:00:00.000Z' },
    ],
    jobs: [],
  };
  const e = eligibleForPurge(data, at);
  assert.deepEqual(e.outboxDead, ['e1']);
});
