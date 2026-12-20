// Outbox behaviour (architecture 9): idempotent enqueue, delivery, bounded backoff, dead-letter and audited replay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as outbox from '../services/api/outbox.js';

const T0 = '2026-12-18T10:00:00.000Z';
const plus = (ms) => new Date(Date.parse(T0) + ms).toISOString();
const fresh = () => ({ outbox: [] });

// Drains at each waiting event's own retry time until nothing is pending: how a scheduler advances time.
function driveUntilSettled(data, registry) {
  for (let i = 0; i < 100; i += 1) {
    const waiting = data.outbox.find((e) => e.status === 'pending');
    if (!waiting) return;
    outbox.drainDue(data, registry, waiting.nextAttemptAt);
  }
  throw new Error('outbox did not settle');
}

test('a key is recorded once: a repeat emit does not create or deliver a second event', () => {
  const data = fresh();
  let runs = 0;
  const handler = () => { runs += 1; return 'done'; };
  const spec = { type: 'dataset.version.published', key: 'ds#1', payload: { v: 1 }, at: T0 };
  const a = outbox.emit(data, spec, handler);
  const b = outbox.emit(data, spec, handler);
  assert.equal(a.delivered, true);
  assert.equal(b.skipped, true, 'second emit of a delivered key is skipped');
  assert.equal(runs, 1, 'handler ran exactly once');
  assert.equal(data.outbox.length, 1);
  assert.equal(b.result, 'done', 'the earlier result is returned');
});

test('a failed delivery is retried with capped exponential backoff, then dead-lettered at the limit', () => {
  const data = fresh();
  const boom = () => { throw new Error('consumer broke'); };
  const first = outbox.emit(data, { type: 'x', key: 'k1', payload: null, at: T0 }, boom);
  assert.equal(first.delivered, false);
  assert.equal(first.dead, false);
  assert.equal(first.event.status, 'pending');
  assert.equal(first.event.nextAttemptAt, plus(outbox.backoffMs(1)), 'first retry waits BASE_DELAY_MS');

  // Drive attempts forward by their retry times until the limit is reached.
  let now = T0;
  let last;
  for (let i = 0; i < outbox.MAX_ATTEMPTS; i += 1) {
    now = data.outbox[0].nextAttemptAt ?? now;
    outbox.drainDue(data, { x: boom }, now);
    last = data.outbox[0];
    if (last.status === 'dead') break;
  }
  assert.equal(last.status, 'dead');
  assert.equal(last.attempts, outbox.MAX_ATTEMPTS);
  assert.equal(last.nextAttemptAt, null);
  assert.match(last.lastError, /consumer broke/);
  assert.ok(last.history.filter((h) => h.outcome === 'failed').length === outbox.MAX_ATTEMPTS, 'every failure is in the history');
});

test('backoff doubles and never exceeds the cap', () => {
  assert.equal(outbox.backoffMs(1), outbox.BASE_DELAY_MS);
  assert.equal(outbox.backoffMs(2), outbox.BASE_DELAY_MS * 2);
  assert.equal(outbox.backoffMs(3), outbox.BASE_DELAY_MS * 4);
  assert.equal(outbox.backoffMs(50), outbox.MAX_DELAY_MS);
});

test('drainDue skips events whose retry time is still in the future', () => {
  const data = fresh();
  outbox.emit(data, { type: 'x', key: 'k', payload: null, at: T0 }, () => { throw new Error('later'); });
  const early = outbox.drainDue(data, { x: () => 'ok' }, plus(10));
  assert.equal(early.attempted, 0, 'not yet due');
  const due = outbox.drainDue(data, { x: () => 'ok' }, plus(outbox.BASE_DELAY_MS + 1));
  assert.equal(due.attempted, 1);
  assert.equal(due.delivered, 1);
  assert.equal(data.outbox[0].status, 'delivered');
});

test('an event with no registered handler is dead-lettered at once, not retried', () => {
  const data = fresh();
  outbox.enqueue(data, { type: 'unknown.type', key: 'u', at: T0 });
  const s = outbox.drainDue(data, {}, T0);
  assert.equal(s.dead, 1);
  assert.equal(data.outbox[0].status, 'dead');
  assert.match(data.outbox[0].lastError, /no handler registered/);
});

test('a registry lookup does not reach inherited names such as constructor', () => {
  const data = fresh();
  outbox.enqueue(data, { type: 'constructor', key: 'c', at: T0 });
  const s = outbox.drainDue(data, {}, T0);
  assert.equal(s.dead, 1, 'treated as having no handler');
});

test('only dead events can be replayed, and replay is recorded with who did it', () => {
  const data = fresh();
  outbox.enqueue(data, { type: 'x', key: 'p', at: T0 });
  assert.throws(() => outbox.replay(data, data.outbox[0].id, { by: 'a@x' }), outbox.OutboxError, 'pending events cannot be replayed');

  outbox.emit(data, { type: 'x', key: 'd', at: T0 }, () => { throw new Error('nope'); });
  driveUntilSettled(data, { x: () => { throw new Error('nope'); } });
  const dead = data.outbox.find((e) => e.key === 'd');
  assert.equal(dead.status, 'dead');
  assert.equal(dead.attempts, outbox.MAX_ATTEMPTS);

  const replayed = outbox.replay(data, dead.id, { by: 'admin@x', at: plus(5000) });
  assert.equal(replayed.status, 'pending');
  assert.equal(replayed.attempts, 0);
  const entry = replayed.history.at(-1);
  assert.equal(entry.outcome, 'replayed');
  assert.equal(entry.by, 'admin@x', 'the replay names its actor');
  assert.ok(!outbox.deadLetters(data).some((e) => e.key === 'd'), 'a replayed event leaves the dead-letter list');
});

test('replay then drain delivers a dead event that now succeeds', () => {
  const data = fresh();
  let healthy = false;
  const handler = () => { if (!healthy) throw new Error('down'); return 'recovered'; };
  outbox.emit(data, { type: 'x', key: 'r', at: T0 }, handler);
  driveUntilSettled(data, { x: handler });
  assert.equal(data.outbox[0].status, 'dead');

  healthy = true;
  outbox.replay(data, data.outbox[0].id, { by: 'ops@x', at: plus(10 ** 9 + 1) });
  const s = outbox.drainDue(data, { x: handler }, plus(10 ** 9 + 2));
  assert.equal(s.delivered, 1);
  assert.equal(data.outbox[0].status, 'delivered');
  assert.equal(data.outbox[0].result, 'recovered');
});

test('summary reports counts and the age of the oldest waiting event', () => {
  const data = fresh();
  outbox.enqueue(data, { type: 'x', key: 'a', at: T0 });
  outbox.enqueue(data, { type: 'x', key: 'b', at: plus(60000) });
  outbox.emit(data, { type: 'x', key: 'c', at: plus(60000) }, () => 'ok');
  const s = outbox.summarize(data, plus(120000));
  assert.equal(s.total, 3);
  assert.equal(s.counts.pending, 2);
  assert.equal(s.counts.delivered, 1);
  assert.equal(s.oldestPendingAgeSeconds, 120);
});

test('enqueue refuses an event without a type or key', () => {
  assert.throws(() => outbox.enqueue(fresh(), { type: 'x' }), outbox.OutboxError);
  assert.throws(() => outbox.enqueue(fresh(), { key: 'k' }), outbox.OutboxError);
});

test('events are plain data: they survive a JSON round trip unchanged', () => {
  const data = fresh();
  outbox.emit(data, { type: 'x', key: 'j', payload: { datasetId: 'ds', version: 2, consumers: [{ subsystem: 'GAMYA' }] }, at: T0 }, () => [{ subsystem: 'GAMYA', status: 'completed' }]);
  const copy = JSON.parse(JSON.stringify(data));
  assert.deepEqual(copy.outbox[0], data.outbox[0]);
});
