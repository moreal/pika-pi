use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use serde::Deserialize;
use serde_json::json;

use super::{
    ID_PREFIX, append_event, local_identifier, lock_request_id, reply, require_available_request_id,
};
use crate::{ApiError, Central, Reply, check_identifier};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RetryRequest {
    request_id: String,
}

pub(crate) async fn retry<Q>(
    State(central): State<Central<Q>>,
    Path((project, issue, source)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(input): Json<RetryRequest>,
) -> Reply {
    central.workspace_access(&headers)?;
    for identifier in [&project, &issue, &source] {
        check_identifier(identifier)?;
    }
    if !local_identifier(&input.request_id, 64) {
        return Err(ApiError::Invalid("invalid project or request identifier"));
    }
    let id = format!("{ID_PREFIX}{}", input.request_id);
    let mut tx = central.reviews.pool().begin().await?;
    lock_request_id(&mut tx, &id).await?;
    let root = sqlx::query_scalar::<_, String>(
        "SELECT COALESCE(retry_root_task_id,id)
         FROM pika_implementation_tasks task
         WHERE task.id=$1 AND task.project=$2 AND task.issue_id=$3",
    )
    .bind(&source)
    .bind(&project)
    .bind(&issue)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    sqlx::query_scalar::<_, String>(
        "SELECT id FROM pika_implementation_tasks WHERE id=$1 AND project=$2 AND issue_id=$3 FOR UPDATE",
    )
    .bind(&root)
    .bind(&project)
    .bind(&issue)
    .fetch_one(&mut *tx)
    .await?;

    let recorded = sqlx::query_as::<_, (String, bool)>(
        "SELECT id, retry_of_task_id IS NOT DISTINCT FROM $2 AND project=$3 AND issue_id IS NOT DISTINCT FROM $4
         FROM pika_implementation_tasks WHERE id=$1
         UNION ALL
         SELECT task.id, alias.source_task_id=$2 AND task.project=$3 AND task.issue_id IS NOT DISTINCT FROM $4
         FROM pika_implementation_retry_requests alias
         JOIN pika_implementation_tasks task ON task.id=alias.retry_task_id WHERE alias.requested_task_id=$1",
    )
    .bind(&id)
    .bind(&source)
    .bind(&project)
    .bind(&issue)
    .fetch_all(&mut *tx)
    .await?;
    match recorded.as_slice() {
        [(retry_id, true)] => return reply(StatusCode::OK, json!({"id":retry_id})),
        [] => {}
        _ => return Err(ApiError::Conflict),
    }
    let (eligible, active_retry) = sqlx::query_as::<_, (bool, Option<String>)>(
        "WITH lineage AS MATERIALIZED (
             SELECT task.id, task.state, task.created_at, pika_implementation_may_have_applied(task) AS applied
             FROM pika_implementation_tasks task WHERE retry_root_task_id=$1 AND project=$2 AND issue_id=$3
         )
         SELECT pika_implementation_can_retry(source) AND NOT EXISTS(SELECT 1 FROM lineage WHERE applied),
                (SELECT id FROM lineage WHERE state IN ('queued','running','waiting') ORDER BY created_at DESC,id DESC LIMIT 1)
         FROM pika_implementation_tasks source WHERE source.id=$4",
    )
    .bind(&root)
    .bind(&project)
    .bind(&issue)
    .bind(&source)
    .fetch_one(&mut *tx)
    .await?;
    if !eligible {
        return Err(ApiError::Conflict);
    }
    require_available_request_id(&mut tx, &id).await?;

    if let Some(retry_id) = active_retry {
        sqlx::query(
            "INSERT INTO pika_implementation_retry_requests (requested_task_id,source_task_id,retry_task_id)
             VALUES ($1,$2,$3)",
        )
        .bind(&id)
        .bind(&source)
        .bind(&retry_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        return reply(StatusCode::OK, json!({"id":retry_id}));
    }

    crate::workspace::lock_issue_for_new_work(&mut tx, &project, &issue).await?;
    let executor_id = central
        .implementation_executors
        .id(&mut *tx, &project)
        .await?
        .ok_or(ApiError::ImplementationExecutorUnavailable)?;
    sqlx::query(
        "INSERT INTO pika_implementation_tasks
             (id,project,issue_id,executor_id,request,local_request,issue_requirements,trace_id,
              follow_up_task_id,retry_of_task_id,retry_root_task_id)
         SELECT $1,project,issue_id,$2,jsonb_set(request,'{requestId}',to_jsonb($3::text)),
             jsonb_set(local_request,'{requestId}',to_jsonb('central-' || replace(gen_random_uuid()::text,'-',''))),
             issue_requirements,replace(gen_random_uuid()::text,'-',''),follow_up_task_id,id,$5
         FROM pika_implementation_tasks WHERE id=$4",
    )
    .bind(&id)
    .bind(executor_id)
    .bind(input.request_id)
    .bind(&source)
    .bind(&root)
    .execute(&mut *tx)
    .await?;
    append_event(&mut tx, &id, json!({"phase":"queued","state":"queued"})).await?;
    tx.commit().await?;
    reply(StatusCode::ACCEPTED, json!({"id":id}))
}
