// Job worker (defect G5): the web server runs the jobs only when the caller presents the worker token; leases on the
// database allow one holder at a time, take over after expiry, and release on request.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { PgClient, migratePg } from '../services/api/store-pg.js';
import { acquireLease, releaseLease, leaseHolder } from '../services/api/lease.js';
import { runOnce, leaseNameFor } from '../services/api/worker.js';

const LEASE_NAME = leaseNameFor('evaluation');

const TOKEN = 'worker-token-for-tests-0123456789abcdef';
const PG_URL = process.env.NIRAPAD_TEST_PG_URL;

test('the tick endpoint is closed without a configured token, refuses a wrong one, and runs the jobs for the right one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-worker-'));
  process.env.NIRAPAD_STEP_UP = 'off';
  const off = createApp({ dataFile: path.join(dir, 'a.db'), adminEmail: 'admin@w.local', adminPassword: 'worker-admin-password-1', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, externalJobs: true });
  const on = createApp({ dataFile: path.join(dir, 'b.db'), adminEmail: 'admin@w.local', adminPassword: 'worker-admin-password-1', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, externalJobs: true, workerToken: TOKEN });
  await new Promise((r) => off.server.listen(0, '127.0.0.1', r));
  await new Promise((r) => on.server.listen(0, '127.0.0.1', r));
  const post = (app, auth) => fetch(`http://127.0.0.1:${app.server.address().port}/api/internal/jobs/tick`, {
    method: 'POST', headers: { 'x-requested-with': 'nirapad', ...(auth ? { authorization: auth } : {}) },
  });
  try {
    assert.equal((await post(off, `Bearer ${TOKEN}`)).status, 503, 'no token configured means the endpoint is closed');
    assert.equal((await post(on, 'Bearer not-the-token')).status, 401);
    assert.equal((await post(on, null)).status, 401);
    const r = await post(on, `Bearer ${TOKEN}`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.evaluation.ok, true);
    assert.equal(body.outbox.ok, true);
    const one = await (await fetch(`http://127.0.0.1:${on.server.address().port}/api/internal/jobs/tick?job=outbox`, { method: 'POST', headers: { 'x-requested-with': 'nirapad', authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(one.job, 'outbox');
    assert.equal(one.evaluation, undefined, 'only the requested job runs');
    const bad = await fetch(`http://127.0.0.1:${on.server.address().port}/api/internal/jobs/tick?job=nope`, { method: 'POST', headers: { 'x-requested-with': 'nirapad', authorization: `Bearer ${TOKEN}` } });
    assert.equal(bad.status, 400);
    const noHeader = await fetch(`http://127.0.0.1:${on.server.address().port}/api/internal/jobs/tick`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(noHeader.status, 403, 'the CSRF header is still required');
  } finally {
    off.server.close(); on.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a worker cycle runs the jobs only while it holds the lease, and a standby worker stays quiet', async () => {
  const calls = [];
  const fake = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; };
  // A held lease returns the holder and its fence, and passes the fence check (the same row answers both queries).
  const held = { query: async () => [{ holder: 'w1', fence: 1, '?column?': 1 }] };
  const notHeld = { query: async () => [] };
  assert.equal(await runOnce({ client: held, holder: 'w1', ttlSec: 30, webUrl: 'https://nirapad.example/', token: TOKEN, fetchImpl: fake }), 'ran');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://nirapad.example/api/internal/jobs/tick?job=evaluation');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(await runOnce({ client: notHeld, holder: 'w2', ttlSec: 30, webUrl: 'https://nirapad.example', token: TOKEN, fetchImpl: fake }), 'standby');
  assert.equal(calls.length, 1, 'the standby worker does not call the server');
  const refused = async () => ({ ok: false, status: 401 });
  await assert.rejects(runOnce({ client: held, holder: 'w1', ttlSec: 30, webUrl: 'https://nirapad.example', token: TOKEN, fetchImpl: refused }), /HTTP 401/);
});

test('a lease has one holder at a time, renews for its holder, takes over after expiry, and releases on request', { skip: !PG_URL && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  const client = PgClient.connect(PG_URL, { max: 1 });
  try {
    await migratePg(client);
    await client.query('DELETE FROM nirapad_leases WHERE name = $1', [LEASE_NAME]);
    assert.equal(await acquireLease(client, { name: LEASE_NAME, holder: 'alpha', ttlSec: 60 }), true);
    assert.equal(await acquireLease(client, { name: LEASE_NAME, holder: 'beta', ttlSec: 60 }), false, 'a live lease cannot be taken');
    assert.equal(await acquireLease(client, { name: LEASE_NAME, holder: 'alpha', ttlSec: 60 }), true, 'the holder renews');
    assert.equal((await leaseHolder(client, LEASE_NAME)).holder, 'alpha');
    await client.query("UPDATE nirapad_leases SET expires_at = now() - interval '1 second' WHERE name = $1", [LEASE_NAME]);
    assert.equal(await acquireLease(client, { name: LEASE_NAME, holder: 'beta', ttlSec: 60 }), true, 'an expired lease is taken over');
    await releaseLease(client, { name: LEASE_NAME, holder: 'beta' });
    assert.equal(await leaseHolder(client, LEASE_NAME), null);
    assert.equal(await acquireLease(client, { name: LEASE_NAME, holder: 'alpha', ttlSec: 60 }), true, 'a released lease is free at once');
    await releaseLease(client, { name: LEASE_NAME, holder: 'alpha' });
  } finally {
    await client.close();
  }
});

test('lease arguments are checked before the database is asked', async () => {
  const none = { query: async () => { throw new Error('should not be called'); } };
  await assert.rejects(acquireLease(none, { name: 'Bad Name', holder: 'x', ttlSec: 30 }), /lease name/);
  await assert.rejects(acquireLease(none, { name: LEASE_NAME, holder: '', ttlSec: 30 }), /holder/);
  await assert.rejects(acquireLease(none, { name: LEASE_NAME, holder: 'x', ttlSec: 1 }), /time-to-live/);
});
