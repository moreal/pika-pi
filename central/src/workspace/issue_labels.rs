use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, put},
};
use pika_pi_queue::Queue;
use serde::{Deserialize, Serialize};

use super::{require_issue, require_project};
use crate::{ApiError, Central, Reply, check_identifier};

#[derive(Serialize)]
struct Label {
    id: String,
    name: String,
}

fn label((id, name): (String, String)) -> Label {
    Label { id, name }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewLabel {
    name: String,
}

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route(
            "/v1/projects/{project}/labels",
            get(list::<Q>).post(create::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues/{issue}/labels/{label}",
            put(attach::<Q>).delete(detach::<Q>),
        )
}

async fn list<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    let labels = sqlx::query_as::<_, (String, String)>(
        "SELECT id, name FROM pika_project_labels WHERE project_id = $1 ORDER BY lower(name), id",
    )
    .bind(project)
    .fetch_all(pool)
    .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(labels.into_iter().map(label).collect::<Vec<_>>()),
    )
        .into_response())
}

async fn create<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(body): Json<NewLabel>,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > 48 || name.chars().any(char::is_control) {
        return Err(ApiError::Invalid(
            "label name must contain 1 to 48 characters",
        ));
    }
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    let added = sqlx::query_as::<_, (String, String)>(
        "INSERT INTO pika_project_labels (project_id, name) VALUES ($1, $2)
         ON CONFLICT (project_id, lower(name)) DO NOTHING RETURNING id, name",
    )
    .bind(&project)
    .bind(name)
    .fetch_optional(pool)
    .await?;
    if let Some(added) = added {
        return Ok((StatusCode::CREATED, Json(label(added))).into_response());
    }
    let existing = sqlx::query_as::<_, (String, String)>(
        "SELECT id, name FROM pika_project_labels WHERE project_id = $1 AND lower(name) = lower($2)",
    )
    .bind(project)
    .bind(name)
    .fetch_one(pool)
    .await?;
    Ok(Json(label(existing)).into_response())
}

async fn attach<Q>(
    State(central): State<Central<Q>>,
    Path((project, issue, label)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    check_identifier(&issue)?;
    check_identifier(&label)?;
    let pool = central.reviews.pool();
    require_issue(pool, &project, &issue).await?;
    let exists = sqlx::query_scalar::<_, bool>(
        "WITH label AS (SELECT id FROM pika_project_labels WHERE project_id = $1 AND id = $3),
         linked AS (INSERT INTO pika_issue_labels (project_id, issue_id, label_id)
                    SELECT $1, $2, id FROM label ON CONFLICT DO NOTHING)
         SELECT EXISTS (SELECT 1 FROM label)",
    )
    .bind(project)
    .bind(issue)
    .bind(label)
    .fetch_one(pool)
    .await?;
    if !exists {
        return Err(ApiError::NotFound);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn detach<Q>(
    State(central): State<Central<Q>>,
    Path((project, issue, label)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    check_identifier(&issue)?;
    check_identifier(&label)?;
    let pool = central.reviews.pool();
    require_issue(pool, &project, &issue).await?;
    sqlx::query(
        "DELETE FROM pika_issue_labels WHERE project_id = $1 AND issue_id = $2 AND label_id = $3",
    )
    .bind(project)
    .bind(issue)
    .bind(label)
    .execute(pool)
    .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
