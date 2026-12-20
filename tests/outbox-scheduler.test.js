// Outbox scheduler (architecture 9): the timer drains due events on its own, audits only runs that did something,
// and stops when the app closes. A disabled scheduler leaves events waiting for an explicit drain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';

const PAST = '2020-01-01T00:00:00.000Z';

const seedPending = (app, key) => {
  app.store.data.outbox.push({
    id: `evt-${key}`, type: 'dataset.version.published', key, status: 'pending', attempts: 0, maxAttempts: 5,
    payload: { datasetId: 'no-such-dataset', version: 1, consumers: [] },
    nextAttemptAt: PAST, createdAt: PAST, deliveredAt: null, deadAt: null, lastError: null, result: null, history: [],
  });
};

const waitFor = async (predicate, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return predicate();
};

test('the scheduler delivers a due event without anyone calling drain, and audits it as the system', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-sched-'));
  const app = createApp({ dataFile: path.join(dir, 'a.db'), adminPassword: 'scheduler-admin-password-1', adminEmail: 'admin@sched.local', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0.05 });
  try {
    seedPending(app, 'sched#due');
    const ev = app.store.data.outbox[0];
    const delivered = await waitFor(() => ev.status === 'delivered');
    assert.ok(delivered, 'the scheduler delivered the event');
    assert.deepEqual(ev.result, [], 'the handler ran for the event');
    assert.ok(app.store.data.audit.some((a) => a.action === 'outbox.drain' && a.actor === 'system:scheduler'), 'the run is audited as the scheduler');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an idle scheduler writes no audit entries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-sched-idle-'));
  const app = createApp({ dataFile: path.join(dir, 'b.db'), adminPassword: 'scheduler-admin-password-2', adminEmail: 'admin@sched2.local', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0.02 });
  try {
    const before = app.store.data.audit.length;
    await new Promise((r) => setTimeout(r, 150));
    const drains = app.store.data.audit.slice(before).filter((a) => a.action === 'outbox.drain');
    assert.equal(drains.length, 0, 'no empty drains are recorded');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('with the scheduler disabled, a due event waits for an explicit drain', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-sched-off-'));
  const app = createApp({ dataFile: path.join(dir, 'c.db'), adminPassword: 'scheduler-admin-password-3', adminEmail: 'admin@sched3.local', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  try {
    seedPending(app, 'sched#off');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(app.store.data.outbox[0].status, 'pending', 'nothing drained it');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
