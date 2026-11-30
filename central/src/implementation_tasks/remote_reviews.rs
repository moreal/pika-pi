use axum::{
    body::Bytes,
    extract::{FromRequest, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, types::Json as DbJson};

use super::{
    authorize_executor_headers, git_oid, lock_executor_task, lowercase_hex, reply, sanitize, trace,
};
use crate::{ApiError, Central, Reply, review_snapshots, reviews, reviews::TraceParent};

const MAX_RECEIPT_FINDINGS_BYTES: usize = 64 * 1024;
pub(super) const TERMINAL_PHASES: [&str; 4] = ["completed", "partial", "failed", "cancelled"];

pub(super) fn has_local_review_activity(observation: &Value) -> bool {
    let reviews = &observation["implementationReviews"];
    let verification = &observation["implementationVerification"];
    let verification_pending = verification.is_null()
        || (verification["policySha256"]
            .as_str()
            .is_some_and(|hash| lowercase_hex(hash, 64))
            && verification["requiredChecks"]
                .as_array()
                .is_some_and(|checks| checks.iter().all(Value::is_string))
            && verification["checks"].as_array().is_some_and(Vec::is_empty));
    (!reviews.is_null() && !reviews.as_array().is_some_and(Vec::is_empty))
        || !verification_pending
        || !observation["commitSha"].is_null()
        || observation["implementationSpans"]
            .as_array()
            .is_some_and(|spans| {
                spans
                    .iter()
                    .any(|span| matches!(span["role"].as_str(), Some("correctness" | "tests")))
            })
}

pub(super) fn quiescent_pending(observation: &Value) -> bool {
    observation["remoteReviewRequested"] == true && !has_local_review_activity(observation)
}

async fn linked(db: &mut PgConnection, id: &str) -> Result<Option<Value>, ApiError> {
    Ok(sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_build_object('id',r.id,'phase',r.phase,'findings',r.findings,'error',r.error,
          'snapshot',r.request->>'sourceSnapshotSha256')
         FROM pika_implementation_remote_reviews l JOIN pika_review_workflows r ON r.id=l.review_id
         WHERE l.task_id=$1",
    )
    .bind(id)
    .fetch_optional(db)
    .await?
    .map(|value| value.0))
}

fn public_status(link: &Value) -> Value {
    let mut status = sanitize(link, &["id", "phase", "error"]);
    if let Some(findings) = link["findings"].as_array() {
        let mut remaining = MAX_RECEIPT_FINDINGS_BYTES - 2;
        let mut included = Vec::new();
        for finding in findings {
            let size = serde_json::to_vec(finding)
                .map_or(MAX_RECEIPT_FINDINGS_BYTES, |bytes| bytes.len())
                + usize::from(!included.is_empty());
            let Some(capacity) = remaining.checked_sub(size) else {
                break;
            };
            remaining = capacity;
            included.push(finding);
        }
        let omitted = findings.len() - included.len();
        status["findings"] = json!(included);
        if omitted > 0 {
            status["findingsOmitted"] = json!(omitted);
        }
    }
    status
}

fn executor_status(task: &Value, link: &Value) -> Value {
    let terminal = link["phase"]
        .as_str()
        .is_some_and(|phase| TERMINAL_PHASES.contains(&phase));
    if link["phase"] == "waiting"
        || (terminal && (task["executionSlot"] != true || task["cancelRequested"] == true))
    {
        return json!({"id":link["id"],"phase":"awaiting-resume"});
    }
    public_status(link)
}

pub(super) async fn status<Q>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    let executor = authorize_executor_headers(&central, &project, &headers).await?;
    let mut tx = central.reviews.pool().begin().await?;
    let task = lock_executor_task(&mut tx, &project, &id, executor).await?;
    let link = linked(&mut tx, &id).await?.ok_or(ApiError::NotFound)?;
    tx.commit().await?;
    reply(StatusCode::OK, executor_status(&task, &link))
}

pub(super) async fn submit<Q>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    request: Request,
) -> Reply {
    let headers = request.headers().clone();
    let executor = authorize_executor_headers(&central, &project, &headers).await?;
    let bytes = match Bytes::from_request(request, &()).await {
        Ok(bytes) => bytes,
        Err(error) => return Ok(error.into_response()),
    };
    let hash = hex::encode(Sha256::digest(&bytes));
    let mut tx = central.reviews.pool().begin().await?;
    let task = lock_executor_task(&mut tx, &project, &id, executor).await?;
    if let Some(link) = linked(&mut tx, &id).await? {
        if link["snapshot"] != hash {
            return Err(ApiError::Conflict);
        }
        tx.commit().await?;
        return reply(StatusCode::OK, executor_status(&task, &link));
    }
    let observation = &task["observation"];
    if task["phase"] != "delegated"
        || task["state"] != "running"
        || task["cancelRequested"] == true
        || task["executionSlot"] != true
        || !quiescent_pending(observation)
    {
        return Err(ApiError::Conflict);
    }
    let workflow = observation["implementationReviewPlan"]["name"]
        .as_str()
        .ok_or(ApiError::Conflict)?;
    if !central
        .implementation_executors
        .permits_remote_review(&project, workflow)
    {
        return Err(ApiError::ReviewSwarmForbidden);
    }
    let snapshot = review_snapshots::ValidatedSnapshot::new(&hash, &bytes)?;
    let revision = observation["revision"]
        .as_str()
        .filter(|_| git_oid(&observation["revision"]))
        .ok_or(ApiError::Conflict)?;
    if snapshot.revision() != revision || !git_oid(&observation["resultTree"]) {
        return Err(ApiError::Conflict);
    }
    let patch = observation["resultDiff"]
        .as_str()
        .ok_or(ApiError::Conflict)?;
    let patch_digest = hex::encode(Sha256::digest(patch.as_bytes()));
    if observation["patchSha256"] != patch_digest {
        return Err(ApiError::Conflict);
    }
    let trace = task["traceId"].as_str().ok_or(ApiError::Storage)?;
    let upstream = TraceParent {
        trace: trace.into(),
        parent: trace::root_id(trace, &id),
        flags: task["upstreamTraceparent"]
            .as_str()
            .and_then(TraceParent::parse)
            .map_or(1, |parent| parent.flags),
    };
    let review_id: String = sqlx::query_scalar(
        "SELECT 'implementation-review-' || replace(gen_random_uuid()::text,'-','')",
    )
    .fetch_one(&mut *tx)
    .await?;
    let review = reviews::Request::implementation_review(
        review_id.clone(),
        project.clone(),
        task["issueId"].as_str().map(str::to_owned),
        revision.into(),
        workflow.into(),
        hash.clone(),
        patch.into(),
        task["instructions"].clone(),
        upstream,
    )?;
    review_snapshots::store(&mut tx, &project, &snapshot).await?;
    central
        .reviews
        .submit_implementation_in(&mut tx, &review)
        .await?;
    sqlx::query("INSERT INTO pika_implementation_remote_reviews(task_id,review_id) VALUES($1,$2)")
        .bind(&id)
        .bind(&review_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE pika_implementation_tasks SET execution_slot=false WHERE id=$1")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    let link = linked(&mut tx, &id).await?.ok_or(ApiError::Storage)?;
    tx.commit().await?;
    reply(StatusCode::CREATED, public_status(&link))
}

pub(super) async fn cancel_in(db: &mut PgConnection, id: &str) -> Result<(), ApiError> {
    let review = sqlx::query_scalar::<_, String>(
        "SELECT review_id FROM pika_implementation_remote_reviews WHERE task_id=$1",
    )
    .bind(id)
    .fetch_optional(&mut *db)
    .await?;
    if let Some(review) = review {
        reviews::cancel_implementation_in(db, &review).await?;
    }
    Ok(())
}

pub(super) async fn active(db: &mut PgConnection, id: &str) -> Result<bool, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pika_implementation_remote_reviews l
           JOIN pika_review_workflows r ON r.id=l.review_id
           WHERE l.task_id=$1 AND r.phase IN ('planning','waiting','reviewing','synthesizing','cancelling'))",
    )
    .bind(id)
    .fetch_one(db)
    .await?)
}

pub(super) async fn exists(db: &mut PgConnection, id: &str) -> Result<bool, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pika_implementation_remote_reviews WHERE task_id=$1)",
    )
    .bind(id)
    .fetch_one(db)
    .await?)
}

pub(super) async fn completed(db: &mut PgConnection, id: &str) -> Result<bool, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pika_implementation_remote_reviews l
           JOIN pika_review_workflows r ON r.id=l.review_id
           WHERE l.task_id=$1 AND r.phase IN ('completed','partial'))",
    )
    .bind(id)
    .fetch_one(db)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_operator_clarification_keeps_the_executor_on_its_existing_pending_contract() {
        let review = json!({"id":"review","phase":"waiting"});
        assert_eq!(public_status(&review), review);
        assert_eq!(
            executor_status(&json!({"executionSlot":true}), &review),
            json!({"id":"review","phase":"awaiting-resume"})
        );
    }

    #[test]
    fn an_unstarted_verification_policy_does_not_prevent_handoff() {
        let mut observation = json!({
            "remoteReviewRequested": true,
            "implementationReviews": [],
            "implementationVerification": {
                "policySha256": "a".repeat(64),
                "requiredChecks": ["format"],
                "checks": [],
            },
        });
        assert!(quiescent_pending(&observation));
        observation["implementationVerification"]["checks"] = json!([{"status":"running"}]);
        assert!(!quiescent_pending(&observation));
        observation["implementationVerification"]["checks"] = json!({});
        assert!(!quiescent_pending(&observation));
        observation["implementationVerification"]["checks"] = json!([]);
        observation["implementationVerification"]["requiredChecks"] = json!([true]);
        assert!(!quiescent_pending(&observation));
    }

    #[test]
    fn projects_a_bounded_ordered_receipt_with_omission_count() {
        let first =
            json!({"file":"sample","line":1,"message":"small","evidence":"","severity":"warning"});
        let large =
            json!({"file":"sample","line":2,"message":"x".repeat(MAX_RECEIPT_FINDINGS_BYTES)});
        let link = json!({"id":"linked","phase":"completed","snapshot":"private","findings":[first,large,first]});
        let result = public_status(&link);
        assert_eq!(result["findings"], json!([first]));
        assert_eq!(result["findingsOmitted"], 2);
        assert!(result.get("snapshot").is_none());
        assert_eq!(link["findings"].as_array().unwrap().len(), 3);
    }
}
