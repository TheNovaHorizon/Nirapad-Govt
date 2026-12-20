// Worker leases and queue claims with fence tokens (audit finding 8). An in-memory database implements the lease and
// claim semantics, so the worker's behaviour (renewal, takeover, lost ownership) is exercised end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acquireFencedLease, assertLeaseFence, heartbeat } from '../services/api/lease.js';
import * as queue from '../services/api/queue.js';
import { runOnce, drainQueue } from '../services/api/worker.js';

function leaseDb(now = { t: 0 }) {
  const leases = new Map(); // name -> { holder, expires, fence }
  let seq = 0;
  const live = (l) => l && l.expires > now.t;
  return {
    now,
    leases,
    async query(text, params = []) {
      if (/INSERT INTO nirapad_leases/.test(text)) {
        const [name, holder, ttl] = params;
        const cur = leases.get(name);
        if (!cur) {
          const row = { holder, expires: now.t + ttl * 1000, fence: ++seq };
          leases.set(name, row);
          return [{ holder, fence: row.fence }];
        }
        // ON CONFLICT ... WHERE expired OR same holder
        if (!(cur.expires < now.t || cur.holder === holder)) return [];
        const keep = cur.holder === holder && cur.expires >= now.t;
        cur.holder = holder;
        cur.expires = now.t + ttl * 1000;
        if (!keep) cur.fence = ++seq;
        return [{ holder, fence: cur.fence }];
      }
      if (/SELECT 1 FROM nirapad_leases/.test(text)) {
        const [name, holder, fence] = params;
        const cur = leases.get(name);
        return cur && cur.holder === holder && cur.fence === fence && cur.expires > now.t ? [{ '?column?': 1 }] : [];
      }
      if (/DELETE FROM nirapad_leases/.test(text)) {
        const [name, holder] = params;
        if (leases.get(name)?.holder === holder) leases.delete(name);
        return [];
      }
      return [];
    },
    live,
  };
}

test('a fresh lease gets a fence; the same holder renewing keeps it; a takeover after expiry gets a new one', async () => {
  const db = leaseDb();
  const a = await acquireFencedLease(db, { name: 'job-evaluation', holder: 'A', ttlSec: 30 });
  assert.equal(a.held, true);
  const renewed = await acquireFencedLease(db, { name: 'job-evaluation', holder: 'A', ttlSec: 30 });
  assert.equal(renewed.fence, a.fence, 'renewal must keep the fence');
  const blocked = await acquireFencedLease(db, { name: 'job-evaluation', holder: 'B', ttlSec: 30 });
  assert.equal(blocked.held, false, 'a live lease cannot be taken');
  db.now.t += 31000;
  const taken = await acquireFencedLease(db, { name: 'job-evaluation', holder: 'B', ttlSec: 30 });
  assert.equal(taken.held, true);
  assert.notEqual(taken.fence, a.fence, 'a takeover must get a new fence');
});

test('a stale holder cannot act: its old fence no longer passes the check after a takeover', async () => {
  const db = leaseDb();
  const a = await acquireFencedLease(db, { name: 'job-outbox', holder: 'A', ttlSec: 30 });
  db.now.t += 31000;
  await acquireFencedLease(db, { name: 'job-outbox', holder: 'B', ttlSec: 30 });
  assert.equal(await assertLeaseFence(db, { name: 'job-outbox', holder: 'A', fence: a.fence }), false);
});

test('the heartbeat reports a lost lease once, and stops renewing', async () => {
  let calls = 0;
  let lostWith = null;
  const stop = heartbeat({
    ttlSec: 5,
    intervalMs: 10,
    renew: async () => { calls += 1; return false; },
    onLost: (e) => { lostWith = e; },
  });
  await new Promise((r) => setTimeout(r, 60));
  stop();
  assert.ok(lostWith instanceof Error);
  assert.equal(calls, 1, 'renewing stops after the loss');
});

test('a worker run that keeps its lease reports ran; one that loses it reports lost and does not count as success', async () => {
  const db = leaseDb();
  const ok = await runOnce({
    client: db, holder: 'A', ttlSec: 5, webUrl: 'https://web.example.gov', token: 'x'.repeat(40), job: 'evaluation',
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  assert.equal(ok, 'ran');

  // Lose the lease while the job is in flight: the request is aborted and the cycle reports lost.
  const db2 = leaseDb();
  const lostOutcome = await runOnce({
    client: db2, holder: 'A', ttlSec: 5, webUrl: 'https://web.example.gov', token: 'x'.repeat(40), job: 'outbox',
    fetchImpl: async (url, init) => {
      db2.leases.get('job-outbox').holder = 'B';
      db2.leases.get('job-outbox').fence = 999;
      // Wait for the abort that the heartbeat triggers (its interval is about ttl/3).
      await new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        setTimeout(resolve, 3000);
      });
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(lostOutcome, 'lost');
});

test('queue completion requires the current claim: a stale fence completes nothing', async () => {
  const job = { id: 7, holder: 'W1', fence: 5, status: 'claimed' };
  const client = {
    async query(text, params) {
      if (/^UPDATE nirapad_queue SET status = 'done'/.test(text)) {
        const [id, holder, fence] = params;
        return job.id === id && job.holder === holder && job.fence === fence ? [{ id }] : [];
      }
      if (/^UPDATE nirapad_queue SET status = 'queued'/.test(text)) {
        const [id, holder, fence] = params;
        return job.id === id && job.holder === holder && job.fence === fence ? [{ id }] : [];
      }
      return [];
    },
  };
  assert.equal(await queue.complete(client, { id: 7, holder: 'W1', fence: 4 }), false, 'a stale fence must not complete');
  assert.equal(await queue.complete(client, { id: 7, holder: 'W1', fence: 5 }), true, 'the current claim completes');
  assert.equal(await queue.release(client, { id: 7, holder: 'W1', fence: 4 }), false);
});

test('every queue state change is guarded by the fence in its SQL', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../services/api/queue.js', import.meta.url), 'utf8');
  for (const needle of ['claimed_by = $2 AND fence = $3', 'AND fence = $7', 'fence = nextval(\'nirapad_fence_seq\')']) {
    assert.ok(src.includes(needle), `missing fence guard: ${needle}`);
  }
  assert.equal(typeof drainQueue, 'function');
});
