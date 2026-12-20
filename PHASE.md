# Status

**Current phase: 0 (incubation), shadow mode.** Public, synthetic and historical data only. Nothing is dispatched to any channel.

Verification at the last full run: `npm test` 360 pass, 0 fail, 13 skipped (PostgreSQL/PostGIS checks, which need `NIRAPAD_TEST_PG_URL`). PostgreSQL 16 with PostGIS 3.4 checks were run in an earlier environment; they are not re-verified on this build (PostGIS fails to load on the available PostgreSQL 16.15). `npm run guard` and `npm run contracts` pass.

Blueprint coverage, item by item, is in `docs/BLUEPRINT-COVERAGE.md`. Open risks are in `docs/security/known-risks.md`.

## Phase 0 exit criteria

| Criterion | Status |
|---|---|
| Replay of two historical Varanasi flood seasons, source to shadow alert | Not met. Requires official warning records and gauge data under agreement. |
| Shadow-alert lead time and false-alarm ratio per event | Mechanism built and tested. Not measured on real events. |
| Risk map against Sentinel-1 inundation | Not met. The batch pipeline is built; real Sentinel runs need data access. |
| Wake budget measured against current quotas | Estimator only. Needs a measurement against a live Neon project. |
| Security checks clean | Local Semgrep rules reviewed; registry packs, Trivy and SBOM not yet run. |
| Provenance on every displayed value | Met for components, readings, exports and the map. |
| Accessibility (WCAG 2.1 AA, automated) | Met: axe-core reports no violations on 27 pages in English and Hindi. |
| Officer feedback | Not started. Needs a pilot district. |

## What the build contains

A reference implementation of the Phase 0 logic, the administration console, the control room, the field app and the operations tooling. Services run on Node built-ins with a SQLite store; a PostgreSQL/PostGIS adapter with row-level security is built and tested and is not deployed.

Repository layout (architecture v3.0, section 13):

- `services/api/` — HTTP server, domain services, storage adapters, connectors, reports.
- `packages/core/` — pure domain logic: state machine, missing-data rule, data guard, CSV validation, replay metrics.
- `apps/savdhan/` — Durable Object fast path, contract-tested against `packages/core`. Not deployed.
- `web/` — control room, administration console, field app, login and shared assets.
- `pipelines/batch/` — Python raster and climate extraction. Never run on real data.
- `infra/docker/` — Dockerfile and compose stack for local development.
- `contracts/`, `config/`, `db/`, `data/synthetic/`, `design-system/` — contracts, configuration, migrations, synthetic data and tokens.
- `tools/scripts/` — guard, contract check, backup, load and measurement scripts.
- `docs/` — blueprint coverage, risk register, runbooks and data requests.

## What remains, and who closes it

Code is complete for Phase 0. What remains needs something outside this repository:

- A live Neon project and the measured wake budget.
- Deployment to Cloudflare, Neon or Render, and the Cloudflare Access application.
- Real Sentinel, IMERG and CHIRPS data, and the 2013 and 2019 Varanasi replays.
- Licence confirmation for every data contract and the detailed base map.
- Browser checks on a machine with Chrome, and a 72-hour offline test on real devices.
- Keyboard and screen-reader testing by people, officer feedback, and an independent security review.
