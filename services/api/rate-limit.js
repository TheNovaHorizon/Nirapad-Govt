// Fixed-window rate limiter keyed by client address. Pure, dependency-free.
// Spec v3.0 §11 requires rate limiting on the public surface; this is the per-client budget for /api and /v1.
export function createRateLimiter({ limit, windowMs = 60_000, now = Date.now }) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error('rate limit must be a positive integer');
  const buckets = new Map();
  const MAX_KEYS = 10_000;

  function prune(t) {
    for (const [key, b] of buckets) if (t >= b.reset) buckets.delete(key);
    // Under a flood of distinct keys, drop the oldest windows rather than grow without bound.
    while (buckets.size > MAX_KEYS) buckets.delete(buckets.keys().next().value);
  }

  return {
    limit,
    hit(key) {
      const t = now();
      if (buckets.size >= MAX_KEYS) prune(t);
      let b = buckets.get(key);
      if (!b || t >= b.reset) {
        b = { count: 0, reset: t + windowMs };
        buckets.set(key, b);
      }
      b.count += 1;
      return {
        allowed: b.count <= limit,
        remaining: Math.max(0, limit - b.count),
        retryAfterSec: Math.max(1, Math.ceil((b.reset - t) / 1000)),
      };
    },
    size: () => buckets.size,
  };
}
