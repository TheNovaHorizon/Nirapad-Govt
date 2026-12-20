# Runbook: manual alert fallback (architecture sections 10 and 11.2)

**Trigger:** the platform is unavailable, or an alert cannot be confirmed through the platform.

This procedure is required before any operational use. It is not yet rehearsed. Phase 0 has no operational alerting, so this is a template for the Phase 1 drill.

1. The duty officer confirms the level from the last known reading and the most recent gauge observations.
2. Issue the approved template for that level by phone and radio. Use the wording in `config/alert-protocol/levels.json`; do not compose free text.
3. Log each issue on paper with the time, the level, the unit, and the name of the person who sent it.
4. Ask each recipient to confirm receipt. Escalate by the timers in the protocol.
5. When the platform returns, enter the manual log into the audit trail with a note linking to the paper record.
