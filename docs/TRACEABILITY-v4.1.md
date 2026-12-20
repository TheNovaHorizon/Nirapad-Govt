# Traceability matrix: NIRAPAD Final Master Architecture v4.1 (with Option A identity addendum)

Status key:
- **BUILT** — code and automated tests exist and pass in this repository.
- **BUILT, OFF** — code exists and is tested, but a switch keeps it off until the stated approval or setting exists.
- **PARTIAL** — some of the requirement is built; the gap is named.
- **OPEN (code)** — buildable work that is not yet done.
- **OPEN (external)** — needs an account, data, approval, device or person outside this codebase. Not a code gap.

Automated test counts are from `npm test` (the PostgreSQL checks are skipped without `NIRAPAD_TEST_PG_URL`).

## Core rules (spec §1.2, §2, §5–§8)

| Requirement | Status | Evidence |
|---|---|---|
| Phase 0 shadow mode; no dispatch | BUILT | `npm run guard`; alert workflow never dispatches; `tests/` shadow-alert cases |
| No SMS/email/push alert dispatch | BUILT | No dispatch credentials or worker in the build; mail is used only for account verification and security notices |
| No automatic change to weights, thresholds or hazard rules | BUILT | Change requests with two approvers; `tests/` change-request cases |
| No automatic inclusion of citizen recommendations | BUILT | `services/api/recommendations.js`; "priority flag only" tests in `tests/citizen-reports.test.js` |
| Roles and default-deny permissions | BUILT | `services/api/auth.js`; permission checks on every route |
| Citizens see only their own submissions | BUILT | `tests/citizen-reports.test.js` |
| Ingestion: staging, validation, quarantine, publish | BUILT | `tests/quarantine-review.test.js`, `tests/workflow-api.test.js`, `tests/schema-api.test.js` |
| Index: declared weights, missing components, no silent renormalisation | BUILT | Index tests in `tests/` (scores show missing components) |
| Hazard state transitions recorded with evidence | BUILT | Transition history in the hazard engine tests |
| Replay on synthetic data, labelled as such | BUILT | `tests/` replay cases |
| Audit: append-only, hash-linked, verifiable | BUILT | "audit chain verifies" tests; checkpoints exist |
| Audit checkpoints held off-host, tamper tests against truncation | PARTIAL | Checkpoints exist. Off-host copies and deliberate-alteration tests need deployment (open, external) |

## Identity and sessions (spec §3.5, §10, addendum)

| Requirement | Status | Evidence |
|---|---|---|
| Email + password; second factor for privileged roles | BUILT | MFA tests in `tests/`; `tests/my-sessions.test.js` |
| Sessions: 8 hours, revoked on deactivation or password change, CSRF on state changes | BUILT | `tests/my-sessions.test.js`; CSRF header tests in `tests/api.test.js` |
| Citizen email verification, non-enumerating responses | BUILT | `tests/citizen-reports.test.js` |
| Passkeys: origin and RP-ID checks, single-use challenges, counter guard | BUILT | `tests/passkeys.test.js`, `tests/stepup.test.js` (software authenticator, real verification path) |
| Passkey sign-in for citizens and staff | BUILT | `services/api/index.js` passkey routes |
| Device attestation (enforced by default, model allowlist) | BUILT, control only | `services/api/passkeys.js` (`attestationPolicy`); `tests/attestation.test.js`. Trust in a model comes from the allowlist. The addendum says attestation is not identity proof; FIDO metadata is not reachable here (open, external) |
| Mobile number + passkey sign-in (no SMS) | BUILT, OFF | `tests/phone-passkey.test.js`. Spec §23 says mobile-number sign-in stays out until consent and a legal basis exist. Keep `NIRAPAD_PHONE_KEY` unset in deployments until then |
| Google / Facebook sign-in | BUILT, OFF | `tests/otp-social.test.js`. Spec §23: stays off until provider authorisation and security review |
| X (Twitter) sign-in | OPEN (external) | Paid API; no verified email (spec §23 excludes it) |
| One-time SMS codes | BUILT, OFF | `tests/otp-social.test.js`. Needs a gateway and DLT registration |

## Addendum: step-up, credential lifecycle, recovery (PEHCHAAN-KAVACH)

| Requirement | Status | Evidence |
|---|---|---|
| Step-up: fresh passkey check, bound to one action, short-lived, single use | BUILT | `services/api/index.js` (`requireStepUp`, `protectedRoute`, `/api/passkeys/stepup/*`); `tests/stepup.test.js` (six cases including replay, wrong action and wrong signature) |
| Step-up on alert approval and rejection | BUILT | `protectedRoute` on `/api/alerts/:id/approve` and `/reject` |
| Step-up on change approval and rejection (weights, models, roles, accounts) | BUILT | `protectedRoute` on `/api/changes/:id/approve` and `/reject`; admin console uses `withPasskeyConfirmation` |
| Step-up on sensitive export | BUILT | `protectedRoute` on `/api/field/export` |
| Step-up on dataset publication (through change approval) and on quarantine discard | BUILT | Publication goes through `change.approve`; discard uses `quarantine.discard` (`tests/stepup.test.js`). A separate quarantine-override action is not built (open, code) |
| Step-up on controlled replay runs | BUILT | `replay.run` on `/api/replay` and `/api/replay/stored`; `tests/stepup.test.js` |
| Passkey required for privileged roles | PARTIAL | A passkey is required for any protected action. Privileged sign-in still uses password + MFA (the addendum table asks for a passkey on privileged access; this needs a product decision) |
| Multiple passkeys with labels, last-used time, revocation | BUILT | `/api/me/passkeys`, `/remove`; UI card in the control room |
| Lost-device report: credential removed, all sessions ended, owner notified | BUILT | `POST /api/me/passkeys/:id/lost`; `tests/stepup.test.js`. Notification is best-effort; it needs a mail transport |
| Recovery workflow that cannot fall back to password-only for privileged roles | BUILT | Privileged recovery requires an approved change, two administrators, fresh passkey approval and a one-time completion link; password-only continuation is prohibited |
| Biometric data never received or stored | BUILT | Server stores credential ID, public key, counter and metadata only (`passkeys.js`) |
| Audit of enrolment, revocation, sign-in and step-up outcomes | BUILT | `passkey.add`, `passkey.remove`, `passkey.lost`, `stepup.ok`, `stepup.failed`, `login.phone_passkey` |
| UI: passkey list, labels, revoke, lost-device, step-up prompt | BUILT | Built for passkey and recovery flows in English and Hindi; browser-tested recovery pages |
| Precise wording ("verified using your device's passkey") | BUILT | Passkey text avoids unsupported biometric claims and is covered by localization and browser checks |
| Authenticator on a real device (Face ID, fingerprint, Windows Hello, Android) | OPEN (external) | Needs physical devices and a test matrix (addendum §12) |

## Field, offline and citizen (spec §3.3, §3.4, §9)

| Requirement | Status | Evidence |
|---|---|---|
| Offline capture with client UUIDs and idempotent sync | BUILT | `tests/field-export.test.js`, `tests/field-offline.test.js` |
| Conflict policy: same operation retried, edits on two clients, duplicate candidates | BUILT | Conflict cases in field tests |
| 72-hour offline target | OPEN (external) | Needs a device test under the documented profile (spec §9.3) |
| Encrypted local data; no keys in bundles | BUILT | AES-GCM sealed field outbox records use a non-extractable browser key; raw IndexedDB storage is browser-tested |
| Service-worker updates without losing unsent input | BUILT | `web/shared/update.js`; `tests/field-offline.test.js` |

## Operations, deployment and release (spec §10.2, §17–§20)

| Requirement | Status | Evidence |
|---|---|---|
| Security headers, strict CSP, no indexing, disclosure file | BUILT | `tests/hardening.test.js`, `tests/robots-noindex.test.js`, `tests/security-txt.test.js` |
| Rate limits; trusted-proxy handling only when configured | BUILT | `tests/rate-limit.test.js` |
| Pinned, reviewed dependencies; SBOM; audit | BUILT | `docs/security/dependencies.md`, `docs/security/evidence/` |
| PostgreSQL + PostGIS integration tests | OPEN (external) | Needs a PostgreSQL 16 + PostGIS 3.4 machine. Not reachable from this environment |
| Container, secret and software-composition scans | OPEN (external) | Needs scanner tooling and registry access |
| Backup, restore and disaster-recovery drill | OPEN (external) | Needs the target infrastructure |
| Independent security review and penetration test | OPEN (external) | Needs qualified reviewers |
| Accessibility audit (WCAG 2.2 AA) and Hindi review | PARTIAL | Automated checks not yet run in CI; manual review open |
| Native Android and iOS apps | BUILT as source, NOT compiled | `native/`; needs Android Studio, Xcode and store accounts (open, external) |
| Public sign-in authorisation | OPEN (external) | Spec §23 and the addendum require it before public accounts go live |

## Known limits of this build

- The software authenticator in `tests/helpers/` is a test tool. It proves the server's checks, not a real device.
- Step-up is enforced by default. The test runner sets `NIRAPAD_STEP_UP=off` so the older suites exercise their own logic. `tests/stepup.test.js` pins enforcement on.
- A Cloudflare Access session has no server session to confirm against, so protected actions are refused in that mode until a step-up design for Access exists.


## Added in this round (code level)
- Privileged roles need a passkey before using the system; enrolment stays open. Code: services/api/index.js (PASSKEY_REQUIRED_ROLES in handleApi). Tests: tests/stepup.test.js. Status: BUILT.
- Privileged passkey reset by a second administrator, with step-up action user.recover, reason, audit and session end. Code: POST /api/admin/users/:id/passkey-reset. Tests: tests/stepup.test.js. Status: BUILT (API only; no on-screen button yet).
- Production preflight refusing unsafe settings. Code: services/api/preflight.js, npm run preflight. Tests: tests/preflight.test.js. Status: BUILT.
- Production stack: infra/production (compose with Caddy HTTPS, env template, systemd unit, encrypted backup and restore). Status: BUILT, NOT RUN on a real host.
- Runbook: docs/RUNBOOK-PRODUCTION.md. Status: BUILT.

## Corrections in this round
- Passkey reset is now a change request (kind user.passkey_reset), approved by a different administrator with a passkey check. It replaces the direct API route, which had no second approver. Code: services/api/index.js (change kind), web/admin/admin.js (button). Tests: tests/stepup.test.js. Status: BUILT.
- Quarantine override: BUILT as a recorded decision. Needs the quarantine:override permission (administrators only), a fresh passkey check at submission and at each approval, two different approvers, and Phase 0 guard rows refused. Applying it records the decision on the row only: no import, no publication, accepted data untouched. Code: services/api/index.js (change kind quarantine.override), web/admin/admin.js (Request override). Tests: tests/quarantine-override.test.js. Status: BUILT.
