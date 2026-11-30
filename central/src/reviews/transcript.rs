use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, put},
};
use pika_pi_queue::{Attempt, AttemptState, JobSnapshot, JobState, LeaseKey, Queue};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use super::{CHILD_PREFIX, PROFILES, authorize_review, child_id, sessions};
use crate::{ApiError, Central, Reply, check_identifier, check_lease};

pub(super) const CAPABILITY: &str = "review.transcript";

const MAX_ARCHIVE_BYTES: usize = 128 * 1024;
const MAX_MESSAGE_BYTES: usize = 24 * 1024;
const MAX_MESSAGES: usize = 256;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Save {
    key: LeaseKey,
    session_id: String,
    transcript: Transcript,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Transcript {
    version: u8,
    messages: Vec<Message>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    truncated: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Message {
    role: Role,
    text: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    User,
    Assistant,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    session_id: String,
    transcript: Transcript,
}

pub(crate) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route(
            "/v1/devices/{device}/review-transcripts",
            put(save::<Q>).layer(DefaultBodyLimit::max(MAX_ARCHIVE_BYTES + 2048)),
        )
        .route(
            "/v1/reviews/{review}/transcripts/{stage}/{generation}",
            get(read::<Q>),
        )
}

impl Transcript {
    fn encode(&self) -> Result<Vec<u8>, ApiError> {
        let invalid = ApiError::Invalid("invalid review conversation");
        if self.version != 1
            || !(1..=MAX_MESSAGES).contains(&self.messages.len())
            || self.messages.iter().any(|message| {
                message.text.len() > MAX_MESSAGE_BYTES || message.text.trim().is_empty()
            })
        {
            return Err(invalid);
        }
        let bytes = serde_json::to_vec(self).map_err(|_| ApiError::Storage)?;
        if bytes.len() > MAX_ARCHIVE_BYTES {
            return Err(invalid);
        }
        Ok(bytes)
    }
}

async fn save<Q: Queue>(
    State(central): State<Central<Q>>,
    Path(device): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Save>,
) -> Reply {
    let credential = central.device_token(&headers)?;
    let access = central.registry.authorize(&device, &credential).await?;
    check_lease(&device, &input.key)?;
    if !sessions::valid_id(&input.session_id) {
        return Err(ApiError::Invalid("invalid review conversation session ID"));
    }
    let body = input.transcript.encode()?;
    let (digest, stage) = input
        .key
        .job
        .strip_prefix(CHILD_PREFIX)
        .and_then(|suffix| suffix.split_at_checked(64))
        .ok_or(ApiError::Unauthorized)?;
    let mut db = central.reviews.pool().acquire().await?;
    let lease = central
        .queue
        .lock_live_lease(&input.key)
        .await?
        .ok_or(ApiError::Conflict)?;
    if !PROFILES.contains(&lease.profile.as_str())
        || !access.grant.projects.contains(&lease.project)
        || !access.grant.profiles.contains(&lease.profile)
        || !lease
            .required_capabilities
            .iter()
            .any(|name| name == CAPABILITY)
    {
        return Err(ApiError::Unauthorized);
    }
    let (workflow, source_only) = sqlx::query_as::<_, (String, bool)>(
        "SELECT id, NOT (request ? 'patch') FROM pika_review_workflows
         WHERE encode(sha256(id::bytea),'hex')=$1 AND request->>'project'=$2
            AND phase='reviewing' AND swarm_schedule->'recordWorkerTranscripts'='true'::jsonb
            AND swarm_schedule->'workers' ? $3::text
            AND COALESCE(swarm_schedule->'agents'->>$3,$3)=$4",
    )
    .bind(digest)
    .bind(&lease.project)
    .bind(stage)
    .bind(&lease.profile)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(ApiError::Unauthorized)?;
    if source_only
        && input
            .transcript
            .messages
            .iter()
            .any(|message| matches!(message.role, Role::Assistant))
    {
        return Err(ApiError::Invalid(
            "snapshot-only review conversations contain user messages only",
        ));
    }

    let saved = sqlx::query_scalar::<_, String>(
        "INSERT INTO pika_review_transcripts (workflow_id,stage,generation,session_id,body)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (workflow_id,stage,generation) DO UPDATE SET session_id=EXCLUDED.session_id
         WHERE pika_review_transcripts.session_id=EXCLUDED.session_id
            AND pika_review_transcripts.body=EXCLUDED.body RETURNING stage",
    )
    .bind(workflow)
    .bind(stage)
    .bind(input.key.generation)
    .bind(input.session_id)
    .bind(body)
    .fetch_optional(&mut *db)
    .await?;
    if saved.is_none() {
        return Err(ApiError::Conflict);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub(super) fn published_attempt(
    job: &JobSnapshot,
    report_accepted: bool,
) -> Option<(&Attempt, &str)> {
    if !PROFILES.contains(&job.job.profile.as_str()) {
        return None;
    }
    let attempt = job.attempts.last()?;
    let output = attempt.output.as_ref()?;
    let visible = match (job.state, attempt.state) {
        (JobState::Succeeded, AttemptState::Succeeded) => report_accepted,
        (JobState::Failed, AttemptState::Failed) => output["reason"] == "sandbox_command_failed",
        _ => false,
    };
    let session_id = output.get("sessionId")?.as_str()?;
    (visible && sessions::valid_id(session_id)).then_some((attempt, session_id))
}

pub(super) async fn available(
    pool: &PgPool,
    workflow: &str,
) -> Result<Vec<(String, i32, String)>, ApiError> {
    Ok(sqlx::query_as(
        "SELECT stage, generation, session_id FROM pika_review_transcripts WHERE workflow_id=$1",
    )
    .bind(workflow)
    .fetch_all(pool)
    .await?)
}

async fn read<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((review, stage, generation)): Path<(String, String, i32)>,
    headers: HeaderMap,
) -> Reply {
    authorize_review(&central, &headers, &review).await?;
    check_identifier(&stage)?;
    if generation < 1 {
        return Err(ApiError::Invalid(
            "review conversation generation must be positive",
        ));
    }
    let (session_id, body, report_accepted) = sqlx::query_as::<_, (String, Vec<u8>, bool)>(
        "SELECT session_id, body, COALESCE(workflow.report_verdicts->>transcript.stage='accepted', false)
         FROM pika_review_transcripts transcript
         JOIN pika_review_workflows workflow ON workflow.id=transcript.workflow_id
         WHERE workflow.id=$1 AND stage=$2 AND generation=$3",
    )
    .bind(&review)
    .bind(&stage)
    .bind(generation)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    let job = central
        .queue
        .inspect(&child_id(&review, &stage))
        .await?
        .ok_or(ApiError::NotFound)?;
    if !published_attempt(&job, report_accepted).is_some_and(|(attempt, published)| {
        attempt.key.generation == generation && published == session_id
    }) {
        return Err(ApiError::NotFound);
    }
    let transcript = serde_json::from_slice(&body).map_err(|_| ApiError::Storage)?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(Conversation {
            session_id,
            transcript,
        }),
    )
        .into_response())
}
