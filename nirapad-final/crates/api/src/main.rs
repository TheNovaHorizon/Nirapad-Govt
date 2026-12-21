use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{CONTENT_DISPOSITION, CONTENT_TYPE},
    },
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::{DateTime, Duration, Utc};
use nirapad_domain::{AuditEntry, Risk, can, permissions_for};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Row, Transaction};
use std::{collections::HashSet, env, net::SocketAddr};
use subtle::ConstantTimeEq;
use tower_http::{timeout::TimeoutLayer, trace::TraceLayer};
use tracing_subscriber::EnvFilter;
use utoipa::OpenApi;
use uuid::Uuid;

const MAX_INGESTION_BODY_BYTES: usize = 5 * 1024 * 1024;
const MAX_INGESTION_ROWS: usize = 1_000;
const MAX_REPORT_BYTES: usize = 4 * 1024 * 1024;
const MAX_REPORT_ROWS: i64 = 10_000;

#[derive(Clone)]
struct AppState {
    db: PgPool,
    pipeline_db: PgPool,
    pipeline_token_hash: [u8; 32],
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct HealthResponse {
    status: &'static str,
    phase: &'static str,
    dispatch_enabled: bool,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct ReadinessResponse {
    status: &'static str,
    database: &'static str,
    pipeline_database: &'static str,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
struct ApiErrorBody {
    code: &'static str,
    message: &'static str,
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: &'static str,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(ApiErrorBody {
                code: self.code,
                message: self.message,
            }),
        )
            .into_response()
    }
}

impl ApiError {
    fn new(status: StatusCode, code: &'static str, message: &'static str) -> Self {
        Self {
            status,
            code,
            message,
        }
    }

    fn dependency_unavailable() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "dependency_unavailable",
            "A required service is unavailable",
        )
    }
}

#[derive(Debug, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct IngestionBatch {
    rows: Vec<IngestionRow>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct IngestionRow {
    row_number: i64,
    payload: serde_json::Value,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct IngestionResponse {
    staged: usize,
    quarantined: bool,
}

struct AuthSession {
    user_id: Uuid,
    roles: Vec<String>,
    transaction: Transaction<'static, Postgres>,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct UserResponse {
    id: Uuid,
    roles: Vec<String>,
    permissions: Vec<String>,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, JsonSchema, utoipa::ToSchema)]
enum ChangeKind {
    #[serde(rename = "dataset.publish")]
    DatasetPublish,
    #[serde(rename = "weights.update")]
    WeightsUpdate,
    #[serde(rename = "geography.update")]
    GeographyUpdate,
    #[serde(rename = "alert.approve")]
    AlertApproval,
}

impl ChangeKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::DatasetPublish => "dataset.publish",
            Self::WeightsUpdate => "weights.update",
            Self::GeographyUpdate => "geography.update",
            Self::AlertApproval => "alert.approve",
        }
    }

    fn policy(self) -> (Risk, &'static [&'static str], bool) {
        match self {
            Self::DatasetPublish => (Risk::High, &["data_reviewer"], false),
            Self::WeightsUpdate => (Risk::High, &["model_steward"], false),
            Self::GeographyUpdate => (
                Risk::Critical,
                &["geography_admin", "data_steward"],
                true,
            ),
            Self::AlertApproval => (Risk::High, &["alert_approver"], false),
        }
    }
}

#[derive(Debug, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct ChangeSubmission {
    kind: ChangeKind,
    reason: String,
    authority_reference: Option<String>,
    payload: serde_json::Value,
    affected_scope: Vec<Uuid>,
    effective_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct ChangeResponse {
    id: Uuid,
    kind: String,
    risk: String,
    status: String,
    requested_by: Uuid,
    reason: String,
    authority_reference: Option<String>,
    payload: serde_json::Value,
    affected_scope: Vec<Uuid>,
    approver_roles: Vec<String>,
    role_diversity: bool,
    effective_at: DateTime<Utc>,
    created_at: DateTime<Utc>,
    approval_count: i64,
    approvals_required: i64,
}

#[derive(Debug, Clone, Copy, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum ChangeDecision {
    Approve,
    Reject,
}

#[derive(Debug, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct ChangeDecisionInput {
    decision: ChangeDecision,
    reason: Option<String>,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct ChangeDecisionResponse {
    id: Uuid,
    status: String,
    approval_count: i64,
    approvals_required: i64,
}

#[derive(Debug, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct FieldSubmissionInput {
    device_id: Uuid,
    client_id: String,
    unit_id: Uuid,
    kind: FieldSubmissionKind,
    observed_at: DateTime<Utc>,
    base_version: Option<Uuid>,
    payload: serde_json::Value,
    media_sha256: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum FieldSubmissionKind {
    Evidence,
    Correction,
}

impl FieldSubmissionKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Evidence => "evidence",
            Self::Correction => "correction",
        }
    }
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct FieldSubmissionResponse {
    id: Uuid,
    status: String,
    current_version: Option<Uuid>,
    duplicate: bool,
}

#[derive(Debug, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum FieldReviewDecision {
    Accept,
    Reject,
}

#[derive(Debug, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct FieldReviewInput {
    decision: FieldReviewDecision,
    reason: String,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct FieldReviewResponse {
    submission_id: Uuid,
    status: String,
    reviewer_id: Uuid,
    created_at: DateTime<Utc>,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct FieldSubmissionRecord {
    id: Uuid,
    device_id: Uuid,
    unit_id: Uuid,
    kind: String,
    observed_at: DateTime<Utc>,
    base_version: Option<String>,
    status: String,
    payload: serde_json::Value,
    media_sha256: Option<String>,
    received_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct RecommendationInput {
    client_id: String,
    unit_id: Uuid,
    category: String,
    body: String,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct RecommendationResponse {
    id: Uuid,
    unit_id: Uuid,
    category: String,
    body: String,
    status: String,
    created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum RecommendationReviewDecision {
    Reviewed,
    Dismissed,
}

impl RecommendationReviewDecision {
    fn as_str(self) -> &'static str {
        match self {
            Self::Reviewed => "reviewed",
            Self::Dismissed => "dismissed",
        }
    }
}

#[derive(Debug, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct RecommendationReviewInput {
    decision: RecommendationReviewDecision,
    reason: String,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct RecommendationReviewResponse {
    recommendation_id: Uuid,
    status: String,
    reviewed_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, Deserialize, JsonSchema, utoipa::ToSchema)]
enum AlertProposalLevel {
    #[serde(rename = "WATCH")]
    Watch,
    #[serde(rename = "WARNING")]
    Warning,
    #[serde(rename = "EMERGENCY")]
    Emergency,
}

impl AlertProposalLevel {
    fn as_str(self) -> &'static str {
        match self {
            Self::Watch => "WATCH",
            Self::Warning => "WARNING",
            Self::Emergency => "EMERGENCY",
        }
    }

    fn required_approvals(self) -> i64 {
        match self {
            Self::Watch => 0,
            Self::Warning => 1,
            Self::Emergency => 2,
        }
    }
}

#[derive(Debug, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct AlertProposalInput {
    client_id: String,
    unit_id: Uuid,
    level: AlertProposalLevel,
    evidence: serde_json::Value,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct AlertResponse {
    id: Uuid,
    unit_id: Uuid,
    requested_by: Uuid,
    level: String,
    status: String,
    evidence: serde_json::Value,
    created_at: DateTime<Utc>,
    approval_count: i64,
    approvals_required: i64,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct AlertDecisionResponse {
    id: Uuid,
    status: String,
    approval_count: i64,
    approvals_required: i64,
}

#[derive(Debug, Clone, Copy, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
enum ReportFormat {
    Csv,
    Geojson,
}

impl ReportFormat {
    fn as_str(self) -> &'static str {
        match self {
            Self::Csv => "csv",
            Self::Geojson => "geojson",
        }
    }
}

#[derive(Debug, Deserialize, JsonSchema, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
struct ReportRequestInput {
    request_key: String,
    format: ReportFormat,
    filters: serde_json::Value,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct ReportResponse {
    id: Uuid,
    format: String,
    filters: serde_json::Value,
    status: String,
    output_sha256: Option<String>,
    created_at: DateTime<Utc>,
    completed_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct UnitFeatureCollection {
    #[serde(rename = "type")]
    feature_type: &'static str,
    features: Vec<UnitFeature>,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct UnitFeature {
    #[serde(rename = "type")]
    feature_type: &'static str,
    id: Uuid,
    geometry: serde_json::Value,
    properties: UnitProperties,
}

#[derive(Debug, Serialize, JsonSchema, utoipa::ToSchema)]
struct UnitProperties {
    code: String,
    name: String,
    kind: String,
}

#[utoipa::path(
    get,
    path = "/api/geo/units",
    responses(
        (status = 200, description = "GeoJSON boundaries for units in the authenticated user's scope", body = UnitFeatureCollection),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Public-data read permission required", body = ApiErrorBody)
    )
)]
async fn list_geographic_units(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<UnitFeatureCollection>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    if !has_permission(&session.roles, "read:public") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Public-data read permission required",
        ));
    }
    let rows = sqlx::query!(
        r#"
        SELECT id, code, name, kind, ST_AsGeoJSON(boundary) AS geometry
        FROM geographic_units
        WHERE boundary IS NOT NULL
          AND effective_from <= CURRENT_DATE
          AND (effective_to IS NULL OR effective_to > CURRENT_DATE)
          AND nirapad_unit_in_scope(id)
        ORDER BY code
        LIMIT 2_000
        "#
    )
    .fetch_all(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "scoped geographic units could not be loaded");
        ApiError::dependency_unavailable()
    })?;
    let mut features = Vec::with_capacity(rows.len());
    for row in rows {
        let geometry = row.geometry.ok_or_else(|| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "invalid_geographic_data",
                "Geographic boundary data is invalid",
            )
        })?;
        let geometry: serde_json::Value = serde_json::from_str(&geometry).map_err(|error| {
            tracing::error!(error = %error, unit_id = %row.id, "geographic boundary JSON is invalid");
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "invalid_geographic_data",
                "Geographic boundary data is invalid",
            )
        })?;
        features.push(UnitFeature {
            feature_type: "Feature",
            id: row.id,
            geometry,
            properties: UnitProperties {
                code: row.code,
                name: row.name,
                kind: row.kind,
            }
        });
    }
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "geographic-unit transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(UnitFeatureCollection {
        feature_type: "FeatureCollection",
        features,
    }))
}

async fn authenticated_session(
    pool: &PgPool,
    headers: &HeaderMap,
) -> Result<AuthSession, ApiError> {
    let token = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            ApiError::new(StatusCode::UNAUTHORIZED, "authentication_required", "Sign-in required")
        })?;
    let token_hash: [u8; 32] = Sha256::digest(token.as_bytes()).into();
    let row = sqlx::query!(
        "SELECT nirapad_authenticate_session($1) AS user_id",
        &token_hash[..]
    )
    .fetch_one(pool)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "session verification failed");
        ApiError::dependency_unavailable()
    })?;
    let user_id = row.user_id.ok_or_else(|| {
        ApiError::new(StatusCode::UNAUTHORIZED, "authentication_required", "Sign-in required")
    })?;

    let mut transaction = pool.begin().await.map_err(|error| {
        tracing::error!(error = %error, "authenticated transaction could not start");
        ApiError::dependency_unavailable()
    })?;
    sqlx::query!(
        "SELECT set_config('nirapad.user_id', $1, true) AS value",
        user_id.to_string()
    )
    .fetch_one(&mut *transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "database user scope could not be established");
        ApiError::dependency_unavailable()
    })?;
    let rows = sqlx::query!(
        "SELECT role FROM user_roles WHERE user_id = $1 ORDER BY role",
        user_id
    )
    .fetch_all(&mut *transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "user roles could not be loaded");
        ApiError::dependency_unavailable()
    })?;

    Ok(AuthSession {
        user_id,
        roles: rows.into_iter().map(|row| row.role).collect(),
        transaction,
    })
}

fn has_permission(roles: &[String], permission: &str) -> bool {
    roles.iter().any(|role| can(role, permission))
}

fn approval_requirement(risk: Risk) -> i64 {
    risk.required_approvals() as i64
}

fn risk_name(risk: Risk) -> &'static str {
    match risk {
        Risk::Low => "low",
        Risk::Medium => "medium",
        Risk::High => "high",
        Risk::Critical => "critical",
    }
}

async fn append_audit_entry(
    transaction: &mut Transaction<'_, Postgres>,
    actor_id: Uuid,
    action: &str,
    detail: serde_json::Value,
) -> Result<(), ApiError> {
    let head = sqlx::query!("SELECT seq, hash FROM audit_head WHERE singleton = true FOR UPDATE")
        .fetch_one(&mut **transaction)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "audit head could not be locked");
            ApiError::dependency_unavailable()
        })?;
    let seq = head.seq.checked_add(1).ok_or_else(|| {
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "audit_sequence_exhausted",
            "Audit ledger is unavailable",
        )
    })?;
    let previous_hash = hex::encode(head.hash);
    let actor = actor_id.to_string();
    let hash = AuditEntry::calculate_hash(seq as u64, &previous_hash, &actor, action, &detail)
        .map_err(|_| ApiError::dependency_unavailable())?;
    let previous_hash = hex::decode(previous_hash).map_err(|_| ApiError::dependency_unavailable())?;
    let hash_bytes = hex::decode(hash).map_err(|_| ApiError::dependency_unavailable())?;
    sqlx::query!(
        r#"
        INSERT INTO audit_entries (seq, prev_hash, actor, action, detail, hash)
        VALUES ($1, $2, $3, $4, $5, $6)
        "#,
        seq,
        previous_hash,
        actor,
        action,
        detail,
        hash_bytes.clone()
    )
    .execute(&mut **transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "audit entry could not be appended");
        ApiError::dependency_unavailable()
    })?;
    sqlx::query!(
        "UPDATE audit_head SET seq = $1, hash = $2 WHERE singleton = true",
        seq,
        hash_bytes
    )
    .execute(&mut **transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "audit head could not be advanced");
        ApiError::dependency_unavailable()
    })?;
    Ok(())
}

async fn verify_schema_contract(pool: &PgPool) -> anyhow::Result<()> {
    let version = sqlx::query!(
        "SELECT version FROM nirapad_schema_metadata WHERE singleton = true"
    )
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| anyhow::anyhow!("database schema metadata is missing"))?;
    if version.version != 1 {
        anyhow::bail!(
            "database schema version {} does not match server version 1",
            version.version
        );
    }

    let rls = sqlx::query!(
        r#"
        SELECT count(*)::bigint AS "missing!"
        FROM (VALUES
            ('app_users'), ('user_roles'), ('user_scopes'), ('passkey_credentials'),
            ('user_sessions'), ('geographic_units'), ('datasets'), ('dataset_versions'),
            ('ingestion_staging'), ('observations'), ('indicators'), ('alerts'),
            ('alert_approvals'), ('field_devices'), ('field_submissions'), ('field_reviews'),
            ('citizen_recommendations'), ('recommendation_reviews'), ('report_requests'),
            ('report_artifacts'),
            ('change_requests'), ('change_events'), ('change_approvals')
        ) AS governed(name)
        LEFT JOIN pg_namespace AS namespace ON namespace.nspname = 'public'
        LEFT JOIN pg_class AS table_record
            ON table_record.relname = governed.name
           AND table_record.relnamespace = namespace.oid
        WHERE table_record.oid IS NULL
           OR table_record.relrowsecurity IS DISTINCT FROM true
        "#
    )
    .fetch_one(pool)
    .await?;
    if rls.missing != 0 {
        anyhow::bail!("row-level security is missing on {} required tables", rls.missing);
    }
    Ok(())
}

#[utoipa::path(
    get,
    path = "/api/health",
    responses(
        (status = 200, description = "Process health", body = HealthResponse)
    )
)]
async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        phase: "0",
        dispatch_enabled: false,
    })
}

#[utoipa::path(
    get,
    path = "/api/ready",
    responses(
        (status = 200, description = "Database is ready", body = ReadinessResponse),
        (status = 503, description = "Database is unavailable", body = ApiErrorBody)
    )
)]
async fn readiness(State(state): State<AppState>) -> Result<Json<ReadinessResponse>, ApiError> {
    sqlx::query!("SELECT 1 AS value")
        .fetch_one(&state.db)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "readiness database check failed");
            ApiError::dependency_unavailable()
        })?;
    sqlx::query!("SELECT 1 AS value")
        .fetch_one(&state.pipeline_db)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "readiness pipeline database check failed");
            ApiError::dependency_unavailable()
        })?;
    Ok(Json(ReadinessResponse {
        status: "ready",
        database: "connected",
        pipeline_database: "connected",
    }))
}

#[utoipa::path(
    get,
    path = "/api/me",
    responses(
        (status = 200, description = "Authenticated user and effective permissions", body = UserResponse),
        (status = 401, description = "Authentication required", body = ApiErrorBody)
    )
)]
async fn current_user(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<UserResponse>, ApiError> {
    let session = authenticated_session(&state.db, &headers).await?;
    let permissions = session
        .roles
        .iter()
        .flat_map(|role| permissions_for(role).iter().copied())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .map(str::to_owned)
        .collect();
    let response = UserResponse {
        id: session.user_id,
        roles: session.roles,
        permissions,
    };
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "authenticated transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(response))
}

#[utoipa::path(
    get,
    path = "/api/changes",
    responses(
        (status = 200, description = "Visible governed change requests", body = [ChangeResponse]),
        (status = 401, description = "Authentication required", body = ApiErrorBody)
    )
)]
async fn list_changes(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ChangeResponse>>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    let rows = sqlx::query!(
        r#"
        SELECT
            change_request.id,
            change_request.kind,
            change_request.risk,
            change_request.status,
            change_request.requested_by,
            change_request.reason,
            change_request.authority_reference,
            change_request.payload,
            change_request.affected_scope,
            change_request.approver_roles,
            change_request.role_diversity,
            change_request.effective_at,
            change_request.created_at,
            (
                SELECT count(*)::bigint
                FROM change_approvals AS approval
                WHERE approval.change_id = change_request.id
                  AND approval.decision = 'approve'
            ) AS "approval_count!"
        FROM change_requests AS change_request
        ORDER BY change_request.created_at DESC
        LIMIT 100
        "#
    )
    .fetch_all(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "change requests could not be listed");
        ApiError::dependency_unavailable()
    })?;
    let changes = rows
        .into_iter()
        .map(|row| ChangeResponse {
            id: row.id,
            kind: row.kind,
            approvals_required: required_approvals_for_name(&row.risk),
            risk: row.risk,
            status: row.status,
            requested_by: row.requested_by,
            reason: row.reason,
            authority_reference: row.authority_reference,
            payload: row.payload,
            affected_scope: row.affected_scope,
            approver_roles: row.approver_roles,
            role_diversity: row.role_diversity,
            effective_at: row.effective_at,
            created_at: row.created_at,
            approval_count: row.approval_count,
        })
        .collect();
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "change-list transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(changes))
}

fn required_approvals_for_name(risk: &str) -> i64 {
    match risk {
        "high" | "critical" => 2,
        _ => 1,
    }
}

#[utoipa::path(
    post,
    path = "/api/changes",
    request_body = ChangeSubmission,
    responses(
        (status = 201, description = "Submitted governed change request", body = ChangeResponse),
        (status = 400, description = "Invalid change request", body = ApiErrorBody),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Change submission permission required", body = ApiErrorBody),
        (status = 503, description = "Database is unavailable", body = ApiErrorBody)
    )
)]
async fn submit_change(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<ChangeSubmission>,
) -> Result<(StatusCode, Json<ChangeResponse>), ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    if !has_permission(&session.roles, "change:submit") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Change submission permission required",
        ));
    }
    let (risk, approver_roles, role_diversity) = input.kind.policy();
    let validated = nirapad_domain::ChangeRequest::new(
        session.user_id.to_string(),
        risk,
        input.reason.clone(),
        input.authority_reference.clone(),
        role_diversity,
    )
    .map_err(|error| match error {
        nirapad_domain::GovernanceError::ReasonRequired
        | nirapad_domain::GovernanceError::AuthorityReferenceRequired => ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_change_request",
            "A valid reason and required authority reference must be provided",
        ),
        _ => ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_change_request",
            "The change request is invalid",
        ),
    })?;
    if !input.payload.is_object()
        || input.reason.chars().count() > 1_000
        || input.affected_scope.len() > 128
        || input
            .authority_reference
            .as_ref()
            .is_some_and(|reference| reference.chars().count() > 500)
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_change_request",
            "Change request fields exceed their allowed shape or size",
        ));
    }
    let effective_at = input.effective_at.unwrap_or_else(Utc::now);
    if effective_at < Utc::now() - Duration::minutes(1) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_effective_time",
            "The effective time cannot be in the past",
        ));
    }
    for unit_id in &input.affected_scope {
        let scope = sqlx::query!(
            "SELECT nirapad_unit_in_scope($1) AS allowed",
            unit_id
        )
        .fetch_one(&mut *session.transaction)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "change scope could not be checked");
            ApiError::dependency_unavailable()
        })?;
        if !scope.allowed.unwrap_or(false) {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "scope_denied",
                "The change request includes a unit outside your assigned scope",
            ));
        }
    }
    let approver_roles = approver_roles
        .iter()
        .map(|role| (*role).to_owned())
        .collect::<Vec<_>>();
    let reason = validated.reason.trim().to_owned();
    let authority_reference = input
        .authority_reference
        .map(|reference| reference.trim().to_owned())
        .filter(|reference| !reference.is_empty());
    let expires_at = Utc::now() + Duration::days(7);
    let row = sqlx::query!(
        r#"
        INSERT INTO change_requests (
            kind, risk, status, requested_by, reason, authority_reference,
            payload, affected_scope, approver_roles, role_diversity,
            effective_at, expires_at
        )
        VALUES ($1, $2, 'submitted', $3, $4, $5, $6, $7, $8, $9, $10, $11)
        RETURNING id, created_at
        "#,
        input.kind.as_str(),
        risk_name(risk),
        session.user_id,
        reason.as_str(),
        authority_reference.as_deref(),
        input.payload.clone(),
        &input.affected_scope,
        &approver_roles,
        role_diversity,
        effective_at.clone(),
        expires_at
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "change request could not be stored");
        ApiError::dependency_unavailable()
    })?;
    let detail = serde_json::json!({
        "kind": input.kind.as_str(),
        "risk": risk_name(risk),
        "effective_at": effective_at.to_rfc3339(),
        "scope": input.affected_scope.clone(),
    });
    sqlx::query!(
        "INSERT INTO change_events (change_id, actor_id, event, detail) VALUES ($1, $2, 'submit', $3)",
        row.id,
        session.user_id,
        detail
    )
    .execute(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "change event could not be recorded");
        ApiError::dependency_unavailable()
    })?;
    append_audit_entry(
        &mut session.transaction,
        session.user_id,
        "change.submit",
        serde_json::json!({"change_id": row.id, "kind": input.kind.as_str(), "risk": risk_name(risk)}),
    )
    .await?;
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "change request transaction could not commit");
        ApiError::dependency_unavailable()
    })?;

    Ok((
        StatusCode::CREATED,
        Json(ChangeResponse {
            id: row.id,
            kind: input.kind.as_str().to_owned(),
            risk: risk_name(risk).to_owned(),
            status: "submitted".to_owned(),
            requested_by: session.user_id,
            reason,
            authority_reference,
            payload: input.payload,
            affected_scope: input.affected_scope,
            approver_roles,
            role_diversity,
            effective_at,
            created_at: row.created_at,
            approval_count: 0,
            approvals_required: approval_requirement(risk),
        }),
    ))
}

#[utoipa::path(
    post,
    path = "/api/changes/{id}/decisions",
    params(("id" = Uuid, Path, description = "Change request id")),
    request_body = ChangeDecisionInput,
    responses(
        (status = 200, description = "Change decision recorded", body = ChangeDecisionResponse),
        (status = 400, description = "Invalid decision", body = ApiErrorBody),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Approval role required", body = ApiErrorBody),
        (status = 404, description = "Change request not found", body = ApiErrorBody),
        (status = 409, description = "Change is not awaiting a decision", body = ApiErrorBody)
    )
)]
async fn decide_change(
    State(state): State<AppState>,
    Path(change_id): Path<Uuid>,
    headers: HeaderMap,
    Json(input): Json<ChangeDecisionInput>,
) -> Result<Json<ChangeDecisionResponse>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    let change = sqlx::query!(
        r#"
        SELECT kind, risk, status, requested_by, approver_roles,
               role_diversity, expires_at, effective_at
        FROM change_requests
        WHERE id = $1
        FOR UPDATE
        "#,
        change_id
    )
    .fetch_optional(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "change request could not be locked");
        ApiError::dependency_unavailable()
    })?
    .ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            "change_not_found",
            "Change request not found",
        )
    })?;
    if change.status != "submitted" {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "change_not_submitted",
            "Only submitted changes can receive a decision",
        ));
    }
    if change.requested_by == session.user_id {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "self_approval_denied",
            "The requester cannot approve or reject their own change",
        ));
    }
    if change.expires_at.is_some_and(|expires_at| expires_at <= Utc::now()) {
        sqlx::query!(
            "UPDATE change_requests SET status = 'expired' WHERE id = $1",
            change_id
        )
        .execute(&mut *session.transaction)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "expired change could not be recorded");
            ApiError::dependency_unavailable()
        })?;
        sqlx::query!(
            "INSERT INTO change_events (change_id, actor_id, event, detail) VALUES ($1, NULL, 'expire', '{}'::jsonb)",
            change_id
        )
        .execute(&mut *session.transaction)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "change expiry event could not be recorded");
            ApiError::dependency_unavailable()
        })?;
        append_audit_entry(
            &mut session.transaction,
            session.user_id,
            "change.expire",
            serde_json::json!({"change_id": change_id}),
        )
        .await?;
        session.transaction.commit().await.map_err(|error| {
            tracing::error!(error = %error, "change expiry transaction could not commit");
            ApiError::dependency_unavailable()
        })?;
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "change_expired",
            "The approval window has expired",
        ));
    }
    let existing = sqlx::query!(
        "SELECT approver_id, role FROM change_approvals WHERE change_id = $1 AND decision = 'approve'",
        change_id
    )
    .fetch_all(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "existing approvals could not be loaded");
        ApiError::dependency_unavailable()
    })?;
    let required = required_approvals_for_name(&change.risk);
    let eligible_role = session
        .roles
        .iter()
        .filter(|role| change.approver_roles.contains(role))
        .find(|role| {
            !matches!(input.decision, ChangeDecision::Approve)
                || !change.role_diversity
                || existing.len() as i64 + 1 < required
                || existing
                    .iter()
                    .all(|approval| &approval.role != *role)
        })
        .cloned()
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::FORBIDDEN,
                "approval_role_required",
                "Your role is not authorized to decide this change",
            )
        })?;
    if existing
        .iter()
        .any(|approval| approval.approver_id == session.user_id)
    {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "duplicate_approval",
            "You have already approved this change",
        ));
    }

    match input.decision {
        ChangeDecision::Reject => {
            let reason = input.reason.as_deref().unwrap_or_default().trim();
            if reason.chars().count() < 5 {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "rejection_reason_required",
                    "A rejection reason of at least five characters is required",
                ));
            }
            sqlx::query!(
                r#"
                INSERT INTO change_approvals (change_id, approver_id, role, decision, reason)
                VALUES ($1, $2, $3, 'reject', $4)
                "#,
                change_id,
                session.user_id,
                eligible_role,
                reason
            )
            .execute(&mut *session.transaction)
            .await
            .map_err(|error| {
                tracing::error!(error = %error, "rejection could not be recorded");
                ApiError::dependency_unavailable()
            })?;
            sqlx::query!(
                "UPDATE change_requests SET status = 'rejected' WHERE id = $1",
                change_id
            )
            .execute(&mut *session.transaction)
            .await
            .map_err(|error| {
                tracing::error!(error = %error, "rejected change could not be updated");
                ApiError::dependency_unavailable()
            })?;
            sqlx::query!(
                "INSERT INTO change_events (change_id, actor_id, event, detail) VALUES ($1, $2, 'reject', $3)",
                change_id,
                session.user_id,
                serde_json::json!({"reason": reason})
            )
            .execute(&mut *session.transaction)
            .await
            .map_err(|error| {
                tracing::error!(error = %error, "rejection event could not be recorded");
                ApiError::dependency_unavailable()
            })?;
            append_audit_entry(
                &mut session.transaction,
                session.user_id,
                "change.reject",
                serde_json::json!({"change_id": change_id, "reason": reason}),
            )
            .await?;
            session.transaction.commit().await.map_err(|error| {
                tracing::error!(error = %error, "rejection transaction could not commit");
                ApiError::dependency_unavailable()
            })?;
            Ok(Json(ChangeDecisionResponse {
                id: change_id,
                status: "rejected".to_owned(),
                approval_count: existing.len() as i64,
                approvals_required: required_approvals_for_name(&change.risk),
            }))
        }
        ChangeDecision::Approve => {
            sqlx::query!(
                r#"
                INSERT INTO change_approvals (change_id, approver_id, role, decision)
                VALUES ($1, $2, $3, 'approve')
                "#,
                change_id,
                session.user_id,
                eligible_role.as_str()
            )
            .execute(&mut *session.transaction)
            .await
            .map_err(|error| {
                if error
                    .as_database_error()
                    .and_then(|database_error| database_error.code())
                    .as_deref()
                    == Some("23505")
                {
                    return ApiError::new(
                        StatusCode::CONFLICT,
                        "duplicate_approval",
                        "You have already decided this change",
                    );
                }
                tracing::error!(error = %error, "approval could not be recorded");
                ApiError::dependency_unavailable()
            })?;
            let approval_count = existing.len() as i64 + 1;
            let status = if approval_count >= required {
                "scheduled"
            } else {
                "submitted"
            };
            sqlx::query!(
                "UPDATE change_requests SET status = $1, approved_at = CASE WHEN $1 = 'scheduled' THEN now() ELSE approved_at END WHERE id = $2",
                status,
                change_id
            )
            .execute(&mut *session.transaction)
            .await
            .map_err(|error| {
                tracing::error!(error = %error, "change approval state could not be updated");
                ApiError::dependency_unavailable()
            })?;
            sqlx::query!(
                "INSERT INTO change_events (change_id, actor_id, event, detail) VALUES ($1, $2, 'approve', $3)",
                change_id,
                session.user_id,
                serde_json::json!({"role": eligible_role.as_str(), "count": approval_count, "required": required})
            )
            .execute(&mut *session.transaction)
            .await
            .map_err(|error| {
                tracing::error!(error = %error, "approval event could not be recorded");
                ApiError::dependency_unavailable()
            })?;
            if status == "scheduled" {
                sqlx::query!(
                    "INSERT INTO change_events (change_id, actor_id, event, detail) VALUES ($1, $2, 'schedule', $3)",
                    change_id,
                    session.user_id,
                    serde_json::json!({"effective_at": change.effective_at})
                )
                .execute(&mut *session.transaction)
                .await
                .map_err(|error| {
                    tracing::error!(error = %error, "schedule event could not be recorded");
                    ApiError::dependency_unavailable()
                })?;
            }
            append_audit_entry(
                &mut session.transaction,
                session.user_id,
                "change.approve",
                serde_json::json!({"change_id": change_id, "role": eligible_role.as_str(), "status": status}),
            )
            .await?;
            session.transaction.commit().await.map_err(|error| {
                tracing::error!(error = %error, "approval transaction could not commit");
                ApiError::dependency_unavailable()
            })?;
            Ok(Json(ChangeDecisionResponse {
                id: change_id,
                status: status.to_owned(),
                approval_count,
                approvals_required: required,
            }))
        }
    }
}

#[utoipa::path(
    get,
    path = "/api/reports",
    responses(
        (status = 200, description = "Reports requested by the authenticated user", body = [ReportResponse]),
        (status = 401, description = "Authentication required", body = ApiErrorBody)
    )
)]
async fn list_reports(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ReportResponse>>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    let rows = sqlx::query!(
        r#"
        SELECT id, format, filters, status, output_sha256, created_at, completed_at
        FROM report_requests
        WHERE requested_by = $1
        ORDER BY created_at DESC
        LIMIT 100
        "#,
        session.user_id
    )
    .fetch_all(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "report requests could not be listed");
        ApiError::dependency_unavailable()
    })?;
    let reports = rows
        .into_iter()
        .map(|row| ReportResponse {
            id: row.id,
            format: row.format,
            filters: row.filters,
            status: row.status,
            output_sha256: row.output_sha256.as_deref().map(hex::encode),
            created_at: row.created_at,
            completed_at: row.completed_at,
        })
        .collect();
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "report-list transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(reports))
}

#[utoipa::path(
    get,
    path = "/api/reports/{id}/download",
    params(("id" = Uuid, Path, description = "Completed report")),
    responses(
        (status = 200, description = "Report artifact download"),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 404, description = "Report is unavailable", body = ApiErrorBody),
        (status = 409, description = "Report is not complete", body = ApiErrorBody)
    )
)]
async fn download_report(
    State(state): State<AppState>,
    Path(report_id): Path<Uuid>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    let artifact = sqlx::query!(
        r#"
        SELECT content_type, file_name, content
        FROM report_artifacts
        WHERE report_id = $1
        "#,
        report_id
    )
    .fetch_optional(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "report artifact could not be loaded");
        ApiError::dependency_unavailable()
    })?;
    let Some(artifact) = artifact else {
        let report = sqlx::query!(
            "SELECT status FROM report_requests WHERE id = $1",
            report_id
        )
        .fetch_optional(&mut *session.transaction)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "report status could not be loaded");
            ApiError::dependency_unavailable()
        })?;
        if report.is_none() {
            return Err(ApiError::new(
                StatusCode::NOT_FOUND,
                "report_unavailable",
                "Report is unavailable in the user's scope",
            ));
        }
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "report_not_ready",
            "Report generation has not completed",
        ));
    };
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "report download transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    let content_type = HeaderValue::from_str(&artifact.content_type).map_err(|error| {
        tracing::error!(error = %error, "stored report content type is invalid");
        ApiError::dependency_unavailable()
    })?;
    let content_disposition =
        HeaderValue::from_str(&format!("attachment; filename=\"{}\"", artifact.file_name))
            .map_err(|error| {
                tracing::error!(error = %error, "stored report filename is invalid");
                ApiError::dependency_unavailable()
            })?;
    let mut response = Response::new(axum::body::Body::from(artifact.content));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(CONTENT_TYPE, content_type);
    response
        .headers_mut()
        .insert(CONTENT_DISPOSITION, content_disposition);
    Ok(response)
}

#[utoipa::path(
    post,
    path = "/api/reports",
    request_body = ReportRequestInput,
    responses(
        (status = 202, description = "Report generation queued", body = ReportResponse),
        (status = 400, description = "Invalid report request", body = ApiErrorBody),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Report permission required", body = ApiErrorBody),
        (status = 503, description = "Database is unavailable", body = ApiErrorBody)
    )
)]
async fn submit_report(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<ReportRequestInput>,
) -> Result<(StatusCode, Json<ReportResponse>), ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    if !has_permission(&session.roles, "read:public") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Report permission required",
        ));
    }
    let unit_id = input
        .filters
        .get("unit_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| Uuid::parse_str(value).ok());
    if !valid_client_id(&input.request_key)
        || !input.filters.is_object()
        || serde_json::to_vec(&input.filters).map_or(true, |filters| filters.len() > 16 * 1024)
        || unit_id.is_none()
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_report_request",
            "A valid idempotency key and scoped unit filter are required",
        ));
    }
    let unit_id = unit_id.ok_or_else(|| {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_report_request",
            "A valid idempotency key and scoped unit filter are required",
        )
    })?;
    let unit_is_in_scope = sqlx::query_scalar!(
        r#"SELECT nirapad_unit_in_scope($1) AS "in_scope!""#,
        unit_id
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "report unit scope check failed");
        ApiError::dependency_unavailable()
    })?;
    if !unit_is_in_scope {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "unit_out_of_scope",
            "Report unit is outside the user's scope",
        ));
    }
    let inserted = sqlx::query!(
        r#"
        INSERT INTO report_requests (requested_by, request_key, format, filters, status)
        VALUES ($1, $2, $3, $4, 'queued')
        ON CONFLICT (requested_by, request_key) DO NOTHING
        RETURNING id
        "#,
        session.user_id,
        input.request_key,
        input.format.as_str(),
        input.filters
    )
    .fetch_optional(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "report request could not be stored");
        ApiError::dependency_unavailable()
    })?;
    let (report_id, created) = if let Some(row) = inserted {
        (row.id, true)
    } else {
        let existing = sqlx::query!(
            "SELECT id, format, filters FROM report_requests WHERE requested_by = $1 AND request_key = $2",
            session.user_id,
            input.request_key
        )
        .fetch_one(&mut *session.transaction)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "idempotent report lookup failed");
            ApiError::dependency_unavailable()
        })?;
        if existing.format != input.format.as_str() || existing.filters != input.filters {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "idempotency_key_reused",
                "The report request key was already used with different content",
            ));
        }
        (existing.id, false)
    };
    if created {
        sqlx::query!(
            r#"
            INSERT INTO transactional_outbox (topic, aggregate_id, payload)
            VALUES ('report.generate', $1, jsonb_build_object('requested_by', $2::uuid))
            "#,
            report_id,
            session.user_id
        )
        .execute(&mut *session.transaction)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "report worker event could not be queued");
            ApiError::dependency_unavailable()
        })?;
        append_audit_entry(
            &mut session.transaction,
            session.user_id,
            "report.request",
            serde_json::json!({
                "report_id": report_id,
                "format": input.format.as_str(),
                "unit_id": unit_id
            }),
        )
        .await?;
    }
    let row = sqlx::query!(
        r#"
        SELECT id, format, filters, status, output_sha256, created_at, completed_at
        FROM report_requests
        WHERE id = $1
        "#,
        report_id
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "report response could not be loaded");
        ApiError::dependency_unavailable()
    })?;
    let report = ReportResponse {
        id: row.id,
        format: row.format,
        filters: row.filters,
        status: row.status,
        output_sha256: row.output_sha256.as_deref().map(hex::encode),
        created_at: row.created_at,
        completed_at: row.completed_at,
    };
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "report request transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok((
        if created {
            StatusCode::ACCEPTED
        } else {
            StatusCode::OK
        },
        Json(report),
    ))
}

fn csv_field(value: &str) -> String {
    let spreadsheet_safe = if value
        .trim_start()
        .chars()
        .next()
        .is_some_and(|character| matches!(character, '=' | '+' | '-' | '@'))
    {
        format!("'{value}")
    } else {
        value.to_owned()
    };
    if spreadsheet_safe
        .chars()
        .any(|character| matches!(character, ',' | '"' | '\r' | '\n'))
    {
        format!("\"{}\"", spreadsheet_safe.replace('"', "\"\""))
    } else {
        spreadsheet_safe
    }
}

async fn process_next_report(pool: &PgPool) -> Result<bool, sqlx::Error> {
    let mut transaction = pool.begin().await?;
    let job = sqlx::query(
        r#"
        SELECT id, aggregate_id, payload
        FROM transactional_outbox
        WHERE topic = 'report.generate'
          AND delivered_at IS NULL
          AND dead_lettered_at IS NULL
          AND available_at <= now()
        ORDER BY available_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
        "#,
    )
    .fetch_optional(&mut *transaction)
    .await?;
    let Some(job) = job else {
        transaction.commit().await?;
        return Ok(false);
    };
    let outbox_id: Uuid = job.try_get("id")?;
    let report_id: Uuid = job.try_get("aggregate_id")?;
    let payload: serde_json::Value = job.try_get("payload")?;
    let requested_by = payload
        .get("requested_by")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| Uuid::parse_str(value).ok());
    let Some(requested_by) = requested_by else {
        sqlx::query(
            "UPDATE transactional_outbox SET dead_lettered_at = now(), delivered_at = now() WHERE id = $1",
        )
        .bind(outbox_id)
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        tracing::error!(%outbox_id, "discarded report event with invalid actor");
        return Ok(true);
    };
    sqlx::query("SELECT set_config('nirapad.user_id', $1, true)")
        .bind(requested_by.to_string())
        .execute(&mut *transaction)
        .await?;
    let request = sqlx::query(
        r#"
        SELECT requested_by, format, filters, status
        FROM report_requests
        WHERE id = $1
        FOR UPDATE
        "#,
    )
    .bind(report_id)
    .fetch_optional(&mut *transaction)
    .await?;
    let Some(request) = request else {
        sqlx::query(
            "UPDATE transactional_outbox SET dead_lettered_at = now(), delivered_at = now() WHERE id = $1",
        )
        .bind(outbox_id)
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        tracing::warn!(%report_id, "report event has no visible request");
        return Ok(true);
    };
    let owner_id: Uuid = request.try_get("requested_by")?;
    let request_status: String = request.try_get("status")?;
    if owner_id != requested_by || request_status != "queued" {
        sqlx::query(
            "UPDATE transactional_outbox SET delivered_at = now() WHERE id = $1",
        )
        .bind(outbox_id)
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        return Ok(true);
    }
    let report_format: String = request.try_get("format")?;
    let filters: serde_json::Value = request.try_get("filters")?;
    let unit_id = filters
        .get("unit_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| Uuid::parse_str(value).ok());
    let Some(unit_id) = unit_id else {
        mark_report_failed(&mut transaction, report_id, outbox_id).await?;
        transaction.commit().await?;
        return Ok(true);
    };
    let in_scope: bool = sqlx::query_scalar("SELECT nirapad_unit_in_scope($1)")
        .bind(unit_id)
        .fetch_one(&mut *transaction)
        .await?;
    if !in_scope {
        mark_report_failed(&mut transaction, report_id, outbox_id).await?;
        transaction.commit().await?;
        tracing::warn!(%report_id, "report requester no longer has access to the selected unit");
        return Ok(true);
    }
    sqlx::query("UPDATE report_requests SET status = 'running' WHERE id = $1")
        .bind(report_id)
        .execute(&mut *transaction)
        .await?;
    let observations = sqlx::query(
        r#"
        SELECT observation.id, observation.observed_at, observation.variable,
               observation.value, observation.unit, observation.data_class,
               unit.code AS unit_code, unit.name AS unit_name,
               ST_AsGeoJSON(unit.boundary)::text AS geometry
        FROM observations AS observation
        JOIN geographic_units AS unit ON unit.id = observation.unit_id
        WHERE observation.unit_id = $1
          AND observation.data_class IN ('public', 'synthetic', 'historical')
        ORDER BY observation.observed_at, observation.variable
        LIMIT $2
        "#,
    )
    .bind(unit_id)
    .bind(MAX_REPORT_ROWS)
    .fetch_all(&mut *transaction)
    .await?;
    let generated = generate_report(&report_format, observations);
    let Ok((content_type, extension, content)) = generated else {
        mark_report_failed(&mut transaction, report_id, outbox_id).await?;
        transaction.commit().await?;
        tracing::warn!(%report_id, "report output exceeded limits or had invalid data");
        return Ok(true);
    };
    let hash = Sha256::digest(&content).to_vec();
    sqlx::query(
        r#"
        INSERT INTO report_artifacts (report_id, content_type, file_name, content)
        VALUES ($1, $2, $3, $4)
        "#,
    )
    .bind(report_id)
    .bind(content_type)
    .bind(format!("nirapad-report-{report_id}.{extension}"))
    .bind(content)
    .execute(&mut *transaction)
    .await?;
    sqlx::query(
        r#"
        UPDATE report_requests
        SET status = 'succeeded', output_sha256 = $2, completed_at = now()
        WHERE id = $1
        "#,
    )
    .bind(report_id)
    .bind(hash)
    .execute(&mut *transaction)
    .await?;
    sqlx::query("UPDATE transactional_outbox SET delivered_at = now() WHERE id = $1")
        .bind(outbox_id)
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await?;
    Ok(true)
}

async fn mark_report_failed(
    transaction: &mut Transaction<'_, Postgres>,
    report_id: Uuid,
    outbox_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE report_requests SET status = 'failed', completed_at = now() WHERE id = $1",
    )
    .bind(report_id)
    .execute(&mut **transaction)
    .await?;
    sqlx::query(
        "UPDATE transactional_outbox SET dead_lettered_at = now(), delivered_at = now() WHERE id = $1",
    )
    .bind(outbox_id)
    .execute(&mut **transaction)
    .await?;
    Ok(())
}

fn generate_report(
    format: &str,
    rows: Vec<sqlx::postgres::PgRow>,
) -> Result<(&'static str, &'static str, Vec<u8>), ()> {
    if rows.len() as i64 >= MAX_REPORT_ROWS {
        return Err(());
    }
    let content = match format {
        "csv" => {
            let mut output = String::from(
                "observation_id,observed_at,unit_code,unit_name,variable,value,unit,data_class\n",
            );
            for row in rows {
                let id: Uuid = row.try_get("id").map_err(|_| ())?;
                let observed_at: DateTime<Utc> = row.try_get("observed_at").map_err(|_| ())?;
                let unit_code: String = row.try_get("unit_code").map_err(|_| ())?;
                let unit_name: String = row.try_get("unit_name").map_err(|_| ())?;
                let variable: String = row.try_get("variable").map_err(|_| ())?;
                let value: f64 = row.try_get("value").map_err(|_| ())?;
                if !value.is_finite() {
                    return Err(());
                }
                let unit: String = row.try_get("unit").map_err(|_| ())?;
                let data_class: String = row.try_get("data_class").map_err(|_| ())?;
                output.push_str(&format!(
                    "{},{},{},{},{},{},{},{}\n",
                    id,
                    observed_at.to_rfc3339(),
                    csv_field(&unit_code),
                    csv_field(&unit_name),
                    csv_field(&variable),
                    value,
                    csv_field(&unit),
                    csv_field(&data_class),
                ));
            }
            output.into_bytes()
        }
        "geojson" => {
            let mut features = Vec::with_capacity(rows.len());
            for row in rows {
                let id: Uuid = row.try_get("id").map_err(|_| ())?;
                let observed_at: DateTime<Utc> = row.try_get("observed_at").map_err(|_| ())?;
                let unit_code: String = row.try_get("unit_code").map_err(|_| ())?;
                let unit_name: String = row.try_get("unit_name").map_err(|_| ())?;
                let variable: String = row.try_get("variable").map_err(|_| ())?;
                let value: f64 = row.try_get("value").map_err(|_| ())?;
                if !value.is_finite() {
                    return Err(());
                }
                let unit: String = row.try_get("unit").map_err(|_| ())?;
                let data_class: String = row.try_get("data_class").map_err(|_| ())?;
                let geometry: Option<String> = row.try_get("geometry").map_err(|_| ())?;
                let geometry: Option<serde_json::Value> = geometry
                    .map(|encoded| serde_json::from_str(&encoded).map_err(|_| ()))
                    .transpose()?;
                features.push(serde_json::json!({
                    "type": "Feature",
                    "id": id,
                    "geometry": geometry,
                    "properties": {
                        "observed_at": observed_at.to_rfc3339(),
                        "unit_code": unit_code,
                        "unit_name": unit_name,
                        "variable": variable,
                        "value": value,
                        "unit": unit,
                        "data_class": data_class,
                    }
                }));
            }
            serde_json::to_vec(&serde_json::json!({
                "type": "FeatureCollection",
                "features": features,
            }))
            .map_err(|_| ())?
        }
        _ => return Err(()),
    };
    if content.len() > MAX_REPORT_BYTES {
        return Err(());
    }
    let (content_type, extension) = match format {
        "csv" => ("text/csv; charset=utf-8", "csv"),
        "geojson" => ("application/geo+json", "geojson"),
        _ => return Err(()),
    };
    Ok((content_type, extension, content))
}

async fn report_worker(pool: PgPool) {
    loop {
        match process_next_report(&pool).await {
            Ok(true) => {}
            Ok(false) => tokio::time::sleep(std::time::Duration::from_secs(3)).await,
            Err(error) => {
                tracing::error!(error = %error, "report worker could not process queued work");
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
            }
        }
    }
}

#[utoipa::path(
    get,
    path = "/api/alerts",
    responses(
        (status = 200, description = "Visible shadow-phase alerts", body = [AlertResponse]),
        (status = 401, description = "Authentication required", body = ApiErrorBody)
    )
)]
async fn list_alerts(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<AlertResponse>>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    let rows = sqlx::query!(
        r#"
        SELECT
            alert.id,
            alert.unit_id,
            alert.requested_by,
            alert.level,
            alert.status,
            alert.evidence,
            alert.created_at,
            (
                SELECT count(*)::bigint
                FROM alert_approvals AS approval
                WHERE approval.alert_id = alert.id AND approval.decision = 'approve'
            ) AS "approval_count!",
            (CASE alert.level
                WHEN 'WARNING' THEN 1
                WHEN 'EMERGENCY' THEN 2
                ELSE 0
            END)::bigint AS "approvals_required!"
        FROM alerts AS alert
        ORDER BY alert.created_at DESC
        LIMIT 100
        "#
    )
    .fetch_all(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "alerts could not be listed");
        ApiError::dependency_unavailable()
    })?;
    let alerts = rows
        .into_iter()
        .map(|row| AlertResponse {
            id: row.id,
            unit_id: row.unit_id,
            requested_by: row.requested_by,
            level: row.level,
            status: row.status,
            evidence: row.evidence,
            created_at: row.created_at,
            approval_count: row.approval_count,
            approvals_required: row.approvals_required,
        })
        .collect();
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "alert-list transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(alerts))
}

#[utoipa::path(
    post,
    path = "/api/alerts",
    request_body = AlertProposalInput,
    responses(
        (status = 201, description = "Shadow-phase alert created", body = AlertResponse),
        (status = 400, description = "Invalid alert proposal", body = ApiErrorBody),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Alert proposal permission required", body = ApiErrorBody),
        (status = 503, description = "Database is unavailable", body = ApiErrorBody)
    )
)]
async fn submit_alert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<AlertProposalInput>,
) -> Result<(StatusCode, Json<AlertResponse>), ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    if !has_permission(&session.roles, "alert:propose") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Alert proposal permission required",
        ));
    }
    if !valid_client_id(&input.client_id)
        || !input.evidence.is_object()
        || serde_json::to_vec(&input.evidence).map_or(true, |evidence| evidence.len() > 64 * 1024)
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_alert",
            "The alert proposal is invalid",
        ));
    }
    let unit_is_in_scope = sqlx::query_scalar!(
        r#"SELECT nirapad_unit_in_scope($1) AS "in_scope!""#,
        input.unit_id
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "alert unit scope check failed");
        ApiError::dependency_unavailable()
    })?;
    if !unit_is_in_scope {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "unit_out_of_scope",
            "Alert unit is outside the user's scope",
        ));
    }
    let status = if input.level.required_approvals() == 0 {
        "shadow"
    } else {
        "pending_approval"
    };
    let inserted = sqlx::query!(
        r#"
        INSERT INTO alerts (unit_id, requested_by, client_id, level, status, evidence)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (requested_by, client_id) DO NOTHING
        RETURNING id
        "#,
        input.unit_id,
        session.user_id,
        input.client_id,
        input.level.as_str(),
        status,
        input.evidence
    )
    .fetch_optional(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "alert proposal could not be stored");
        ApiError::dependency_unavailable()
    })?;
    let (alert_id, created) = if let Some(row) = inserted {
        (row.id, true)
    } else {
        let existing = sqlx::query!(
            "SELECT id, unit_id, level, evidence FROM alerts WHERE requested_by = $1 AND client_id = $2",
            session.user_id,
            input.client_id
        )
        .fetch_one(&mut *session.transaction)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "idempotent alert lookup failed");
            ApiError::dependency_unavailable()
        })?;
        if existing.unit_id != input.unit_id
            || existing.level != input.level.as_str()
            || existing.evidence != input.evidence
        {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "idempotency_key_reused",
                "The alert client ID was already used with different content",
            ));
        }
        (existing.id, false)
    };
    if created {
        append_audit_entry(
            &mut session.transaction,
            session.user_id,
            "alert.propose",
            serde_json::json!({
                "alert_id": alert_id,
                "unit_id": input.unit_id,
                "level": input.level.as_str(),
                "status": status
            }),
        )
        .await?;
    }
    let row = sqlx::query!(
        r#"
        SELECT
            alert.id,
            alert.unit_id,
            alert.requested_by,
            alert.level,
            alert.status,
            alert.evidence,
            alert.created_at,
            (
                SELECT count(*)::bigint
                FROM alert_approvals AS approval
                WHERE approval.alert_id = alert.id AND approval.decision = 'approve'
            ) AS "approval_count!",
            (CASE alert.level
                WHEN 'WARNING' THEN 1
                WHEN 'EMERGENCY' THEN 2
                ELSE 0
            END)::bigint AS "approvals_required!"
        FROM alerts AS alert
        WHERE alert.id = $1
        "#,
        alert_id
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "alert response could not be loaded");
        ApiError::dependency_unavailable()
    })?;
    let response = AlertResponse {
        id: row.id,
        unit_id: row.unit_id,
        requested_by: row.requested_by,
        level: row.level,
        status: row.status,
        evidence: row.evidence,
        created_at: row.created_at,
        approval_count: row.approval_count,
        approvals_required: row.approvals_required,
    };
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "alert proposal transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok((
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(response),
    ))
}

#[utoipa::path(
    post,
    path = "/api/alerts/{id}/decisions",
    params(("id" = Uuid, Path, description = "Shadow alert id")),
    request_body = ChangeDecisionInput,
    responses(
        (status = 200, description = "Shadow alert decision recorded", body = AlertDecisionResponse),
        (status = 400, description = "Invalid decision", body = ApiErrorBody),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Alert approval role required", body = ApiErrorBody),
        (status = 404, description = "Alert not found", body = ApiErrorBody),
        (status = 409, description = "Alert is not awaiting approval", body = ApiErrorBody)
    )
)]
async fn decide_alert(
    State(state): State<AppState>,
    Path(alert_id): Path<Uuid>,
    headers: HeaderMap,
    Json(input): Json<ChangeDecisionInput>,
) -> Result<Json<AlertDecisionResponse>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    let alert = sqlx::query!(
        r#"
        SELECT level, status, requested_by
        FROM alerts
        WHERE id = $1
        FOR UPDATE
        "#,
        alert_id
    )
    .fetch_optional(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "alert could not be locked");
        ApiError::dependency_unavailable()
    })?
    .ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            "alert_not_found",
            "Alert not found",
        )
    })?;
    if alert.status != "pending_approval" {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "alert_not_pending",
            "Only alerts awaiting approval can receive a decision",
        ));
    }
    if alert.requested_by == session.user_id {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "self_approval_denied",
            "The alert requester cannot decide their own alert",
        ));
    }
    if !has_permission(&session.roles, "alert:approve") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "approval_role_required",
            "Alert approval role required",
        ));
    }
    let eligible_role = session
        .roles
        .iter()
        .find(|role| matches!(role.as_str(), "alert_approver" | "admin"))
        .cloned()
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::FORBIDDEN,
                "approval_role_required",
                "Alert approval role required",
            )
        })?;
    let required = match alert.level.as_str() {
        "WARNING" => 1,
        "EMERGENCY" => 2,
        _ => {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "alert_level_not_approvable",
                "This alert level does not require approval",
            ));
        }
    };
    let reason = match input.decision {
        ChangeDecision::Approve => None,
        ChangeDecision::Reject => {
            let reason = input.reason.as_deref().unwrap_or_default().trim();
            if reason.chars().count() < 5 {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "rejection_reason_required",
                    "A rejection reason of at least five characters is required",
                ));
            }
            Some(reason)
        }
    };
    let decision = match input.decision {
        ChangeDecision::Approve => "approve",
        ChangeDecision::Reject => "reject",
    };
    sqlx::query!(
        r#"
        INSERT INTO alert_approvals (alert_id, approver_id, role, decision, reason)
        VALUES ($1, $2, $3, $4, $5)
        "#,
        alert_id,
        session.user_id,
        eligible_role,
        decision,
        reason
    )
    .execute(&mut *session.transaction)
    .await
    .map_err(|error| {
        if error
            .as_database_error()
            .and_then(|database_error| database_error.code())
            .as_deref()
            == Some("23505")
        {
            return ApiError::new(
                StatusCode::CONFLICT,
                "duplicate_alert_decision",
                "You have already decided this alert",
            );
        }
        tracing::error!(error = %error, "alert decision could not be recorded");
        ApiError::dependency_unavailable()
    })?;
    let approval_count = sqlx::query_scalar!(
        r#"
        SELECT count(*)::bigint AS "count!"
        FROM alert_approvals
        WHERE alert_id = $1 AND decision = 'approve'
        "#,
        alert_id
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "alert approval count could not be loaded");
        ApiError::dependency_unavailable()
    })?;
    let status = match input.decision {
        ChangeDecision::Approve if approval_count >= required => {
            sqlx::query!(
                "UPDATE alerts SET status = 'approved', updated_at = now() WHERE id = $1",
                alert_id
            )
            .execute(&mut *session.transaction)
            .await
            .map_err(|error| {
                tracing::error!(error = %error, "shadow alert approval status could not be updated");
                ApiError::dependency_unavailable()
            })?;
            "approved"
        }
        ChangeDecision::Approve => "pending_approval",
        ChangeDecision::Reject => {
            sqlx::query!(
                "UPDATE alerts SET status = 'rejected', updated_at = now() WHERE id = $1",
                alert_id
            )
            .execute(&mut *session.transaction)
            .await
            .map_err(|error| {
                tracing::error!(error = %error, "rejected alert status could not be updated");
                ApiError::dependency_unavailable()
            })?;
            "rejected"
        }
    };
    append_audit_entry(
        &mut session.transaction,
        session.user_id,
        if decision == "approve" {
            "alert.approve"
        } else {
            "alert.reject"
        },
        serde_json::json!({
            "alert_id": alert_id,
            "status": status,
            "reason": reason
        }),
    )
    .await?;
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "alert decision transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(AlertDecisionResponse {
        id: alert_id,
        status: status.to_owned(),
        approval_count,
        approvals_required: required,
    }))
}

#[utoipa::path(
    get,
    path = "/api/field/submissions",
    responses(
        (status = 200, description = "Field submissions visible to the authenticated user", body = [FieldSubmissionRecord]),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Field submission permission required", body = ApiErrorBody)
    )
)]
async fn list_field_submissions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<FieldSubmissionRecord>>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    if !has_permission(&session.roles, "field:submit")
        && !has_permission(&session.roles, "field:review")
    {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Field submission permission required",
        ));
    }
    let rows = sqlx::query!(
        r#"
        SELECT id, device_id, unit_id, kind, observed_at, base_version,
               status, payload, media_sha256, received_at
        FROM field_submissions
        ORDER BY received_at DESC
        LIMIT 200
        "#
    )
    .fetch_all(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "field submissions could not be listed");
        ApiError::dependency_unavailable()
    })?;
    let submissions = rows
        .into_iter()
        .map(|row| FieldSubmissionRecord {
            id: row.id,
            device_id: row.device_id,
            unit_id: row.unit_id,
            kind: row.kind,
            observed_at: row.observed_at,
            base_version: row.base_version,
            status: row.status,
            payload: row.payload,
            media_sha256: row.media_sha256.as_deref().map(hex::encode),
            received_at: row.received_at,
        })
        .collect();
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "field submission-list transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(submissions))
}

#[utoipa::path(
    post,
    path = "/api/field/submissions/{id}/reviews",
    params(("id" = Uuid, Path, description = "Field submission id")),
    request_body = FieldReviewInput,
    responses(
        (status = 200, description = "Field submission review recorded", body = FieldReviewResponse),
        (status = 400, description = "Invalid review", body = ApiErrorBody),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Field review permission required", body = ApiErrorBody),
        (status = 404, description = "Field submission not found", body = ApiErrorBody),
        (status = 409, description = "Field submission is not awaiting review", body = ApiErrorBody)
    )
)]
async fn review_field_submission(
    State(state): State<AppState>,
    Path(submission_id): Path<Uuid>,
    headers: HeaderMap,
    Json(input): Json<FieldReviewInput>,
) -> Result<Json<FieldReviewResponse>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    if !has_permission(&session.roles, "field:review") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Field review permission required",
        ));
    }
    let reason = input.reason.trim();
    if reason.chars().count() < 5 || reason.chars().count() > 1_000 {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_review_reason",
            "A review reason between 5 and 1,000 characters is required",
        ));
    }
    let submission = sqlx::query!(
        r#"
        SELECT user_id, status
        FROM field_submissions
        WHERE id = $1
        FOR UPDATE
        "#,
        submission_id
    )
    .fetch_optional(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "field submission could not be locked for review");
        ApiError::dependency_unavailable()
    })?
    .ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            "field_submission_not_found",
            "Field submission not found",
        )
    })?;
    if submission.user_id == session.user_id {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "self_review_denied",
            "The submitter cannot review their own submission",
        ));
    }
    if !matches!(submission.status.as_str(), "pending_review" | "conflict") {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "field_submission_not_pending",
            "Only pending or conflicted submissions can be reviewed",
        ));
    }
    let (decision, status) = match input.decision {
        FieldReviewDecision::Accept => ("accept", "accepted"),
        FieldReviewDecision::Reject => ("reject", "rejected"),
    };
    let review = sqlx::query!(
        r#"
        INSERT INTO field_reviews (submission_id, reviewer_id, decision, reason)
        VALUES ($1, $2, $3, $4)
        RETURNING created_at
        "#,
        submission_id,
        session.user_id,
        decision,
        reason
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "field review could not be recorded");
        ApiError::dependency_unavailable()
    })?;
    sqlx::query!(
        "UPDATE field_submissions SET status = $2 WHERE id = $1",
        submission_id,
        status
    )
    .execute(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "field submission review status could not be updated");
        ApiError::dependency_unavailable()
    })?;
    append_audit_entry(
        &mut session.transaction,
        session.user_id,
        "field.review",
        serde_json::json!({
            "submission_id": submission_id,
            "decision": decision,
            "status": status,
            "reason": reason
        }),
    )
    .await?;
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "field review transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(FieldReviewResponse {
        submission_id,
        status: status.to_owned(),
        reviewer_id: session.user_id,
        created_at: review.created_at,
    }))
}

#[utoipa::path(
    post,
    path = "/api/field/submissions",
    request_body = FieldSubmissionInput,
    responses(
        (status = 202, description = "Field submission queued for review", body = FieldSubmissionResponse),
        (status = 400, description = "Invalid field submission", body = ApiErrorBody),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Field submission permission required", body = ApiErrorBody),
        (status = 503, description = "Database is unavailable", body = ApiErrorBody)
    )
)]
async fn submit_field_submission(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<FieldSubmissionInput>,
) -> Result<(StatusCode, Json<FieldSubmissionResponse>), ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    if !has_permission(&session.roles, "field:submit") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Field submission permission required",
        ));
    }
    if !valid_client_id(&input.client_id)
        || !input.payload.is_object()
        || serde_json::to_vec(&input.payload).map_or(true, |payload| payload.len() > 64 * 1024)
        || input.observed_at > Utc::now() + Duration::minutes(5)
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_field_submission",
            "The field submission is invalid",
        ));
    }
    let media_sha256 = input
        .media_sha256
        .as_deref()
        .map(hex::decode)
        .transpose()
        .map_err(|_| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_media_checksum",
                "Media checksum must be a SHA-256 hex digest",
            )
        })?;
    if media_sha256
        .as_ref()
        .is_some_and(|checksum| checksum.len() != 32)
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_media_checksum",
            "Media checksum must be a SHA-256 hex digest",
        ));
    }

    let device_is_active = sqlx::query_scalar!(
        r#"
        SELECT EXISTS(
            SELECT 1 FROM field_devices
            WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
        ) AS "active!"
        "#,
        input.device_id,
        session.user_id
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "field device authorization check failed");
        ApiError::dependency_unavailable()
    })?;
    if !device_is_active {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "device_not_authorized",
            "Field device is not active for this user",
        ));
    }
    let unit_is_in_scope = sqlx::query_scalar!(
        r#"SELECT nirapad_unit_in_scope($1) AS "in_scope!""#,
        input.unit_id
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "field unit scope check failed");
        ApiError::dependency_unavailable()
    })?;
    if !unit_is_in_scope {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "unit_out_of_scope",
            "Field submission unit is outside the user's scope",
        ));
    }

    let current_version = sqlx::query_scalar!(
        r#"
        SELECT id
        FROM field_submissions
        WHERE unit_id = $1 AND kind = $2 AND status = 'accepted'
        ORDER BY received_at DESC
        LIMIT 1
        "#,
        input.unit_id,
        input.kind.as_str()
    )
    .fetch_optional(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "current field version lookup failed");
        ApiError::dependency_unavailable()
    })?;
    let status = if input.base_version == current_version {
        "pending_review"
    } else {
        "conflict"
    };
    let inserted = sqlx::query!(
        r#"
        INSERT INTO field_submissions (
            user_id, device_id, client_id, unit_id, kind, observed_at,
            base_version, status, payload, media_sha256
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (user_id, device_id, client_id) DO NOTHING
        RETURNING id, status
        "#,
        session.user_id,
        input.device_id,
        input.client_id,
        input.unit_id,
        input.kind.as_str(),
        input.observed_at,
        input.base_version.map(|version| version.to_string()),
        status,
        input.payload,
        media_sha256
    )
    .fetch_optional(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "field submission could not be stored");
        ApiError::dependency_unavailable()
    })?;
    let (id, status, duplicate) = if let Some(row) = inserted {
        append_audit_entry(
            &mut session.transaction,
            session.user_id,
            "field.submit",
            serde_json::json!({"submission_id": row.id, "unit_id": input.unit_id, "status": row.status}),
        )
        .await?;
        (row.id, row.status, false)
    } else {
        let row = sqlx::query!(
            r#"
            SELECT id, status, unit_id, kind, observed_at, base_version, payload, media_sha256
            FROM field_submissions
            WHERE user_id = $1 AND device_id = $2 AND client_id = $3
            "#,
            session.user_id,
            input.device_id,
            input.client_id
        )
        .fetch_one(&mut *session.transaction)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "idempotent field submission lookup failed");
            ApiError::dependency_unavailable()
        })?;
        if row.unit_id != input.unit_id
            || row.kind != input.kind.as_str()
            || row.observed_at != input.observed_at
            || row.base_version != input.base_version.map(|version| version.to_string())
            || row.payload != input.payload
            || row.media_sha256 != media_sha256
        {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "idempotency_key_reused",
                "The field client ID was already used with different content",
            ));
        }
        (row.id, row.status, true)
    };
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "field submission transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok((
        StatusCode::ACCEPTED,
        Json(FieldSubmissionResponse {
            id,
            status,
            current_version,
            duplicate,
        }),
    ))
}

fn valid_client_id(client_id: &str) -> bool {
    (1..=128).contains(&client_id.len())
        && client_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

#[utoipa::path(
    get,
    path = "/api/recommendations/review",
    responses(
        (status = 200, description = "Pending recommendations in the reviewer's scope", body = [RecommendationResponse]),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Recommendation review permission required", body = ApiErrorBody)
    )
)]
async fn list_recommendations_for_review(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<RecommendationResponse>>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    if !has_permission(&session.roles, "recommend:review") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Recommendation review permission required",
        ));
    }
    let rows = sqlx::query!(
        r#"
        SELECT id, unit_id, category, body, status, created_at
        FROM citizen_recommendations
        WHERE status = 'pending_review' AND user_id <> $1
        ORDER BY created_at ASC
        LIMIT 100
        "#,
        session.user_id
    )
    .fetch_all(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "recommendation review queue could not be listed");
        ApiError::dependency_unavailable()
    })?;
    let recommendations = rows
        .into_iter()
        .map(|row| RecommendationResponse {
            id: row.id,
            unit_id: row.unit_id,
            category: row.category,
            body: row.body,
            status: row.status,
            created_at: row.created_at,
        })
        .collect();
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "recommendation review queue transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(recommendations))
}

#[utoipa::path(
    post,
    path = "/api/recommendations/{id}/reviews",
    params(("id" = Uuid, Path, description = "Recommendation under review")),
    request_body = RecommendationReviewInput,
    responses(
        (status = 200, description = "Recommendation review recorded", body = RecommendationReviewResponse),
        (status = 400, description = "Invalid review", body = ApiErrorBody),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Recommendation review permission required", body = ApiErrorBody),
        (status = 404, description = "Recommendation is unavailable", body = ApiErrorBody),
        (status = 409, description = "Recommendation has already been reviewed", body = ApiErrorBody)
    )
)]
async fn review_recommendation(
    State(state): State<AppState>,
    Path(recommendation_id): Path<Uuid>,
    headers: HeaderMap,
    Json(input): Json<RecommendationReviewInput>,
) -> Result<Json<RecommendationReviewResponse>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    if !has_permission(&session.roles, "recommend:review") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Recommendation review permission required",
        ));
    }
    if !(5..=2_000).contains(&input.reason.trim().chars().count()) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_review",
            "A review reason between 5 and 2000 characters is required",
        ));
    }
    let recommendation = sqlx::query!(
        r#"
        SELECT user_id, unit_id, status
        FROM citizen_recommendations
        WHERE id = $1
        FOR UPDATE
        "#,
        recommendation_id
    )
    .fetch_optional(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "recommendation review target could not be loaded");
        ApiError::dependency_unavailable()
    })?
    .ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            "recommendation_unavailable",
            "Recommendation is unavailable in the user's scope",
        )
    })?;
    if recommendation.user_id == session.user_id {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "self_review_denied",
            "A recommendation submitter cannot review their own submission",
        ));
    }
    if recommendation.status != "pending_review" {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "recommendation_already_reviewed",
            "Recommendation is no longer awaiting review",
        ));
    }
    let decision = input.decision.as_str();
    let review = sqlx::query!(
        r#"
        INSERT INTO recommendation_reviews (recommendation_id, reviewer_id, decision, reason)
        VALUES ($1, $2, $3, $4)
        RETURNING created_at
        "#,
        recommendation_id,
        session.user_id,
        decision,
        input.reason.trim()
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "recommendation review could not be recorded");
        ApiError::dependency_unavailable()
    })?;
    sqlx::query!(
        "UPDATE citizen_recommendations SET status = $2 WHERE id = $1",
        recommendation_id,
        decision
    )
    .execute(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "recommendation status could not be updated");
        ApiError::dependency_unavailable()
    })?;
    append_audit_entry(
        &mut session.transaction,
        session.user_id,
        "recommendation.review",
        serde_json::json!({
            "recommendation_id": recommendation_id,
            "unit_id": recommendation.unit_id,
            "decision": decision,
        }),
    )
    .await?;
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "recommendation review transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(RecommendationReviewResponse {
        recommendation_id,
        status: decision.to_owned(),
        reviewed_at: review.created_at,
    }))
}

#[utoipa::path(
    get,
    path = "/api/recommendations",
    responses(
        (status = 200, description = "Recommendations submitted by the authenticated user", body = [RecommendationResponse]),
        (status = 401, description = "Authentication required", body = ApiErrorBody)
    )
)]
async fn list_recommendations(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<RecommendationResponse>>, ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    let rows = sqlx::query!(
        r#"
        SELECT id, unit_id, category, body, status, created_at
        FROM citizen_recommendations
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT 100
        "#,
        session.user_id
    )
    .fetch_all(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "citizen recommendations could not be listed");
        ApiError::dependency_unavailable()
    })?;
    let recommendations = rows
        .into_iter()
        .map(|row| RecommendationResponse {
            id: row.id,
            unit_id: row.unit_id,
            category: row.category,
            body: row.body,
            status: row.status,
            created_at: row.created_at,
        })
        .collect();
    session.transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "recommendation-list transaction could not commit");
        ApiError::dependency_unavailable()
    })?;
    Ok(Json(recommendations))
}

#[utoipa::path(
    post,
    path = "/api/recommendations",
    request_body = RecommendationInput,
    responses(
        (status = 201, description = "Citizen recommendation received for review", body = RecommendationResponse),
        (status = 400, description = "Invalid recommendation", body = ApiErrorBody),
        (status = 401, description = "Authentication required", body = ApiErrorBody),
        (status = 403, description = "Recommendation submission permission required", body = ApiErrorBody),
        (status = 503, description = "Database is unavailable", body = ApiErrorBody)
    )
)]
async fn submit_recommendation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<RecommendationInput>,
) -> Result<(StatusCode, Json<RecommendationResponse>), ApiError> {
    let mut session = authenticated_session(&state.db, &headers).await?;
    if !has_permission(&session.roles, "recommend:submit") {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Recommendation submission permission required",
        ));
    }
    if !valid_client_id(&input.client_id)
        || !matches!(input.category.as_str(), "water" | "shelter" | "health" | "access" | "other")
        || !(10..=2_000).contains(&input.body.chars().count())
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_recommendation",
            "The recommendation is invalid",
        ));
    }
    let unit_is_in_scope = sqlx::query_scalar!(
        r#"SELECT nirapad_unit_in_scope($1) AS "in_scope!""#,
        input.unit_id
    )
    .fetch_one(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "recommendation unit scope check failed");
        ApiError::dependency_unavailable()
    })?;
    if !unit_is_in_scope {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "unit_out_of_scope",
            "Recommendation unit is outside the user's scope",
        ));
    }
    let inserted = sqlx::query!(
        r#"
        INSERT INTO citizen_recommendations (user_id, client_id, unit_id, category, body)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (user_id, client_id) DO NOTHING
        RETURNING id, unit_id, category, body, status, created_at
        "#,
        session.user_id,
        input.client_id,
        input.unit_id,
        input.category,
        input.body
    )
    .fetch_optional(&mut *session.transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "citizen recommendation could not be stored");
        ApiError::dependency_unavailable()
    })?;
    let (recommendation, created) = if let Some(row) = inserted {
        append_audit_entry(
            &mut session.transaction,
            session.user_id,
            "recommendation.submit",
            serde_json::json!({"recommendation_id": row.id, "unit_id": row.unit_id, "category": row.category}),
        )
        .await?;
        (
            RecommendationResponse {
                id: row.id,
                unit_id: row.unit_id,
                category: row.category,
                body: row.body,
                status: row.status,
                created_at: row.created_at,
            },
            true,
        )
    } else {
        let row = sqlx::query!(
            r#"
            SELECT id, unit_id, category, body, status, created_at
            FROM citizen_recommendations
            WHERE user_id = $1 AND client_id = $2
            "#,
            session.user_id,
            input.client_id
        )
        .fetch_one(&mut *session.transaction)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "idempotent recommendation lookup failed");
            ApiError::dependency_unavailable()
        })?;
        if row.unit_id != input.unit_id
            || row.category != input.category
            || row.body != input.body
        {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "idempotency_key_reused",
                "The recommendation client ID was already used with different content",
            ));
        }
        (
            RecommendationResponse {
                id: row.id,
                unit_id: row.unit_id,
                category: row.category,
                body: row.body,
                status: row.status,
                created_at: row.created_at,
            },
            false,
        )
    };
    if created {
        session.transaction.commit().await.map_err(|error| {
            tracing::error!(error = %error, "recommendation transaction could not commit");
            ApiError::dependency_unavailable()
        })?;
        Ok((StatusCode::CREATED, Json(recommendation)))
    } else {
        session.transaction.commit().await.map_err(|error| {
            tracing::error!(error = %error, "recommendation transaction could not commit");
            ApiError::dependency_unavailable()
        })?;
        Ok((StatusCode::OK, Json(recommendation)))
    }
}

#[utoipa::path(
    post,
    path = "/api/ingestion/sources/{source_id}/versions/{version_id}/batch",
    params(
        ("source_id" = String, Path, description = "Approved ingestion source"),
        ("version_id" = Uuid, Path, description = "Existing dataset version")
    ),
    request_body = IngestionBatch,
    responses(
        (status = 201, description = "Rows staged in quarantine", body = IngestionResponse),
        (status = 400, description = "Invalid batch", body = ApiErrorBody),
        (status = 401, description = "Pipeline authentication required", body = ApiErrorBody),
        (status = 404, description = "Source or dataset version is unavailable", body = ApiErrorBody),
        (status = 409, description = "A row was already submitted", body = ApiErrorBody),
        (status = 413, description = "Batch exceeds the approved source limit", body = ApiErrorBody),
        (status = 503, description = "Database is unavailable", body = ApiErrorBody)
    )
)]
async fn stage_ingestion_batch(
    State(state): State<AppState>,
    Path((source_id, version_id)): Path<(String, Uuid)>,
    headers: axum::http::HeaderMap,
    Json(batch): Json<IngestionBatch>,
) -> Result<(StatusCode, Json<IngestionResponse>), ApiError> {
    let token = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::UNAUTHORIZED,
                "pipeline_authentication_required",
                "A valid pipeline bearer token is required",
            )
        })?;
    let supplied_hash: [u8; 32] = Sha256::digest(token.as_bytes()).into();
    if !bool::from(supplied_hash.ct_eq(&state.pipeline_token_hash)) {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "pipeline_authentication_required",
            "A valid pipeline bearer token is required",
        ));
    }

    if batch.rows.is_empty() || batch.rows.len() > MAX_INGESTION_ROWS {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_batch_size",
            "A batch must contain between 1 and 1000 rows",
        ));
    }
    let mut row_numbers = HashSet::with_capacity(batch.rows.len());
    for row in &batch.rows {
        if row.row_number <= 0 || !row.payload.is_object() || !row_numbers.insert(row.row_number) {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_batch_row",
                "Rows need unique positive numbers and object payloads",
            ));
        }
    }
    let payload_bytes = serde_json::to_vec(&batch.rows)
        .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "invalid_batch", "Invalid batch"))?
        .len();

    let mut transaction = state
        .pipeline_db
        .begin()
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "pipeline transaction could not start");
            ApiError::dependency_unavailable()
        })?;

    let source = sqlx::query!(
        r#"
        SELECT source.max_bytes
        FROM ingestion_sources AS source
        JOIN dataset_versions AS version ON version.dataset_id = source.dataset_id
        WHERE source.id = $1
          AND version.id = $2
          AND source.enabled
          AND version.status IN ('uploaded', 'scanning', 'schema_mapping', 'validation')
          AND nirapad_source_is_approved(source.id)
        "#,
        source_id,
        version_id
    )
    .fetch_optional(&mut *transaction)
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "approved ingestion source lookup failed");
        ApiError::dependency_unavailable()
    })?
    .ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            "ingestion_source_unavailable",
            "The approved source or dataset version is unavailable",
        )
    })?;

    if payload_bytes > source.max_bytes as usize {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "source_size_limit_exceeded",
            "The batch exceeds the approved source size limit",
        ));
    }
    if payload_bytes > MAX_INGESTION_BODY_BYTES {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "batch_size_limit_exceeded",
            "The batch exceeds the API size limit",
        ));
    }

    for row in &batch.rows {
        if let Err(error) = sqlx::query!(
            r#"
            INSERT INTO ingestion_staging
                (version_id, source_id, row_number, payload, quarantined)
            VALUES ($1, $2, $3, $4, true)
            "#,
            version_id,
            source_id,
            row.row_number,
            row.payload.clone()
        )
        .execute(&mut *transaction)
        .await
        {
            if error
                .as_database_error()
                .and_then(|database_error| database_error.code())
                .as_deref()
                == Some("23505")
            {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "duplicate_ingestion_row",
                    "A row number has already been submitted for this version",
                ));
            }
            if error
                .as_database_error()
                .and_then(|database_error| database_error.code())
                .as_deref()
                == Some("42501")
            {
                return Err(ApiError::new(
                    StatusCode::NOT_FOUND,
                    "ingestion_source_unavailable",
                    "The approved source or dataset version is unavailable",
                ));
            }
            tracing::error!(error = %error, "ingestion staging insert failed");
            return Err(ApiError::dependency_unavailable());
        }
    }

    transaction.commit().await.map_err(|error| {
        tracing::error!(error = %error, "pipeline staging transaction could not commit");
        ApiError::dependency_unavailable()
    })?;

    Ok((
        StatusCode::CREATED,
        Json(IngestionResponse {
            staged: batch.rows.len(),
            quarantined: true,
        }),
    ))
}

#[utoipa::path(
    get,
    path = "/api/json-schema/health",
    responses((status = 200, description = "JSON Schema for the health response"))
)]
async fn health_schema() -> Json<schemars::schema::RootSchema> {
    Json(schemars::schema_for!(HealthResponse))
}

#[utoipa::path(
    get,
    path = "/api/json-schema",
    responses((status = 200, description = "JSON Schemas for public API request and response types"))
)]
async fn api_schemas() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "HealthResponse": schemars::schema_for!(HealthResponse),
        "ReadinessResponse": schemars::schema_for!(ReadinessResponse),
        "UserResponse": schemars::schema_for!(UserResponse),
        "ChangeSubmission": schemars::schema_for!(ChangeSubmission),
        "ChangeResponse": schemars::schema_for!(ChangeResponse),
        "ChangeDecisionInput": schemars::schema_for!(ChangeDecisionInput),
        "ChangeDecisionResponse": schemars::schema_for!(ChangeDecisionResponse),
        "FieldSubmissionInput": schemars::schema_for!(FieldSubmissionInput),
        "FieldSubmissionResponse": schemars::schema_for!(FieldSubmissionResponse),
        "FieldReviewInput": schemars::schema_for!(FieldReviewInput),
        "FieldReviewResponse": schemars::schema_for!(FieldReviewResponse),
        "FieldSubmissionRecord": schemars::schema_for!(FieldSubmissionRecord),
        "RecommendationInput": schemars::schema_for!(RecommendationInput),
        "RecommendationResponse": schemars::schema_for!(RecommendationResponse),
        "RecommendationReviewInput": schemars::schema_for!(RecommendationReviewInput),
        "RecommendationReviewResponse": schemars::schema_for!(RecommendationReviewResponse),
        "AlertProposalInput": schemars::schema_for!(AlertProposalInput),
        "AlertResponse": schemars::schema_for!(AlertResponse),
        "AlertDecisionResponse": schemars::schema_for!(AlertDecisionResponse),
        "ReportRequestInput": schemars::schema_for!(ReportRequestInput),
        "ReportResponse": schemars::schema_for!(ReportResponse),
        "UnitFeatureCollection": schemars::schema_for!(UnitFeatureCollection),
        "UnitFeature": schemars::schema_for!(UnitFeature),
        "UnitProperties": schemars::schema_for!(UnitProperties),
        "IngestionBatch": schemars::schema_for!(IngestionBatch),
        "IngestionResponse": schemars::schema_for!(IngestionResponse)
    }))
}

#[derive(OpenApi)]
#[openapi(
    paths(
        health,
        readiness,
        current_user,
        list_changes,
        submit_change,
        decide_change,
        list_reports,
        download_report,
        submit_report,
        list_alerts,
        submit_alert,
        decide_alert,
        list_geographic_units,
        list_field_submissions,
        review_field_submission,
        submit_field_submission,
        list_recommendations,
        list_recommendations_for_review,
        review_recommendation,
        submit_recommendation,
        stage_ingestion_batch,
        health_schema,
        api_schemas
    ),
    components(schemas(
        HealthResponse,
        ReadinessResponse,
        UserResponse,
        ChangeKind,
        ChangeSubmission,
        ChangeResponse,
        ChangeDecision,
        ChangeDecisionInput,
        ChangeDecisionResponse,
        FieldSubmissionInput,
        FieldSubmissionKind,
        FieldSubmissionResponse,
        FieldReviewDecision,
        FieldReviewInput,
        FieldReviewResponse,
        FieldSubmissionRecord,
        RecommendationInput,
        RecommendationResponse,
        RecommendationReviewDecision,
        RecommendationReviewInput,
        RecommendationReviewResponse,
        AlertProposalLevel,
        AlertProposalInput,
        AlertResponse,
        AlertDecisionResponse,
        ReportFormat,
        ReportRequestInput,
        ReportResponse,
        UnitFeatureCollection,
        UnitFeature,
        UnitProperties,
        ApiErrorBody,
        IngestionBatch,
        IngestionRow,
        IngestionResponse
    )),
    info(
        title = "NIRAPAD API",
        version = "0.1.0",
        description = "Governed geospatial resilience API. External alert dispatch is disabled."
    )
)]
struct ApiDoc;

async fn openapi() -> Json<utoipa::openapi::OpenApi> {
    Json(ApiDoc::openapi())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();

    let database_url =
        env::var("DATABASE_URL").map_err(|_| anyhow::anyhow!("DATABASE_URL must be set"))?;
    let db = PgPool::connect(&database_url).await?;
    verify_schema_contract(&db).await?;
    tokio::spawn(report_worker(db.clone()));
    let pipeline_database_url = env::var("PIPELINE_DATABASE_URL")
        .map_err(|_| anyhow::anyhow!("PIPELINE_DATABASE_URL must be set"))?;
    let pipeline_db = PgPool::connect(&pipeline_database_url).await?;
    let pipeline_token = env::var("PIPELINE_BEARER_TOKEN")
        .map_err(|_| anyhow::anyhow!("PIPELINE_BEARER_TOKEN must be set"))?;
    if pipeline_token.len() < 32 {
        anyhow::bail!("PIPELINE_BEARER_TOKEN must be at least 32 bytes");
    }
    let pipeline_token_hash = Sha256::digest(pipeline_token.as_bytes()).into();

    let address: SocketAddr = env::var("BIND_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8080".into())
        .parse()?;
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/ready", get(readiness))
        .route("/api/me", get(current_user))
        .route("/api/changes", get(list_changes).post(submit_change))
        .route("/api/changes/{id}/decisions", post(decide_change))
        .route("/api/reports", get(list_reports).post(submit_report))
        .route("/api/reports/{id}/download", get(download_report))
        .route("/api/alerts", get(list_alerts).post(submit_alert))
        .route("/api/alerts/{id}/decisions", post(decide_alert))
        .route("/api/geo/units", get(list_geographic_units))
        .route(
            "/api/field/submissions",
            get(list_field_submissions).post(submit_field_submission),
        )
        .route(
            "/api/field/submissions/{id}/reviews",
            post(review_field_submission),
        )
        .route(
            "/api/recommendations",
            get(list_recommendations).post(submit_recommendation),
        )
        .route("/api/recommendations/review", get(list_recommendations_for_review))
        .route(
            "/api/recommendations/{id}/reviews",
            post(review_recommendation),
        )
        .route(
            "/api/ingestion/sources/{source_id}/versions/{version_id}/batch",
            post(stage_ingestion_batch),
        )
        .route("/api/openapi.json", get(openapi))
        .route("/api/json-schema/health", get(health_schema))
        .route("/api/json-schema", get(api_schemas))
        .layer(DefaultBodyLimit::max(MAX_INGESTION_BODY_BYTES))
        .with_state(AppState {
            db,
            pipeline_db,
            pipeline_token_hash,
        })
        .layer(TraceLayer::new_for_http())
        .layer(TimeoutLayer::new(std::time::Duration::from_secs(30)));

    let listener = tokio::net::TcpListener::bind(address).await?;
    tracing::info!(%address, "NIRAPAD API listening");
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    const TEST_TOKEN: &str = "test-pipeline-token-with-at-least-32-bytes";

    fn test_state() -> AppState {
        AppState {
            db: PgPool::connect_lazy("postgres://localhost/nirapad").unwrap(),
            pipeline_db: PgPool::connect_lazy("postgres://localhost/nirapad").unwrap(),
            pipeline_token_hash: Sha256::digest(TEST_TOKEN.as_bytes()).into(),
        }
    }

    fn authenticated_headers() -> axum::http::HeaderMap {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer test-pipeline-token-with-at-least-32-bytes"),
        );
        headers
    }

    #[tokio::test]
    async fn ingestion_rejects_missing_bearer_token() {
        let error = stage_ingestion_batch(
            State(test_state()),
            Path(("source".to_owned(), Uuid::nil())),
            axum::http::HeaderMap::new(),
            Json(IngestionBatch { rows: vec![] }),
        )
        .await
        .err()
        .expect("missing token must be rejected");

        assert_eq!(error.status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn ingestion_rejects_duplicate_row_numbers_before_database_access() {
        let error = stage_ingestion_batch(
            State(test_state()),
            Path(("source".to_owned(), Uuid::nil())),
            authenticated_headers(),
            Json(IngestionBatch {
                rows: vec![
                    IngestionRow {
                        row_number: 1,
                        payload: serde_json::json!({"value": 1}),
                    },
                    IngestionRow {
                        row_number: 1,
                        payload: serde_json::json!({"value": 2}),
                    },
                ],
            }),
        )
        .await
        .err()
        .expect("duplicate row numbers must be rejected");

        assert_eq!(error.status, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn csv_report_fields_escape_quotes_and_delimiters() {
        assert_eq!(csv_field("plain"), "plain");
        assert_eq!(csv_field("district, west"), "\"district, west\"");
        assert_eq!(csv_field("a \"quoted\" value"), "\"a \"\"quoted\"\" value\"");
        assert_eq!(csv_field("=1+1"), "'=1+1");
    }

    #[test]
    fn report_worker_only_emits_supported_bounded_formats() {
        let (content_type, extension, content) = generate_report("csv", vec![]).unwrap();
        assert_eq!(content_type, "text/csv; charset=utf-8");
        assert_eq!(extension, "csv");
        assert!(String::from_utf8(content)
            .unwrap()
            .starts_with("observation_id,observed_at,unit_code"));
        assert!(generate_report("pdf", vec![]).is_err());
    }
}

