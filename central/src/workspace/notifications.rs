use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use pika_pi_queue::Queue;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json as DbJson};

use super::lock_issue;
use crate::{ApiError, Central, Reply, WorkspacePrincipal, check_identifier};

pub(super) async fn is_following(
    pool: &PgPool,
    project: &str,
    issue: &str,
    account: &str,
) -> Result<bool, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pika_issue_follows WHERE project_id=$1 AND issue_id=$2 AND account_key=$3)",
    )
    .bind(project)
    .bind(issue)
    .bind(account)
    .fetch_one(pool)
    .await?)
}

pub(super) async fn follow<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    set_following(central, &headers, &project, &issue, true).await
}

pub(super) async fn unfollow<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    set_following(central, &headers, &project, &issue, false).await
}

async fn set_following<Q>(
    central: Central<Q>,
    headers: &HeaderMap,
    project: &str,
    issue: &str,
    follow: bool,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(headers)? else {
        return Err(ApiError::Unauthorized);
    };
    check_identifier(project)?;
    check_identifier(issue)?;
    let mut tx = central.reviews.pool().begin().await?;
    lock_issue(&mut tx, project, issue).await?;
    let statement = if follow {
        "INSERT INTO pika_issue_follows(project_id, issue_id, account_key) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING"
    } else {
        "DELETE FROM pika_issue_follows WHERE project_id=$1 AND issue_id=$2 AND account_key=$3"
    };
    sqlx::query(statement)
        .bind(project)
        .bind(issue)
        .bind(&account.key)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({"following": follow})).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct NotificationsQuery {
    after: Option<String>,
    #[serde(default)]
    unread: bool,
    #[serde(default)]
    include_unblocked: bool,
    #[serde(default)]
    include_assignment: bool,
}

#[derive(Deserialize)]
pub(super) struct UnreadCountQuery {
    #[serde(default)]
    include_unblocked: bool,
    #[serde(default)]
    include_assignment: bool,
}

fn notification_id(raw: &str) -> Result<i64, ApiError> {
    raw.parse::<i64>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or(ApiError::Invalid("invalid notification cursor"))
}

pub(super) async fn list<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Query(query): Query<NotificationsQuery>,
    headers: HeaderMap,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    let after = query.after.as_deref().map(notification_id).transpose()?;
    let mut page = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_build_object('id', n.id::text, 'projectId', n.project_id, 'projectName', p.name,
                'issueId', n.issue_id, 'issueTitle', i.title, 'kind', n.kind, 'state', n.state,
                'taskId', n.task_id, 'actorName', n.actor_name, 'createdAt', n.created_at, 'read', n.read_at IS NOT NULL,
                'activityId', 'comment:' || n.comment_cursor::text, 'mentioned', n.mentioned)
                || CASE WHEN n.question_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('questionId', n.question_id) END
         FROM pika_workspace_notifications n
         JOIN pika_projects p ON p.id=n.project_id
         JOIN pika_issues i ON (i.project_id, i.id)=(n.project_id, n.issue_id)
         WHERE n.account_key=$1 AND (NOT $2 OR n.read_at IS NULL)
           AND ($3::bigint IS NULL OR n.id<$3)
           AND ($4 OR n.kind<>'unblocked')
           AND ($5 OR n.kind<>'assignment')
         ORDER BY n.id DESC LIMIT 51",
    )
    .bind(&account.key)
    .bind(query.unread)
    .bind(after)
    .bind(query.include_unblocked)
    .bind(query.include_assignment)
    .fetch_all(central.reviews.pool())
    .await?;
    let next = if page.len() > 50 {
        page.pop();
        page.last().map(|item| item.0["id"].clone())
    } else {
        None
    };
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "notifications": page.into_iter().map(|item| item.0).collect::<Vec<_>>(),
            "nextCursor": next,
        })),
    )
        .into_response())
}

pub(super) async fn unread_count<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Query(query): Query<UnreadCountQuery>,
    headers: HeaderMap,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pika_workspace_notifications
         WHERE account_key=$1 AND read_at IS NULL AND ($2 OR kind<>'unblocked') AND ($3 OR kind<>'assignment')",
    )
    .bind(&account.key)
    .bind(query.include_unblocked)
    .bind(query.include_assignment)
    .fetch_one(central.reviews.pool())
    .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"unread": count})),
    )
        .into_response())
}

pub(super) async fn mark_read<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    set_read(central, headers, id, true).await
}

pub(super) async fn mark_unread<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    set_read(central, headers, id, false).await
}

async fn set_read<Q>(central: Central<Q>, headers: HeaderMap, id: String, read: bool) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    let result = sqlx::query(
        "UPDATE pika_workspace_notifications
         SET read_at=CASE WHEN $3 THEN COALESCE(read_at,statement_timestamp()) ELSE NULL END
         WHERE id=$1 AND account_key=$2",
    )
    .bind(notification_id(&id)?)
    .bind(&account.key)
    .bind(read)
    .execute(central.reviews.pool())
    .await?;
    if result.rows_affected() == 0 {
        return Err(ApiError::NotFound);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub(super) async fn mark_read_through<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    let update = sqlx::query(
        "UPDATE pika_workspace_notifications
         SET read_at=statement_timestamp()
         WHERE account_key=$1 AND read_at IS NULL AND id<=$2
           AND EXISTS (SELECT 1 FROM pika_workspace_notifications WHERE account_key=$1 AND id=$2)",
    )
    .bind(&account.key)
    .bind(notification_id(&id)?)
    .execute(central.reviews.pool())
    .await?;
    Ok(Json(json!({"updated": update.rows_affected()})).into_response())
}
