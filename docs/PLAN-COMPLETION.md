# NIRAPAD completion plan (code level)

Status as of the completion pass. Every item says what is verified, what is built but not yet verified, and what needs
a person or an environment outside this repository. Nothing here is a production-readiness claim.

## 1. Verified in this pass

| Area | Evidence |
|---|---|
| Full test suite | `npm test`: 435 of 435 pass, 0 skipped, with PostgreSQL 16 + PostGIS 3.4 and Chromium 158 |
| Browser suite | `npm run test:browser`: 3 of 3 pass, no JavaScript errors in English or Hindi |
| Accessibility scan | `npm run a11y`: 0 critical or serious violations on 26 page and language combinations; keyboard check passes |
| Phase 0 guard, source contracts | `npm run guard`, `npm run contracts`: pass |

## 2. Completed items

| Item | What was built | Tests |
|---|---|---|
| C1 Privileged recovery | Email-confirmed request; high-risk `account.recover` change needing two distinct administrators, each with a fresh passkey; clears password, two-step sign-in and passkeys and ends sessions; one-time completion link; no password-only path afterwards | `tests/account-recovery.test.js` |
| C4 Privileged passkey sign-in | Data steward, model steward, alert approver and administrator must sign in with a passkey that requires user verification. Password plus two-step sign-in is restricted to an enrolment-only session. Fails closed (503) when passkeys are not configured | `tests/privileged-passkey-signin.test.js` |
| C5 Accessibility and browser checks in CI | Scan on Puppeteer with pinned axe-core 4.10.2; overflowing tables are keyboard-focusable and named; CI runs the PostGIS tests, browser suite and scan | `tests/a11y/axe-run.mjs` |
| C6 Audit tamper detection | Checkpoint of entry count and head hash; detects truncation and full rewrites that the plain chain check misses | `tests/audit-tamper.test.js` |
| C7 Local record encryption | Outbox observations sealed with AES-GCM 256; non-extractable key in IndexedDB; plaintext is never written as a fallback; existing plaintext rows are re-sealed on read | `tests/secure-store.test.js` (Node) |
| C3 Wording | Passkey hint corrected in English and Hindi; no biometric claims remain in UI strings | Grep audit |

## 3. Built, not yet verified

| Item | Gap |
|---|---|
| C2 Recovery screens (`web/login/recover.js`) | Not browser-tested. Add a Puppeteer case for request, confirm and complete. The admin console has no recovery screens; the login page is English only. |
| C7 in a real browser | Sealing is tested in Node only. The offline browser test passes, but a test should read the raw IndexedDB rows and check that no observation text is visible. |
| Step-up in browser tests | Browser suites run with `NIRAPAD_STEP_UP=off`, so the step-up gate is not exercised in a browser. |

## 4. Open decisions and dependencies

| Item | Owner | Why it blocks completion |
|---|---|---|
| Hindi review | Native-speaking reviewer | The new Hindi strings for passkey and recovery were written in this pass and need review. |
| Mail transport | Operator | Recovery and passkey-loss notices need a real transport. Without one, the default mailer logs "not sent", so recovery cannot be completed. |
| Passkey service configuration | Operator | Privileged roles cannot sign in until `NIRAPAD_RP_ID`, `NIRAPAD_PUBLIC_ORIGIN` and related settings are set. This is a deployment prerequisite. |
| Off-host audit checkpoints | Operator | The checkpoint method exists; storing checkpoints outside the server is an operational task. |
| Authenticator matrix | Testers with physical devices | Face ID, fingerprint, Windows Hello and Android must be tested on real hardware. |
| 72-hour offline device test | Field testers | Needs a device under the documented storage profile. |
| Production PostgreSQL, DR drill, scanners | Operator | Needs target infrastructure, a registry, and scanner tooling. |
| Independent security review and penetration test | Qualified reviewers | Required before any operational claim. |
| Native Android and iOS builds | Developers with Android Studio, Xcode and store accounts | Source exists in `native/`; it has not been compiled. |
| Public sign-in authorisation, X sign-in | Governance and product owners | Spec section 23 excludes these until authorised. |

## 5. Known limitations accepted in this pass

- The C7 key is created on first use. Two tabs racing to create it converge on the stored key, but a key lost to browser storage eviction makes sealed records unreadable. The page reports that as a storage problem and keeps the rows.
- Units and the device ID stay in plaintext. Units are public reference data and the ID is an identifier, not content.
- Passkey requirements apply only where the server has passkeys configured. With the step-up mode set to `off`, the gate is not enforced.
- The recovery confirmation and completion links are only as safe as the mail channel that carries them.

## 6. Next steps, in order

1. Add a Puppeteer case for the recovery pages and a raw-IndexedDB check for C7. Run the browser suite once.
2. Run the full suite once.
3. Hand the Hindi strings to a reviewer and update `docs/TRACEABILITY-v4.1.md` to match this plan.
4. Complete the external items in section 4 under their owners.

## 7. Verification commands

```bash
npm ci
export NIRAPAD_TEST_PG_URL=postgres://postgres:...@127.0.0.1:5432/nirapad_test
export CHROME_PATH=/path/to/chrome
npm test
npm run test:browser
npm run a11y
npm run guard && npm run contracts
```

## 8. Final code-level status

- C2 recovery pages: verified in a real browser (`tests/recovery-and-storage.browser.test.js`). Completing the page found a real bug (the success message was written into the removed form), now fixed.
- C7 sealed records: verified in a real browser against IndexedDB and WebCrypto. The raw stored row holds no readable text, and the key cannot be exported.
- Mail: provider-neutral relay adapter (`services/api/mail.js`). Set `NIRAPAD_MAIL_WEBHOOK_URL` (https, or loopback for a local relay), optionally `NIRAPAD_MAIL_WEBHOOK_TOKEN` and `NIRAPAD_MAIL_FROM`. With no URL nothing is sent. No vendor is assumed; the operator chooses the gateway behind the relay.
- Results at this status: full suite 440 of 440 with PostgreSQL 16 + PostGIS 3.4 and Chromium; browser suite 5 of 5; accessibility scan clean.

What remains is outside the code: deployment, the operator's mail relay and passkey settings, Hindi review, physical authenticator tests, the 72-hour device test, production PostgreSQL and DR, scanners, the independent security review, native app builds, and the authorisation decisions in section 4.

## 9. Status of v29 (evidence-based)

- Test suite: 559 tests in the suite, 557 pass, 0 fail, 2 skipped (browser checks; they need CHROME_PATH). Security review fixes at code level: CSV formula injection neutralised in every export (one shared rule that leaves numbers alone); sign-in redirect restricted to paths on this site (closes the backslash bypass); request bodies with reserved key names (__proto__, constructor, prototype) refused at any depth. Dependency audit: 0 vulnerabilities.
- Admin upload denial: implemented. Eight test files and two geography files migrated so that only upload and data-change requests run as a designated steward. Tests added for administrator denial, viewer denial and steward success.
- Configuration and model changes (thresholds, road network, model promotion) moved to their own permissions, so administrators keep them.
- Two initial administrators: idempotent on restart, never overwrites credentials, refuses a conflicting non-administrator account; the second account is created only from configuration.
- Production bootstrap credentials must be rotated before anything else (POST /api/me/password); a test covers it.
- Encrypted backups and checkpoint upload: verified locally, including a restore round trip and the R2-unreachable failure path.
- Not verified here: real R2, Neon, Render. These need the operator's accounts.
- Open decision: whether production should load the synthetic demo dataset at first start.
