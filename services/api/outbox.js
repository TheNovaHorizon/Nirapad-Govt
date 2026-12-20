// Transactional outbox for governed events (architecture section 9, reliability mechanisms).
//
// An event is recorded in data.outbox before delivery is attempted, so a publication is never left without its
// event. Delivery is at-least-once: handlers must be idempotent, and an event whose key is already delivered is
// never delivered again. A failed delivery backs off exponentially (capped). After MAX_ATTEMPTS the event is
// dead-lettered and kept for review. An administrator replays a dead event explicitly; the replay is recorded in
// the event's history, never done silently.
//
// Pure over the data object. Nothing runs on a timer: drainDue() must be called by a scheduler.
// An event with no registered handler is dead-lettered at once, because retrying cannot help it.

export const MAX_ATTEMPTS = 5;
export const BASE_DELAY_MS = 1000;
export const MAX_DELAY_MS = 60000;

export class OutboxError extends Error {}

/** Delay before the next attempt, after `attempt` failed attempts. Doubles each time, capped at MAX_DELAY_MS. */
export function backoffMs(attempt) {
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1));
}

const addMs = (iso, ms) => new Date(Date.parse(iso) + ms).toISOString();

/** Records an event once per key. A repeat key returns the existing event and creates nothing. */
export function enqueue(data, { type, key, payload = null, at = new Date().toISOString() }) {
  if (!type || !key) throw new OutboxError('an outbox event needs a type and a key');
  data.outbox ??= [];
  const existing = data.outbox.find((e) => e.key === key);
  if (existing) return { event: existing, created: false };
  const event = {
    id: `evt-${data.outbox.length + 1}`,
    type,
    key,
    payload,
    status: 'pending',
    attempts: 0,
    maxAttempts: MAX_ATTEMPTS,
    nextAttemptAt: at,
    createdAt: at,
    deliveredAt: null,
    deadAt: null,
    lastError: null,
    result: null,
    history: [],
  };
  data.outbox.push(event);
  return { event, created: true };
}

function attempt(event, handler, at) {
  event.attempts += 1;
  try {
    const result = handler(event);
    event.status = 'delivered';
    event.deliveredAt = at;
    event.result = result ?? null;
    event.lastError = null;
    event.nextAttemptAt = null;
    event.history.push({ at, attempt: event.attempts, outcome: 'delivered' });
    return { delivered: true, dead: false, result: event.result };
  } catch (err) {
    const error = String(err?.message ?? err).slice(0, 300);
    event.lastError = error;
    event.history.push({ at, attempt: event.attempts, outcome: 'failed', error });
    if (event.attempts >= event.maxAttempts) {
      event.status = 'dead';
      event.deadAt = at;
      event.nextAttemptAt = null;
    } else {
      event.status = 'pending';
      event.nextAttemptAt = addMs(at, backoffMs(event.attempts));
    }
    return { delivered: false, dead: event.status === 'dead', error };
  }
}

/**
 * Records the event and tries to deliver it now. Returns what happened. A delivered key is skipped, so a
 * second emit of the same publication does not run its consumers twice.
 */
export function emit(data, spec, handler) {
  const at = spec.at ?? new Date().toISOString();
  const { event } = enqueue(data, { ...spec, at });
  if (event.status === 'delivered') return { event, skipped: true, delivered: true, dead: false, result: event.result };
  if (event.status === 'dead') return { event, skipped: true, delivered: false, dead: true, result: null };
  return { event, skipped: false, ...attempt(event, handler, at) };
}

/**
 * Attempts every pending event whose retry time has come. `registry` maps an event type to a handler.
 * Returns counts so the caller can show what the run did.
 */
export function drainDue(data, registry, at = new Date().toISOString()) {
  const summary = { attempted: 0, delivered: 0, failed: 0, dead: 0 };
  const now = Date.parse(at);
  for (const event of data.outbox ?? []) {
    if (event.status !== 'pending' || Date.parse(event.nextAttemptAt) > now) continue;
    if (!Object.hasOwn(registry, event.type)) {
      event.attempts += 1;
      event.status = 'dead';
      event.deadAt = at;
      event.nextAttemptAt = null;
      event.lastError = `no handler registered for ${event.type}`;
      event.history.push({ at, attempt: event.attempts, outcome: 'dead', error: event.lastError });
      summary.dead += 1;
      continue;
    }
    summary.attempted += 1;
    const r = attempt(event, registry[event.type], at);
    if (r.delivered) summary.delivered += 1;
    else if (r.dead) summary.dead += 1;
    else summary.failed += 1;
  }
  return summary;
}

/** Moves a dead event back to pending so drainDue delivers it again. Only dead events can be replayed. */
export function replay(data, id, { by, at = new Date().toISOString() }) {
  const event = (data.outbox ?? []).find((e) => e.id === id);
  if (!event) throw new OutboxError('no such outbox event');
  if (event.status !== 'dead') throw new OutboxError(`only dead events can be replayed; this one is ${event.status}`);
  event.status = 'pending';
  event.attempts = 0;
  event.deadAt = null;
  event.nextAttemptAt = at;
  event.history.push({ at, attempt: 0, outcome: 'replayed', by: by ?? null });
  return event;
}

/** Counts by status, plus the age of the oldest waiting event, for the operations view. */
export function summarize(data, at = new Date().toISOString()) {
  const counts = { pending: 0, delivered: 0, dead: 0 };
  let oldestPending = null;
  for (const e of data.outbox ?? []) {
    counts[e.status] = (counts[e.status] ?? 0) + 1;
    if (e.status === 'pending' && (!oldestPending || e.createdAt < oldestPending)) oldestPending = e.createdAt;
  }
  return {
    total: (data.outbox ?? []).length,
    counts,
    oldestPendingAgeSeconds: oldestPending ? Math.max(0, Math.round((Date.parse(at) - Date.parse(oldestPending)) / 1000)) : null,
  };
}

/** Dead-lettered events, newest first. Events keep their full history. */
export function deadLetters(data) {
  return (data.outbox ?? []).filter((e) => e.status === 'dead').slice().reverse();
}
