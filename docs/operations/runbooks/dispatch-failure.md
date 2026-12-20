# Runbook: dispatch failure

Phase 0 is shadow mode, so there is no dispatch. This runbook applies from Phase 1.

1. An alert that is approved but not delivered on a channel falls back to the next channel in its priority list.
2. Notify the control room if the escalation timer for that alert expires without acknowledgement.
3. Use the manual fallback runbook if no channel delivers.
