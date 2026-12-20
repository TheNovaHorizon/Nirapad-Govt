// Background job queue (D7). Work that used to run inside a request (dataset processing, replay, report generation) is
// recorded here and run by the job worker. Claiming is one atomic statement (FOR UPDATE SKIP LOCKED), so two workers
// never hold the same job. A claim is a lease: a worker that dies mid-job loses the lease, and another worker takes the
// job over. A failed job is retried with exponential backoff, and dead-lettered after max_attempts. Handlers must be
// idempotent, because a job whose lease lapsed may have partly run.
import { randomUUID } from 'node:crypto';

export const QUEUE_KINDS = ['dataset.process', 'replay.run', 'report.build', 'field.export', 'ingest.source'];
export const BACKOFF_BASE_SEC = 5;
export const BACKOFF_MAX_SEC = 900;

export class QueueError extends Error {}

/** Records a job. The same dedupeKey is recorded once: a repeat returns the existing job id. */
export async function enqueue(client, { kind, payload = {}, dedupeKey = null, maxAttempts = 5 }) {
  if (!QUEUE_KINDS.includes(kind)) throw new QueueError(`unknown job kind "${kind}"`);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new QueueError('maxAttempts must be between 1 and 20');
  const key = dedupeKey ?? randomUUID();
  const rows = await client.query(
    `INSERT INTO nirapad_queue (kind, payload, max_attempts, dedupe_key)
     VALUES ($1, $2::jsonb, $3, $4)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    [kind, JSON.stringify(payload), maxAttempts, key],
  );
  if (rows.length) return { id: Number(rows[0].id), created: true };
  const [existing] = await client.query('SELECT id FROM nirapad_queue WHERE dedupe_key = $1', [key]);
  return { id: Number(existing.id), created: false };
}

/** Jobs that have used up their attempts with no success are dead-lettered, so they are never claimed again. */
async function deadLetterExhausted(client) {
  await client.query(
    `UPDATE nirapad_queue SET status = 'dead', claimed_by = NULL, lease_until = NULL, finished_at = now()
     WHERE attempts >= max_attempts AND (status = 'queued' OR (status = 'claimed' AND lease_until < now()))`,
  );
}

/**
 * Takes the oldest ready job: queued and due, or claimed under a lease that has lapsed. Returns the job, or null.
 * The claim is atomic; two claimers never receive the same job.
 */
export async function claim(client, { holder, leaseSec = 300, kinds = QUEUE_KINDS }) {
  if (!holder || typeof holder !== 'string') throw new QueueError('a claim needs a holder name');
  if (!Number.isInteger(leaseSec) || leaseSec < 10 || leaseSec > 3600) throw new QueueError('lease must be between 10 and 3600 seconds');
  await deadLetterExhausted(client);
  const rows = await client.query(
    `UPDATE nirapad_queue
        SET status = 'claimed', claimed_by = $1,
            lease_until = now() + ($2::int * interval '1 second'),
            fence = nextval('nirapad_fence_seq'),
            attempts = attempts + 1
      WHERE id = (
        SELECT id FROM nirapad_queue
         WHERE kind = ANY($3::text[])
           AND ((status = 'queued' AND run_after <= now())
             OR (status = 'claimed' AND lease_until < now()))
         ORDER BY run_after, id
         LIMIT 1
         FOR UPDATE SKIP LOCKED)
     RETURNING id, kind, payload, attempts, max_attempts, fence`,
    [holder, leaseSec, kinds],
  );
  if (!rows.length) return null;
  const j = rows[0];
  return { id: Number(j.id), kind: j.kind, payload: j.payload, attempts: j.attempts, maxAttempts: j.max_attempts, fence: Number(j.fence) };
}

/** Marks a claimed job done. Only the holder of its current lease may complete it. */
export async function complete(client, { id, holder, fence, result = null }) {
  const rows = await client.query(
    `UPDATE nirapad_queue SET status = 'done', result = $4::jsonb, claimed_by = NULL, lease_until = NULL, finished_at = now()
      WHERE id = $1 AND claimed_by = $2 AND fence = $3 AND status = 'claimed' AND lease_until >= now()
     RETURNING id`,
    [id, holder, fence, JSON.stringify(result)],
  );
  return rows.length === 1;
}

/**
 * Records a failure. The job is retried after an exponential backoff, or dead-lettered when its attempts are used up.
 * Only the holder of its current lease may report it.
 */
export async function fail(client, { id, holder, fence, error, permanent = false }) {
  const [row] = await client.query(
    `UPDATE nirapad_queue
        SET status = CASE WHEN $6 OR attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
            run_after = now() + (LEAST($4::int, $5::int * power(2, GREATEST(attempts - 1, 0)))::int * interval '1 second'),
            last_error = $3, claimed_by = NULL, lease_until = NULL,
            finished_at = CASE WHEN $6 OR attempts >= max_attempts THEN now() ELSE NULL END
      WHERE id = $1 AND claimed_by = $2 AND fence = $7 AND status = 'claimed'
     RETURNING status`,
    [id, holder, String(error).slice(0, 500), BACKOFF_MAX_SEC, BACKOFF_BASE_SEC, !!permanent, fence],
  );
  return row ? row.status : null;
}

/** Gives a claimed job back unrun, for example when the web server cannot be reached. The attempt is not counted. */
export async function release(client, { id, holder, fence }) {
  const rows = await client.query(
    `UPDATE nirapad_queue SET status = 'queued', claimed_by = NULL, lease_until = NULL, attempts = GREATEST(attempts - 1, 0)
      WHERE id = $1 AND claimed_by = $2 AND fence = $3 AND status = 'claimed'
     RETURNING id`,
    [id, holder, fence],
  );
  return rows.length === 1;
}

/** Extends the claim while its work runs. False means the claim is no longer this holder's (it was taken or expired). */
export async function renewClaim(client, { id, holder, fence, leaseSec = 300 }) {
  const rows = await client.query(
    `UPDATE nirapad_queue SET lease_until = now() + ($4::int * interval '1 second')
      WHERE id = $1 AND claimed_by = $2 AND fence = $3 AND status = 'claimed' AND lease_until >= now()
     RETURNING id`,
    [id, holder, fence, leaseSec],
  );
  return rows.length === 1;
}

/** Server-side check before a job runs: this exact claim is held by this holder right now. */
export async function holdsClaim(client, { id, holder, fence }) {
  const rows = await client.query(
    `SELECT 1 FROM nirapad_queue WHERE id = $1 AND claimed_by = $2 AND fence = $3 AND status = 'claimed' AND lease_until >= now()`,
    [id, holder, fence],
  );
  return rows.length === 1;
}

/** Removes finished jobs (done or dead-lettered) older than the keep window (30 days). Returns how many were removed. */
export async function purgeFinished(client, days = 30) {
  if (!Number.isInteger(days) || days < 1) throw new QueueError('keep window must be at least 1 day');
  const rows = await client.query(
    `DELETE FROM nirapad_queue WHERE status IN ('done', 'dead') AND finished_at < now() - ($1::int * interval '1 day') RETURNING id`,
    [days],
  );
  return rows.length;
}

/** Queue depth and the age of the oldest job still waiting, for health checks and alerts. */
export async function depth(client) {
  const [row] = await client.query(
    `SELECT count(*) FILTER (WHERE status IN ('queued', 'claimed')) AS waiting,
            count(*) FILTER (WHERE status = 'dead') AS dead,
            COALESCE(EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE status = 'queued'))), 0) AS oldest_queued_sec
       FROM nirapad_queue`,
  );
  return { waiting: Number(row.waiting), dead: Number(row.dead), oldestQueuedSec: Math.round(Number(row.oldest_queued_sec)) };
}

export async function status(client, id) {
  const [row] = await client.query('SELECT id, kind, status, attempts, max_attempts, result, last_error, finished_at, payload FROM nirapad_queue WHERE id = $1', [id]);
  return row ?? null;
}

/** The most recent jobs, for the operations view. Payloads and results are not included: they can hold personal data. */
export async function recent(client, limit = 200) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new QueueError('limit must be between 1 and 1000');
  const rows = await client.query(
    `SELECT id, kind, status, attempts, max_attempts, last_error, run_after, finished_at, created_at
       FROM nirapad_queue ORDER BY id DESC LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({ id: Number(r.id), kind: r.kind, status: r.status, attempts: r.attempts, maxAttempts: r.max_attempts, lastError: r.last_error, runAfter: r.run_after, finishedAt: r.finished_at, createdAt: r.created_at }));
}
