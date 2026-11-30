use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use pika_pi_queue::{JobSnapshot, LeaseKey, LockedLease, Queue};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool, Postgres, pool::PoolConnection};

use super::{CHILD_PREFIX, child_id, questions, waits};
use crate::{ApiError, Central, Reply, check_lease, registry::DeviceAccess};

pub(super) const CAPABILITY: &str = "review.session";
const MAX_BYTES: usize = 512 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Load {
    key: LeaseKey,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Save {
    key: LeaseKey,
    session_id: String,
    sha256: String,
    body_base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    session_id: String,
    sha256: String,
    body_base64: String,
}

struct Workflow {
    id: String,
    source: Option<(String, i32)>,
}

struct SessionLease<G> {
    _access: DeviceAccess,
    lease: LockedLease<G>,
    db: PoolConnection<Postgres>,
}

pub(crate) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new().route(
        "/v1/devices/{device}/review-sessions",
        post(load::<Q>)
            .put(save::<Q>)
            .layer(DefaultBodyLimit::max(1024 * 1024)),
    )
}

async fn authorize<Q: Queue>(
    central: &Central<Q>,
    device: &str,
    headers: &HeaderMap,
    key: &LeaseKey,
) -> Result<SessionLease<Q::LeaseGuard>, ApiError> {
    let credential = central.device_token(headers)?;
    let access = central.registry.authorize(device, &credential).await?;
    check_lease(device, key)?;
    let db = central.reviews.pool().acquire().await?;
    let lease = central
        .queue
        .lock_live_lease(key)
        .await?
        .ok_or(ApiError::Conflict)?;
    if lease.profile != "orchestrator"
        || !access.grant.projects.contains(&lease.project)
        || !access.grant.profiles.contains(&lease.profile)
        || !lease
            .required_capabilities
            .iter()
            .any(|name| name == CAPABILITY)
    {
        return Err(ApiError::Unauthorized);
    }
    Ok(SessionLease {
        _access: access,
        lease,
        db,
    })
}

async fn workflow(
    db: &mut PgConnection,
    project: &str,
    key: &LeaseKey,
) -> Result<Workflow, ApiError> {
    let (digest, stage) = key
        .job
        .strip_prefix(CHILD_PREFIX)
        .and_then(|suffix| suffix.split_at_checked(64))
        .ok_or(ApiError::Unauthorized)?;
    let (id, phase, round, wake_round, source_job, generation) = sqlx::query_as::<_, (String, String, i16, i16, Option<String>, Option<i32>)>(
        "SELECT id, phase, plan_round, wake_round, lead_session_job, lead_session_generation FROM pika_review_workflows
         WHERE encode(sha256(id::bytea),'hex')=$1 AND request->>'project'=$2 AND swarm_schedule->'resumeSession'='true'::jsonb",
    ).bind(digest).bind(project).fetch_optional(db).await?.ok_or(ApiError::Unauthorized)?;

    let prior = match stage {
        "synthesis" if phase == "synthesizing" && wake_round > 0 => Some(waits::stage(wake_round)),
        "synthesis" if phase == "synthesizing" => Some(questions::plan_stage(round)),
        _ if phase == "reviewing" && waits::round(stage) == Some(wake_round) => {
            Some(if wake_round > 1 {
                waits::stage(wake_round - 1)
            } else {
                questions::plan_stage(round)
            })
        }
        _ if phase == "planning" && questions::plan_round(stage) == Some(round) => {
            (round > 0).then(|| questions::plan_stage(round - 1))
        }
        _ => return Err(ApiError::Conflict),
    };
    let source = source_job.zip(generation);
    if source.as_ref().map(|(job, _)| job) != prior.map(|stage| child_id(&id, &stage)).as_ref() {
        return Err(ApiError::Conflict);
    }
    Ok(Workflow { id, source })
}

async fn predecessor(
    db: &mut PgConnection,
    workflow: &Workflow,
) -> Result<Option<(String, String, Vec<u8>)>, ApiError> {
    let Some((job, generation)) = &workflow.source else {
        return Ok(None);
    };
    let checkpoint = sqlx::query_as::<_, (String, String, Vec<u8>)>(
        "SELECT session_id,sha256,body FROM pika_review_sessions WHERE workflow_id=$1 AND job_id=$2 AND generation=$3",
    ).bind(&workflow.id).bind(job).bind(generation).fetch_optional(db).await?.ok_or(ApiError::Conflict)?;
    Ok(Some(checkpoint))
}

async fn load<Q: Queue>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Load>,
) -> Reply {
    let mut access = authorize(&central, &device, &headers, &input.key).await?;
    let workflow = workflow(&mut access.db, &access.lease.project, &input.key).await?;
    let no_store = [(header::CACHE_CONTROL, "no-store")];
    match predecessor(&mut access.db, &workflow).await? {
        Some((session_id, sha256, body)) => Ok((
            no_store,
            Json(Snapshot {
                session_id,
                sha256,
                body_base64: STANDARD.encode(body),
            }),
        )
            .into_response()),
        None => Ok((StatusCode::NO_CONTENT, no_store).into_response()),
    }
}

pub(super) fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || matches!(byte, b'a'..=b'f')
            }
        })
}

fn entries(body: &[u8], id: &str) -> Result<Vec<Value>, ApiError> {
    let invalid = || ApiError::Invalid("invalid Pi review session checkpoint");
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Document {
        version: u8,
        entries: Vec<Value>,
    }
    let document: Document = serde_json::from_slice(body).map_err(|_| invalid())?;
    if document.version != 1
        || !document.entries.first().is_some_and(|header| {
            header["type"] == "session" && header["version"] == 3 && header["id"] == id
        })
    {
        return Err(invalid());
    }
    Ok(document.entries)
}

async fn save<Q: Queue>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Save>,
) -> Reply {
    let mut access = authorize(&central, &device, &headers, &input.key).await?;
    if !valid_id(&input.session_id) || input.body_base64.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err(ApiError::Invalid("invalid Pi review session checkpoint"));
    }
    let body = STANDARD
        .decode(&input.body_base64)
        .map_err(|_| ApiError::Invalid("invalid Pi review session checkpoint encoding"))?;
    if body.len() > MAX_BYTES || hex::encode(Sha256::digest(&body)) != input.sha256 {
        return Err(ApiError::Invalid(
            "invalid Pi review session checkpoint digest or size",
        ));
    }
    let entries = entries(&body, &input.session_id)?;
    let workflow = workflow(&mut access.db, &access.lease.project, &input.key).await?;
    if let Some((id, _, previous)) = predecessor(&mut access.db, &workflow).await? {
        if input.session_id != id || !extends(&entries, &previous, &id)? {
            return Err(ApiError::Conflict);
        }
    }
    let saved = sqlx::query_scalar::<_, String>(
        "INSERT INTO pika_review_sessions (workflow_id,job_id,generation,session_id,sha256,body)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (job_id,generation) DO UPDATE SET sha256=EXCLUDED.sha256
         WHERE pika_review_sessions.workflow_id=EXCLUDED.workflow_id AND pika_review_sessions.session_id=EXCLUDED.session_id
            AND pika_review_sessions.sha256=EXCLUDED.sha256 AND pika_review_sessions.body=EXCLUDED.body RETURNING job_id",
    ).bind(&workflow.id).bind(&input.key.job).bind(input.key.generation).bind(&input.session_id)
        .bind(&input.sha256).bind(&body).fetch_optional(&mut *access.db).await?;
    if saved.is_none() {
        return Err(ApiError::Conflict);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

fn extends(next: &[Value], previous: &[u8], id: &str) -> Result<bool, ApiError> {
    let prior = entries(previous, id).map_err(|_| ApiError::Storage)?;
    Ok(next.len() > prior.len() && next[1..].starts_with(&prior[1..]))
}

pub(super) async fn accept(
    db: &mut PgConnection,
    workflow: &str,
    job: &JobSnapshot,
    output: &Value,
) -> Result<bool, ApiError> {
    let Some(attempt) = job.attempts.last() else {
        return Ok(false);
    };
    let Some(id) = output["sessionId"].as_str() else {
        return Ok(false);
    };
    Ok(sqlx::query("UPDATE pika_review_workflows SET lead_session_job=$2,lead_session_generation=$3 WHERE id=$1
        AND EXISTS (SELECT 1 FROM pika_review_sessions WHERE workflow_id=$1 AND job_id=$2 AND generation=$3 AND session_id=$4)")
        .bind(workflow).bind(&job.job.id).bind(attempt.key.generation).bind(id).execute(db).await?.rows_affected() == 1)
}

pub(crate) async fn prune(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "WITH expired AS (
        SELECT checkpoint.job_id,checkpoint.generation FROM pika_review_sessions checkpoint
        JOIN pika_review_workflows workflow ON workflow.id=checkpoint.workflow_id
        WHERE workflow.phase IN ('completed','partial','failed','cancelled')
          AND workflow.checked_at < clock_timestamp()-interval '24 hours'
        ORDER BY workflow.checked_at,checkpoint.job_id,checkpoint.generation LIMIT 128
    ) DELETE FROM pika_review_sessions checkpoint USING expired
      WHERE checkpoint.job_id=expired.job_id AND checkpoint.generation=expired.generation",
    )
    .execute(pool)
    .await?;
    Ok(())
}
