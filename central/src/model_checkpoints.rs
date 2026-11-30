use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use pika_pi_queue::{LeaseKey, LockedLease, Queue};
use serde::Deserialize;
use serde_json::json;
use sqlx::{PgPool, Postgres, Transaction, types::Json as DbJson};

use crate::{
    ApiError, Central, Reply, budget::LeaseOwner, check_identifier, check_lease,
    registry::DeviceAccess, reviews::review_job_run,
};

const MAX_RESPONSE_BYTES: usize = 512 * 1024;
const MAX_JOB_BYTES: i64 = 8 * 1024 * 1024;
const MAX_JOB_RESPONSES: i64 = 64;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Upload {
    key: LeaseKey,
    model_request_id: String,
    body_base64: String,
}

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new().route(
        "/v1/devices/{device}/model-checkpoints/{request_sha256}",
        post(download::<Q>)
            .put(upload::<Q>)
            .layer(DefaultBodyLimit::max(1024 * 1024)),
    )
}

struct CheckpointLease<G> {
    _access: DeviceAccess,
    lease: LockedLease<G>,
    database: Transaction<'static, Postgres>,
    run: String,
    credential: [u8; 32],
}

async fn authorize<Q: Queue>(
    central: &Central<Q>,
    device: &str,
    headers: &HeaderMap,
    key: &LeaseKey,
    request_sha256: &str,
) -> Result<CheckpointLease<Q::LeaseGuard>, ApiError> {
    let credential = central.device_token(headers)?;
    let access = central.registry.authorize(device, &credential).await?;
    check_lease(device, key)?;
    if request_sha256.len() != 64
        || !request_sha256
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    {
        return Err(ApiError::Invalid("invalid model checkpoint SHA-256"));
    }
    let mut database = central.reviews.pool().begin().await?;
    let lease = central
        .queue
        .lock_live_lease(key)
        .await?
        .ok_or(ApiError::Conflict)?;
    if !access.grant.projects.contains(&lease.project)
        || !access.grant.profiles.contains(&lease.profile)
    {
        return Err(ApiError::Unauthorized);
    }
    let run = review_job_run(&mut database, &lease.project, &key.job)
        .await?
        .ok_or(ApiError::Unauthorized)?;
    Ok(CheckpointLease {
        _access: access,
        lease,
        database,
        run,
        credential,
    })
}

async fn download<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((device, request_sha256)): Path<(String, String)>,
    headers: HeaderMap,
    Json(key): Json<LeaseKey>,
) -> Reply {
    let mut scope = authorize(&central, &device, &headers, &key, &request_sha256).await?;
    let (content, generation) = sqlx::query_as::<_, (Vec<u8>, i32)>(
        "SELECT content, generation FROM pika_model_checkpoints
         WHERE job_id = $1 AND request_sha256 = $2 AND project = $3 AND profile = $4
           AND generation < $5 AND expires_at > clock_timestamp()",
    )
    .bind(&key.job)
    .bind(&request_sha256)
    .bind(&scope.lease.project)
    .bind(&scope.lease.profile)
    .bind(key.generation)
    .fetch_optional(&mut *scope.database)
    .await?
    .ok_or(ApiError::NotFound)?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"bodyBase64": STANDARD.encode(content), "generation": generation})),
    )
        .into_response())
}

async fn upload<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((device, request_sha256)): Path<(String, String)>,
    headers: HeaderMap,
    Json(upload): Json<Upload>,
) -> Reply {
    check_identifier(&upload.model_request_id)?;
    if upload.body_base64.len() > MAX_RESPONSE_BYTES.div_ceil(3) * 4 {
        return Err(ApiError::Invalid(
            "model checkpoint response exceeds 512 KiB",
        ));
    }
    let content = STANDARD
        .decode(&upload.body_base64)
        .map_err(|_| ApiError::Invalid("invalid model checkpoint base64"))?;
    if content.is_empty() || content.len() > MAX_RESPONSE_BYTES {
        return Err(ApiError::Invalid(
            "expected a model checkpoint response of up to 512 KiB",
        ));
    }
    let mut scope = authorize(&central, &device, &headers, &upload.key, &request_sha256).await?;
    let project = &scope.lease.project;
    let profile = &scope.lease.profile;
    let job = &upload.key.job;
    let request = &upload.model_request_id;
    let paid = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM pika_model_requests
          WHERE project = $1 AND id = $2 AND run = $3 AND lease_owner = $4
            AND reported AND usage IS NOT NULL)",
    )
    .bind(project)
    .bind(request)
    .bind(&scope.run)
    .bind(DbJson(LeaseOwner::new(
        upload.key.clone(),
        &scope.credential,
    )))
    .fetch_one(&mut *scope.database)
    .await?;
    if !paid {
        return Err(ApiError::NotFound);
    }

    sqlx::query(
        "DELETE FROM pika_model_checkpoints WHERE job_id = $1 AND expires_at <= clock_timestamp()",
    )
    .bind(job)
    .execute(&mut *scope.database)
    .await?;
    let prior = sqlx::query_scalar::<_, bool>(
        "SELECT (job_id, request_sha256, model_request_id, generation, project, profile, content)
             = ($1, $2, $3, $4, $5, $6, $7)
         FROM pika_model_checkpoints
         WHERE (job_id = $1 AND request_sha256 = $2) OR (project = $5 AND model_request_id = $3)",
    )
    .bind(job)
    .bind(&request_sha256)
    .bind(request)
    .bind(upload.key.generation)
    .bind(project)
    .bind(profile)
    .bind(&content)
    .fetch_all(&mut *scope.database)
    .await?;
    match prior.as_slice() {
        [true] => return Ok(StatusCode::NO_CONTENT.into_response()),
        [] => {}
        _ => return Err(ApiError::Conflict),
    }

    let room = sqlx::query_scalar::<_, bool>(
        "SELECT count(*) < $2 AND COALESCE(sum(octet_length(content)), 0) + $3::bigint <= $4
         FROM pika_model_checkpoints WHERE job_id = $1",
    )
    .bind(job)
    .bind(MAX_JOB_RESPONSES)
    .bind(content.len() as i64)
    .bind(MAX_JOB_BYTES)
    .fetch_one(&mut *scope.database)
    .await?;
    if !room {
        return Err(ApiError::CheckpointCapacity);
    }
    sqlx::query(
        "INSERT INTO pika_model_checkpoints
         (job_id, request_sha256, model_request_id, generation, project, profile, content)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(job)
    .bind(&request_sha256)
    .bind(request)
    .bind(upload.key.generation)
    .bind(project)
    .bind(profile)
    .bind(content)
    .execute(&mut *scope.database)
    .await?;
    scope.database.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub(super) async fn prune(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "WITH expired AS (
            SELECT job_id, request_sha256 FROM pika_model_checkpoints
            WHERE expires_at <= statement_timestamp() ORDER BY expires_at
            LIMIT 1024 FOR UPDATE SKIP LOCKED
         )
         DELETE FROM pika_model_checkpoints USING expired
         WHERE (pika_model_checkpoints.job_id, pika_model_checkpoints.request_sha256)
             = (expired.job_id, expired.request_sha256)",
    )
    .execute(pool)
    .await?;
    Ok(())
}
