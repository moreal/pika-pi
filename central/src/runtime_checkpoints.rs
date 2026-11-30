pub(super) mod trace;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use pika_pi_queue::{LeaseKey, LockedLease, Queue, valid_capability};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};

use crate::{ApiError, Central, Reply, check_lease, registry::DeviceAccess};

const CAPABILITY: &str = "runtime.checkpoint";
const MAX_BYTES: usize = 512 * 1024;
const MAX_SEQUENCE: i64 = 9_007_199_254_740_991;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Load {
    key: LeaseKey,
    format: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Save {
    key: LeaseKey,
    format: String,
    sequence: i64,
    sha256: String,
    body_base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    generation: i32,
    sequence: i64,
    format: String,
    sha256: String,
    body_base64: String,
}

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new().route(
        "/v1/devices/{device}/runtime-checkpoints",
        post(load::<Q>)
            .put(save::<Q>)
            .layer(DefaultBodyLimit::max(1024 * 1024)),
    )
}

struct CheckpointLease<G> {
    _access: DeviceAccess,
    lease: LockedLease<G>,
    database: Transaction<'static, Postgres>,
}

async fn authorize<Q: Queue>(
    central: &Central<Q>,
    device: &str,
    headers: &HeaderMap,
    key: &LeaseKey,
    format: &str,
) -> Result<CheckpointLease<Q::LeaseGuard>, ApiError> {
    let credential = central.device_token(headers)?;
    let access = central.registry.authorize(device, &credential).await?;
    check_lease(device, key)?;
    if !valid_capability(format) {
        return Err(ApiError::Invalid("invalid runtime checkpoint format"));
    }
    let database = central.reviews.pool().begin().await?;
    let lease = central
        .queue
        .lock_live_lease(key)
        .await?
        .ok_or(ApiError::Conflict)?;
    if !access.grant.projects.contains(&lease.project)
        || !access.grant.profiles.contains(&lease.profile)
        || !lease
            .required_capabilities
            .iter()
            .any(|name| name == CAPABILITY)
    {
        return Err(ApiError::Unauthorized);
    }
    Ok(CheckpointLease {
        _access: access,
        lease,
        database,
    })
}

async fn load<Q: Queue>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(request): Json<Load>,
) -> Reply {
    let mut scope = authorize(&central, &device, &headers, &request.key, &request.format).await?;
    let (generation, sequence, format, sha256, content) =
        sqlx::query_as::<_, (i32, i64, String, String, Vec<u8>)>(
            "SELECT generation, sequence, format, sha256, content FROM pika_runtime_checkpoints
             WHERE job_id = $1 AND project = $2 AND profile = $3
               AND generation < $4 AND expires_at > clock_timestamp()",
        )
        .bind(&request.key.job)
        .bind(&scope.lease.project)
        .bind(&scope.lease.profile)
        .bind(request.key.generation)
        .fetch_optional(&mut *scope.database)
        .await?
        .ok_or(ApiError::NotFound)?;
    if format != request.format {
        return Err(ApiError::Conflict);
    }
    let snapshot = Snapshot {
        generation,
        sequence,
        format,
        sha256,
        body_base64: STANDARD.encode(content),
    };
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(snapshot)).into_response())
}

async fn save<Q: Queue>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(request): Json<Save>,
) -> Reply {
    let mut scope = authorize(&central, &device, &headers, &request.key, &request.format).await?;
    if !(1..=MAX_SEQUENCE).contains(&request.sequence) {
        return Err(ApiError::Invalid("invalid runtime checkpoint sequence"));
    }
    if request.body_base64.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err(ApiError::Invalid("runtime checkpoint exceeds 512 KiB"));
    }
    let content = STANDARD
        .decode(&request.body_base64)
        .map_err(|_| ApiError::Invalid("invalid runtime checkpoint base64"))?;
    if content.is_empty() || content.len() > MAX_BYTES {
        return Err(ApiError::Invalid(
            "expected a runtime checkpoint of up to 512 KiB",
        ));
    }
    if request.sha256 != hex::encode(Sha256::digest(&content)) {
        return Err(ApiError::Invalid("runtime checkpoint SHA-256 mismatch"));
    }
    let saved = sqlx::query(
        "INSERT INTO pika_runtime_checkpoints
             (job_id, project, profile, generation, sequence, format, sha256, content, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp() + INTERVAL '24 hours')
         ON CONFLICT (job_id) DO UPDATE
         SET generation = EXCLUDED.generation, sequence = EXCLUDED.sequence, format = EXCLUDED.format,
             sha256 = EXCLUDED.sha256, content = EXCLUDED.content, expires_at = EXCLUDED.expires_at
         WHERE pika_runtime_checkpoints.project = EXCLUDED.project
           AND pika_runtime_checkpoints.profile = EXCLUDED.profile
           AND (pika_runtime_checkpoints.expires_at <= clock_timestamp()
                OR (pika_runtime_checkpoints.format = EXCLUDED.format
                    AND pika_runtime_checkpoints.generation <= EXCLUDED.generation
                    AND pika_runtime_checkpoints.sequence < EXCLUDED.sequence))",
    )
    .bind(&request.key.job)
    .bind(&scope.lease.project)
    .bind(&scope.lease.profile)
    .bind(request.key.generation)
    .bind(request.sequence)
    .bind(&request.format)
    .bind(&request.sha256)
    .bind(&content)
    .execute(&mut *scope.database)
    .await?
    .rows_affected();
    if saved == 0 {
        let replay = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM pika_runtime_checkpoints
             WHERE job_id = $1 AND project = $2 AND profile = $3 AND generation = $4
               AND sequence = $5 AND format = $6 AND sha256 = $7 AND content = $8)",
        )
        .bind(&request.key.job)
        .bind(&scope.lease.project)
        .bind(&scope.lease.profile)
        .bind(request.key.generation)
        .bind(request.sequence)
        .bind(&request.format)
        .bind(&request.sha256)
        .bind(&content)
        .fetch_one(&mut *scope.database)
        .await?;
        if !replay {
            return Err(ApiError::Conflict);
        }
    }
    scope.database.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub(super) async fn prune(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "WITH expired AS (
            SELECT job_id FROM pika_runtime_checkpoints
            WHERE expires_at <= statement_timestamp() ORDER BY expires_at
            LIMIT 1024 FOR UPDATE SKIP LOCKED
         )
         DELETE FROM pika_runtime_checkpoints USING expired
         WHERE pika_runtime_checkpoints.job_id = expired.job_id",
    )
    .execute(pool)
    .await?;
    Ok(())
}
