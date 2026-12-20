# Runbook: wake budget exceeded (architecture section 11.3)

Run `node tests/wake-budget/simulate.js` for an estimate, then measure against the current Neon quota.

If the measured total exceeds the quota, apply the fallback in this order:
1. Lengthen the batch window to 30 minutes.
2. Reduce the number of monitored reaches.
3. Move the database to a provider with a larger allowance.

Record the measurement and the decision in `docs/operations/wake-budget.md`.
