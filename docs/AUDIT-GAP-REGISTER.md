# Gap audit — verified baseline

Audit of the uploaded NIRAPAD-v23 source. Scope: dependency install, full test
suite, browser suite, Phase 0 guard and source contracts, and reconciliation of
the traceability document against the code.

## Verified baseline

| Check | Result |
|---|---|
| `npm ci` from lockfile | Clean install, 123 packages |
| `npm test` (PostgreSQL 16 + PostGIS 3.4, Chromium 158 for browser checks) | 420 tests, 420 pass, 0 fail, 0 skipped |
| `npm run test:browser` | 3 of 3 pass, no JavaScript errors in English or Hindi |
| `npm run guard` | Pass; shadow mode on |
| `npm run contracts` | Pass; 5 contracts, 5 connectors |

The original archive had no `node_modules`, so `npm test` failed on first run
with 34 `ERR_MODULE_NOT_FOUND` failures. Installing from the lockfile cleared
all of them. Nothing in the source needed to change for that.

## Corrections found during audit

1. **README claims no runtime dependencies.** `package.json` depends on
   `@simplewebauthn/server` (14.1.0), which the passkey code requires. The
   README's "Requires Node 20 or later. No runtime dependencies." line is wrong
   and should say an `npm ci` step is needed.
2. **Traceability overstates an open item.** `docs/TRACEABILITY-v4.1.md` lists
   "A separate quarantine-override action is not built (open, code)". The code
   exists at `services/api/index.js` (`quarantine.override`, two approvers, fresh
   passkey, never imports or publishes) and is covered by
   `tests/quarantine-override.test.js`. The row should be marked BUILT.

## Open items that are buildable in code

| # | Item | Spec | Status |
|---|---|---|---|
| C1 | Recovery workflow for privileged roles: change request, second approver, notice to account email, no password-only path | Addendum §6 | OPEN (code) |
| C2 | Recovery screens and step-up prompt wording | Addendum §11 | PARTIAL |
| C3 | Wording audit across every screen against "verified using your device's passkey" | Addendum §11 | PARTIAL |
| C4 | Privileged sign-in requires a passkey (currently password + MFA) | Addendum §5 | PARTIAL; needs a product decision |
| C5 | Accessibility checks wired into CI (`npm run a11y` needs AXE_PATH and Playwright) | Spec §19 | PARTIAL |
| C6 | Audit checkpoint tamper tests for truncation and reordering, runnable without off-host copies | Spec §10.3 | PARTIAL |
| C7 | Review of local encryption and key handling in real browsers | Spec §9.4 | PARTIAL |

## Open items that are external and not code gaps

Physical authenticator matrix (Face ID, fingerprint, Windows Hello, Android),
72-hour offline device test, PostgreSQL run on target infrastructure, container
and SCA scanning, backup and DR drill on target infrastructure, independent
security review and penetration test, native app compilation and store
accounts, public sign-in authorisation, X sign-in (paid API, no verified email).
These are listed in `docs/BLUEPRINT-COVERAGE.md` and are not closed by code.

## Next target

C1 (privileged recovery) is the largest code-level gap with a security
consequence, so it is recommended first. Target one item per milestone.

## Status after the completion pass

Full suite: 431 of 431 pass, 0 skipped, with PostgreSQL 16 + PostGIS 3.4 and Chromium. Browser checks and the accessibility scan (0 violations, keyboard pass) run with `npm run test:browser` and `npm run a11y`.

| # | Item | Status | What changed |
|---|---|---|---|
| C1 | Privileged recovery | DONE | `account.recover` high-risk change (two distinct administrators, fresh passkey each). Recovery clears the password, two-step sign-in and passkeys, and ends sessions. Completion sets a new password, and the account must then add two-step sign-in and a passkey. Tests: `tests/account-recovery.test.js`. |
| C2 | Recovery screens and step-up wording | DONE (login page, English only) | `web/login/recover.js`: request, confirm and complete steps. Not browser-verified in this pass; add it to the browser suite. The admin console has no recovery screens. |
| C3 | Wording audit | PARTIAL | Searched `web/` and `services/` for biometric claims ("face scan", "100% secure", "fingerprint match"). None found. Not yet audited for every screen string, including Hindi. |
| C4 | Privileged sign-in is passkey-only | DONE | Data steward, model steward, alert approver and administrator require a passkey with user verification. Password plus two-step sign-in yields an enrolment-only session (`passkeyEnrolmentRequired`). Privileged sign-in fails closed (503) on servers without passkeys. Tests: `tests/privileged-passkey-signin.test.js`. |
| C5 | Accessibility and browser checks in CI | DONE | `tests/a11y/axe-run.mjs` now runs on puppeteer-core with a pinned axe-core 4.10.2. The admin tables that scroll get keyboard focus and a name. CI runs PostGIS, `test:browser` and `a11y`. |
| C6 | Audit checkpoint tamper tests | DONE | `auditCheckpoint()` and `verifyAgainstCheckpoint()` detect truncation and full rewrites that the plain chain check misses. Routes: `GET /api/audit/checkpoint`, `GET /api/audit/verify?checkpointEntries=&checkpointHead=`. Tests: `tests/audit-tamper.test.js`. Off-host storage of checkpoints is still external. |
| C7 | Local encryption review | OPEN (code) | Not done in this pass. Findings: `web/field/app.js` writes observations to IndexedDB unencrypted. `localStorage` holds only the language setting. No WebCrypto or key handling exists. Planned approach: a non-extractable AES-GCM key stored in IndexedDB, with records encrypted and a migration from the unencrypted store. This needs browser tests against the offline sync path before it is claimed. |

Still external: physical authenticator matrix, 72-hour device test, production PostgreSQL, scanners, DR drill, independent review, native app builds, public sign-in authorisation, X sign-in.

## Final status (completion pass 2)

- C2: recovery screens built (`web/login/recover.js`); browser test still to add.
- C3: wording corrected in English and Hindi; screen-by-screen review and Hindi review still open.
- C7: built (`web/field/secure-store.js`, outbox sealed); Node-tested; raw-storage browser check still to add.
- Full plan: `docs/PLAN-COMPLETION.md`.
