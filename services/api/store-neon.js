// Phase 1 persistence path: Neon Postgres over Neon's SQL-over-HTTP endpoint (architecture section 15).
// It keeps the same in-memory model and public methods as services/api/store.js, so the server code is unchanged.
// What differs, and matters:
//  - open() is async. It runs migrations and loads the whole state once. The server must await it before listening.
//  - save() is synchronous and only marks that something changed. Changes reach Neon in batches through flush().
//    A crash can lose changes made since the last completed flush. known-risks.md records this as a Phase 0 to 1
//    decision: the Phase 1 target needs a synchronous or durably queued write path before alerts depend on it.
//  - flush() is serialised. A failed write keeps the unsent changes, which the next flush retries.
//  - The audit log is append-only in Postgres too: a trigger refuses UPDATE and DELETE.
import crypto from 'node:crypto';
import { EMPTY, RUNTIME_KEYS } from './store.js';
import { sha256 } from './auth.js';

const auditBody = (e) => {
  const { prev, hash, ...body } = e;
  return body;
};

// Numbered, append-only. A migration is never edited once applied; add a new one instead.
export const PG_MIGRATIONS = [
  {
    version: 1,
    name: 'state and append-only audit',
    statements: [
      { text: 'CREATE TABLE IF NOT EXISTS nirapad_state (key text PRIMARY KEY, value text NOT NULL)' },
      { text: 'CREATE TABLE IF NOT EXISTS nirapad_audit (id integer PRIMARY KEY, body text NOT NULL, prev text NOT NULL, hash text NOT NULL)' },
      {
        text: "CREATE OR REPLACE FUNCTION nirapad_audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit log is append-only'; END $$",
      },
      { text: 'DROP TRIGGER IF EXISTS nirapad_audit_no_change ON nirapad_audit' },
      {
        text: 'CREATE TRIGGER nirapad_audit_no_change BEFORE UPDATE OR DELETE ON nirapad_audit FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable()',
      },
    ],
  },
  {
    version: 2,
    name: 'postgis unit geometry with row-level security by scope',
    statements: [
      { text: 'CREATE EXTENSION IF NOT EXISTS postgis' },
      // Runtime role: not the owner, no BYPASSRLS, cannot log in on its own. A login role is granted membership of it.
      {
        text: `DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nirapad_app') THEN
            CREATE ROLE nirapad_app NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
          END IF;
        END $$`,
      },
      {
        text: `CREATE TABLE IF NOT EXISTS nirapad_unit_geometry (
          unit_id text PRIMARY KEY,
          district text NOT NULL,
          kind text NOT NULL,
          geom geometry NOT NULL CHECK (ST_SRID(geom) = 4326 AND ST_IsValid(geom)),
          updated_at timestamptz NOT NULL DEFAULT now()
        )`,
      },
      { text: 'CREATE INDEX IF NOT EXISTS nirapad_unit_geometry_gist ON nirapad_unit_geometry USING GIST (geom)' },
      { text: 'CREATE INDEX IF NOT EXISTS nirapad_unit_geometry_district ON nirapad_unit_geometry (district)' },
      { text: 'ALTER TABLE nirapad_unit_geometry ENABLE ROW LEVEL SECURITY' },
      { text: 'ALTER TABLE nirapad_unit_geometry FORCE ROW LEVEL SECURITY' },
      { text: 'DROP POLICY IF EXISTS unit_scope ON nirapad_unit_geometry' },
      {
        text: `CREATE POLICY unit_scope ON nirapad_unit_geometry FOR ALL TO nirapad_app
          USING (current_setting('nirapad.scope', true) = '*' OR district = current_setting('nirapad.scope', true))
          WITH CHECK (current_setting('nirapad.scope', true) = '*' OR district = current_setting('nirapad.scope', true))`,
      },
      { text: 'REVOKE ALL ON nirapad_unit_geometry FROM PUBLIC' },
      { text: 'GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_unit_geometry TO nirapad_app' },
      { text: 'GRANT USAGE ON SCHEMA public TO nirapad_app' },
      // The runtime may append to the audit log and read state; it may never delete audit history.
      { text: 'GRANT SELECT, INSERT ON nirapad_audit TO nirapad_app' },
      { text: 'GRANT SELECT, INSERT, UPDATE ON nirapad_state TO nirapad_app' },
    ],
  },
  {
    version: 3,
    name: 'job leases for the worker process',
    statements: [
      { text: `CREATE TABLE IF NOT EXISTS nirapad_leases (
        name text PRIMARY KEY,
        holder text NOT NULL,
        expires_at timestamptz NOT NULL
      )` },
      { text: 'GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_leases TO nirapad_app' },
    ],
  },
  {
    version: 4,
    name: 'users as relational rows',
    statements: [
      { text: `CREATE TABLE IF NOT EXISTS nirapad_users (
        id text PRIMARY KEY,
        email text NOT NULL UNIQUE,
        role text NOT NULL,
        geo_scope text NOT NULL,
        active boolean NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        body jsonb NOT NULL
      )` },
      { text: 'CREATE INDEX IF NOT EXISTS nirapad_users_role ON nirapad_users (role)' },
      { text: 'GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_users TO nirapad_app' },
    ],
  },
  {
    version: 5,
    name: 'sessions as relational rows',
    statements: [
      { text: `CREATE TABLE IF NOT EXISTS nirapad_sessions (
        hash text PRIMARY KEY,
        user_id text NOT NULL,
        expires_at timestamptz NOT NULL,
        body jsonb NOT NULL
      )` },
      { text: 'CREATE INDEX IF NOT EXISTS nirapad_sessions_user ON nirapad_sessions (user_id)' },
      { text: 'CREATE INDEX IF NOT EXISTS nirapad_sessions_expiry ON nirapad_sessions (expires_at)' },
      { text: 'GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_sessions TO nirapad_app' },
    ],
  },
  {
    version: 6,
    name: 'alerts and change requests as relational rows',
    statements: [
      { text: `CREATE TABLE IF NOT EXISTS nirapad_alerts (
        id text PRIMARY KEY,
        level text,
        status text,
        created_at timestamptz,
        body jsonb NOT NULL
      )` },
      { text: 'CREATE INDEX IF NOT EXISTS nirapad_alerts_status ON nirapad_alerts (status)' },
      { text: 'GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_alerts TO nirapad_app' },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_changes (
        id text PRIMARY KEY,
        type text,
        status text,
        requested_by text,
        body jsonb NOT NULL
      )` },
      { text: 'CREATE INDEX IF NOT EXISTS nirapad_changes_status ON nirapad_changes (status)' },
      { text: 'GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_changes TO nirapad_app' },
    ],
  },
  {
    version: 7,
    name: 'generic record table for the remaining collections',
    statements: [
      { text: `CREATE TABLE IF NOT EXISTS nirapad_records (
        collection text NOT NULL,
        key text NOT NULL,
        seq bigserial NOT NULL,
        body jsonb NOT NULL,
        PRIMARY KEY (collection, key)
      )` },
      { text: 'CREATE INDEX IF NOT EXISTS nirapad_records_order ON nirapad_records (collection, seq)' },
      { text: 'GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_records TO nirapad_app' },
      { text: 'GRANT USAGE, SELECT ON SEQUENCE nirapad_records_seq_seq TO nirapad_app' },
    ],
  },
  {
    version: 8,
    name: 'job queue with claims, leases and retries',
    statements: [
      { text: `CREATE TABLE IF NOT EXISTS nirapad_queue (
        id bigserial PRIMARY KEY,
        kind text NOT NULL,
        status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'done', 'dead')),
        payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        result jsonb,
        attempts integer NOT NULL DEFAULT 0,
        max_attempts integer NOT NULL DEFAULT 5,
        run_after timestamptz NOT NULL DEFAULT now(),
        claimed_by text,
        lease_until timestamptz,
        last_error text,
        dedupe_key text UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz
      )` },
      { text: 'CREATE INDEX IF NOT EXISTS nirapad_queue_ready ON nirapad_queue (status, run_after)' },
      { text: 'GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_queue TO nirapad_app' },
      { text: 'GRANT USAGE, SELECT ON SEQUENCE nirapad_queue_id_seq TO nirapad_app' },
    ],
  },
  {
    // Audit finding 4: geographic scope enforced by the database on the operational tables that hold district data.
    // The runtime role defaults to national scope ('*') because the server is the single trusted writer of the whole
    // state, and loads and flushes it. Every other connection sees only what its transaction scope allows, and no
    // scope at all means no rows. FORCE applies the policies to the table owner too.
    version: 9,
    name: 'row-level security by geographic scope on users, sessions and alerts',
    statements: [
      { text: 'ALTER TABLE nirapad_alerts ADD COLUMN IF NOT EXISTS district text' },
      { text: 'CREATE INDEX IF NOT EXISTS nirapad_alerts_district ON nirapad_alerts (district)' },
      { text: 'ALTER ROLE nirapad_app SET nirapad.scope TO \'*\'' },
      { text: 'ALTER TABLE nirapad_users ENABLE ROW LEVEL SECURITY' },
      { text: 'ALTER TABLE nirapad_users FORCE ROW LEVEL SECURITY' },
      { text: 'DROP POLICY IF EXISTS users_scope ON nirapad_users' },
      { text: `CREATE POLICY users_scope ON nirapad_users FOR ALL TO nirapad_app
        USING (current_setting('nirapad.scope', true) = '*' OR geo_scope = current_setting('nirapad.scope', true))
        WITH CHECK (current_setting('nirapad.scope', true) = '*' OR geo_scope = current_setting('nirapad.scope', true))` },
      { text: 'ALTER TABLE nirapad_sessions ENABLE ROW LEVEL SECURITY' },
      { text: 'ALTER TABLE nirapad_sessions FORCE ROW LEVEL SECURITY' },
      { text: 'DROP POLICY IF EXISTS sessions_scope ON nirapad_sessions' },
      { text: `CREATE POLICY sessions_scope ON nirapad_sessions FOR ALL TO nirapad_app
        USING (current_setting('nirapad.scope', true) = '*' OR EXISTS (
          SELECT 1 FROM nirapad_users u WHERE u.id = nirapad_sessions.user_id AND u.geo_scope = current_setting('nirapad.scope', true)))
        WITH CHECK (current_setting('nirapad.scope', true) = '*' OR EXISTS (
          SELECT 1 FROM nirapad_users u WHERE u.id = nirapad_sessions.user_id AND u.geo_scope = current_setting('nirapad.scope', true)))` },
      { text: 'ALTER TABLE nirapad_alerts ENABLE ROW LEVEL SECURITY' },
      { text: 'ALTER TABLE nirapad_alerts FORCE ROW LEVEL SECURITY' },
      { text: 'DROP POLICY IF EXISTS alerts_scope ON nirapad_alerts' },
      { text: `CREATE POLICY alerts_scope ON nirapad_alerts FOR ALL TO nirapad_app
        USING (current_setting('nirapad.scope', true) = '*' OR district = current_setting('nirapad.scope', true))
        WITH CHECK (current_setting('nirapad.scope', true) = '*' OR district = current_setting('nirapad.scope', true))` },
    ],
  },
  {
    // Audit findings 8 and 9. Fence tokens make a stale lease or claim harmless. The revision row is a compare-and-set
    // guard: every flush asserts the revision it was based on, so two application instances cannot both commit changes
    // built on the same state (a stale writer fails with a 'stale state' error and rolls its whole batch back).
    version: 10,
    name: 'lease and claim fence tokens; state revision guard',
    statements: [
      { text: 'CREATE SEQUENCE IF NOT EXISTS nirapad_fence_seq' },
      { text: 'GRANT USAGE, SELECT ON SEQUENCE nirapad_fence_seq TO nirapad_app' },
      { text: 'ALTER TABLE nirapad_leases ADD COLUMN IF NOT EXISTS fence bigint NOT NULL DEFAULT 0' },
      { text: 'ALTER TABLE nirapad_queue ADD COLUMN IF NOT EXISTS fence bigint NOT NULL DEFAULT 0' },
      { text: "INSERT INTO nirapad_state (key, value) VALUES ('revision', '0') ON CONFLICT (key) DO NOTHING" },
      { text: 'GRANT SELECT, INSERT, UPDATE ON nirapad_state TO nirapad_app' },
      { text: `CREATE OR REPLACE FUNCTION nirapad_assert_revision(expected text) RETURNS void LANGUAGE plpgsql AS $$
        BEGIN
          IF (SELECT value FROM nirapad_state WHERE key = 'revision') IS DISTINCT FROM expected THEN
            RAISE EXCEPTION 'nirapad: stale state (revision mismatch)' USING ERRCODE = 'serialization_failure';
          END IF;
          UPDATE nirapad_state SET value = (expected::bigint + 1)::text WHERE key = 'revision';
        END $$` },
      { text: 'GRANT EXECUTE ON FUNCTION nirapad_assert_revision(text) TO nirapad_app' },
    ],
  },
  {
    // Audit finding 13: the operational collections move from the generic JSONB table into dedicated relational tables.
    // Each keeps the full record in JSONB and types the fields the application filters on. Existing rows are copied from
    // nirapad_records; the old rows stay in place and are no longer read, so an application rollback keeps its data. Foreign
    // keys are DEFERRABLE and added NOT VALID: every new write is checked at commit, while legacy rows that point at a unit
    // or dataset that never existed do not block the migration. VALIDATE CONSTRAINT lists those rows for manual review.
    version: 11,
    name: 'relational tables for the operational collections',
    statements: [
      { text: `CREATE TABLE IF NOT EXISTS nirapad_quarantine (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        dataset_id text,
        status text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_quarantine TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_quarantine_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_quarantine (key, body, dataset_id, status) SELECT key, body, body->>'datasetId', body->>'status' FROM nirapad_records WHERE collection = 'quarantine' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_field_submissions (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        district text,
        status text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_field_submissions TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_field_submissions_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_field_submissions (key, body, district, status) SELECT key, body, body->>'district', body->>'status' FROM nirapad_records WHERE collection = 'fieldSubmissions' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_dataset_versions (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        dataset_id text,
        status text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_dataset_versions TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_dataset_versions_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_dataset_versions (key, body, dataset_id, status) SELECT key, body, body->>'datasetId', body->>'status' FROM nirapad_records WHERE collection = 'datasetVersions' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_outbox (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        event_type text,
        status text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_outbox TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_outbox_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_outbox (key, body, event_type, status) SELECT key, body, body->>'type', body->>'status' FROM nirapad_records WHERE collection = 'outbox' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_jobs (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        kind text,
        status text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_jobs TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_jobs_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_jobs (key, body, kind, status) SELECT key, body, body->>'kind', body->>'status' FROM nirapad_records WHERE collection = 'jobs' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_observations (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        unit_id text,
        observed_at text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_observations TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_observations_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_observations (key, body, unit_id, observed_at) SELECT key, body, COALESCE(body->>'unit_id', body->>'unitId'), COALESCE(body->>'observed_at', body->>'observedAt') FROM nirapad_records WHERE collection = 'observations' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_events (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        event_type text,
        occurred_at text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_events TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_events_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_events (key, body, event_type, occurred_at) SELECT key, body, body->>'type', body->>'at' FROM nirapad_records WHERE collection = 'events' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_readings (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        unit_id text,
        observed_at text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_readings TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_readings_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_readings (key, body, unit_id, observed_at) SELECT key, body, body->>'unit_id', body->>'observed_at' FROM nirapad_records WHERE collection = 'readings' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_warnings (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        unit_id text,
        issued_at text,
        level text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_warnings TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_warnings_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_warnings (key, body, unit_id, issued_at, level) SELECT key, body, body->>'unit_id', body->>'issued_at', body->>'level' FROM nirapad_records WHERE collection = 'warnings' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_datasets (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        status text,
        owner text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_datasets TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_datasets_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_datasets (key, body, status, owner) SELECT key, body, body->>'status', body->>'owner' FROM nirapad_records WHERE collection = 'datasets' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_units (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,
        district text,
        level text,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_units TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_units_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_units (key, body, district, level) SELECT key, body, body->>'district', body->>'level' FROM nirapad_records WHERE collection = 'units' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE TABLE IF NOT EXISTS nirapad_indicators (\n        key text PRIMARY KEY,\n        seq bigserial NOT NULL,\n        body jsonb NOT NULL\n      )` },
      { text: `GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_indicators TO nirapad_app` },
      { text: `GRANT USAGE, SELECT ON SEQUENCE nirapad_indicators_seq_seq TO nirapad_app` },
      { text: `INSERT INTO nirapad_indicators (key, body) SELECT key, body FROM nirapad_records WHERE collection = 'indicators' ORDER BY seq ON CONFLICT (key) DO NOTHING` },
      { text: `CREATE INDEX IF NOT EXISTS nirapad_units_district_idx ON nirapad_units (district)` },
      { text: `CREATE INDEX IF NOT EXISTS nirapad_field_submissions_district_idx ON nirapad_field_submissions (district)` },
      { text: `CREATE INDEX IF NOT EXISTS nirapad_quarantine_status_idx ON nirapad_quarantine (status)` },
      { text: `CREATE INDEX IF NOT EXISTS nirapad_outbox_status_idx ON nirapad_outbox (status)` },
      { text: `CREATE INDEX IF NOT EXISTS nirapad_jobs_status_idx ON nirapad_jobs (status)` },
      { text: `CREATE INDEX IF NOT EXISTS nirapad_observations_unit_id_idx ON nirapad_observations (unit_id)` },
      { text: `CREATE INDEX IF NOT EXISTS nirapad_readings_unit_id_idx ON nirapad_readings (unit_id)` },
      { text: `CREATE INDEX IF NOT EXISTS nirapad_warnings_unit_id_idx ON nirapad_warnings (unit_id)` },
      { text: `CREATE INDEX IF NOT EXISTS nirapad_dataset_versions_dataset_id_idx ON nirapad_dataset_versions (dataset_id)` },
      { text: `ALTER TABLE nirapad_readings ADD CONSTRAINT nirapad_readings_unit_id_fk FOREIGN KEY (unit_id) REFERENCES nirapad_units (key) DEFERRABLE INITIALLY DEFERRED NOT VALID` },
      { text: `ALTER TABLE nirapad_warnings ADD CONSTRAINT nirapad_warnings_unit_id_fk FOREIGN KEY (unit_id) REFERENCES nirapad_units (key) DEFERRABLE INITIALLY DEFERRED NOT VALID` },
      { text: `ALTER TABLE nirapad_indicators ADD CONSTRAINT nirapad_indicators_key_fk FOREIGN KEY (key) REFERENCES nirapad_units (key) DEFERRABLE INITIALLY DEFERRED NOT VALID` },
      { text: `ALTER TABLE nirapad_dataset_versions ADD CONSTRAINT nirapad_dataset_versions_dataset_id_fk FOREIGN KEY (dataset_id) REFERENCES nirapad_datasets (key) DEFERRABLE INITIALLY DEFERRED NOT VALID` },
    ],
  },
  {
    // Audit P2: rate limits shared by every instance. One row per bucket; see shared-limit.js.
    version: 12,
    name: 'shared rate limit buckets',
    statements: [
      { text: `CREATE TABLE IF NOT EXISTS nirapad_rate_limits (
        k text PRIMARY KEY,
        n integer NOT NULL,
        since timestamptz NOT NULL
      )` },
      { text: 'GRANT SELECT, INSERT, UPDATE, DELETE ON nirapad_rate_limits TO nirapad_app' },
    ],
  },
];

export async function migratePg(client) {
  await client.query(
    'CREATE TABLE IF NOT EXISTS nirapad_schema_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
  );
  const done = new Set((await client.query('SELECT version FROM nirapad_schema_migrations')).map((r) => Number(r.version)));
  for (const m of PG_MIGRATIONS) {
    if (done.has(m.version)) continue;
    await client.transaction([
      ...m.statements,
      { text: 'INSERT INTO nirapad_schema_migrations (version, name) VALUES ($1, $2)', params: [m.version, m.name] },
    ]);
  }
}

/**
 * Neon SQL-over-HTTP client. The endpoint is the connection host without the "-pooler" suffix, at /sql.
 * Authentication is the connection string in the Neon-Connection-String header. It is read from the environment
 * and never logged. Verify the transaction body shape and the batch headers against current Neon documentation
 * before the first production use: they are the part of this client that has not been exercised against a live project.
 */
export class NeonHttpClient {
  constructor({ connectionString, endpoint, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
    if (!connectionString) throw new Error('connectionString is required');
    this.connectionString = connectionString;
    this.endpoint = endpoint ?? `https://${new URL(connectionString).hostname.replace('-pooler', '')}/sql`;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.requests = 0;
  }

  async #post(body, extraHeaders = {}) {
    this.requests += 1;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const res = await this.fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': this.connectionString, ...extraHeaders },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      if (!res.ok) {
        const detail = (json && json.message) || text.slice(0, 200);
        throw new Error(`Neon SQL endpoint returned ${res.status}: ${detail}`);
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  async query(text, params = []) {
    const json = await this.#post({ query: text, params });
    return json?.rows ?? [];
  }

  /** Runs the statements as one serialisable transaction: all of them apply, or none do. */
  async transaction(statements) {
    if (!statements.length) return [];
    const body = statements.map((s) => ({ query: s.text, params: s.params ?? [] }));
    const json = await this.#post(body, {
      'Neon-Batch-Isolation-Level': 'Serializable',
      'Neon-Batch-Read-Only': 'false',
    });
    return Array.isArray(json) ? json : (json?.results ?? []);
  }
}

/**
 * Collections stored as rows, one table each. `key` is the row's identity; `columns` are the indexed fields the table
 * queries by. The full object is kept in `body`, so the in-memory shape is unchanged.
 */
const ROW_COLLECTIONS = {
  sessions: {
    table: 'nirapad_sessions',
    key: 'hash',
    columns: [
      { name: 'user_id', value: (x) => String(x.userId) },
      { name: 'expires_at', value: (x) => x.expires ?? null },
    ],
  },
  // Alerts are kept as an object keyed by id; approvals are held on each alert (approval records belong to their alert).
  alerts: {
    table: 'nirapad_alerts',
    key: 'id',
    map: true,
    columns: [
      { name: 'level', value: (x) => x.level ?? null },
      { name: 'status', value: (x) => x.status ?? null },
      { name: 'created_at', value: (x) => x.createdAt ?? null },
      { name: 'district', value: (x) => x.district ?? null },
    ],
  },
  // Change requests carry their own approvals, so each row is self-contained.
  changes: {
    table: 'nirapad_changes',
    key: 'id',
    columns: [
      { name: 'type', value: (x) => x.type ?? null },
      { name: 'status', value: (x) => x.status ?? null },
      { name: 'requested_by', value: (x) => x.requestedBy ?? null },
    ],
  },
};
const itemsOf = (v) => (Array.isArray(v) ? v : Object.values(v ?? {}));

const contentKey = (x) => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');

/**
 * Collections stored in the generic record table. `path` locates the value in the store, `kind` is an array or a map
 * keyed by its object key, and `keyOf` gives a record's row key (array records only). Duplicate keys are numbered.
 */
const GENERIC = {
  quarantine: { path: ['quarantine'], kind: 'array', keyOf: (x) => x.id },
  fieldSubmissions: { path: ['fieldSubmissions'], kind: 'array', keyOf: (x) => x.id },
  datasetVersions: { path: ['datasetVersions'], kind: 'array', keyOf: (x) => x.id },
  outbox: { path: ['outbox'], kind: 'array', keyOf: (x) => x.id },
  jobs: { path: ['jobs'], kind: 'array', keyOf: (x) => x.id },
  replayRuns: { path: ['replayRuns'], kind: 'array', keyOf: (x) => x.id },
  uploads: { path: ['uploads'], kind: 'array', keyOf: (x) => x.id },
  feedback: { path: ['feedback'], kind: 'array', keyOf: (x) => x.id },
  readings: { path: ['readings'], kind: 'array', keyOf: (x) => `${x.unit_id}|${x.observed_at}` },
  warnings: { path: ['warnings'], kind: 'array', keyOf: (x) => `${x.unit_id}|${x.issued_at}` },
  components: { path: ['components'], kind: 'array', keyOf: (x) => `${x.unit_id}|${x.component}|${x.data_date}` },
  observations: { path: ['observations'], kind: 'array', keyOf: (x) => x.obsId },
  events: { path: ['events'], kind: 'array', keyOf: (x) => x.eventId },
  dispatchAlerts: { path: ['dispatchAlerts'], kind: 'array', keyOf: (x) => x.id },
  dispatchTemplates: { path: ['dispatchTemplates'], kind: 'array', keyOf: (x) => x.id },
  dependencies: { path: ['dependencies'], kind: 'array', keyOf: contentKey },
  transitions: { path: ['transitions'], kind: 'array', keyOf: contentKey },
  datasets: { path: ['datasets'], kind: 'map' },
  units: { path: ['units'], kind: 'map' },
  unitState: { path: ['unitState'], kind: 'map' },
  indicators: { path: ['indicators'], kind: 'map' },
  schemas: { path: ['schemas'], kind: 'map' },
  'geo.units': { path: ['geography', 'units'], kind: 'map' },
  'geo.crosswalks': { path: ['geography', 'crosswalks'], kind: 'array', keyOf: contentKey },
  ingestionState: { path: ['ingestionState'], kind: 'map' },
  // The active model weights: one record (D3: model configuration is relational; proposals are records when they exist).
  'weights.active': { path: ['weights', 'active'], kind: 'single', key: 'active' },
};
const getPath = (o, path) => path.reduce((v, k) => (v == null ? undefined : v[k]), o);
const setPath = (o, path, value) => {
  let t = o;
  for (const k of path.slice(0, -1)) { t[k] ??= {}; t = t[k]; }
  t[path[path.length - 1]] = value;
};
/**
 * Dedicated relational tables for the operational collections (audit finding 13). Each table has a text key, a
 * sequence that keeps array order, typed columns for the fields the application filters on, and the full record in JSONB.
 */
const TABLES = {
  quarantine: { table: 'nirapad_quarantine', columns: [{ name: 'dataset_id', value: (x) => x.datasetId ?? null }, { name: 'status', value: (x) => x.status ?? null }] },
  fieldSubmissions: { table: 'nirapad_field_submissions', columns: [{ name: 'district', value: (x) => x.district ?? null }, { name: 'status', value: (x) => x.status ?? null }] },
  datasetVersions: { table: 'nirapad_dataset_versions', columns: [{ name: 'dataset_id', value: (x) => x.datasetId ?? null }, { name: 'status', value: (x) => x.status ?? null }] },
  outbox: { table: 'nirapad_outbox', columns: [{ name: 'event_type', value: (x) => x.type ?? null }, { name: 'status', value: (x) => x.status ?? null }] },
  jobs: { table: 'nirapad_jobs', columns: [{ name: 'kind', value: (x) => x.kind ?? null }, { name: 'status', value: (x) => x.status ?? null }] },
  observations: { table: 'nirapad_observations', columns: [{ name: 'unit_id', value: (x) => x.unit_id ?? x.unitId ?? null }, { name: 'observed_at', value: (x) => x.observed_at ?? x.observedAt ?? null }] },
  events: { table: 'nirapad_events', columns: [{ name: 'event_type', value: (x) => x.type ?? null }, { name: 'occurred_at', value: (x) => x.at ?? null }] },
  readings: { table: 'nirapad_readings', columns: [{ name: 'unit_id', value: (x) => x.unit_id }, { name: 'observed_at', value: (x) => x.observed_at }] },
  warnings: { table: 'nirapad_warnings', columns: [{ name: 'unit_id', value: (x) => x.unit_id }, { name: 'issued_at', value: (x) => x.issued_at }, { name: 'level', value: (x) => x.level ?? null }] },
  datasets: { table: 'nirapad_datasets', columns: [{ name: 'status', value: (x) => x.status ?? null }, { name: 'owner', value: (x) => x.owner ?? null }] },
  units: { table: 'nirapad_units', columns: [{ name: 'district', value: (x) => x.district ?? null }, { name: 'level', value: (x) => x.level ?? null }] },
  indicators: { table: 'nirapad_indicators', columns: [] },
};
for (const [name, t] of Object.entries(TABLES)) Object.assign(GENERIC[name], { table: t.table, columns: t.columns });

/** Row entries for a collection: [key, record] pairs. Duplicate array keys get a numbered suffix, so none is lost. */
function entriesFor(name, value) {
  const spec = GENERIC[name];
  if (spec.kind === 'map') return Object.entries(value ?? {});
  if (spec.kind === 'single') return value === undefined || value === null ? [] : [[spec.key, value]];
  const seen = new Map();
  return (value ?? []).map((x) => {
    let key = spec.keyOf(x);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > 1) key = `${key}#${n}`;
    return [key, x];
  });
}
/** The state row that holds a non-collection value: the geography row keeps everything except its two collections. */
const stateValueOf = (data, k) => {
  if (k === 'geography') return JSON.stringify({ ...data.geography, units: undefined, crosswalks: undefined });
  if (k === 'weights') return JSON.stringify({ ...data.weights, active: undefined });
  return JSON.stringify(data[k]);
};
const STATE_NESTED = new Set(['geography', 'weights']);

/** Raised when this instance's state is older than the database's. Nothing from the failed batch was written. */
export class StaleStateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StaleStateError';
  }
}

export class NeonStore {
  constructor(client) {
    this.client = client;
    this.data = EMPTY();
    this.persisted = {};
    this.persistedAudit = 0;
    this.queue = Promise.resolve();
    this.stats = { flushes: 0, statements: 0, failures: 0, lastFlushMs: null, lastFlushAt: null, lastError: null };
  }

  static async open(client, { migrate = true } = {}) {
    if (migrate) await migratePg(client);
    const store = new NeonStore(client);
    await store.#load();
    return store;
  }

  async #load() {
    const defaults = EMPTY();
    const rows = await this.client.query('SELECT key, value FROM nirapad_state');
    for (const r of rows) this.data[r.key] = JSON.parse(r.value);
    // The revision is the compare-and-set guard for concurrent writers (migration 10). It is not application state.
    this.revision = Number(this.data.revision ?? 0);
    delete this.data.revision;
    this.stale = false;
    const audit = await this.client.query('SELECT body, prev, hash FROM nirapad_audit ORDER BY id');
    this.data.audit = audit.map((r) => ({ ...JSON.parse(r.body), prev: r.prev, hash: r.hash }));
    for (const [k, v] of Object.entries(defaults)) if (!(k in this.data)) this.data[k] = v;
    // Users are stored as rows (migration 4). Rows are the authority. A JSON copy of users from before the migration
    // is merged in: any legacy user whose id or email is not already a row is added, and the copy is then retired.
    const legacy = Array.isArray(this.data.users) ? this.data.users : [];
    const userRows = await this.client.query('SELECT id, email, role, geo_scope, active, body FROM nirapad_users ORDER BY email');
    // jsonb arrives parsed from the PostgreSQL driver, and as text from the HTTP client; accept both.
    const userObjects = userRows.map((r) => ({ ...(typeof r.body === 'string' ? JSON.parse(r.body) : r.body), id: r.id, email: r.email, role: r.role, geoScope: r.geo_scope, active: r.active }));
    const haveId = new Set(userObjects.map((u) => u.id));
    const haveEmail = new Set(userObjects.map((u) => u.email));
    const extra = legacy.filter((u) => !haveId.has(u.id) && !haveEmail.has(u.email));
    this.data.users = [...userObjects, ...extra];
    this.usersLegacy = legacy.length > 0;
    this.persistedUsers = new Map(userObjects.map((u) => [u.id, JSON.stringify(u)]));
    // Row collections: rows are the authority; a JSON copy from before the migration is merged in once and retired.
    this.persistedRows = {};
    this.legacyRows = {};
    for (const [name, spec] of Object.entries(ROW_COLLECTIONS)) {
      const legacy = itemsOf(this.data[name]);
      const found = await this.client.query(`SELECT body FROM ${spec.table}`);
      const objects = found.map((r) => (typeof r.body === 'string' ? JSON.parse(r.body) : r.body));
      const have = new Set(objects.map((x) => x[spec.key]));
      const extra = legacy.filter((x) => !have.has(x[spec.key]));
      const all = [...objects, ...extra];
      this.data[name] = spec.map ? Object.fromEntries(all.map((x) => [x[spec.key], x])) : all;
      this.legacyRows[name] = legacy.length > 0;
      this.persistedRows[name] = new Map(objects.map((x) => [x[spec.key], JSON.stringify(x)]));
    }
    // Generic record collections: rows are the authority. A JSON copy from before the migration is merged in once.
    this.persistedGeneric = {};
    this.legacyGeneric = {};
    // What the state row holds right now, before the collections are moved out of it. A legacy geography row is
    // compared against this, so it is rewritten without its collections on the first save.
    const storedNested = Object.fromEntries([...STATE_NESTED].map((k) => [k, JSON.stringify(this.data[k] ?? null)]));
    for (const name of Object.keys(GENERIC)) {
      const spec = GENERIC[name];
      const legacyValue = getPath(this.data, spec.path);
      const legacyEntries = legacyValue == null ? [] : entriesFor(name, legacyValue);
      const found = spec.table
        ? await this.client.query(`SELECT key, body FROM ${spec.table} ORDER BY seq`)
        : await this.client.query('SELECT key, body FROM nirapad_records WHERE collection = $1 ORDER BY seq', [name]);
      const rowEntries = found.map((r) => [r.key, typeof r.body === 'string' ? JSON.parse(r.body) : r.body]);
      const haveKeys = new Set(rowEntries.map(([k]) => k));
      const extra = legacyEntries.filter(([k]) => !haveKeys.has(k));
      // Rolling deploy (audit finding 13): an instance still on the previous release writes into the generic table. Its
      // rows for a collection that now has its own table are merged once, then moved and removed on the next flush.
      let strayEntries = [];
      if (spec.table) {
        const strays = await this.client.query('SELECT key, body FROM nirapad_records WHERE collection = $1 ORDER BY seq', [name]);
        strayEntries = strays.map((r) => [r.key, typeof r.body === 'string' ? JSON.parse(r.body) : r.body])
          .filter(([k]) => !haveKeys.has(k) && !extra.some(([e]) => e === k));
      }
      const all = [...rowEntries, ...extra, ...strayEntries];
      if (spec.kind === 'single') {
        if (all.length) setPath(this.data, spec.path, all[0][1]);
      } else {
        setPath(this.data, spec.path, spec.kind === 'map' ? Object.fromEntries(all) : all.map(([, v]) => v));
      }
      this.legacyGeneric[name] = legacyEntries.length > 0 || strayEntries.length > 0;
      this.persistedGeneric[name] = new Map(rowEntries.map(([k, v]) => [k, JSON.stringify(v)]));
    }
    for (const k of this.stateKeys()) {
      this.persisted[k] = STATE_NESTED.has(k) && storedNested[k] !== 'null' ? storedNested[k] : stateValueOf(this.data, k);
    }
    this.persistedAudit = this.data.audit.length;
  }

  /** Top-level keys stored as state rows: everything except the audit log, the users table, and the collections that
   *  have their own tables. Derived from the live data, so a runtime-created property is included. */
  stateKeys() {
    return Object.keys(this.data).filter((k) => k !== 'audit' && k !== 'users' && !RUNTIME_KEYS.has(k) && !(k in ROW_COLLECTIONS) && !(k in GENERIC));
  }

  /** Discards unsaved in-memory state and loads the database's current state. Used after a stale-state rejection. */
  async reload() {
    await this.flush().catch(() => {});
    this.data = EMPTY();
    this.persisted = {};
    this.persistedAudit = 0;
    this.persistedUsers = new Map();
    this.persistedRows = {};
    this.persistedGeneric = {};
    await this.#load();
  }

  /** Synchronous, like the SQLite store. Changes are detected and written by flush(). */
  save() {}

  /** Writes every changed collection and every new audit entry in one transaction. Serialised. */
  flush() {
    // Pending blobs go to remote storage first: if that fails, no state that refers to them is written (defect H5).
    const run = this.queue.then(async () => {
      await this.data.blobs?.flushPending?.();
      return this.#flushNow();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async #flushNow() {
    const changed = [];
    // Every state key present in the live data, including any created at runtime. A key absent from `persisted`
    // compares as changed, so it is written on the next flush instead of being silently dropped.
    for (const k of this.stateKeys()) {
      const json = stateValueOf(this.data, k);
      if (json !== this.persisted[k]) changed.push([k, json]);
    }
    const auditEnd = this.data.audit.length;
    const newAudit = this.data.audit.slice(this.persistedAudit, auditEnd);
    const current = new Map();
    const userWrites = [];
    for (const u of this.data.users) {
      const json = JSON.stringify(u);
      current.set(u.id, json);
      if (this.persistedUsers.get(u.id) !== json) userWrites.push(u);
    }
    const userDeletes = [...this.persistedUsers.keys()].filter((id) => !current.has(id));
    const rowPlan = {};
    for (const [name, spec] of Object.entries(ROW_COLLECTIONS)) {
      const before = this.persistedRows[name] ?? new Map();
      const now = new Map();
      const writes = [];
      for (const x of itemsOf(this.data[name])) {
        const json = JSON.stringify(x);
        now.set(x[spec.key], json);
        if (before.get(x[spec.key]) !== json) writes.push(x);
      }
      const deletes = [...before.keys()].filter((k) => !now.has(k));
      rowPlan[name] = { spec, now, writes, deletes, legacy: this.legacyRows[name] };
    }
    const genericPlan = {};
    for (const name of Object.keys(GENERIC)) {
      const spec = GENERIC[name];
      const before = this.persistedGeneric[name] ?? new Map();
      const now = new Map();
      const writes = [];
      for (const [key, x] of entriesFor(name, getPath(this.data, spec.path))) {
        const json = JSON.stringify(x);
        now.set(key, json);
        if (before.get(key) !== json) writes.push([key, x]);
      }
      const deletes = [...before.keys()].filter((k) => !now.has(k));
      genericPlan[name] = { now, writes, deletes, legacy: this.legacyGeneric[name] };
    }
    const genericDirty = Object.values(genericPlan).some((g) => g.writes.length || g.deletes.length || g.legacy);
    const anyRows = Object.values(rowPlan).some((r) => r.writes.length || r.deletes.length || r.legacy) || genericDirty;
    if (!changed.length && !newAudit.length && !userWrites.length && !userDeletes.length && !this.usersLegacy && !anyRows) return { written: 0 };

    const rowStatements = [];
    for (const [name, { spec, writes, deletes, legacy }] of Object.entries(rowPlan)) {
      for (const x of writes) {
        const cols = spec.columns.map((c) => c.name);
        const vals = spec.columns.map((c) => c.value(x));
        const marks = cols.map((_, i) => `$${i + 2}`).join(', ');
        rowStatements.push({
          text: `INSERT INTO ${spec.table} (${spec.key}, ${cols.join(', ')}, body)
                 VALUES ($1, ${marks}, $${cols.length + 2}::jsonb)
                 ON CONFLICT (${spec.key}) DO UPDATE SET ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, body = EXCLUDED.body`,
          params: [x[spec.key], ...vals, JSON.stringify(x)],
        });
      }
      for (const k of deletes) rowStatements.push({ text: `DELETE FROM ${spec.table} WHERE ${spec.key} = $1`, params: [k] });
      if (legacy) rowStatements.push({ text: 'DELETE FROM nirapad_state WHERE key = $1', params: [name] });
    }
    const genericStatements = [];
    for (const [name, g] of Object.entries(genericPlan)) {
      const spec = GENERIC[name];
      for (const [key, x] of g.writes) {
        if (spec.table) {
          const cols = spec.columns.map((c) => c.name);
          const vals = spec.columns.map((c) => c.value(x));
          const colList = cols.map((c) => `${c}, `).join('');
          const marks = cols.map((_, i) => `$${i + 2}, `).join('');
          genericStatements.push({
            text: `INSERT INTO ${spec.table} (key, ${colList}body)
                   VALUES ($1, ${marks}$${cols.length + 2}::jsonb)
                   ON CONFLICT (key) DO UPDATE SET ${[...cols.map((c) => `${c} = EXCLUDED.${c}`), 'body = EXCLUDED.body'].join(', ')}`,
            params: [key, ...vals, JSON.stringify(x)],
          });
        } else {
          genericStatements.push({
            text: `INSERT INTO nirapad_records (collection, key, body) VALUES ($1, $2, $3::jsonb)
                   ON CONFLICT (collection, key) DO UPDATE SET body = EXCLUDED.body`,
            params: [name, key, JSON.stringify(x)],
          });
        }
      }
      for (const key of g.deletes) {
        genericStatements.push(spec.table
          ? { text: `DELETE FROM ${spec.table} WHERE key = $1`, params: [key] }
          : { text: 'DELETE FROM nirapad_records WHERE collection = $1 AND key = $2', params: [name, key] });
      }
      // A top-level collection's old state row is removed. A nested value's row is rewritten without it instead (see STATE_NESTED).
      if (g.legacy && GENERIC[name].path.length === 1) genericStatements.push({ text: 'DELETE FROM nirapad_state WHERE key = $1', params: [name] });
      // Rows left in the generic table for a collection that now has its own table were merged on load: remove them.
      if (g.legacy && GENERIC[name].table) genericStatements.push({ text: 'DELETE FROM nirapad_records WHERE collection = $1', params: [name] });
    }
    const statements = [
      ...genericStatements,
      ...rowStatements,
      ...userWrites.map((u) => ({
        text: `INSERT INTO nirapad_users (id, email, role, geo_scope, active, created_at, body)
               VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
               ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, role = EXCLUDED.role, geo_scope = EXCLUDED.geo_scope,
                 active = EXCLUDED.active, created_at = EXCLUDED.created_at, body = EXCLUDED.body`,
        params: [u.id, u.email, u.role, u.geoScope ?? '*', u.active !== false, u.createdAt ?? new Date().toISOString(), JSON.stringify(u)],
      })),
      ...userDeletes.map((id) => ({ text: 'DELETE FROM nirapad_users WHERE id = $1', params: [id] })),
      ...(this.usersLegacy ? [{ text: "DELETE FROM nirapad_state WHERE key = 'users'", params: [] }] : []),
      ...changed.map(([k, json]) => ({
        text: 'INSERT INTO nirapad_state (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
        params: [k, json],
      })),
      ...newAudit.map((e) => ({
        text: 'INSERT INTO nirapad_audit (id, body, prev, hash) VALUES ($1, $2, $3, $4)',
        params: [e.id, JSON.stringify(auditBody(e)), e.prev, e.hash],
      })),
    ];
    const t0 = Date.now();
    // The first statement asserts the revision this batch was built on. A stale instance fails here and the whole batch
    // rolls back, so two instances can never both commit changes made on the same state.
    const guarded = [{ text: 'SELECT nirapad_assert_revision($1)', params: [String(this.revision)] }, ...statements];
    try {
      await this.client.transaction(guarded);
    } catch (err) {
      this.stats.failures += 1;
      this.stats.lastError = String(err.message || err).slice(0, 300);
      if (/stale state/.test(String(err.message || err))) {
        this.stale = true;
        throw new StaleStateError('this server\'s copy of the state is out of date; its changes were not saved. Reload and retry.');
      }
      throw err;
    }
    this.revision += 1;
    for (const [k, json] of changed) this.persisted[k] = json;
    this.persistedUsers = current;
    this.usersLegacy = false;
    for (const [name, plan] of Object.entries(rowPlan)) {
      this.persistedRows[name] = plan.now;
      this.legacyRows[name] = false;
    }
    for (const [name, g] of Object.entries(genericPlan)) {
      this.persistedGeneric[name] = g.now;
      this.legacyGeneric[name] = false;
    }
    this.persistedAudit = auditEnd;
    this.stats.lastError = null; // a successful write clears the last failure, so health shows the current state
    this.stats.flushes += 1;
    this.stats.statements += statements.length;
    this.stats.lastFlushMs = Date.now() - t0;
    this.stats.lastFlushAt = new Date().toISOString();
    return { written: statements.length, ms: this.stats.lastFlushMs };
  }

  audit(actor, action, detail = {}) {
    const a = this.data.audit;
    const prev = a.length ? a[a.length - 1].hash : 'GENESIS';
    const body = { id: a.length + 1, at: new Date().toISOString(), actor, action, detail };
    a.push({ ...body, prev, hash: sha256(prev + JSON.stringify(body)) });
  }

  verifyAudit() {
    let prev = 'GENESIS';
    for (const e of this.data.audit) {
      const { prev: p, hash, ...body } = e;
      if (p !== prev) return { ok: false, brokenAt: e.id, reason: 'chain link mismatch' };
      if (sha256(prev + JSON.stringify(body)) !== hash) return { ok: false, brokenAt: e.id, reason: 'entry altered' };
      prev = hash;
    }
    return { ok: true, entries: this.data.audit.length, head: prev };
  }

  /** Backups on Neon are branches and point-in-time restore, not a local file copy. See docs/operations/runbooks/neon-restore.md. */
  backupTo() {
    throw new Error('backupTo is not available on Neon: use a Neon branch or point-in-time restore (docs/operations/runbooks/neon-restore.md)');
  }

  metrics() {
    return { ...this.stats, requests: this.client.requests };
  }

  /** Writes whatever is pending, then releases the database connection. Call before the process exits. */
  async close() {
    await this.flush();
    await this.client.close?.();
  }
}
