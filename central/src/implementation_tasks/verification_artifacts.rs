use std::collections::{BTreeMap, BTreeSet};

use axum::{
    body::Bytes,
    extract::{FromRequest, Path, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, types::Json as DbJson};

use super::{
    CHECK_FIELDS, authorize_executor_headers, bounded_object, git_oid, local_identifier,
    lock_executor_task, lowercase_hex, terminal,
};
use crate::{ApiError, Central, Reply, WorkspaceAccess, check_identifier};

pub(super) const MAX_BYTES: usize = 320 * 1024;
const MAX_ARTIFACTS: usize = 64;
const MAX_STREAM_BYTES: usize = 16 * 1024;
const CANDIDATE_FIELDS: [&str; 3] = ["revision", "resultTree", "patchSha256"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Artifact {
    version: u8,
    task_id: String,
    policy: Policy,
    check: Value,
    execution: Option<Execution>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    sha256: String,
    definition: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Execution {
    stdout: Stream,
    stderr: Stream,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Stream {
    encoding: String,
    data: String,
    #[serde(rename = "truncated")]
    _truncated: bool,
}

fn valid_stream(stream: &Stream) -> bool {
    match stream.encoding.as_str() {
        "utf-8" => stream.data.len() <= MAX_STREAM_BYTES,
        "base64" => {
            stream.data.len() <= MAX_STREAM_BYTES.div_ceil(3) * 4
                && STANDARD
                    .decode(&stream.data)
                    .is_ok_and(|bytes| bytes.len() <= MAX_STREAM_BYTES)
        }
        _ => false,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reference {
    sha256: String,
    size_bytes: usize,
}

fn valid_check(check: &Value) -> bool {
    check
        .as_object()
        .is_some_and(|fields| fields.len() == CHECK_FIELDS.len())
        && check["id"]
            .as_str()
            .is_some_and(|id| local_identifier(id, 100))
        && matches!(
            check["status"].as_str(),
            Some("passed" | "failed" | "timed_out")
        )
        && check["attempt"].as_u64().is_some_and(|attempt| attempt > 0)
        && check["startedAtMs"].as_u64().is_some_and(|start| start > 0)
        && check["durationMs"].as_u64().is_some()
        && git_oid(&check["revision"])
        && git_oid(&check["resultTree"])
        && check["patchSha256"]
            .as_str()
            .is_some_and(|hash| lowercase_hex(hash, 64))
}

pub(super) async fn upload<Q>(
    State(central): State<Central<Q>>,
    Path((project, id, sha256)): Path<(String, String, String)>,
    request: Request,
) -> Reply {
    let headers = request.headers().clone();
    let executor = authorize_executor_headers(&central, &project, &headers).await?;
    check_identifier(&id)?;
    let bytes = match Bytes::from_request(request, &()).await {
        Ok(bytes) => bytes,
        Err(error) => return Ok(error.into_response()),
    };
    if !lowercase_hex(&sha256, 64)
        || bytes.len() > MAX_BYTES
        || hex::encode(Sha256::digest(&bytes)) != sha256
    {
        return Err(ApiError::Invalid("invalid verification artifact digest"));
    }
    let invalid = || ApiError::Invalid("invalid verification artifact");
    let artifact: Artifact = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if artifact.version != 1
        || !valid_check(&artifact.check)
        || !lowercase_hex(&artifact.policy.sha256, 64)
        || !artifact.policy.definition.is_object()
        || hex::encode(Sha256::digest(
            artifact.policy.definition.to_string().as_bytes(),
        )) != artifact.policy.sha256
        || !artifact.execution.as_ref().map_or_else(
            || artifact.check["status"] == "failed",
            |execution| {
                [&execution.stdout, &execution.stderr]
                    .into_iter()
                    .all(valid_stream)
            },
        )
    {
        return Err(invalid());
    }
    let mut tx = central.reviews.pool().begin().await?;
    let task = lock_executor_task(&mut tx, &project, &id, executor).await?;
    let request_id = task["localRequestId"].as_str().ok_or(ApiError::Storage)?;
    if artifact.task_id.strip_prefix("task-") != Some(request_id) {
        return Err(ApiError::Invalid(
            "verification artifact does not belong to the task",
        ));
    }
    let existing = sqlx::query_scalar::<_, Vec<u8>>(
        "SELECT content FROM pika_implementation_verification_artifacts WHERE task_id=$1 AND sha256=$2",
    )
    .bind(&id).bind(&sha256).fetch_optional(&mut *tx).await?;
    if let Some(existing) = existing {
        if existing.as_slice() != bytes.as_ref() {
            return Err(ApiError::Conflict);
        }
        tx.commit().await?;
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    if terminal(task["state"].as_str().ok_or(ApiError::Storage)?) {
        return Err(ApiError::Conflict);
    }
    let count = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM pika_implementation_verification_artifacts WHERE task_id=$1",
    )
    .bind(&id)
    .fetch_one(&mut *tx)
    .await?;
    if count >= MAX_ARTIFACTS as i64 {
        return Err(ApiError::Invalid(
            "too many verification artifacts for the task",
        ));
    }
    sqlx::query(
        "INSERT INTO pika_implementation_verification_artifacts
         (task_id,sha256,content,check_record,policy_sha256) VALUES ($1,$2,$3,$4,$5)",
    )
    .bind(&id)
    .bind(&sha256)
    .bind(bytes.as_ref())
    .bind(DbJson(artifact.check))
    .bind(artifact.policy.sha256)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::CREATED.into_response())
}

pub(super) async fn report_checks(
    db: &mut PgConnection,
    id: &str,
    verification: &Value,
    observation: &Value,
    previous: &Value,
) -> Result<Value, ApiError> {
    let checks = verification["checks"]
        .as_array()
        .ok_or(ApiError::Invalid("expected an executor evidence list"))?;
    let mut projected = Vec::with_capacity(checks.len());
    let mut seen = BTreeSet::new();
    let mut previous_artifacts = BTreeMap::new();
    let previous_report = &previous["implementationVerification"];
    if previous_report["policySha256"] == verification["policySha256"] {
        for check in previous_report["checks"].as_array().into_iter().flatten() {
            if let Some(key) = attempt_key(check)
                && let Some(reference) = check.get("artifact")
            {
                previous_artifacts.insert(key, (check, reference));
            }
        }
    }
    for source in checks {
        let mut check = bounded_object(source, CHECK_FIELDS)?;
        let previous_reference = attempt_key(&check)
            .and_then(|key| previous_artifacts.get(&key))
            .filter(|(saved, _)| {
                CHECK_FIELDS
                    .iter()
                    .all(|field| saved[*field] == check[*field])
            })
            .map(|(_, reference)| *reference);
        let announced_reference = source.get("artifact");
        if let Some(reference) = announced_reference.or(previous_reference) {
            let invalid = || ApiError::Invalid("invalid verification artifact reference");
            let parsed: Reference =
                serde_json::from_value(reference.clone()).map_err(|_| invalid())?;
            if !lowercase_hex(&parsed.sha256, 64)
                || !(1..=MAX_BYTES).contains(&parsed.size_bytes)
                || seen.len() == MAX_ARTIFACTS
                || !seen.insert(parsed.sha256.clone())
                || !valid_check(&check)
                || CANDIDATE_FIELDS.iter().any(|field| {
                    observation.get(*field).or_else(|| previous.get(*field)) != Some(&check[*field])
                })
            {
                return Err(invalid());
            }
            if previous_reference.is_some_and(|saved| saved != reference) {
                return Err(ApiError::Conflict);
            }
            let (size, stored_check, policy) = sqlx::query_as::<_, (i32, DbJson<Value>, String)>(
                "SELECT octet_length(content),check_record,policy_sha256
                 FROM pika_implementation_verification_artifacts WHERE task_id=$1 AND sha256=$2",
            )
            .bind(id)
            .bind(&parsed.sha256)
            .fetch_optional(&mut *db)
            .await?
            .ok_or(ApiError::Conflict)?;
            if size as usize != parsed.size_bytes
                || stored_check.0 != check
                || verification["policySha256"] != policy
            {
                return Err(ApiError::Invalid(
                    "verification artifact does not match the recorded check",
                ));
            }
            check["artifact"] = reference.clone();
        }
        projected.push(check);
    }
    Ok(Value::Array(projected))
}

fn attempt_key(check: &Value) -> Option<(&str, u64)> {
    Some((check["id"].as_str()?, check["attempt"].as_u64()?))
}

pub(crate) async fn download<Q>(
    State(central): State<Central<Q>>,
    Path((id, sha256)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    let access = central.workspace_access(&headers)?;
    check_identifier(&id)?;
    if !lowercase_hex(&sha256, 64) {
        return Err(ApiError::NotFound);
    }
    let body = sqlx::query_scalar::<_, Vec<u8>>(
        "SELECT artifact.content
         FROM pika_implementation_verification_artifacts artifact
         JOIN pika_implementation_tasks task ON task.id=artifact.task_id
         WHERE artifact.task_id=$1 AND artifact.sha256=$2 AND (NOT $3 OR task.issue_id IS NOT NULL)
           AND task.observation->'implementationVerification'->'checks' @>
             jsonb_build_array(jsonb_build_object('artifact',jsonb_build_object('sha256',$2)))",
    )
    .bind(&id)
    .bind(&sha256)
    .bind(access == WorkspaceAccess::Operator)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        body,
    )
        .into_response())
}
