// Data retention policy (Architecture v3.0 §6 / §14).
// Classifies records by retention class and reports what would be expired.
// Phase 0 never auto-deletes governed dataset versions or audit events.
// Operational scratch (sessions, dead outbox after review, login attempts) may expire.

export const RETENTION_CLASSES = Object.freeze({
  audit: { days: null, note: 'Audit events are retained indefinitely in Phase 0; never auto-delete.' },
  dataset_version: { days: null, note: 'Published and superseded dataset versions are retained for reproducibility.' },
  session: { days: 1, note: 'Expired sessions may be purged after 24 hours past expiry.' },
  outbox_dead: { days: 90, note: 'Dead-lettered outbox events may be archived after 90 days if reviewed.' },
  quarantine_resolved: { days: 180, note: 'Resolved quarantine rows may be archived after 180 days.' },
  job: { days: 365, note: 'Processing job records older than one year may be archived.' },
  upload_scratch: { days: 30, note: 'Failed or withdrawn upload scratch files may be removed after 30 days.' },
  // Retention classes of the data decision (D4). Values are engineering defaults, not legal retention requirements.
  synthetic_data: { days: null, note: 'Indefinite, subject to storage policy.' },
  public_dataset: { days: null, note: 'According to the source licence. Version history is always kept.' },
  historical_dataset: { days: null, note: 'According to the licence and provenance requirements.' },
  field_observation: { days: 1095, note: 'Three years as the initial policy. Reviewed for expiry; never deleted automatically in Phase 0.' },
  citizen_recommendation: { days: 365, note: 'Twelve months after resolution, with personal identifiers minimised. Reviewed for expiry.' },
  security_audit: { days: null, minimumDays: 2555, note: 'Seven years as the initial minimum. Audit events are never auto-deleted (the chain must stay whole).' },
  backup_encrypted: { days: 30, note: 'Encrypted backups: 30-day rolling retention with periodic recovery verification. Rotation needs R2 object deletion, which is not automated yet.' },
});

/**
 * List records that are eligible for purge under the policy.
 * Does not delete anything. Callers must require an approved change request to act.
 */
export function eligibleForPurge(data, at = new Date().toISOString()) {
  const now = Date.parse(at);
  const day = 86400000;
  const out = { sessions: [], outboxDead: [], jobs: [], counts: {} };

  const sessionDays = RETENTION_CLASSES.session.days;
  if (sessionDays != null) {
    for (const s of data.sessions ?? []) {
      const exp = Date.parse(s.expires ?? s.expiresAt ?? 0);
      if (Number.isFinite(exp) && now - exp > sessionDays * day) out.sessions.push(s.id ?? s.hash);
    }
  }

  const deadDays = RETENTION_CLASSES.outbox_dead.days;
  if (deadDays != null) {
    for (const e of data.outbox ?? []) {
      if (e.status !== 'dead') continue;
      const when = Date.parse(e.deadAt ?? e.createdAt ?? 0);
      if (Number.isFinite(when) && now - when > deadDays * day) out.outboxDead.push(e.id);
    }
  }

  const jobDays = RETENTION_CLASSES.job.days;
  if (jobDays != null) {
    for (const j of data.jobs ?? []) {
      const when = Date.parse(j.finishedAt ?? j.startedAt ?? 0);
      if (Number.isFinite(when) && now - when > jobDays * day) out.jobs.push(j.id);
    }
  }

  out.counts = {
    sessions: out.sessions.length,
    outboxDead: out.outboxDead.length,
    jobs: out.jobs.length,
  };
  return out;
}

/** Human-readable policy summary for the operations view. */
export function policySummary() {
  return Object.entries(RETENTION_CLASSES).map(([id, c]) => ({
    id,
    retainDays: c.days,
    note: c.note,
    autoDelete: false, // Phase 0: never automatic
  }));
}

/** Operational classes a change request may purge. Audit events and dataset versions are never purgeable. */
export const PURGEABLE_CLASSES = Object.freeze(['sessions', 'outboxDead', 'jobs']);

/**
 * Removes the records of the chosen classes that are eligible at `at`. Eligibility is recomputed here, at apply time,
 * so a change request can never remove a record that was not eligible when the request was applied.
 * @returns {Record<string, number>} how many records each class removed
 */
export function applyPurge(data, classes, at = new Date().toISOString()) {
  const chosen = [...new Set(classes)];
  for (const c of chosen) {
    if (!PURGEABLE_CLASSES.includes(c)) throw new Error(`"${c}" cannot be purged`);
  }
  const eligible = eligibleForPurge(data, at);
  const target = {
    sessions: { field: 'sessions', ids: eligible.sessions },
    outboxDead: { field: 'outbox', ids: eligible.outboxDead },
    jobs: { field: 'jobs', ids: eligible.jobs },
  };
  const removed = {};
  for (const c of chosen) {
    const { field, ids } = target[c];
    const drop = new Set(ids);
    const before = data[field] ?? [];
    data[field] = before.filter((x) => !drop.has(x.id ?? x.hash));
    removed[c] = before.length - data[field].length;
  }
  return removed;
}
