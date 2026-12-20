// Job service (D7). One interface, two backends:
//   - PostgreSQL stores: the durable queue in nirapad_queue (queue.js). Workers claim jobs across processes.
//   - SQLite and test stores: the same rules over store.data.workQueue, run by this process.
// A job is submitted (202 Accepted to the caller), then claimed, run, and completed or failed. Handlers are idempotent,
// so a job whose lease lapsed mid-run can be run again without a duplicate effect.
import crypto from 'node:crypto';
import * as queue from './queue.js';

export const KINDS = queue.QUEUE_KINDS;
export class JobError extends Error {}

const isPg = (store) => !!store.client;
const nowIso = () => new Date().toISOString();

function memQueue(store) {
  store.data.workQueue ??= [];
  return store.data.workQueue;
}

/** Records a job. The same dedupeKey gives the same job, so a retried request does not repeat the work. */
export async function submit(store, { kind, payload = {}, dedupeKey = null, maxAttempts = 5 }) {
  if (!KINDS.includes(kind)) throw new JobError(`unknown job kind "${kind}"`);
  if (isPg(store)) {
    const r = await queue.enqueue(store.client, { kind, payload, dedupeKey, maxAttempts });
    return { id: String(r.id), created: r.created };
  }
  const q = memQueue(store);
  const key = dedupeKey ?? crypto.randomUUID();
  const prior = q.find((j) => j.dedupeKey === key);
  if (prior) return { id: prior.id, created: false };
  const job = { id: `job-${crypto.randomUUID()}`, dedupeKey: key, kind, payload, status: 'queued', attempts: 0, maxAttempts, runAfter: nowIso(), claimedBy: null, leaseUntil: null, result: null, lastError: null, createdAt: nowIso(), finishedAt: null };
  q.push(job);
  return { id: job.id, created: true };
}

/** Takes the next ready job for this holder, or null. */
export async function claimNext(store, { holder, leaseSec = 300 }) {
  if (isPg(store)) {
    const j = await queue.claim(store.client, { holder, leaseSec });
    return j ? { id: String(j.id), kind: j.kind, payload: j.payload, attempts: j.attempts, maxAttempts: j.maxAttempts } : null;
  }
  const t = Date.now();
  const j = memQueue(store)
    .filter((x) => (x.status === 'queued' && Date.parse(x.runAfter) <= t) || (x.status === 'claimed' && Date.parse(x.leaseUntil) < t))
    .sort((a, b) => (a.runAfter < b.runAfter ? -1 : a.runAfter > b.runAfter ? 1 : 0))[0];
  if (!j) return null;
  if (j.attempts >= j.maxAttempts) { j.status = 'dead'; j.finishedAt = nowIso(); return claimNext(store, { holder, leaseSec }); }
  j.status = 'claimed';
  j.claimedBy = holder;
  j.leaseUntil = new Date(t + leaseSec * 1000).toISOString();
  j.attempts += 1;
  return { id: j.id, kind: j.kind, payload: j.payload, attempts: j.attempts, maxAttempts: j.maxAttempts };
}

export async function complete(store, { id, holder, result = null }) {
  if (isPg(store)) return queue.complete(store.client, { id: Number(id), holder, result });
  const j = memQueue(store).find((x) => x.id === id);
  if (!j || j.status !== 'claimed' || j.claimedBy !== holder || Date.parse(j.leaseUntil) < Date.now()) return false;
  Object.assign(j, { status: 'done', result, claimedBy: null, leaseUntil: null, finishedAt: nowIso() });
  return true;
}

export async function fail(store, { id, holder, error, permanent = false }) {
  if (isPg(store)) return queue.fail(store.client, { id: Number(id), holder, error, permanent });
  const j = memQueue(store).find((x) => x.id === id);
  if (!j || j.status !== 'claimed' || j.claimedBy !== holder) return null;
  j.lastError = String(error).slice(0, 500);
  j.claimedBy = null;
  j.leaseUntil = null;
  if (permanent || j.attempts >= j.maxAttempts) { j.status = 'dead'; j.finishedAt = nowIso(); return 'dead'; }
  const delay = Math.min(queue.BACKOFF_MAX_SEC, queue.BACKOFF_BASE_SEC * 2 ** Math.max(0, j.attempts - 1));
  j.status = 'queued';
  j.runAfter = new Date(Date.now() + delay * 1000).toISOString();
  return 'queued';
}

/** The job as its owner sees it. Null when there is no such job. */
export async function status(store, id) {
  if (isPg(store)) {
    const row = await queue.status(store.client, Number(id));
    return row ? { id: String(row.id), kind: row.kind, status: row.status, attempts: row.attempts, maxAttempts: row.max_attempts, result: row.result, lastError: row.last_error, finishedAt: row.finished_at, payload: row.payload } : null;
  }
  const j = memQueue(store).find((x) => x.id === id);
  if (!j) return null;
  return { id: j.id, kind: j.kind, status: j.status, attempts: j.attempts, maxAttempts: j.maxAttempts, result: j.result, lastError: j.lastError, finishedAt: j.finishedAt, payload: j.payload };
}

/**
 * Claims and runs one job with the given runners, reporting the outcome. Returns the job id and outcome, or null when
 * nothing is ready. A runner that throws is a failed attempt: it is retried, then dead-lettered.
 */
export async function runOne(store, runners, { holder, leaseSec = 300 }) {
  const job = await claimNext(store, { holder, leaseSec });
  if (!job) return null;
  const runner = runners[job.kind];
  try {
    if (!runner) throw new JobError(`no runner for ${job.kind}`);
    const result = await runner({ id: job.id, payload: job.payload, attempts: job.attempts });
    await complete(store, { id: job.id, holder, result: result ?? null });
    return { id: job.id, kind: job.kind, outcome: 'done' };
  } catch (err) {
    const permanent = !!err.permanent;
    const next = await fail(store, { id: job.id, holder, error: err.message || String(err), permanent });
    return { id: job.id, kind: job.kind, outcome: next ?? 'lost', error: err.message, status: err.status ?? null, permanent };
  }
}
