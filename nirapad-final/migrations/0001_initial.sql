CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE app_users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL UNIQUE,
    display_name text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_roles (
    user_id uuid NOT NULL REFERENCES app_users(id),
    role text NOT NULL,
    PRIMARY KEY (user_id, role)
);

CREATE TABLE geographic_units (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_id uuid REFERENCES geographic_units(id),
    code text NOT NULL UNIQUE,
    name text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('state', 'district', 'block', 'village', 'ward', 'cell', 'reach')),
    boundary geometry(MultiPolygon, 4326),
    effective_from date NOT NULL,
    effective_to date,
    CHECK (effective_to IS NULL OR effective_to > effective_from)
);
CREATE INDEX geographic_units_parent_idx ON geographic_units(parent_id);
CREATE INDEX geographic_units_boundary_idx ON geographic_units USING gist(boundary);

CREATE TABLE user_scopes (
    user_id uuid NOT NULL REFERENCES app_users(id),
    unit_id uuid NOT NULL REFERENCES geographic_units(id),
    include_descendants boolean NOT NULL DEFAULT true,
    PRIMARY KEY (user_id, unit_id)
);

CREATE TABLE passkey_credentials (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES app_users(id),
    credential_id bytea NOT NULL UNIQUE,
    public_key bytea NOT NULL,
    sign_count bigint NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
    label text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz
);

CREATE TABLE user_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES app_users(id),
    token_hash bytea NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    CHECK (expires_at > created_at)
);

CREATE TABLE datasets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    unit_id uuid REFERENCES geographic_units(id),
    data_class text NOT NULL CHECK (data_class IN ('public', 'synthetic', 'historical')),
    created_by uuid NOT NULL REFERENCES app_users(id),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE dataset_versions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    dataset_id uuid NOT NULL REFERENCES datasets(id),
    version integer NOT NULL CHECK (version > 0),
    status text NOT NULL CHECK (status IN (
        'uploaded', 'scanning', 'schema_mapping', 'validation', 'quarantined',
        'ready_for_review', 'submitted', 'approved', 'processing', 'published',
        'superseded', 'rejected', 'withdrawn', 'rolled_back'
    )),
    source_sha256 bytea NOT NULL CHECK (octet_length(source_sha256) = 32),
    licence text NOT NULL,
    created_by uuid NOT NULL REFERENCES app_users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (dataset_id, version)
);

CREATE TABLE dataset_version_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    version_id uuid NOT NULL REFERENCES dataset_versions(id),
    from_state text,
    to_state text NOT NULL,
    actor_id uuid REFERENCES app_users(id),
    reason text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ingestion_staging (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    version_id uuid NOT NULL REFERENCES dataset_versions(id),
    source_id text,
    row_number bigint NOT NULL CHECK (row_number > 0),
    payload jsonb NOT NULL,
    validation_errors jsonb NOT NULL DEFAULT '[]'::jsonb,
    quarantined boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (version_id, row_number)
);

CREATE TABLE quarantine_reviews (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    staging_id uuid NOT NULL REFERENCES ingestion_staging(id),
    reviewer_id uuid NOT NULL REFERENCES app_users(id),
    decision text NOT NULL CHECK (decision IN ('retain', 'discard', 'override_requested')),
    reason text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ingestion_sources (
    id text PRIMARY KEY,
    title text NOT NULL,
    url text NOT NULL,
    licence text NOT NULL,
    format text NOT NULL CHECK (format IN ('csv', 'json', 'geojson')),
    dataset_id uuid NOT NULL REFERENCES datasets(id),
    interval_minutes integer NOT NULL CHECK (interval_minutes >= 60),
    max_bytes integer NOT NULL CHECK (max_bytes BETWEEN 1 AND 5242880),
    enabled boolean NOT NULL DEFAULT false,
    config_sha256 bytea NOT NULL CHECK (octet_length(config_sha256) = 32),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ingestion_source_approvals (
    source_id text NOT NULL REFERENCES ingestion_sources(id),
    approver_id uuid NOT NULL REFERENCES app_users(id),
    role text NOT NULL,
    config_sha256 bytea NOT NULL CHECK (octet_length(config_sha256) = 32),
    approved_at timestamptz NOT NULL,
    PRIMARY KEY (source_id, approver_id),
    UNIQUE (source_id, role),
    CHECK (role IN ('data_steward', 'geography_admin'))
);
ALTER TABLE ingestion_staging
    ADD CONSTRAINT ingestion_staging_source_fk
    FOREIGN KEY (source_id) REFERENCES ingestion_sources(id);

CREATE TABLE observations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    version_id uuid NOT NULL REFERENCES dataset_versions(id),
    unit_id uuid NOT NULL REFERENCES geographic_units(id),
    observed_at timestamptz NOT NULL,
    variable text NOT NULL,
    value double precision NOT NULL,
    unit text NOT NULL,
    provenance jsonb NOT NULL,
    data_class text NOT NULL CHECK (data_class IN ('public', 'synthetic', 'historical')),
    UNIQUE (version_id, unit_id, observed_at, variable)
);

CREATE TABLE index_weights (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    version text NOT NULL UNIQUE,
    components jsonb NOT NULL,
    approved_by uuid[] NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE indicators (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    unit_id uuid NOT NULL REFERENCES geographic_units(id),
    observed_on date NOT NULL,
    name text NOT NULL,
    value double precision,
    status text NOT NULL CHECK (status IN ('complete', 'partial', 'insufficient_data')),
    coverage double precision NOT NULL CHECK (coverage BETWEEN 0 AND 1),
    weights_version text NOT NULL,
    provenance jsonb NOT NULL,
    UNIQUE (unit_id, observed_on, name, weights_version)
);

CREATE TABLE alerts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    unit_id uuid NOT NULL REFERENCES geographic_units(id),
    level text NOT NULL CHECK (level IN ('NORMAL', 'WATCH', 'WARNING', 'EMERGENCY')),
    status text NOT NULL CHECK (status IN ('shadow', 'pending_approval', 'approved', 'rejected', 'closed')),
    evidence jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE alert_transitions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    alert_id uuid NOT NULL REFERENCES alerts(id),
    from_level text NOT NULL CHECK (from_level IN ('NORMAL', 'WATCH', 'WARNING', 'EMERGENCY')),
    to_level text NOT NULL CHECK (to_level IN ('NORMAL', 'WATCH', 'WARNING', 'EMERGENCY')),
    evidence jsonb NOT NULL,
    observed_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE change_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind text NOT NULL,
    risk text NOT NULL CHECK (risk IN ('low', 'medium', 'high', 'critical')),
    status text NOT NULL CHECK (status IN (
        'draft', 'submitted', 'scheduled', 'applied', 'verified', 'rejected',
        'withdrawn', 'expired', 'failed', 'rolled_back'
    )),
    requested_by uuid NOT NULL REFERENCES app_users(id),
    reason text NOT NULL CHECK (length(trim(reason)) >= 10),
    authority_reference text,
    payload jsonb NOT NULL,
    affected_scope uuid[] NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    effective_at timestamptz NOT NULL DEFAULT now(),
    CHECK (risk <> 'critical' OR nullif(trim(authority_reference), '') IS NOT NULL)
);

CREATE TABLE change_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    change_id uuid NOT NULL REFERENCES change_requests(id),
    actor_id uuid REFERENCES app_users(id),
    event text NOT NULL,
    detail jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE change_approvals (
    change_id uuid NOT NULL REFERENCES change_requests(id),
    approver_id uuid NOT NULL REFERENCES app_users(id),
    role text NOT NULL,
    decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
    reason text,
    decided_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (change_id, approver_id)
);

CREATE TABLE alert_approvals (
    alert_id uuid NOT NULL REFERENCES alerts(id),
    approver_id uuid NOT NULL REFERENCES app_users(id),
    decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
    reason text,
    decided_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (alert_id, approver_id)
);

CREATE TABLE field_devices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES app_users(id),
    device_key_hash bytea NOT NULL,
    registered_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);

CREATE TABLE field_submissions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES app_users(id),
    device_id uuid NOT NULL REFERENCES field_devices(id),
    client_id text NOT NULL,
    unit_id uuid NOT NULL REFERENCES geographic_units(id),
    kind text NOT NULL CHECK (kind IN ('evidence', 'correction')),
    observed_at timestamptz NOT NULL,
    base_version text,
    status text NOT NULL CHECK (status IN ('pending_review', 'conflict', 'accepted', 'rejected')),
    payload jsonb NOT NULL,
    media_sha256 bytea,
    received_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, device_id, client_id)
);

CREATE TABLE citizen_recommendations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES app_users(id),
    unit_id uuid NOT NULL REFERENCES geographic_units(id),
    category text NOT NULL,
    body text NOT NULL,
    status text NOT NULL DEFAULT 'pending_review'
        CHECK (status IN ('pending_review', 'reviewed', 'dismissed')),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind text NOT NULL,
    status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    idempotency_key text NOT NULL UNIQUE,
    payload jsonb NOT NULL,
    result jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE worker_leases (
    name text PRIMARY KEY,
    holder text NOT NULL,
    fencing_token bigint NOT NULL CHECK (fencing_token > 0),
    acquired_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CHECK (expires_at > acquired_at)
);

CREATE TABLE processing_manifests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    version_id uuid REFERENCES dataset_versions(id),
    job_id uuid REFERENCES jobs(id),
    code_version text NOT NULL,
    parameters jsonb NOT NULL,
    inputs jsonb NOT NULL,
    output_sha256 bytea CHECK (output_sha256 IS NULL OR octet_length(output_sha256) = 32),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (version_id IS NOT NULL OR job_id IS NOT NULL)
);

CREATE TABLE transactional_outbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    topic text NOT NULL,
    aggregate_id uuid NOT NULL,
    payload jsonb NOT NULL,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    available_at timestamptz NOT NULL DEFAULT now(),
    delivered_at timestamptz,
    dead_lettered_at timestamptz
);

CREATE TABLE report_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    requested_by uuid NOT NULL REFERENCES app_users(id),
    format text NOT NULL CHECK (format IN ('pdf', 'xlsx', 'csv', 'geojson')),
    filters jsonb NOT NULL,
    status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    output_sha256 bytea CHECK (output_sha256 IS NULL OR octet_length(output_sha256) = 32),
    created_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz
);

CREATE TABLE audit_entries (
    seq bigint PRIMARY KEY,
    prev_hash bytea NOT NULL CHECK (octet_length(prev_hash) = 32),
    actor text NOT NULL,
    action text NOT NULL,
    detail jsonb NOT NULL,
    hash bytea NOT NULL UNIQUE CHECK (octet_length(hash) = 32),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_head (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    seq bigint NOT NULL DEFAULT 0,
    hash bytea NOT NULL DEFAULT decode(repeat('00', 32), 'hex')
);
INSERT INTO audit_head(singleton) VALUES (true);

CREATE TABLE audit_checkpoints (
    seq bigint PRIMARY KEY,
    hash bytea NOT NULL CHECK (octet_length(hash) = 32),
    created_at timestamptz NOT NULL DEFAULT now(),
    external_reference text
);

CREATE FUNCTION nirapad_current_user_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE AS $$
    SELECT nullif(current_setting('nirapad.user_id', true), '')::uuid
$$;

CREATE FUNCTION nirapad_unit_in_scope(target_unit uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
    WITH RECURSIVE ancestors(id, parent_id, distance) AS (
        SELECT id, parent_id, 0 FROM geographic_units WHERE id = target_unit
        UNION ALL
        SELECT parent.id, parent.parent_id, ancestors.distance + 1
        FROM geographic_units AS parent
        JOIN ancestors ON ancestors.parent_id = parent.id
    )
    SELECT EXISTS (
        SELECT 1
        FROM user_scopes AS scope
        JOIN ancestors ON ancestors.id = scope.unit_id
        WHERE scope.user_id = nirapad_current_user_id()
          AND (ancestors.distance = 0 OR scope.include_descendants)
    )
$$;

CREATE FUNCTION nirapad_source_is_approved(target_source text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1
        FROM ingestion_sources AS source
        JOIN ingestion_source_approvals AS approval
          ON approval.source_id = source.id
         AND approval.config_sha256 = source.config_sha256
        WHERE source.id = target_source
          AND source.enabled
        GROUP BY source.id
        HAVING count(DISTINCT approval.approver_id) = 2
           AND count(DISTINCT approval.role) = 2
    )
$$;

CREATE FUNCTION nirapad_audit_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit entries are append-only';
END
$$;
CREATE TRIGGER audit_entries_no_change
BEFORE UPDATE OR DELETE ON audit_entries
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER dataset_version_events_no_change
BEFORE UPDATE OR DELETE ON dataset_version_events
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER quarantine_reviews_no_change
BEFORE UPDATE OR DELETE ON quarantine_reviews
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER alert_transitions_no_change
BEFORE UPDATE OR DELETE ON alert_transitions
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER change_events_no_change
BEFORE UPDATE OR DELETE ON change_events
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();

ALTER TABLE geographic_units ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE passkey_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE datasets ENABLE ROW LEVEL SECURITY;
ALTER TABLE dataset_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingestion_staging ENABLE ROW LEVEL SECURITY;
ALTER TABLE observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE indicators ENABLE ROW LEVEL SECURITY;
ALTER TABLE alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE field_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE citizen_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY geographic_units_scope ON geographic_units
    USING (nirapad_unit_in_scope(id));
CREATE POLICY app_users_self ON app_users
    USING (id = nirapad_current_user_id());
CREATE POLICY user_roles_self ON user_roles
    USING (user_id = nirapad_current_user_id());
CREATE POLICY user_scopes_self ON user_scopes
    USING (user_id = nirapad_current_user_id());
CREATE POLICY passkeys_self ON passkey_credentials
    USING (user_id = nirapad_current_user_id());
CREATE POLICY sessions_self ON user_sessions
    USING (user_id = nirapad_current_user_id());
CREATE POLICY datasets_scope ON datasets
    USING (unit_id IS NULL OR nirapad_unit_in_scope(unit_id));
CREATE POLICY datasets_pipeline_scope ON datasets
    FOR SELECT TO nirapad_pipeline
    USING (
        EXISTS (
            SELECT 1 FROM ingestion_sources AS source
            WHERE source.dataset_id = datasets.id
              AND nirapad_source_is_approved(source.id)
        )
    );
CREATE POLICY dataset_versions_scope ON dataset_versions
    USING (
        EXISTS (
            SELECT 1 FROM datasets AS dataset
            WHERE dataset.id = dataset_id
              AND (dataset.unit_id IS NULL OR nirapad_unit_in_scope(dataset.unit_id))
        )
    );
CREATE POLICY dataset_versions_pipeline_scope ON dataset_versions
    FOR SELECT TO nirapad_pipeline
    USING (
        EXISTS (
            SELECT 1 FROM ingestion_sources AS source
            WHERE source.dataset_id = dataset_versions.dataset_id
              AND nirapad_source_is_approved(source.id)
        )
    );
CREATE POLICY ingestion_staging_app_scope ON ingestion_staging
    TO nirapad_app
    USING (
        EXISTS (
            SELECT 1
            FROM dataset_versions AS version
            JOIN datasets AS dataset ON dataset.id = version.dataset_id
            WHERE version.id = version_id
              AND (dataset.unit_id IS NULL OR nirapad_unit_in_scope(dataset.unit_id))
        )
    );
CREATE POLICY ingestion_staging_pipeline_insert ON ingestion_staging
    FOR INSERT TO nirapad_pipeline
    WITH CHECK (
        source_id IS NOT NULL
        AND EXISTS (
            SELECT 1
            FROM ingestion_sources AS source
            JOIN dataset_versions AS version ON version.dataset_id = source.dataset_id
            WHERE source.id = source_id
              AND version.id = version_id
              AND nirapad_source_is_approved(source.id)
        )
    );
CREATE POLICY observations_scope ON observations
    USING (nirapad_unit_in_scope(unit_id));
CREATE POLICY indicators_scope ON indicators
    USING (nirapad_unit_in_scope(unit_id));
CREATE POLICY alerts_scope ON alerts
    USING (nirapad_unit_in_scope(unit_id));
CREATE POLICY field_submissions_scope ON field_submissions
    USING (user_id = nirapad_current_user_id() OR nirapad_unit_in_scope(unit_id));
CREATE POLICY recommendations_scope ON citizen_recommendations
    USING (user_id = nirapad_current_user_id() OR nirapad_unit_in_scope(unit_id));
CREATE POLICY report_requests_owner ON report_requests
    USING (requested_by = nirapad_current_user_id());

