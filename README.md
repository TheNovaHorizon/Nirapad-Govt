# NIRAPAD

Unified geospatial intelligence, resilience, public-service and village-data platform. Reference implementation of the NIRAPAD Independent Master Architecture v3.0.

The build runs in **shadow mode**: alerts are generated, logged and compared, and never dispatched. It uses synthetic and public demonstration data only. It is not validated, not deployed and not tested against real events. Read `docs/security/known-risks.md` before showing it to anyone outside the project.

## Layout

| Path | Contents |
|---|---|
| `services/api/` | HTTP server, domain services, storage adapters (SQLite, Neon/PostgreSQL), connectors, reports, change control |
| `packages/core/` | Pure domain logic: hysteresis state machine, missing-data index rule, Phase 0 data guard, CSV validation, CAP 1.2 draft |
| `apps/savdhan/` | Durable Object fast path, contract-tested against `packages/core` (not deployed) |
| `web/` | Control room, administration console, field app, login and shared assets (English and Hindi) |
| `pipelines/batch/` | Python raster and climate extraction (Sentinel, IMERG, CHIRPS, CMIP6) |
| `infra/docker/` | Dockerfile and compose stack for local development |
| `contracts/` | Source contracts: licence, class, latency, column mapping |
| `config/` | Feature flags, alert protocol, index weights, basemap configuration |
| `db/` | Database role provisioning |
| `data/synthetic/` | Synthetic demonstration data, labelled as such |
| `design-system/` | Design tokens and the build that generates CSS |
| `tools/scripts/` | Guard, contract check, synthetic generator, backup, restore drill, load test |
| `docs/` | Blueprint coverage, risk register, runbooks, data requests |

## Run

Requires Node 22.5 or later (the SQLite store uses `node:sqlite`). Runtime dependencies are limited to `pg` and `@simplewebauthn/server`.

```bash
npm start                       # http://localhost:8080
npm test                        # unit, API, storage and hardening tests
npm run guard                   # Phase 0 data guard
npm run contracts               # source contract check
npm run test:browser            # real-browser checks; set CHROME_PATH to a Chrome binary
npm run a11y                    # axe-core scan; needs AXE_PATH and Playwright
```

Database tests run when `NIRAPAD_TEST_PG_URL` points to a PostgreSQL superuser connection with PostGIS available.

On first start the server creates an administrator. Set `NIRAPAD_ADMIN_EMAIL` and `NIRAPAD_ADMIN_PASSWORD` (at least 12 characters). Without a password the generated one is printed once to the console.

Sign in at `/login/`. Administrators go to `/admin/`. Everyone else goes to `/control-room/`.

### Environment

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port (default 8080) |
| `NIRAPAD_DATA_FILE` | SQLite store location |
| `NIRAPAD_DATABASE_URL` | Neon/PostgreSQL connection string (a secret; never commit it) |
| `NIRAPAD_SECURE_COOKIE` | `1` or `0`; defaults to `1` when `NODE_ENV=production` |
| `NIRAPAD_METRICS_TOKEN` | Bearer token for `/api/metrics` (at least 32 characters); the endpoint is disabled when unset |
| `NIRAPAD_EVAL_INTERVAL_SEC` | Re-evaluation interval (default 60; 0 disables) |
| `NIRAPAD_ACCESS_TEAM`, `NIRAPAD_ACCESS_AUD` | Cloudflare Access verification |

## Roles

| Role | Can |
|---|---|
| Viewer | Read the control room for their district |
| Field officer | Viewer, plus acknowledge alerts |
| Data steward | Upload data, review quarantine, re-evaluate |
| Model steward | Propose and approve index weights, run replays |
| Alert approver | Approve or reject pending shadow alerts. An EMERGENCY alert needs two different approvers |
| Auditor | Read the audit log and its verification. No write permission |
| Geography administrator | Propose administrative units, boundaries and migrations (approved like any change) |
| Domain administrator | Manage viewer and field officer accounts in its own district only. Cannot grant privileged roles |
| Super administrator (`admin`) | Everything, except data upload, which decision 14 reserves for data stewards |

Locked rules no role can override in Phase 0: shadow mode stays on; only public, synthetic and historical data is accepted; quarantined guard rejections cannot be released; a weight change needs a second person; an administrator cannot demote or disable themselves; the audit chain cannot be edited without detection.

## Language

The control room and administration console switch between English and Hindi. Every UI string has a Hindi entry, enforced by a test. Server error messages, audit detail text and role labels are English.

## Operations: job worker and blob storage

- **Job worker (`services/api/worker.js`).** Run it as its own service next to the web server. It takes the `jobs` lease in the database and asks the web server to run the scheduled jobs with `NIRAPAD_WORKER_TOKEN`. Set `NIRAPAD_EXTERNAL_JOBS=1` on the web server so the jobs run only from the worker. A second worker stands by until the first one's lease lapses. The web server stays the only writer of the state.
- **Blob storage in R2.** With `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` set on a database deployment, photos and dataset files are stored in R2. Pending uploads reach R2 before the state that refers to them is written. Dataset files load at start-up.
- **Dashboards.** `GET /api/dashboards/national` and `GET /api/dashboards/geography/:id` (optional `?at=yyyy-mm-dd`) give coverage at every geographic level. The admin console has a Dashboards screen.
- **Jobs.** Dataset version processing, field export, replay runs and report generation run as jobs. In production (PostgreSQL) a request returns `202 Accepted` with a job id, the worker runs the job, and `GET /api/jobs/:id` returns the result. Development and tests run the same job inside the request (`NIRAPAD_JOB_MODE=inline`, the default without a database).
- **Scheduled ingestion** is off by default. Sources are approved one by one in `config/ingestion-sources.json`, each by two distinct people, with its licence written out. See `docs/INGESTION.md`.

