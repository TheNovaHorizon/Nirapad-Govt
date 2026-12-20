use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::{collections::HashSet, env, net::SocketAddr};
use subtle::ConstantTimeEq;
use tower_http::{timeout::TimeoutLayer, trace::TraceLayer};
use tracing_subscriber::EnvFilter;
use utoipa::OpenApi;
use uuid::Uuid;

const MAX_INGESTION_BODY_BYTES: usize = 5 * 1024 * 1024;
const MAX_INGESTION_ROWS: usize = 1_000;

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

#[derive(OpenApi)]
#[openapi(
    paths(health, readiness, stage_ingestion_batch, health_schema),
    components(schemas(
        HealthResponse,
        ReadinessResponse,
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
        .route(
            "/api/ingestion/sources/{source_id}/versions/{version_id}/batch",
            post(stage_ingestion_batch),
        )
        .route("/api/openapi.json", get(openapi))
        .route("/api/json-schema/health", get(health_schema))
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
}

