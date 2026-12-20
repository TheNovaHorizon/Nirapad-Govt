// Background job queue (D7): atomic claims, lease takeover after a dead worker, holder-only completion, retries with
// backoff, dead-lettering. Needs NIRAPAD_TEST_PG_URL (PostgreSQL superuser, migrations applied).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { PgClient, migratePg } from '../services/api/store-pg.js';
import { enqueue, claim, complete, fail, status, release, depth, QueueError } from '../services/api/queue.js';
import { drainQueue } from '../services/api/worker.js';

const URL_ = process.env.NIRAPAD_TEST_PG_URL;
const skip = !URL_ && 'set NIRAPAD_TEST_PG_URL to run';
const tag = `${Date.now()}`;
// The test database is shared by a run. Jobs left queued by an earlier run would be claimed first, so clear live work.
before(async () => {
  if (!URL_) return;
  const c = PgClient.connect(URL_, { max: 1 });
  try { await migratePg(c); await c.query("DELETE FROM nirapad_queue WHERE status IN ('queued', 'claimed')"); } finally { await c.close(); }
});
// The fence a claim was given, read back from the job: a completion must present the current one (audit finding 8).
const fenceOf = async (client, id) => (await client.query('SELECT fence FROM nirapad_queue WHERE id = $1', [id]))[0].fence;

test('a job is recorded once per key, claimed by one worker only, and completed only by its holder', { skip }, async () => {
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    await migratePg(client);
    const first = await enqueue(client, { kind: 'report.build', payload: { n: 1 }, dedupeKey: `q-a-${tag}` });
    const again = await enqueue(client, { kind: 'report.build', payload: { n: 2 }, dedupeKey: `q-a-${tag}` });
    assert.equal(first.created, true);
    assert.equal(again.created, false, 'a repeat key is not a second job');
    assert.equal(again.id, first.id);

    const mine = await claim(client, { holder: `alpha-${tag}`, kinds: ['report.build'] });
    assert.equal(mine.id, first.id, 'the worker gets the job');
    assert.equal(mine.attempts, 1);
    assert.equal(mine.payload.n, 1);
    const other = await claim(client, { holder: `beta-${tag}`, kinds: ['report.build'] });
    assert.ok(!other || other.id !== first.id, 'a claimed job is not handed to another worker');

    assert.equal(await complete(client, { id: first.id, fence: await fenceOf(client, first.id), holder: `beta-${tag}`, result: {} }), false, 'a non-holder cannot complete it');
    assert.equal(await complete(client, { id: first.id, fence: await fenceOf(client, first.id), holder: `alpha-${tag}`, result: { rows: 7 } }), true);
    assert.equal(await complete(client, { id: first.id, fence: await fenceOf(client, first.id), holder: `alpha-${tag}`, result: {} }), false, 'a finished job cannot be completed twice');
    const done = await status(client, first.id);
    assert.equal(done.status, 'done');
    assert.equal(done.result.rows, 7);
  } finally {
    await client.close();
  }
});

test('a worker that dies mid-job loses its lease, and another worker takes the job over', { skip }, async () => {
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const j = await enqueue(client, { kind: 'replay.run', payload: { unit: 'u' }, dedupeKey: `q-lease-${tag}` });
    const first = await claim(client, { holder: `dies-${tag}`, leaseSec: 60, kinds: ['replay.run'] });
    assert.equal(first.id, j.id);
    await client.query("UPDATE nirapad_queue SET lease_until = now() - interval '1 second' WHERE id = $1", [j.id]);
    const second = await claim(client, { holder: `survivor-${tag}`, leaseSec: 60, kinds: ['replay.run'] });
    assert.equal(second.id, j.id, 'the expired job is taken over');
    assert.equal(second.attempts, 2, 'the takeover counts as another attempt');
    assert.equal(await complete(client, { id: j.id, fence: await fenceOf(client, j.id), holder: `dies-${tag}`, result: {} }), false, 'the worker that died cannot finish it');
    assert.equal(await complete(client, { id: j.id, fence: await fenceOf(client, j.id), holder: `survivor-${tag}`, result: { ok: true } }), true);
  } finally {
    await client.close();
  }
});

test('a failed job is retried after a backoff, and dead-lettered when its attempts run out', { skip }, async () => {
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const j = await enqueue(client, { kind: 'report.build', payload: {}, dedupeKey: `q-fail-${tag}`, maxAttempts: 2 });
    const one = await claim(client, { holder: `w-${tag}`, kinds: ['report.build'] });
    assert.equal(one.id, j.id);
    assert.equal(await fail(client, { id: j.id, fence: await fenceOf(client, j.id), holder: `w-${tag}`, error: 'disk full' }), 'queued', 'the first failure is retried');
    const early = await claim(client, { holder: `w-${tag}`, kinds: ['report.build'] });
    assert.ok(!early || early.id !== j.id, 'the retry waits for its backoff');
    await client.query('UPDATE nirapad_queue SET run_after = now() WHERE id = $1', [j.id]);
    const two = await claim(client, { holder: `w-${tag}`, kinds: ['report.build'] });
    assert.equal(two.id, j.id);
    assert.equal(two.attempts, 2);
    assert.equal(await fail(client, { id: j.id, fence: await fenceOf(client, j.id), holder: `w-${tag}`, error: 'disk full again' }), 'dead', 'the last failure dead-letters the job');
    const dead = await status(client, j.id);
    assert.equal(dead.status, 'dead');
    assert.equal(dead.last_error, 'disk full again');
    await client.query('UPDATE nirapad_queue SET run_after = now() WHERE id = $1', [j.id]);
    const never = await claim(client, { holder: `w-${tag}`, kinds: ['report.build'] });
    assert.ok(!never || never.id !== j.id, 'a dead job is never claimed again');
  } finally {
    await client.close();
  }
});

test('unknown kinds and bad lease lengths are refused before the database is asked', async () => {
  const none = { query: async () => { throw new Error('should not be called'); } };
  await assert.rejects(enqueue(none, { kind: 'shell.exec' }), QueueError);
  await assert.rejects(claim(none, { holder: 'x', leaseSec: 1 }), /lease/);
  await assert.rejects(enqueue(none, { kind: 'report.build', maxAttempts: 0 }), /maxAttempts/);
});

test('a claim given back is not counted, and an unreachable server leaves its jobs untouched', { skip }, async () => {
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const j = await enqueue(client, { kind: 'report.build', payload: {}, dedupeKey: `q-release-${tag}` });
    const got = await claim(client, { holder: `r-${tag}`, kinds: ['report.build'] });
    assert.equal(got.id, j.id);
    assert.equal(await release(client, { id: j.id, fence: await fenceOf(client, j.id), holder: `r-${tag}` }), true);
    const back = await status(client, j.id);
    assert.equal(back.status, 'queued');
    assert.equal(back.attempts, 0, 'the attempt was not counted');

    const k = await enqueue(client, { kind: 'report.build', payload: {}, dedupeKey: `q-down-${tag}` });
    const offline = async () => { throw new Error('connect ECONNREFUSED'); };
    const done = await drainQueue({ client, holder: `d-${tag}`, webUrl: 'http://127.0.0.1:1', token: 'x'.repeat(40), fetchImpl: offline, max: 3 });
    assert.equal(done, 0);
    const after = await status(client, k.id);
    assert.equal(after.attempts, 0, 'an outage does not use up the job');
    assert.equal(after.status, 'queued');

    const d = await depth(client);
    assert.ok(d.waiting >= 1 && typeof d.oldestQueuedSec === 'number', 'depth reports waiting jobs and their age');
  } finally {
    await client.close();
  }
});
