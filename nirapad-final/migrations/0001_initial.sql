CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE nirapad_schema_metadata (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    version integer NOT NULL CHECK (version > 0),
    applied_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO nirapad_schema_metadata (singleton, version) VALUES (true, 1);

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
    requested_by uuid NOT NULL REFERENCES app_users(id),
    client_id text NOT NULL CHECK (client_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    level text NOT NULL CHECK (level IN ('NORMAL', 'WATCH', 'WARNING', 'EMERGENCY')),
    status text NOT NULL CHECK (status IN ('shadow', 'pending_approval', 'approved', 'rejected', 'closed')),
    evidence jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (jsonb_typeof(evidence) = 'object'),
    UNIQUE (requested_by, client_id)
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
    approver_roles text[] NOT NULL DEFAULT '{}',
    role_diversity boolean NOT NULL DEFAULT false,
    approved_at timestamptz,
    expires_at timestamptz,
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
    role text NOT NULL,
    decision text NOT NULL CHECK (decision IN ('approve', 'reject')),
    reason text,
    decided_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (alert_id, approver_id),
    CHECK (role IN ('alert_approver', 'admin'))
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
    CHECK (client_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    CHECK (jsonb_typeof(payload) = 'object'),
    CHECK (media_sha256 IS NULL OR octet_length(media_sha256) = 32),
    UNIQUE (user_id, device_id, client_id)
);

CREATE TABLE field_reviews (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    submission_id uuid NOT NULL UNIQUE REFERENCES field_submissions(id),
    reviewer_id uuid NOT NULL REFERENCES app_users(id),
    decision text NOT NULL CHECK (decision IN ('accept', 'reject')),
    reason text NOT NULL CHECK (char_length(trim(reason)) >= 5),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE citizen_recommendations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES app_users(id),
    client_id text NOT NULL,
    unit_id uuid NOT NULL REFERENCES geographic_units(id),
    category text NOT NULL CHECK (category IN ('water', 'shelter', 'health', 'access', 'other')),
    body text NOT NULL CHECK (char_length(body) BETWEEN 10 AND 2000),
    status text NOT NULL DEFAULT 'pending_review'
        CHECK (status IN ('pending_review', 'reviewed', 'dismissed')),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (client_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    UNIQUE (user_id, client_id)
);

CREATE TABLE recommendation_reviews (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    recommendation_id uuid NOT NULL UNIQUE REFERENCES citizen_recommendations(id),
    reviewer_id uuid NOT NULL REFERENCES app_users(id),
    decision text NOT NULL CHECK (decision IN ('reviewed', 'dismissed')),
    reason text NOT NULL CHECK (char_length(trim(reason)) >= 5),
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
    request_key text NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{1,128}$'),
    format text NOT NULL     CHECK (format IN ('csv', 'geojson')),
    filters jsonb NOT NULL,
    status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    output_sha256 bytea CHECK (output_sha256 IS NULL OR octet_length(output_sha256) = 32),
    created_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    CHECK (jsonb_typeof(filters) = 'object'),
    UNIQUE (requested_by, request_key)
);

CREATE TABLE report_artifacts (
    report_id uuid PRIMARY KEY REFERENCES report_requests(id),
    content_type text NOT NULL CHECK (content_type IN ('text/csv; charset=utf-8', 'application/geo+json')),
    file_name text NOT NULL,
    content bytea NOT NULL CHECK (octet_length(content) <= 5242880),
    created_at timestamptz NOT NULL DEFAULT now()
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

CREATE FUNCTION nirapad_authenticate_session(target_token_hash bytea) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
    SELECT session.user_id
    FROM user_sessions AS session
    JOIN app_users AS user_record ON user_record.id = session.user_id
    WHERE session.token_hash = target_token_hash
      AND session.revoked_at IS NULL
      AND session.expires_at > now()
      AND user_record.active
$$;
REVOKE ALL ON FUNCTION nirapad_authenticate_session(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nirapad_authenticate_session(bytea) TO nirapad_app;

CREATE FUNCTION nirapad_user_has_any_role(target_roles text[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1
        FROM user_roles
        WHERE user_id = nirapad_current_user_id()
          AND role = ANY(target_roles)
    )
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
          AND EXISTS (
              SELECT 1
              FROM geographic_units AS target
              WHERE target.id = target_unit
                AND target.effective_from <= CURRENT_DATE
                AND (target.effective_to IS NULL OR target.effective_to > CURRENT_DATE)
          )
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

CREATE FUNCTION nirapad_validate_change_approval() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
    change_record change_requests%ROWTYPE;
    approval_count bigint;
    approval_limit integer;
BEGIN
    SELECT * INTO change_record
    FROM change_requests
    WHERE id = NEW.change_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'change not found';
    END IF;
    IF NEW.approver_id IS DISTINCT FROM nirapad_current_user_id() THEN
        RAISE EXCEPTION 'approver must match the authenticated actor';
    END IF;
    IF change_record.status <> 'submitted' THEN
        RAISE EXCEPTION 'change is not awaiting a decision';
    END IF;
    IF change_record.expires_at IS NOT NULL AND change_record.expires_at <= now() THEN
        RAISE EXCEPTION 'change approval window expired';
    END IF;
    IF NEW.approver_id = change_record.requested_by THEN
        RAISE EXCEPTION 'requester cannot decide their own change';
    END IF;
    IF NOT (NEW.role = ANY(change_record.approver_roles)) THEN
        RAISE EXCEPTION 'approver role is not permitted for this change';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM user_roles
        WHERE user_id = NEW.approver_id AND role = NEW.role
    ) THEN
        RAISE EXCEPTION 'approver does not hold the recorded role';
    END IF;
    IF NEW.decision = 'reject' AND length(trim(coalesce(NEW.reason, ''))) < 5 THEN
        RAISE EXCEPTION 'rejection reason is required';
    END IF;
    IF NEW.decision = 'approve' THEN
        approval_limit := CASE WHEN change_record.risk IN ('high', 'critical') THEN 2 ELSE 1 END;
        SELECT count(*) INTO approval_count
        FROM change_approvals
        WHERE change_id = NEW.change_id AND decision = 'approve';
        IF approval_count >= approval_limit THEN
            RAISE EXCEPTION 'required approval count already reached';
        END IF;
        IF change_record.role_diversity AND EXISTS (
            SELECT 1 FROM change_approvals
            WHERE change_id = NEW.change_id
              AND decision = 'approve'
              AND role = NEW.role
        ) THEN
            RAISE EXCEPTION 'a different approver role is required';
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER change_approvals_validate
BEFORE INSERT ON change_approvals
FOR EACH ROW EXECUTE FUNCTION nirapad_validate_change_approval();

CREATE FUNCTION nirapad_validate_field_review() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
    submission_record field_submissions%ROWTYPE;
BEGIN
    SELECT * INTO submission_record
    FROM field_submissions
    WHERE id = NEW.submission_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field submission not found';
    END IF;
    IF NEW.reviewer_id IS DISTINCT FROM nirapad_current_user_id() THEN
        RAISE EXCEPTION 'reviewer must match the authenticated actor';
    END IF;
    IF submission_record.user_id = NEW.reviewer_id THEN
        RAISE EXCEPTION 'submitter cannot review their own submission';
    END IF;
    IF submission_record.status NOT IN ('pending_review', 'conflict') THEN
        RAISE EXCEPTION 'field submission is not awaiting review';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER field_reviews_validate
BEFORE INSERT ON field_reviews
FOR EACH ROW EXECUTE FUNCTION nirapad_validate_field_review();

CREATE FUNCTION nirapad_validate_field_submission_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id
        OR NEW.device_id IS DISTINCT FROM OLD.device_id
        OR NEW.client_id IS DISTINCT FROM OLD.client_id
        OR NEW.unit_id IS DISTINCT FROM OLD.unit_id
        OR NEW.kind IS DISTINCT FROM OLD.kind
        OR NEW.observed_at IS DISTINCT FROM OLD.observed_at
        OR NEW.base_version IS DISTINCT FROM OLD.base_version
        OR NEW.payload IS DISTINCT FROM OLD.payload
        OR NEW.media_sha256 IS DISTINCT FROM OLD.media_sha256
        OR NEW.received_at IS DISTINCT FROM OLD.received_at
        OR OLD.status NOT IN ('pending_review', 'conflict')
        OR NEW.status NOT IN ('accepted', 'rejected')
        OR NOT EXISTS (
            SELECT 1
            FROM field_reviews AS review
            WHERE review.submission_id = OLD.id
              AND review.reviewer_id = nirapad_current_user_id()
              AND review.decision = CASE NEW.status
                  WHEN 'accepted' THEN 'accept'
                  ELSE 'reject'
              END
        )
    THEN
        RAISE EXCEPTION 'field submission updates may only record a final review decision';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER field_submissions_update_guard
BEFORE UPDATE ON field_submissions
FOR EACH ROW EXECUTE FUNCTION nirapad_validate_field_submission_update();

CREATE FUNCTION nirapad_validate_alert_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.unit_id IS DISTINCT FROM OLD.unit_id
        OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
        OR NEW.client_id IS DISTINCT FROM OLD.client_id
        OR NEW.level IS DISTINCT FROM OLD.level
        OR NEW.evidence IS DISTINCT FROM OLD.evidence
        OR NEW.created_at IS DISTINCT FROM OLD.created_at
        OR (OLD.status = 'pending_approval' AND NEW.status NOT IN ('approved', 'rejected'))
        OR (OLD.status IN ('shadow', 'approved', 'rejected') AND NEW.status <> 'closed')
        OR OLD.status = 'closed'
    THEN
        RAISE EXCEPTION 'alert updates may only record a valid shadow-phase decision or closure';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER alerts_update_guard
BEFORE UPDATE ON alerts
FOR EACH ROW EXECUTE FUNCTION nirapad_validate_alert_update();

CREATE FUNCTION nirapad_validate_alert_approval() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
    alert_record alerts%ROWTYPE;
    approval_count bigint;
    approval_limit integer;
BEGIN
    SELECT * INTO alert_record
    FROM alerts
    WHERE id = NEW.alert_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'alert not found';
    END IF;
    IF NEW.approver_id IS DISTINCT FROM nirapad_current_user_id() THEN
        RAISE EXCEPTION 'approver must match the authenticated actor';
    END IF;
    IF alert_record.status <> 'pending_approval' THEN
        RAISE EXCEPTION 'alert is not awaiting approval';
    END IF;
    IF alert_record.requested_by = NEW.approver_id THEN
        RAISE EXCEPTION 'alert requester cannot approve their own alert';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM user_roles
        WHERE user_id = NEW.approver_id AND role = NEW.role
    ) THEN
        RAISE EXCEPTION 'approver does not hold the recorded role';
    END IF;
    IF NEW.decision = 'reject' AND length(trim(coalesce(NEW.reason, ''))) < 5 THEN
        RAISE EXCEPTION 'rejection reason is required';
    END IF;
    IF NEW.decision = 'approve' THEN
        approval_limit := CASE alert_record.level
            WHEN 'WARNING' THEN 1
            WHEN 'EMERGENCY' THEN 2
            ELSE 0
        END;
        IF approval_limit = 0 THEN
            RAISE EXCEPTION 'this alert level is not eligible for approval';
        END IF;
        SELECT count(*) INTO approval_count
        FROM alert_approvals
        WHERE alert_id = NEW.alert_id AND decision = 'approve';
        IF approval_count >= approval_limit THEN
            RAISE EXCEPTION 'required alert approval count already reached';
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER alert_approvals_validate
BEFORE INSERT ON alert_approvals
FOR EACH ROW EXECUTE FUNCTION nirapad_validate_alert_approval();

CREATE FUNCTION nirapad_require_alert_approvals() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
    approval_count bigint;
    approval_limit integer;
BEGIN
    IF NEW.status = 'rejected' AND OLD.status <> 'rejected'
        AND NOT EXISTS (
            SELECT 1 FROM alert_approvals
            WHERE alert_id = NEW.id
              AND approver_id = nirapad_current_user_id()
              AND decision = 'reject'
        )
    THEN
        RAISE EXCEPTION 'a recorded rejection decision is required';
    END IF;
    IF NEW.status = 'approved' AND OLD.status <> 'approved' THEN
        approval_limit := CASE NEW.level
            WHEN 'WARNING' THEN 1
            WHEN 'EMERGENCY' THEN 2
            ELSE 0
        END;
        SELECT count(*) INTO approval_count
        FROM alert_approvals
        WHERE alert_id = NEW.id AND decision = 'approve';
        IF approval_limit = 0 OR approval_count < approval_limit THEN
            RAISE EXCEPTION 'alert lacks the required independent approvals';
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER alerts_require_approvals
BEFORE UPDATE OF status ON alerts
FOR EACH ROW EXECUTE FUNCTION nirapad_require_alert_approvals();

CREATE FUNCTION nirapad_validate_recommendation_review() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
    recommendation citizen_recommendations%ROWTYPE;
BEGIN
    SELECT * INTO recommendation
    FROM citizen_recommendations
    WHERE id = NEW.recommendation_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'recommendation not found';
    END IF;
    IF NEW.reviewer_id IS DISTINCT FROM nirapad_current_user_id() THEN
        RAISE EXCEPTION 'reviewer must match the authenticated actor';
    END IF;
    IF recommendation.user_id = NEW.reviewer_id THEN
        RAISE EXCEPTION 'submitter cannot review their own recommendation';
    END IF;
    IF recommendation.status <> 'pending_review' THEN
        RAISE EXCEPTION 'recommendation is not awaiting review';
    END IF;
    IF NOT nirapad_user_has_any_role(ARRAY['data_steward', 'admin']) THEN
        RAISE EXCEPTION 'recommendation review permission required';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER recommendation_reviews_validate
BEFORE INSERT ON recommendation_reviews
FOR EACH ROW EXECUTE FUNCTION nirapad_validate_recommendation_review();

CREATE FUNCTION nirapad_validate_recommendation_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id
        OR NEW.client_id IS DISTINCT FROM OLD.client_id
        OR NEW.unit_id IS DISTINCT FROM OLD.unit_id
        OR NEW.category IS DISTINCT FROM OLD.category
        OR NEW.body IS DISTINCT FROM OLD.body
        OR NEW.created_at IS DISTINCT FROM OLD.created_at
        OR OLD.status <> 'pending_review'
        OR NEW.status NOT IN ('reviewed', 'dismissed')
        OR NOT EXISTS (
            SELECT 1 FROM recommendation_reviews AS review
            WHERE review.recommendation_id = OLD.id
              AND review.reviewer_id = nirapad_current_user_id()
              AND review.decision = NEW.status
        )
    THEN
        RAISE EXCEPTION 'recommendation updates may only record a final review decision';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER recommendations_update_guard
BEFORE UPDATE ON citizen_recommendations
FOR EACH ROW EXECUTE FUNCTION nirapad_validate_recommendation_update();

CREATE TRIGGER audit_entries_no_change
BEFORE UPDATE OR DELETE ON audit_entries
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER dataset_version_events_no_change
BEFORE UPDATE OR DELETE ON dataset_version_events
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER quarantine_reviews_no_change
BEFORE UPDATE OR DELETE ON quarantine_reviews
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER field_reviews_no_change
BEFORE UPDATE OR DELETE ON field_reviews
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER alert_transitions_no_change
BEFORE UPDATE OR DELETE ON alert_transitions
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER change_events_no_change
BEFORE UPDATE OR DELETE ON change_events
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER change_approvals_no_change
BEFORE UPDATE OR DELETE ON change_approvals
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER alert_approvals_no_change
BEFORE UPDATE OR DELETE ON alert_approvals
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER recommendation_reviews_no_change
BEFORE UPDATE OR DELETE ON recommendation_reviews
FOR EACH ROW EXECUTE FUNCTION nirapad_audit_immutable();
CREATE TRIGGER report_artifacts_no_change
BEFORE UPDATE OR DELETE ON report_artifacts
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
ALTER TABLE alert_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE field_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE field_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE field_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE citizen_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE recommendation_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_approvals ENABLE ROW LEVEL SECURITY;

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
CREATE POLICY alerts_read_scope ON alerts
    FOR SELECT USING (nirapad_unit_in_scope(unit_id));
CREATE POLICY alerts_insert_actor ON alerts
    FOR INSERT WITH CHECK (
        requested_by = nirapad_current_user_id()
        AND nirapad_unit_in_scope(unit_id)
    );
CREATE POLICY alerts_update_scope ON alerts
    FOR UPDATE
    USING (nirapad_unit_in_scope(unit_id))
    WITH CHECK (nirapad_unit_in_scope(unit_id));
CREATE POLICY alert_approvals_scope ON alert_approvals
    USING (
        EXISTS (
            SELECT 1 FROM alerts AS alert
            WHERE alert.id = alert_id
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM alerts AS alert
            WHERE alert.id = alert_id
        )
    );
CREATE POLICY field_submissions_read_scope ON field_submissions
    FOR SELECT
    USING (user_id = nirapad_current_user_id() OR nirapad_unit_in_scope(unit_id));
CREATE POLICY field_submissions_insert_actor ON field_submissions
    FOR INSERT
    WITH CHECK (
        user_id = nirapad_current_user_id()
        AND nirapad_unit_in_scope(unit_id)
        AND EXISTS (
            SELECT 1 FROM field_devices AS device
            WHERE device.id = device_id
              AND device.user_id = nirapad_current_user_id()
              AND device.revoked_at IS NULL
        )
    );
CREATE POLICY field_submissions_review_update ON field_submissions
    FOR UPDATE
    USING (
        nirapad_unit_in_scope(unit_id)
        AND nirapad_user_has_any_role(ARRAY['data_steward', 'admin'])
    )
    WITH CHECK (
        nirapad_unit_in_scope(unit_id)
        AND nirapad_user_has_any_role(ARRAY['data_steward', 'admin'])
    );
CREATE POLICY field_reviews_scope ON field_reviews
    USING (
        reviewer_id = nirapad_current_user_id()
        OR EXISTS (
            SELECT 1 FROM field_submissions AS submission
            WHERE submission.id = submission_id
        )
    )
    WITH CHECK (
        reviewer_id = nirapad_current_user_id()
        AND
        EXISTS (
            SELECT 1 FROM field_submissions AS submission
            WHERE submission.id = submission_id
        )
    );
CREATE POLICY field_devices_owner ON field_devices
    USING (user_id = nirapad_current_user_id());
CREATE POLICY recommendations_read_scope ON citizen_recommendations
    FOR SELECT
    USING (user_id = nirapad_current_user_id() OR nirapad_unit_in_scope(unit_id));
CREATE POLICY recommendations_insert_owner ON citizen_recommendations
    FOR INSERT
    WITH CHECK (
        user_id = nirapad_current_user_id()
        AND nirapad_unit_in_scope(unit_id)
    );
CREATE POLICY recommendations_review_update ON citizen_recommendations
    FOR UPDATE
    USING (
        nirapad_unit_in_scope(unit_id)
        AND nirapad_user_has_any_role(ARRAY['data_steward', 'admin'])
    )
    WITH CHECK (
        nirapad_unit_in_scope(unit_id)
        AND nirapad_user_has_any_role(ARRAY['data_steward', 'admin'])
    );
CREATE POLICY recommendation_reviews_read_scope ON recommendation_reviews
    FOR SELECT
    USING (EXISTS (
        SELECT 1 FROM citizen_recommendations AS recommendation
        WHERE recommendation.id = recommendation_id
    ));
CREATE POLICY recommendation_reviews_insert_actor ON recommendation_reviews
    FOR INSERT
    WITH CHECK (
        reviewer_id = nirapad_current_user_id()
        AND nirapad_user_has_any_role(ARRAY['data_steward', 'admin'])
        AND EXISTS (
            SELECT 1 FROM citizen_recommendations AS recommendation
            WHERE recommendation.id = recommendation_id
        )
    );
CREATE POLICY report_requests_owner ON report_requests
    USING (requested_by = nirapad_current_user_id());
CREATE POLICY report_artifacts_owner ON report_artifacts
    FOR SELECT
    USING (EXISTS (
        SELECT 1 FROM report_requests AS request
        WHERE request.id = report_id
    ));
CREATE POLICY report_artifacts_worker_insert ON report_artifacts
    FOR INSERT
    WITH CHECK (EXISTS (
        SELECT 1 FROM report_requests AS request
        WHERE request.id = report_id
          AND request.requested_by = nirapad_current_user_id()
    ));
CREATE POLICY change_requests_read ON change_requests
    FOR SELECT USING (
        requested_by = nirapad_current_user_id()
        OR nirapad_user_has_any_role(ARRAY[
            'admin', 'auditor', 'data_steward', 'data_reviewer',
            'schema_steward', 'model_steward', 'geography_admin',
            'alert_approver'
        ])
    );
CREATE POLICY change_requests_insert ON change_requests
    FOR INSERT WITH CHECK (requested_by = nirapad_current_user_id());
CREATE POLICY change_requests_update ON change_requests
    FOR UPDATE
    USING (
        requested_by = nirapad_current_user_id()
        OR nirapad_user_has_any_role(ARRAY[
            'admin', 'data_steward', 'data_reviewer', 'schema_steward',
            'model_steward', 'geography_admin', 'alert_approver'
        ])
    )
    WITH CHECK (
        requested_by = nirapad_current_user_id()
        OR nirapad_user_has_any_role(ARRAY[
            'admin', 'data_steward', 'data_reviewer', 'schema_steward',
            'model_steward', 'geography_admin', 'alert_approver'
        ])
    );
CREATE POLICY change_events_scope ON change_events
    USING (
        EXISTS (
            SELECT 1 FROM change_requests AS change_request
            WHERE change_request.id = change_id
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM change_requests AS change_request
            WHERE change_request.id = change_id
        )
    );
CREATE POLICY change_approvals_scope ON change_approvals
    USING (
        EXISTS (
            SELECT 1 FROM change_requests AS change_request
            WHERE change_request.id = change_id
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM change_requests AS change_request
            WHERE change_request.id = change_id
        )
    );

GRANT SELECT ON nirapad_schema_metadata TO nirapad_app;

