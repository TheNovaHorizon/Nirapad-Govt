// Job worker process (defect G5). Run as its own service: `node services/api/worker.js`.
// It holds the 'jobs' lease in the database and, while it holds it, asks the web server to run the scheduled jobs
// (POST /api/internal/jobs/tick) with the shared worker token. The web server stays the only writer of the state, so
// two workers cannot write over each other; a second worker only stands by until the first one's lease lapses.
// Required environment: NIRAPAD_DATABASE_URL (runtime role), NIRAPAD_WEB_URL (https), NIRAPAD_WORKER_TOKEN, and the
// web server must run with NIRAPAD_EXTERNAL_JOBS=1 so only this worker triggers the jobs.
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PgClient } from './store-pg.js';
import { acquireFencedLease, assertLeaseFence, releaseLease, heartbeat } from './lease.js';
import * as queue from './queue.js';
import * as ingestion from './ingestion.js';

// Each scheduled job has its own lease, so one job runs on one holder at a time (D7).
export const JOBS = ['evaluation', 'outbox', 'integrity'];
export const leaseNameFor = (job) => `job-${job}`;

// A job may run this long at most. The lease is renewed while it runs, but a job that never ends is still stopped.
export const JOB_TIMEOUT_SEC = Number(process.env.NIRAPAD_JOB_TIMEOUT_SEC ?? 900);

/**
 * One job, one cycle: take or renew the job's lease with a fence token, trigger that job once on the web server, and
 * renew the lease in the background while it runs. If the lease is lost, the request is aborted and the cycle does not
 * count as a success. Returns 'ran', 'standby' or 'lost'.
 */
export async function runOnce({ client, holder, ttlSec, webUrl, token, job = 'evaluation', fetchImpl = fetch, jobTimeoutSec = JOB_TIMEOUT_SEC }) {
  if (!JOBS.includes(job)) throw new Error(`unknown job "${job}"`);
  const name = leaseNameFor(job);
  const first = await acquireFencedLease(client, { name, holder, ttlSec });
  if (!first.held) return 'standby';
  const lost = new AbortController();
  const stopHeartbeat = heartbeat({
    ttlSec,
    renew: async () => (await acquireFencedLease(client, { name, holder, ttlSec })).fence === first.fence,
    onLost: () => lost.abort(new Error('lease lost during the job')),
  });
  try {
    const signal = AbortSignal.any([lost.signal, AbortSignal.timeout(jobTimeoutSec * 1000)]);
    const r = await fetchImpl(`${webUrl.replace(/\/$/, '')}/api/internal/jobs/tick?job=${encodeURIComponent(job)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-requested-with': 'nirapad',
        'x-lease-name': name,
        'x-lease-holder': holder,
        'x-lease-fence': String(first.fence),
      },
      signal,
    });
    if (!r.ok) throw new Error(`the server refused the job tick: HTTP ${r.status}`);
    // Only a job that finished while the lease was still held counts.
    if (lost.signal.aborted || !(await assertLeaseFence(client, { name, holder, fence: first.fence }))) return 'lost';
    return 'ran';
  } catch (err) {
    if (lost.signal.aborted) return 'lost';
    throw err;
  } finally {
    stopHeartbeat();
  }
}

/**
 * Queues one run of each approved, enabled source that is due. The dedupe key is the source and the interval number, so
 * several workers, or a restart, never queue the same run twice. Nothing is queued unless a source is approved.
 */
export async function scheduleIngestion({ client, file, nowMs = Date.now(), log = console.log }) {
  const { sources, errors } = ingestion.loadSources(file);
  for (const e of errors) log(`[worker] ingestion source "${e.id}" skipped: ${e.problems.join('; ')}`);
  let queued = 0;
  for (const { source, slot } of ingestion.dueSlots(sources, nowMs)) {
    const r = await queue.enqueue(client, {
      kind: 'ingest.source',
      payload: {
        sourceId: source.id, url: source.url, datasetId: source.datasetId, format: source.format, maxBytes: source.maxBytes,
        licence: source.licence, title: source.title, intervalMinutes: source.intervalMinutes,
        approvals: source.approvals, configHash: ingestion.sourceConfigHash(source),
      },
      dedupeKey: `ingest:${source.id}:${slot}`,
      maxAttempts: 3,
    });
    if (r.created) queued += 1;
  }
  return queued;
}

/**
 * Drains the job queue (D7): claims a job with a fence token, has the web server run its handler (the web process is the
 * single writer of the state), then records the outcome under that same fence. The claim is renewed in the background
 * while the handler runs. If the claim is lost, the handler request is aborted and nothing is recorded, so a stale
 * worker can never complete or fail a job that another worker now owns. Handlers must still be idempotent.
 */
export async function drainQueue({ client, holder, webUrl, token, fetchImpl = fetch, max = 10, leaseSec = 300, jobTimeoutSec = JOB_TIMEOUT_SEC }) {
  let done = 0;
  for (let i = 0; i < max; i++) {
    const job = await queue.claim(client, { holder, leaseSec });
    if (!job) break;
    const lost = new AbortController();
    const stopHeartbeat = heartbeat({
      ttlSec: leaseSec,
      renew: () => queue.renewClaim(client, { id: job.id, holder, fence: job.fence, leaseSec }),
      onLost: () => lost.abort(new Error('claim lost during the job')),
    });
    let r;
    try {
      const signal = AbortSignal.any([lost.signal, AbortSignal.timeout(jobTimeoutSec * 1000)]);
      r = await fetchImpl(`${webUrl.replace(/\/$/, '')}/api/internal/queue/run`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-requested-with': 'nirapad',
          'content-type': 'application/json',
          'x-queue-holder': holder,
          'x-queue-fence': String(job.fence),
        },
        body: JSON.stringify({ id: job.id, kind: job.kind, payload: job.payload, attempts: job.attempts }),
        signal,
      });
    } catch (err) {
      stopHeartbeat();
      if (lost.signal.aborted) break; // the claim belongs to someone else now; record nothing
      // The server could not be reached: the job did not run, so its claim is given back without counting an attempt.
      await queue.release(client, { id: job.id, holder, fence: job.fence });
      break;
    }
    stopHeartbeat();
    if (lost.signal.aborted) break;
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.ok) {
      await queue.complete(client, { id: job.id, holder, fence: job.fence, result: data.result ?? null });
      done += 1;
    } else {
      await queue.fail(client, { id: job.id, holder, fence: job.fence, error: data.error || `HTTP ${r.status}`, permanent: !!data.permanent });
    }
  }
  return done;
}

async function main() {
  const { NIRAPAD_DATABASE_URL: dbUrl, NIRAPAD_WEB_URL: webUrl, NIRAPAD_WORKER_TOKEN: token } = process.env;
  if (!dbUrl) throw new Error('NIRAPAD_DATABASE_URL is required: the worker takes its lease in the database');
  if (!webUrl || !/^https:\/\//.test(webUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(webUrl)) {
    throw new Error('NIRAPAD_WEB_URL must be an https address of the web server');
  }
  if (!token || token.length < 32) throw new Error('NIRAPAD_WORKER_TOKEN must be set and at least 32 characters');
  const intervalSec = Math.max(5, Number(process.env.NIRAPAD_WORKER_INTERVAL_SEC ?? 60));
  const ttlSec = Math.min(3600, Math.max(15, intervalSec * 3));
  const holder = `${os.hostname()}:${process.pid}`;
  const client = PgClient.connect(dbUrl, { max: 1 });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      for (const job of JOBS) await releaseLease(client, { name: leaseNameFor(job), holder });
    } finally {
      await client.close();
      process.exit(0);
    }
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  console.log(`[worker] ${holder} started; jobs ${JOBS.join(', ')}; every ${intervalSec}s; time-to-live ${ttlSec}s`);
  while (!stopping) {
    for (const job of JOBS) {
      try {
        const outcome = await runOnce({ client, holder, ttlSec, webUrl, token, job });
        if (outcome === 'ran') console.log(`[worker] ${new Date().toISOString()} ${job} ran`);
      } catch (err) {
        console.error(`[worker] ${job} cycle failed: ${err.message}`);
      }
    }
    try {
      const purged = await queue.purgeFinished(client, 30);
      if (purged) console.log(`[worker] removed ${purged} finished job(s) older than 30 days`);
    } catch (err) {
      console.error(`[worker] retention sweep failed: ${err.message}`);
    }
    try {
      await scheduleIngestion({ client, file: process.env.NIRAPAD_INGESTION_CONFIG || path.join(process.cwd(), 'config', 'ingestion-sources.json') });
    } catch (err) {
      console.error(`[worker] ingestion scheduling failed: ${err.message}`);
    }
    try {
      const n = await drainQueue({ client, holder, webUrl, token });
      if (n) console.log(`[worker] ${new Date().toISOString()} ${n} queued job(s) done`);
    } catch (err) {
      console.error(`[worker] queue drain failed: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[worker] ${err.message}`);
    process.exit(1);
  });
}
