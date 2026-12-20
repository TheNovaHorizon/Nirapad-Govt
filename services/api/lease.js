// Job leases (defect G5, audit finding 8). A lease is a row in nirapad_leases: one named lease, one holder, an expiry and
// a FENCE token. Every takeover gets a new fence from a database sequence; renewal by the same holder keeps it. A
// side effect is allowed only while the holder still owns the lease with the fence it was given, so a worker that
// paused past its expiry cannot act on a lease that now belongs to someone else.
const NAME_RE = /^[a-z][a-z0-9-]{0,62}$/;

export class LeaseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LeaseError';
  }
}

function check(name, holder, ttlSec) {
  if (!NAME_RE.test(name)) throw new LeaseError('lease name must be lowercase letters, digits and hyphens');
  if (typeof holder !== 'string' || !holder.trim() || holder.length > 200) throw new LeaseError('lease holder must be a non-empty name');
  if (!Number.isInteger(ttlSec) || ttlSec < 5 || ttlSec > 3600) throw new LeaseError('lease time-to-live must be between 5 and 3600 seconds');
}

/** Takes the lease, or renews it when this holder already has it. Returns { held, fence }. `fence` is valid only when held. */
export async function acquireFencedLease(client, { name, holder, ttlSec }) {
  check(name, holder, ttlSec);
  const rows = await client.query(
    `INSERT INTO nirapad_leases (name, holder, expires_at, fence)
       VALUES ($1, $2, now() + ($3::int * interval '1 second'), nextval('nirapad_fence_seq'))
     ON CONFLICT (name) DO UPDATE
       SET holder = EXCLUDED.holder,
           expires_at = EXCLUDED.expires_at,
           fence = CASE WHEN nirapad_leases.holder = EXCLUDED.holder AND nirapad_leases.expires_at >= now()
                        THEN nirapad_leases.fence
                        ELSE nextval('nirapad_fence_seq') END
       WHERE nirapad_leases.expires_at < now() OR nirapad_leases.holder = EXCLUDED.holder
     RETURNING holder, fence`,
    [name, holder, ttlSec],
  );
  const row = rows[0];
  if (!row || row.holder !== holder) return { held: false, fence: null };
  return { held: true, fence: Number(row.fence) };
}

/** Boolean form kept for callers that do not need the fence. */
export async function acquireLease(client, args) {
  return (await acquireFencedLease(client, args)).held;
}

/** True only when this holder still owns the lease with exactly this fence and it has not expired. */
export async function assertLeaseFence(client, { name, holder, fence }) {
  if (!Number.isInteger(fence)) return false;
  const rows = await client.query(
    'SELECT 1 FROM nirapad_leases WHERE name = $1 AND holder = $2 AND fence = $3 AND expires_at > now()',
    [name, holder, fence],
  );
  return rows.length === 1;
}

/** Gives the lease up at once, so another worker can take it without waiting for the expiry. */
export async function releaseLease(client, { name, holder }) {
  await client.query('DELETE FROM nirapad_leases WHERE name = $1 AND holder = $2', [name, holder]);
}

/** Who holds the lease now and when it lapses. Null when no one does. */
export async function leaseHolder(client, name) {
  const rows = await client.query('SELECT holder, expires_at FROM nirapad_leases WHERE name = $1 AND expires_at > now()', [name]);
  return rows[0] ? { holder: rows[0].holder, expiresAt: rows[0].expires_at } : null;
}

/**
 * Renews a lease on a fixed interval while work runs. If a renewal fails or reports that the lease is no longer this
 * holder's, `onLost` fires once and renewing stops. Returns a stop function.
 */
export function heartbeat({ renew, ttlSec, onLost, intervalMs = null }) {
  let stopped = false;
  let lastOk = Date.now();
  const every = intervalMs ?? Math.max(1000, Math.floor((ttlSec * 1000) / 3));
  const timer = setInterval(async () => {
    if (stopped) return;
    try {
      const ok = await renew();
      if (ok) lastOk = Date.now();
      else if (!stopped) { stopped = true; clearInterval(timer); onLost(new LeaseError('the lease was taken by another holder')); }
    } catch (err) {
      // A renewal we cannot confirm is treated as a loss once the lease would have lapsed without it.
      if (!stopped && Date.now() - lastOk >= ttlSec * 1000) { stopped = true; clearInterval(timer); onLost(err); }
    }
  }, every);
  timer.unref?.();
  return () => { stopped = true; clearInterval(timer); };
}
