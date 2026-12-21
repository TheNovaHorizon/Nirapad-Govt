# NIRAPAD Final

This is a new, isolated implementation of NIRAPAD. It is not linked to the
existing JavaScript application, does not read its data directory, and does not
replace or modify its services. The existing tree remains the behavioral
reference until each capability has been ported and verified.

## Target architecture

- `crates/api`: Rust, Axum/Tower, SQLx/PostgreSQL/PostGIS, WebAuthn, utoipa.
- `crates/domain`: pure Rust governance, index, state-machine, workflow and
  audit rules.
- `crates/audit-verifier`: standalone, read-only audit-chain verifier.
- `crates/mobile-core`: Rust offline/sync primitives exposed through UniFFI.
- `apps/android`: Kotlin/Compose clients for Field, Citizen and Operations.
- `apps/ios`: SwiftUI clients for iPhone/iPad.
- `apps/web-control-centre`: TypeScript/React/MapLibre web client.
- `pipelines/batch`: Python batch and climate jobs. They submit through the
  governed ingestion API; they must never write accepted-data tables.
- `migrations`: versioned PostgreSQL/PostGIS schema and row-level policies.

## Behavioral contract carried forward

The current implementation is a Phase 0 system. The rebuild preserves these
invariants: shadow-only alerts; public, synthetic and historical data only;
default-deny role and geographic-scope checks; independent approvals for
high-risk changes; no self-approval; append-only verifiable audit; staged
ingestion with explicit quarantine; no automatic adoption of citizen reports;
idempotent offline submissions with visible conflicts; and no direct pipeline
writes to accepted data.

The v7 target contract requires at least four of six components, displays
missing components, and never renormalizes the declared weights. The domain
crate uses the authoritative seed weights and preserves the weighted sum for
partial results.

## Migration status

This repository is the beginning of the rewrite, not a claim of feature parity.
The first slice establishes pure domain rules, a database-backed Axum API,
restricted pipeline staging, the initial relational schema, and an independent
audit verifier. Passkey ceremonies, session issuance/recovery, remaining
governance workflows and domain models,
generated client bindings, native field capture, report workers and climate
algorithms still need to be ported and verified against the existing tests and
behavior.

| Existing capability | New home | Status |
|---|---|---|
| Composite index and alarm state transitions | `crates/domain` | Seed weights, no-renormalization, hysteresis and dwell rules implemented |
| Change approvals and dataset lifecycle | `crates/domain`, `crates/api` | Session-gated submission, two-person decisions and audit writes; scheduled apply/rollback workers remain |
| Audit hash-chain verifier | `crates/audit-verifier` | Implemented; format documented below |
| API, generated OpenAPI/JSON Schema | `crates/api` | Health, readiness, scoped identity/geographic GeoJSON, governance/alert decisions, field and citizen recommendation review, reports queue, quarantined staging |
| PostGIS, scope policies, governed records | `migrations` | Initial schema; needs PostgreSQL integration tests |
| Passkeys, sessions, recovery, authorization | `crates/api` | Server-side session validation and role permissions implemented; passkey/password/TOTP ceremonies and device lifecycle remain |
| Offline sync and media checksums | `crates/mobile-core` | Rust encrypted offline envelope foundation; Android Field uses a SQLCipher Room outbox and idempotent API sync |
| Three Android applications | `apps/android` | Compose citizen recommendations, encrypted field outbox/sync, operations change decisions and scoped recommendation review; passkey login, device enrollment, field reviewer UI and complete sync protocol remain |
| Three iOS applications | `apps/ios` | SwiftUI citizen recommendations and operations decisions; Field capture, encrypted GRDB persistence, app targets and generated UniFFI integration remain |
| Web control centre | `apps/web-control-centre` | Session-token workspace with MapLibre scoped boundaries, recommendation review, report downloads, alert/change decisions and API health; response types are generated from Rust OpenAPI, while passkey login remains |
| Climate/raster pipelines and governed ingestion | `pipelines/batch` | Staging endpoint only; validation and batch algorithms not ported |
| Reports, dashboards, recommendation review, subsystem models | `crates/api`, `crates/domain` | Scoped CSV/GeoJSON report jobs run through the transactional outbox with owner-only downloads; PDF/XLSX and subsystem models remain |

## Audit record format

Audit records are JSON Lines with `seq`, `prev_hash`, `actor`, `action`,
`detail`, and `hash`. Hashes are lowercase SHA-256 hex of the UTF-8 bytes of
`seq + "\\n" + prev_hash + "\\n" + actor + "\\n" + action + "\\n" + JSON(detail)`.
`detail` is serialized as compact JSON with object keys in sorted order. The
first record uses `seq = 1` and a 64-character all-zero `prev_hash`.
`nirapad-audit-verify` reads this format from stdin and is intentionally not
linked to the server or its storage code.

## Build and local development

Rust and Cargo are required. The API uses SQLx compile-time query checking and
embedded migrations, so provide a PostgreSQL/PostGIS database before building:

```sh
export DATABASE_URL=postgres://nirapad_dev:...@localhost/nirapad
cargo check --workspace
cargo test --workspace
cargo run -p nirapad-api
```

Create the `nirapad_app` and `nirapad_pipeline` group roles with
`psql "$MIGRATOR_DATABASE_URL" -f ops/create-roles.sql`, apply migrations with
`sqlx migrate run --database-url "$MIGRATOR_DATABASE_URL"`, then grant their
table privileges with `psql "$MIGRATOR_DATABASE_URL" -f ops/provision-roles.sql`.
Bind separate login roles to those groups; configure the app login as
`DATABASE_URL` and the pipeline login as `PIPELINE_DATABASE_URL`. Set
`PIPELINE_BEARER_TOKEN` to a generated secret of at least 32 bytes. The API
stores only its SHA-256 digest in memory and uses it to protect the pipeline
staging route. Do not run either pool as the schema owner.

`POST /api/ingestion/sources/{source_id}/versions/{version_id}/batch` accepts
at most 1,000 object rows with unique positive row numbers. It checks that the
source is enabled, has two current approvals for the same configuration, and
matches an existing dataset version in an ingestion state. Rows are committed
atomically to staging with `quarantined = true`; duplicate row numbers return
409. The source's `max_bytes` limit applies to the serialized row payloads,
and the API caps request bodies at 5 MiB. This endpoint does not validate
source-specific schemas, promote rows, or write accepted observations.
`nirapad_pipeline` can insert staging rows only for currently approved sources
and cannot modify accepted observations, indicators, alerts or audit history.
Deployments must keep external alert dispatch disabled until a separately
approved phase explicitly enables it.

Authenticated API calls use `Authorization: Bearer <session-token>`; the
database stores only the token hash and validates active, unexpired sessions.
`GET /api/me` returns the authenticated user and effective permissions.
`GET /api/changes`, `POST /api/changes`, and
`POST /api/changes/{id}/decisions` provide scoped change visibility, policy-
assigned risk/approver roles, self-approval refusal, independent approvals,
expiry, and transactional change-event/hash-chain audit. High-risk changes need
two distinct approvers; critical geography changes also require different
authorized roles. Approval moves a change to `scheduled`; no apply worker or
passkey step-up ceremony is implemented yet, so the API does not apply the
change or treat a bearer session as fresh verification.

`POST /api/field/submissions` accepts submissions from an active, user-owned
field device, scopes them to authorized geographic units, prevents duplicate
client IDs, checks the submitted base version against the latest accepted
submission, and records them as pending review or conflict. Scoped reviewers
can list and accept/reject pending or conflicted submissions; decisions are
append-only and audited. Field-device enrollment, media transfer, and a
complete server-side sync protocol remain unimplemented.
`GET` and `POST /api/recommendations` let scoped citizens submit and list
idempotent recommendations for review. These records are isolated from hazard
and index calculations. Reviewers with the `data_steward` or `admin` role can
list in-scope pending records at `GET /api/recommendations/review` and record
one append-only `reviewed` or `dismissed` decision at
`POST /api/recommendations/{id}/reviews`; submitters cannot review their own
recommendations. The web control centre exposes this review queue. Report
generation remains unimplemented.

`GET` and `POST /api/alerts` expose scoped shadow alerts. Warning alerts require
one approval and emergency alerts require two distinct approvers; requester
self-approval is refused. Approved alerts remain stored as `approved`, with no
dispatch status or external delivery path. `POST /api/alerts/{id}/decisions`
records decisions and audit entries in the same transaction.
`GET` and `POST /api/reports` provide a scoped, idempotent report queue. New
requests enqueue a transactional-outbox event; the Rust worker produces bounded
CSV or GeoJSON files from in-scope public, synthetic, or historical
observations for one unit (at most 10,000 rows and 4 MiB). CSV text fields are
escaped and prefixed against spreadsheet formula injection.
`GET /api/reports/{id}/download` requires the requesting user's active session
and returns only a completed artifact. Failed or over-limit jobs are marked
failed; PDF and XLSX are not currently supported.
`GET /api/geo/units` returns GeoJSON only for boundaries within the authenticated
user's geographic scope; the web client renders these features with MapLibre
without loading third-party basemap tiles.

