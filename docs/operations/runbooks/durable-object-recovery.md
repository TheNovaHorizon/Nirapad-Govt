# Runbook: fast-path recovery (Phase 1 design)

The Phase 0 build evaluates on upload, on demand, and on a timer in the server (`NIRAPAD_EVAL_INTERVAL_SEC`). It has no Durable Objects.

When the Phase 1 fast path is in use: a restarted object rebuilds from its last flushed state and the most recent gauge readings, and records the gap in the audit log. Readings between flushes may be lost (known risk in `docs/security/known-risks.md`).
