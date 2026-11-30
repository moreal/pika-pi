use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, put},
};
use pika_pi_queue::Queue;
use serde_json::Value;
use sqlx::types::Json as DbJson;

use super::{Position, pagination, require_issue};
use crate::{ApiError, Central, Reply, check_identifier};

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route(
            "/v1/projects/{project}/issues/{issue}/sub-issues",
            get(list::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues/{parent}/sub-issues/{child}",
            put(attach::<Q>).delete(detach::<Q>),
        )
}

async fn list<Q>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    Query(position): Query<Position<String>>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    check_identifier(&issue)?;
    let after = pagination(position.after)?;
    let data = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_build_object(
           'parent', (SELECT jsonb_build_object('id',id,'title',title,'status',status)
                      FROM pika_issues WHERE project_id=$1 AND id=root.parent_issue_id),
           'children', (SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'title',title,'status',status) ORDER BY id),'[]'::jsonb)
                        FROM (SELECT id,title,status FROM pika_issues
                              WHERE project_id=$1 AND parent_issue_id=$2 AND id > $3 ORDER BY id LIMIT 101) page),
           'total', (SELECT count(*) FROM pika_issues WHERE project_id=$1 AND parent_issue_id=$2),
           'completed', (SELECT count(*) FROM pika_issues WHERE project_id=$1 AND parent_issue_id=$2 AND status='done')
        ) FROM pika_issues root WHERE root.project_id=$1 AND root.id=$2",
    )
    .bind(project)
    .bind(issue)
    .bind(after)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    let mut data = data.0;
    let children = data["children"]
        .as_array_mut()
        .expect("aggregate produces a JSON array");
    let next = if children.len() > 100 {
        children.truncate(100);
        children[99]["id"].clone()
    } else {
        Value::Null
    };
    data["nextCursor"] = next;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(data)).into_response())
}

async fn attach<Q>(
    State(central): State<Central<Q>>,
    Path((project, parent, child)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    check_identifier(&parent)?;
    check_identifier(&child)?;
    if parent == child {
        return Err(ApiError::Invalid("An issue cannot be its own parent."));
    }
    let pool = central.reviews.pool();
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('pika_issue_hierarchy'),hashtext($1))")
        .bind(&project)
        .execute(&mut *tx)
        .await?;
    let existing = sqlx::query_scalar::<_, Option<String>>(
        "SELECT parent_issue_id FROM pika_issues WHERE project_id=$1 AND id=$2 FOR UPDATE",
    )
    .bind(&project)
    .bind(&child)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    if let Some(existing) = existing {
        if existing != parent {
            return Err(ApiError::Conflict);
        }
        tx.commit().await?;
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let (parent_exists, cyclic) = sqlx::query_as::<_, (bool, bool)>(
        "WITH RECURSIVE ancestors(id,parent_issue_id) AS (
           SELECT id,parent_issue_id FROM pika_issues WHERE project_id=$1 AND id=$2
           UNION
           SELECT ancestor.id,ancestor.parent_issue_id FROM pika_issues ancestor
           JOIN ancestors prior ON prior.parent_issue_id=ancestor.id WHERE ancestor.project_id=$1
         )
         SELECT EXISTS (SELECT 1 FROM ancestors), EXISTS (SELECT 1 FROM ancestors WHERE id=$3)",
    )
    .bind(&project)
    .bind(&parent)
    .bind(&child)
    .fetch_one(&mut *tx)
    .await?;
    if !parent_exists {
        return Err(ApiError::NotFound);
    }
    if cyclic {
        return Err(ApiError::Conflict);
    }
    sqlx::query("UPDATE pika_issues SET parent_issue_id=$2 WHERE project_id=$1 AND id=$3")
        .bind(project)
        .bind(parent)
        .bind(child)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn detach<Q>(
    State(central): State<Central<Q>>,
    Path((project, parent, child)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    check_identifier(&parent)?;
    check_identifier(&child)?;
    let pool = central.reviews.pool();
    require_issue(pool, &project, &child).await?;
    sqlx::query("UPDATE pika_issues SET parent_issue_id=NULL WHERE (project_id,parent_issue_id,id)=($1,$2,$3)")
        .bind(project)
        .bind(parent)
        .bind(child)
        .execute(pool)
        .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
