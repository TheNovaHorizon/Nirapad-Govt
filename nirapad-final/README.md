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

The current code computes the composite index when at least four of six
components are present and normalizes weights across those present components.
Some existing documentation describes the missing-component rule differently;
the implementation and tests, not that contradictory sentence, are the source
of truth for parity.

## Migration status

This repository is the beginning of the rewrite, not a claim of feature parity.
The first slice establishes pure domain rules, a database-backed Axum API,
restricted pipeline staging, the initial relational schema, and an independent
audit verifier. Passkey ceremonies, user sessions, complete governance APIs,
domain models, generated client bindings, all native screens, maps, reports and
batch algorithms still need to be ported and verified against the existing
tests and behavior.

| Existing capability | New home | Status |
|---|---|---|
| Composite index and alarm state transitions | `crates/domain` | Foundation implemented |
| Change approvals and dataset lifecycle | `crates/domain` | Foundation implemented |
| Audit hash-chain verifier | `crates/audit-verifier` | Implemented; format documented below |
| API, generated OpenAPI/JSON Schema | `crates/api` | Health, readiness, and restricted quarantined staging |
| PostGIS, scope policies, governed records | `migrations` | Initial schema; needs PostgreSQL integration tests |
| Passkeys, sessions, recovery, authorization | `crates/api` | Not yet ported |
| Offline sync and media checksums | `crates/mobile-core` | Foundation implemented |
| Three Android and three iOS applications | `apps/android`, `apps/ios` | Client shells only |
| Web control centre | `apps/web-control-centre` | Client shell only |
| Climate/raster pipelines and governed ingestion | `pipelines/batch` | Staging endpoint only; validation and batch algorithms not ported |
| Reports, dashboards, recommendations, subsystem models | `crates/api`, `crates/domain` | Not yet ported |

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

