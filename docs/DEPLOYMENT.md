# Deployment: how each decision is enforced

Phase 0 only: shadow mode, public, synthetic and historical data, nothing dispatched. Each row says where the decision lives
in the code or configuration, and what must still be supplied by the operator.

| No. | Decision | Enforced by | Operator supplies |
|---|---|---|---|
| 1 Hosting | Render Free | `render.yaml` | Render account, service created from the blueprint |
| 2 Source and CI/CD | GitHub | `.github/workflows/ci.yml` (PostGIS service, browser suite, accessibility scan) | Repository access |
| 3 Database | Neon PostgreSQL + PostGIS | `NIRAPAD_DATABASE_URL`; RLS and scope tests in `tests/postgis-rls.test.js` | Neon project and connection string (secret) |
| 4 Object storage | Cloudflare R2 | `services/api/r2.js` (SigV4 uploads), `services/api/blobstore.js` (R2 adapter inside a Worker) | Bucket, access key and secret (secrets) |
| 5 Workers | Cloudflare Workers only when required | `deploy-edge.yml` is manual only and needs typed confirmation and environment approval | Nothing unless the Durable Object path is required |
| 6 Mail relay | Operator HTTPS relay; no sending if unconfigured | `services/api/mail.js`; with no URL nothing is sent | Relay URL and token (secrets) |
| 7 Backups | Encrypted, in R2 | `tools/scripts/backup-store.js` (AES-256-GCM, scrypt), `services/api/backup-crypto.js`; the checkpoint is uploaded beside each backup | Passphrase of at least 20 characters, held outside the repository |
| 8 Privileged authentication | Mandatory passkeys for stewards, approvers and administrators | `PASSKEY_REQUIRED_ROLES` and the sign-in gate in `services/api/index.js`; `tests/privileged-passkey-signin.test.js` | `NIRAPAD_RP_ID`, `NIRAPAD_PUBLIC_ORIGIN` |
| 9 Enrolment | Password + two-step sign-in only to enrol a passkey | Enrolment-only session (`passkeyEnrolmentRequired`) | Nothing |
| 10 Field officers | Passkey preferred, not mandatory | Field officers are not in `PASSKEY_REQUIRED_ROLES` | Nothing |
| 11 Initial administrators | Two | `NIRAPAD_ADMIN_EMAIL` and `NIRAPAD_ADMIN2_EMAIL` (with passwords); the server logs a warning below two active administrators | Identities and initial passwords (secrets) |
| 12 High-risk changes | Two distinct administrators | `RISK_CLASSES` in `services/api/change.js` | Nothing |
| 13 Privileged recovery | Two distinct administrators | `account.recover` change type; `tests/account-recovery.test.js` | Mail relay |
| 14 Data upload | Designated Data Stewards only | `DENIED` in `services/api/auth.js`: administrators cannot upload data | Named Data Steward accounts |
| 15 Phase 0 data | Public, synthetic and historical only | `npm run guard` and the Phase 0 data guard | Data supplied under that rule |
| 16 Personal data | Minimise | Citizen signup collects only what recommendations need; no other personal fields | Privacy notice and privacy owner (decision pending assignment) |
| 17 Live operation | Shadow mode until formally authorised | Shadow mode is enforced in the API, the workers and the configuration | Written authorisation (future) |
| 18 Hindi | English and Hindi; native review before release | `tests/i18n-coverage.test.js` checks coverage, not quality | Native-speaker review record before release |
| 19 Accessibility | Automated and manual testing | `npm run a11y` in CI; manual keyboard and screen-reader testing | Tester sign-off record |
| 20 Pilot geography | Configurable district architecture | Units and geography are loaded as data | Pilot district data under decision 15 |
| 21 Google, Facebook, X | Disabled | `NIRAPAD_SOCIAL_ENABLED=0` in `render.yaml`; X is not implemented | Nothing |
| 22 Mobile API | Versioned policy, device registration/revocation, per-operation field sync, and short-lived evidence upload URLs; Phase 0 only, push disabled | `/api/v1/mobile/*` (also `/v1/mobile/*`); `NIRAPAD_MINIMUM_APP_VERSION` can set a global minimum; `field-sync.js` keeps submissions in review | To apply the minimum-version gate, clients send `X-Nirapad-App` and `X-Nirapad-App-Version`; configure R2 before evidence upload |

## Before the first deployment

1. Set `NIRAPAD_DATABASE_URL` to the Neon connection string and confirm `npm test` passes against it.
2. Set `NIRAPAD_PUBLIC_ORIGIN` to the domain and `NIRAPAD_RP_ID` to its host name. Passkeys are bound to these values, so
   they must not change after enrolment.
3. Set both initial administrators. Each must enrol a passkey at first sign-in.
4. Configure the mail relay, then test a recovery request end to end.
5. Configure R2 and the backup passphrase, run `node tools/scripts/backup-store.js`, and restore the output to a scratch
   database to prove it.
6. For mobile evidence uploads, configure `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and either
   `R2_ACCOUNT_ID` or `R2_ENDPOINT`. Keep `NIRAPAD_MINIMUM_APP_VERSION` unset until the first supported app release is
   known. Push delivery is not built; do not configure or enable a push provider in Phase 0.

## Not verified in this environment

Render, Neon, R2 and the mail relay have not been used from here. The R2 signing follows the S3 Signature Version 4 method
and is tested against a local stand-in only. Each external service must be checked with its real credentials before use.

## Status of this build (v29)

Evidence from this environment (PostgreSQL 16 with PostGIS 3.4, Chromium 158, Node 22):

- Full suite: 457 of 457 pass, 0 skipped. Run in two halves to fit the tool's time limit.
- Browser suite: 5 of 5 pass.
- Production-mode start: `npm start` with the Render settings serves `/api/health` (HTTP 200, shadow mode on). Startup logs contain no passwords.
- Every environment variable in `render.yaml` is read by the code.

Decision 14, as implemented (please confirm): "data upload" covers dataset, observation, schema and reference-data changes.
Administrators are denied those. Data Stewards propose them and administrators approve. Administrators keep configuration and
model governance (alert thresholds, road-network settings, model promotion), which now have their own permission names.

## Not verified here (external)

- Real Cloudflare R2: the upload is tested against a local stand-in that accepts signed PUTs. A real check needs the bucket,
  the credentials and a restore drill from R2 itself. This environment cannot reach Cloudflare.
- Native release: Android package/signing fingerprints, Apple Team ID/bundle ID, Play/App Store accounts, privacy and
  store listings, data-safety declarations, and government authorisation for public sign-in must come from the operator.
  Push delivery additionally needs APNs/FCM credentials and an approved, enabled notification policy; neither is built
  or enabled in Phase 0.
- Neon PostgreSQL: the app uses Neon's HTTP SQL interface, which this environment cannot reach. Neon migrations are not verified here.
- Render: the blueprint is not deployed here. Service settings, health-check routing and cold starts on Render Free are unverified.
- The synthetic demo dataset loads on first start by default, including in production. Decide whether production should start empty.
