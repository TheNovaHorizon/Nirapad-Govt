// Rate limits shared by every application instance (audit finding P2: limiters were process-local). The counters live in
// the database, so a client cannot spread attempts across instances. Each bucket allows `max` events per `windowSec`.
export const SHARED_LIMIT_SQL = {
  read: 'SELECT n, since FROM nirapad_rate_limits WHERE k = $1',
  bump: `INSERT INTO nirapad_rate_limits (k, n, since) VALUES ($1, 1, now())
         ON CONFLICT (k) DO UPDATE SET
           n = CASE WHEN nirapad_rate_limits.since < now() - ($2::int * interval '1 second') THEN 1 ELSE nirapad_rate_limits.n + 1 END,
           since = CASE WHEN nirapad_rate_limits.since < now() - ($2::int * interval '1 second') THEN now() ELSE nirapad_rate_limits.since END
         RETURNING n`,
  reset: 'DELETE FROM nirapad_rate_limits WHERE k = $1',
  purge: "DELETE FROM nirapad_rate_limits WHERE since < now() - interval '1 day'",
};

/** True when the bucket is still under its limit. Does not count the attempt. */
export async function sharedAllowed(client, key, { max = 10, windowSec = 900 } = {}) {
  const rows = await client.query(SHARED_LIMIT_SQL.read, [key]);
  const r = rows[0];
  if (!r) return true;
  const windowStart = Date.now() - windowSec * 1000;
  if (Date.parse(r.since) < windowStart) return true;
  return Number(r.n) < max;
}

/** Counts one event in the bucket and returns the count in the current window. */
export async function sharedBump(client, key, { windowSec = 900 } = {}) {
  const rows = await client.query(SHARED_LIMIT_SQL.bump, [key, windowSec]);
  return Number(rows[0]?.n ?? 0);
}

export async function sharedReset(client, key) {
  await client.query(SHARED_LIMIT_SQL.reset, [key]);
}

export async function sharedPurge(client) {
  await client.query(SHARED_LIMIT_SQL.purge);
}

/** Login attempt memory is bounded: stale entries are dropped and the map is capped (audit P2). */
export function pruneAttempts(map, { now = Date.now(), windowMs = 15 * 60e3, cap = 50000 } = {}) {
  for (const [k, v] of map) if (now - v.since > windowMs) map.delete(k);
  while (map.size > cap) map.delete(map.keys().next().value);
  return map.size;
}
