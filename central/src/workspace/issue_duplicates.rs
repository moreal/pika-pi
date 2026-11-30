use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::put,
};
use pika_pi_queue::Queue;
use serde::Deserialize;
use sqlx::{PgConnection, types::Json as DbJson};

use super::issue_relations::{Edge, lock_dependency_changes};
use crate::{ApiError, Central, Reply, WorkspacePrincipal, check_identifier};

pub(super) const STATUS_MESSAGE: &str =
    "Remove the duplicate designation before reopening the issue.";

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new().route(
        "/v1/projects/{project}/issues/{issue}/duplicate",
        put(mark::<Q>).delete(clear::<Q>),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Mark {
    version: i64,
    target_project: String,
    target_issue: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Clear {
    version: i64,
}

struct DuplicateState {
    version: i64,
    target: Option<(String, String)>,
    was_open: bool,
}

async fn lock_source(
    db: &mut PgConnection,
    project: &str,
    issue: &str,
) -> Result<DuplicateState, ApiError> {
    let (version, target_project, target_issue, was_open): (_, Option<String>, Option<String>, _) =
        sqlx::query_as(
            "SELECT version, duplicate_of_project_id, duplicate_of_issue_id,
                    COALESCE(duplicate_previous_status,status) NOT IN ('done','canceled')
         FROM pika_issues WHERE project_id=$1 AND id=$2 FOR NO KEY UPDATE",
        )
        .bind(project)
        .bind(issue)
        .fetch_optional(db)
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok(DuplicateState {
        version,
        target: target_project.zip(target_issue),
        was_open,
    })
}

async fn record_actor(db: &mut PgConnection, actor: &WorkspacePrincipal) -> Result<(), ApiError> {
    sqlx::query("SELECT set_config('pika.issue_actor', $1::jsonb::text, true)")
        .bind(DbJson(actor.activity_actor()))
        .execute(db)
        .await?;
    Ok(())
}

fn validate_source(project: &str, issue: &str, version: i64) -> Result<(), ApiError> {
    check_identifier(project)?;
    check_identifier(issue)?;
    if version < 1 {
        return Err(ApiError::Invalid("invalid issue version"));
    }
    Ok(())
}

async fn mark<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
    Json(input): Json<Mark>,
) -> Reply {
    let actor = central.workspace_principal(&headers)?;
    validate_source(&project, &issue, input.version)?;
    check_identifier(&input.target_project)?;
    check_identifier(&input.target_issue)?;
    if (project.as_str(), issue.as_str())
        == (input.target_project.as_str(), input.target_issue.as_str())
    {
        return Err(ApiError::Invalid("An issue cannot be its own duplicate."));
    }

    let mut tx = central.reviews.pool().begin().await?;
    lock_dependency_changes(&mut tx).await?;
    let current = lock_source(&mut tx, &project, &issue).await?;
    if current
        .target
        .as_ref()
        .is_some_and(|(p, i)| p == &input.target_project && i == &input.target_issue)
        && (current.version == input.version
            || Some(current.version) == input.version.checked_add(1))
    {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    if current.version != input.version {
        return Err(ApiError::Conflict);
    }
    let (target_is_duplicate, target_is_open) = sqlx::query_as::<_, (bool, bool)>(
        "SELECT duplicate_of_issue_id IS NOT NULL, status NOT IN ('done','canceled')
         FROM pika_issues WHERE project_id=$1 AND id=$2",
    )
    .bind(&input.target_project)
    .bind(&input.target_issue)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    if target_is_duplicate {
        return Err(ApiError::IssueDuplicateConflict(
            "Select the original issue that this duplicate points to.",
        ));
    }
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM pika_issues
         WHERE duplicate_of_project_id=$1 AND duplicate_of_issue_id=$2)",
    )
    .bind(&project)
    .bind(&issue)
    .fetch_one(&mut *tx)
    .await?
    {
        return Err(ApiError::IssueDuplicateConflict(
            "Move or remove this issue's duplicates before marking it as a duplicate.",
        ));
    }
    if current.was_open && target_is_open {
        let (blocks_original, missing_original_blocker) = sqlx::query_as::<_, (bool, bool)>(
            "SELECT COALESCE(bool_or((dependent.project_id, dependent.id) = ($3,$4)), false),
                    COALESCE(bool_or(NOT EXISTS (
                        SELECT 1 FROM pika_issue_relations original
                        WHERE original.kind='blocks' AND (original.source_project, original.source_issue)=($3,$4)
                          AND (original.target_project, original.target_issue)=(dependent.project_id, dependent.id)
                    )), false)
             FROM pika_issue_relations edge
             JOIN pika_issues dependent
                 ON (dependent.project_id,dependent.id)=(edge.target_project,edge.target_issue)
             WHERE edge.kind='blocks' AND (edge.source_project,edge.source_issue)=($1,$2)
               AND dependent.status NOT IN ('done','canceled')",
        )
        .bind(&project)
        .bind(&issue)
        .bind(&input.target_project)
        .bind(&input.target_issue)
        .fetch_one(&mut *tx)
        .await?;
        if blocks_original {
            return Err(ApiError::IssueDuplicateConflict(
                "Remove this issue's block on the original issue before marking it as a duplicate.",
            ));
        }
        if missing_original_blocker {
            return Err(ApiError::IssueDuplicateConflict(
                "Link the original issue as a blocker of this issue's open dependents before marking it as a duplicate.",
            ));
        }
    }
    record_actor(&mut tx, &actor).await?;
    sqlx::query(
        "UPDATE pika_issues
         SET duplicate_of_project_id=$3, duplicate_of_issue_id=$4,
             duplicate_previous_status=COALESCE(duplicate_previous_status,status),
             status='canceled', version=version+1, updated_at=clock_timestamp()
         WHERE project_id=$1 AND id=$2",
    )
    .bind(&project)
    .bind(&issue)
    .bind(&input.target_project)
    .bind(&input.target_issue)
    .execute(&mut *tx)
    .await?;
    let source = (project.as_str(), issue.as_str());
    if let Some((previous_project, previous_issue)) = &current.target {
        Edge {
            kind: "duplicate_of",
            source,
            target: (previous_project, previous_issue),
        }
        .record(&mut tx, false, &actor)
        .await?;
    }
    Edge {
        kind: "duplicate_of",
        source,
        target: (&input.target_project, &input.target_issue),
    }
    .record(&mut tx, true, &actor)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn clear<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
    Json(input): Json<Clear>,
) -> Reply {
    let actor = central.workspace_principal(&headers)?;
    validate_source(&project, &issue, input.version)?;
    let mut tx = central.reviews.pool().begin().await?;
    lock_dependency_changes(&mut tx).await?;
    let current = lock_source(&mut tx, &project, &issue).await?;
    if current.target.is_none()
        && (current.version == input.version
            || Some(current.version) == input.version.checked_add(1))
    {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    if current.version != input.version {
        return Err(ApiError::Conflict);
    }
    let Some((target_project, target_issue)) = current.target else {
        return Err(ApiError::Conflict);
    };
    record_actor(&mut tx, &actor).await?;
    sqlx::query(
        "UPDATE pika_issues
         SET status=duplicate_previous_status, duplicate_of_project_id=NULL, duplicate_of_issue_id=NULL,
             duplicate_previous_status=NULL, version=version+1, updated_at=clock_timestamp()
         WHERE project_id=$1 AND id=$2",
    )
    .bind(&project)
    .bind(&issue)
    .execute(&mut *tx)
    .await?;
    Edge {
        kind: "duplicate_of",
        source: (&project, &issue),
        target: (&target_project, &target_issue),
    }
    .record(&mut tx, false, &actor)
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
