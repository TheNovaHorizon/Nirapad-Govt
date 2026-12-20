# NIRAPAD decisions D1 to D10: status in this code

This records each architecture decision and what the code does about it today. "Implemented" means the rule is enforced in code and has a test. "Partial" and "Open" are stated plainly, with the reason.

| ID | Decision | Status | What the code does | Still open |
|---|---|---|---|---|
| D1 | Production topology: Render, Neon, Cloudflare | Adopted | `render.yaml` describes the Render web and worker services, Neon is the database (`NIRAPAD_DATABASE_URL`), and R2 is the blob store. | The Docker Compose stack in `infra/production` is a self-hosted alternative, not the production path. |
| D2 | Pilot geography, no hardcoded districts | Implemented | Geography is data (`data.geography`, hierarchies, effective-dated units). No district name is hardcoded in the code. | The pilot district is chosen by the operator and entered as data. |
| D3 | Relational database as the authority | Implemented | Typed tables: users, sessions, alerts with their approvals, change requests with their approvals. Generic record table for every other collection, including the active model weights (one record). Configuration that is not a collection (schema version, evaluation timestamp) stays JSON, which D3 permits. Recommendations and weight proposals are not written by the code, so they have no table. Tests: `users-table`, `sessions-table`, `alerts-changes-table`, `records-table`, `completion`. | None at code level. |
| D4 | Retention classes and approval-controlled publication | Implemented | Retention classes match the decision table and are pinned by test. Finished jobs are removed after 30 days, automatically (worker). Encrypted backups are kept for 30 days in R2 and older ones are removed by rotation. Backups are verified by restore: `tools/scripts/verify-backup.js` decrypts a backup, checks its audit chain and checks it against its checkpoint. Field observations, citizen recommendations and ingested versions are reviewed for expiry (`eligibleForPurge`); they are never deleted without an approved change, as D4 requires. | The first real backup restore is an operational check in the deployed environment. |
| D5 | Separate approvals | Implemented | Dataset publication is approved by a `data_reviewer`, schema changes by a `schema_steward`. Administrators are not approvers for either. High-risk changes need two distinct approvers. A requester can never approve their own change. | Creating a data reviewer or schema steward account is an administrator action, and it is recorded. |
| D6 | Two approvers for EMERGENCY, no automatic bypass | Implemented | EMERGENCY needs two distinct approvers. Overdue approvals are escalated once (15 min for EMERGENCY, 30 min for WARNING), recorded in the audit log. Escalation approves nothing. | Escalation notifications need the mail relay, which is outside this codebase. |
| D7 | Separate workers and leases per job | Implemented | Scheduled jobs (evaluation, outbox, integrity, ingestion, retention) each run under a lease or a dedupe key. Request-time work (dataset processing, field export, replay, report generation) runs as jobs on a durable queue: the request returns 202, the worker runs the job in the web process, and the client follows the result. Scheduled ingestion is off by default and runs only for sources approved by two people (`docs/INGESTION.md`). | Operational: the worker must run as a service. |
| D8 | WCAG 2.2 AA across all four apps | Code-level done; browser scan pending | Contrast is computed from the real design tokens in both themes, with 4.5:1 for text and 3:1 for control edges and focus (`tests/accessibility-static.test.js`). Control borders have their own token, separate from decorative dividers. Touch targets are at least 44 CSS pixels. Focus is always visible, every page declares its language, images have alt text, fields have labels, and table headers have scope. | The axe scan in a real browser still has to run, and it may find problems static checks cannot see (for example, focus order and screen reader announcements). |
| D9 | Hosting and residency: Render, GitHub, Neon, R2, operator mail relay | Adopted | `render.yaml`, `deploy-edge.yml`, Neon, R2 configuration. No additional infrastructure vendor was found in the code. | The operator's mail relay and its delivery test. |
| D10 | Break-glass and recovery | Implemented | Break-glass accounts need two designated security administrators, each with their own password, and every other active administrator is notified with a review due in 24 hours. A break-glass session lasts one hour and is refused for everything except sign-out, its own account, and approving changes (recovery approvals). Privileged recovery and passkey reset need two distinct administrators. | None at code level. |

## Verification checklist (C)

These gates are declared passed only when each check has been run on the real system:

1. Docker Compose deployment and runtime-role verification
2. Render proxy-header and real client-IP verification
3. Real Cloudflare R2 upload, encryption and restore tests
4. Independent worker deployment and single-holder verification
5. Chrome browser tests and accessibility scan
6. Mail relay delivery test
7. Physical-device passkey compatibility testing
8. 72-hour offline field-device test
9. Independent penetration test and security review
10. Container, dependency and secret scanning
11. Real infrastructure disaster-recovery drill
12. Native Android and iOS builds, if required (source is in `native/`, see `native/README.md`)

None of the 12 has been run in this environment.

## D1 input

The three production topology options (A, B and C) were referred to but never defined in this project. D1 is recorded as the Render, Neon and Cloudflare topology, which is the one the code implements.
