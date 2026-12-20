# Runbook: source outage (FR-ING-05, NFR-A-02)

**Trigger:** a source is past its refresh SLA (see `config/sources.json` and the Units page "Stale" badge).

1. Confirm the age on the control room: a unit shows Stale when its latest reading is older than `freshnessMinutes` (120 min in the demo protocol). Stale units are never shown as normal.
2. Check the upload history in the admin console. Is the last upload for that source recent?
3. If the source feed is the cause, contact the source owner. For CWC or state gauges this needs an agreement (architecture section 4), so there may be no feed to restore in Phase 0.
4. Notify the duty officer through the agreed channel. In Phase 0 this is shadow mode, so record the outage in the incident log.
5. When data resumes, upload it through **Data upload**. Re-evaluation runs automatically. Check the quarantine for rejected rows.
6. Record the gap in the audit log with a note. Do not backfill silently.
