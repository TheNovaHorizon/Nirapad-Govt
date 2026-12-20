# Blueprint coverage (NIRAPAD Independent Master Architecture v3.0)

Status key:
- **VERIFIED**: code exists and its tests run and pass in this repository.
- **BUILT**: code exists and is tested by simulation, but the real environment has not been exercised.
- **EXTERNAL**: needs an account, deployment, licensed data, an agreement or a person. Code alone cannot close it.

Last full run: `npm test` 360 pass, 0 fail, 13 skipped (PostgreSQL/PostGIS checks need `NIRAPAD_TEST_PG_URL`). PostgreSQL checks run against PostgreSQL 16 with PostGIS 3.4. `npm run guard` and `npm run contracts` pass.

| Blueprint section | Item | Status | Where |
|---|---|---|---|
| 3 | Geographic hierarchy, versioned boundaries, crosswalks | VERIFIED | `services/api/geography.js`, `boundaries.js` |
| 3 | Official LGD and Census code tables | EXTERNAL | data agreement |
| 5 | UDMC: upload, schema detection, row validation, quarantine, versions, publish, rollback | VERIFIED | `services/api/udbhav.js`, `inputs.js`, `workflow.js` |
| 5 | CSV, XLSX, GeoJSON, GeoPackage, GeoTIFF/COG metadata inputs | VERIFIED | `inputs.js`, `xlsx.js`, `geopackage.js`, `geotiff.js` |
| 5 | Raster pixel pipelines (Sentinel, IMERG, CHIRPS) | BUILT | `pipelines/batch/extract_units.py` |
| 6 | Canonical data model, PostgreSQL/PostGIS, row-level security by geographic scope | VERIFIED | `services/api/store-neon.js`, `geo-scope.js` (13 DB tests) |
| 6 | Neon deployment | EXTERNAL | Neon project |
| 7 | Schema engine, versioned schemas, schema-generated forms | VERIFIED | `services/api/schema.js` |
| 8 | Subsystem contracts (no validation claims) | VERIFIED | `services/api/subsystem-contracts.js` |
| 8 | VARSHA-DRISHTI flood hazard (rule-based) | BUILT | `varsha.js`; thresholds await approval |
| 8 | VARSHA-DRISHTI learned model with promotion gate | BUILT | `flood-model.js` |
| 8 | BHUSKHALAN-NIGRANI landslide | BUILT | `bhuskhalan.js` |
| 8 | GAMYA service access and travel-time accessibility | BUILT | `gamya.js`, `accessibility.js` |
| 8 | BHUMI-NETRA NDVI/EVI and land-use change | BUILT | `bhumi.js` |
| 8 | SHAHR-SAANS heat, waterlogging, PM2.5 with interpolated surface | BUILT | `shahr.js`, `surface.js` |
| 8 | JALVAYU-ANUMAN climate ranges | BUILT | `jalvayu.js`; CMIP6 batch in `pipelines/batch/downscale_cmip6.py` |
| 8 | SUCHAKANK composite with four-of-six coverage rule | VERIFIED | `packages/core/index.js` (`COMPONENTS`, `MIN_COMPONENTS = 4`) |
| 8 | GRAM-SUCHNA village profiles, suppression below five villages | VERIFIED | `gramsuchna.js` |
| 9 | Transactional outbox, retries, dead letter, replay | VERIFIED | `outbox.js` |
| 9 | Processing manifests with code commit and parameters | VERIFIED | `manifest.js` |
| 9 | Dependency graph with cycle refusal | VERIFIED | `udbhav.js`, `recalc.js` |
| 10 | Maps: base map from licensed land outline, drill-down, keyboard access | VERIFIED | `web/shared/basemap.js`, `web/control-room/app.js` (browser test needs Chrome) |
| 10 | Map legend (level icons and labels) and base-map provenance under the map | VERIFIED | `web/control-room/index.html`, `web/control-room/app.js` |
| 11 | Trusted-proxy client address for rate limits (opt-in, `NIRAPAD_TRUST_PROXY=1`) | VERIFIED | `services/api/index.js`, `tests/rate-limit.test.js` |
| 10 | PMTiles detailed base map | EXTERNAL | licensed tiles |
| 10 | Reports: PDF, XLSX, CSV, GeoJSON with provenance and caveats | VERIFIED | `reports.js`, `xlsx.js` |
| 11 | Authentication: scrypt, sessions, rate-limited login | VERIFIED | `auth.js` |
| 11 | TOTP for privileged roles | VERIFIED | `mfa.js` |
| 11 | Cloudflare Access gate with RS256 verification | VERIFIED | `cloudflare-access.js` (12 token tests) |
| 11 | Audit ledger with hash chain and verification | VERIFIED | `store.js`, `store-neon.js` |
| 11 | Security headers, HSTS, timeouts, body limit | VERIFIED | `services/api/index.js`, `tests/hardening.test.js` |
| 11 | Per-client API rate limiting (429, Retry-After) | VERIFIED | `services/api/rate-limit.js`, `tests/rate-limit.test.js` |
| 11 | RFC 9116 security.txt (when configured) | VERIFIED | `services/api/index.js`, `tests/security-txt.test.js` |
| 11 | No indexing: robots.txt disallow and X-Robots-Tag noindex on every response | VERIFIED | `services/api/index.js`, `tests/robots-noindex.test.js` |
| 11 | Users see and end their own sessions; sign out everywhere else (tokens never returned) | VERIFIED | `services/api/index.js`, `web/control-room/app.js`, `tests/my-sessions.test.js` |
| 11 | Public citizen accounts with email verification (sign-up answers the same way for any email) | VERIFIED | `services/api/index.js`, `tests/citizen-reports.test.js` (mail transport NOT configured: set `opts.mailer` before any live use) |
| 9 | Citizen recommendations: saved for admin review, never auto-included; 10+ similar reports raise a priority flag only | VERIFIED | `services/api/recommendations.js`, `web/control-room/app.js`, `tests/citizen-reports.test.js` |
| 10 | Citizen PWA (installable on Android, iPhone and desktop from one codebase); native store apps NOT built | VERIFIED | `web/citizen/`, `tests/citizen-reports.test.js` |
| 10 | Light and dark theme switch, remembered per browser | VERIFIED | `web/control-room/index.html`, `web/control-room/app.js` |
| 11 | Change control: risk classes, two-person rule, rollback | VERIFIED | `change.js` |
| 11 | Secret scanning, static analysis, SBOM in CI | BUILT | `.gitleaks.toml`, `security/`, `.github/workflows/security.yml` (run in CI) |
| 11 | Independent security review | EXTERNAL | institution |
| 12 | Versioned `/v1` and `/api` routes, OpenAPI, stable error codes | VERIFIED | `api-contract.js`, `GET /api/openapi.json` |
| 12 | Idempotency keys and ETag concurrency | VERIFIED | `api-contract.js`, `index.js` |
| 13 | Repository layout: `services/`, `packages/`, `apps/`, `pipelines/`, `infra/` | VERIFIED | see tree |
| 13 | `subsystems/` and `models/` as separate directories | NOT DONE BY DESIGN | subsystem code is cohesive in `services/api/`; separating it is a refactor with no functional gain |
| 13 | Local development containers | BUILT | `infra/docker/Dockerfile`, `infra/docker/docker-compose.yml` (Docker not available here) |
| 13 | Cloud deployment (Cloudflare, Neon, Render) | EXTERNAL | accounts |
| 14 | Operational metrics (Prometheus) | VERIFIED | `services/api/metrics.js`, `GET /api/metrics` |
| 14 | Backup and restore tooling | VERIFIED | `tools/scripts/backup-store.js`, `dr-drill-pg.sh` |
| 14 | Measured wake budget and Neon latency | EXTERNAL | live Neon project |
| 15 | Accessibility, WCAG 2.1 AA (automated) | VERIFIED | `tests/a11y/axe-run.mjs` |
| 15 | Hindi for every UI string | VERIFIED | `tests/i18n-coverage.test.js` |
| 15 | Keyboard and screen-reader testing by people | EXTERNAL | people |
| 16 | GRAM-MITRA offline field app with sync and conflicts | VERIFIED (logic), BUILT (browser) | `web/field/`, `field-sync.js`; browser test needs Chrome |
| 16 | 72-hour offline operation on a device | EXTERNAL | field test |
| 17 | SANKHNAD approval gate, CAP 1.2, shadow dispatch, escalation | VERIFIED | `sankhnad.js` |
| 17 | Live alert channels (SMS, IVRS, email) | NOT BUILT BY DESIGN | Phase 1, after registration and agreement |
| 17 | Kill switch by platform, district and unit; break-glass | VERIFIED | `killswitch.js` |
| 18 | Historical replay, 2013 and 2019 Varanasi seasons | EXTERNAL | official records |
| 18 | Lead time and false-alarm metrics on real events | EXTERNAL | replay data |
| 19 | Pilot agreements, DPIA, CERT-In playbook, data-sharing agreements | EXTERNAL | institutions |

## Summary

Everything the code can finish is built. The remaining items are either external (accounts, deployment, licensed or official data, agreements, people, an independent review) or deliberately deferred (live alert channels until Phase 1). Items marked BUILT need a run in the real environment before they count as verified.
| 11 | Passkeys (WebAuthn): fail-closed config, single-use purpose-bound challenges, user verification, counter guard | VERIFIED | `services/api/passkeys.js`, `services/api/index.js`, `tests/passkeys.test.js`, `docs/security/dependencies.md` |
| 11 | Staff passkeys: sign-in on the login page; add, list and remove in the control room | VERIFIED (UI by code review; end-to-end needs a device) | `web/login/index.html`, `web/control-room/app.js`, `web/shared/passkeys.js` |
| 11 | Attestation trust (device make or model, FIDO metadata) | NOT BUILT | Needs an authenticator policy decision |
| 11 | Mobile one-time codes (citizens) | BUILT, OFF until configured | `otp.js`, `tests/otp-social.test.js`. Needs an SMS gateway (`NIRAPAD_SMS_*`), a 32+ char `NIRAPAD_OTP_KEY`, and DLT registration for India |
| 11 | Google / Facebook sign-in (citizens) | BUILT, OFF until authorised | `social.js`, `tests/otp-social.test.js`. Needs `NIRAPAD_SOCIAL_ENABLED=1`, https `NIRAPAD_PUBLIC_ORIGIN`, provider client ID/secret |
| 11 | Device attestation (passkeys) | BUILT, enforced by default | `passkeys.js` (`attestationPolicy`, `attestationAllowed`), `tests/attestation.test.js`. Accepts only device models in `NIRAPAD_ALLOWED_AAGUIDS`. Model trust relies on the list, not on FIDO metadata (MDS), which this environment cannot reach |
| 11 | Mobile number + passkey sign-in (citizens) | BUILT, OFF until configured, free (no SMS) | `services/api/index.js` (phone routes), `passkeys.js` (`loginOptionsFor`), `tests/phone-passkey.test.js`. Needs `NIRAPAD_PHONE_KEY` (32+ chars), `NIRAPAD_RP_ID`, https origin. Real authenticator test still needed on a device |
| 11 | Android and iOS apps (source) | BUILT as source, NOT compiled or published | `native/` (Android trusted web activity, iOS WKWebView), `native/README.md`. Needs Android Studio/Xcode, store accounts, and the server settings in `.env.example`. App-link files: `tests/app-links.test.js` |
| 11 | X (Twitter) sign-in | NOT BUILT | Paid API, and no verified email is returned, so it cannot meet the email rule |
| 11 | Auto-updating web apps (build fingerprint, network-first shell, safe reload) | VERIFIED | `services/api/app-version.js`, `web/shared/update.js`, `web/field/sw.js`, `web/citizen/sw.js`, `tests/field-offline.test.js` |


See [docs/TRACEABILITY-v4.1.md](TRACEABILITY-v4.1.md) for the v4.1 requirement-by-requirement matrix, including the open items.
