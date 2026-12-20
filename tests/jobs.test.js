// Jobs (D7): long work as jobs. In-process: a permanent error is dead-lettered without a retry, and the worker endpoint
// checks its token. Production path (PostgreSQL, needs NIRAPAD_TEST_PG_URL): a request returns 202, the worker drains the
// database queue, and the job reports its result.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { addUserOffline } from '../services/api/offline.js';
import { codeAt } from '../services/api/mfa.js';
import { openPgStore, PgClient } from '../services/api/store-pg.js';
import { drainQueue } from '../services/api/worker.js';

const TOKEN = 'jobs-test-worker-token-0123456789abcdef';
const PW = 'jobs-admin-password-1';
let mfaT = Date.now();

async function start(opts) {
  const app = createApp({ log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, workerToken: TOKEN, clock: () => mfaT, ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const req = async (method, p, { cookie, body, auth } = {}) => {
    const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
    if (cookie) h.cookie = cookie;
    if (auth) h.authorization = auth;
    const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let data = null; try { data = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
  };
  return { app, base, req, close: () => app.server.close() };
}

async function signIn(req, email, password) {
  mfaT += 31000;
  let r = await req('POST', '/api/auth/login', { body: { email, password } });
  if (r.status === 401 && r.data?.mfaSecret) {
    r = await req('POST', '/api/auth/login', { body: { email, password, otp: codeAt(r.data.mfaSecret, Math.floor(mfaT / 30000)) } });
  }
  assert.ok(r.setCookie, `sign-in: ${r.status} ${JSON.stringify(r.data)}`);
  return r.setCookie.split(';')[0];
}

test('a job that fails permanently is dead-lettered at once, and is not retried', async () => {
  process.env.NIRAPAD_STEP_UP = 'off';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-jobs-'));
  const s = await start({ dataFile: path.join(dir, 'p.db'), adminEmail: 'admin@jobs.local', adminPassword: PW });
  try {
    const cookie = await signIn(s.req, 'admin@jobs.local', PW);
    const bad = await s.req('POST', '/api/replay', { cookie, body: { event: 'no-such-event' } });
    assert.ok(bad.status >= 400 && bad.status < 500, `a bad request is refused: ${bad.status}`);
    const q = s.app.store.data.workQueue.filter((j) => j.kind === 'replay.run');
    assert.equal(q.length, 1);
    assert.equal(q[0].status, 'dead', 'a permanent failure dead-letters the job');
    assert.equal(q[0].attempts, 1, 'and it is not retried');
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the worker endpoint refuses a wrong token and runs a job for the right one', async () => {
  process.env.NIRAPAD_STEP_UP = 'off';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-jobs-w-'));
  const s = await start({ dataFile: path.join(dir, 'p.db'), adminEmail: 'admin@jobs.local', adminPassword: PW, jobMode: 'worker' });
  try {
    const cookie = await signIn(s.req, 'admin@jobs.local', PW);
    const posted = await s.req('POST', '/api/reports', { cookie, body: { format: 'csv' } });
    assert.equal(posted.status, 202, 'in worker mode the request is accepted, not run');
    assert.ok(posted.data.job.id);
    const run = { kind: 'report.build', id: posted.data.job.id, payload: { format: 'csv', requestedBy: 'admin@jobs.local', at: new Date().toISOString() } };
    assert.equal((await s.req('POST', '/api/internal/queue/run', { auth: 'Bearer wrong-token', body: run })).status, 401);
    const ok = await s.req('POST', '/api/internal/queue/run', { auth: `Bearer ${TOKEN}`, body: run });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.ok, true);
    assert.ok(ok.data.result.contentBase64, 'the report is produced by the handler');
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const URL_ = process.env.NIRAPAD_TEST_PG_URL;
test('production path: a report request returns 202, the worker drains the database queue, and the job holds the result', { skip: !URL_ && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  process.env.NIRAPAD_STEP_UP = 'off';
  const store = await openPgStore(URL_);
  const email = `jobs-pg-${Date.now()}@jobs.local`;
  addUserOffline(store, { email, name: 'Jobs test', role: 'viewer', password: PW, geoScope: '*' }, 'test');
  await store.flush();
  const s = await start({ store, jobMode: 'worker' });
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const cookie = await signIn(s.req, email, PW);
    const posted = await s.req('POST', '/api/reports', { cookie, body: { format: 'csv' } });
    assert.equal(posted.status, 202);
    const jobId = posted.data.job.id;
    const before = await s.req('GET', `/api/jobs/${jobId}`, { cookie });
    assert.equal(before.data.status, 'queued', 'nothing has run yet: the request only recorded the job');
    const n = await drainQueue({ client, holder: `test-worker-${Date.now()}`, webUrl: s.base, token: TOKEN, max: 20 });
    assert.ok(n >= 1, 'the worker completed the job');
    const after = await s.req('GET', `/api/jobs/${jobId}`, { cookie });
    assert.equal(after.data.status, 'done');
    assert.ok(after.data.result.contentBase64, 'the finished job holds the report');
    const owner = await s.req('GET', `/api/jobs/${jobId}`, { cookie });
    assert.equal(owner.status, 200, 'the owner reads the job');
  } finally {
    s.close();
    await client.close();
    await store.close?.().catch(() => {});
  }
});
