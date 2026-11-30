use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{delete, get},
};
use pika_pi_queue::Queue;
use serde::{Deserialize, Serialize};
use sqlx::types::Json as DbJson;

use super::{
    AssigneeFilter, IssuePriority, IssueSort, IssueStatus, due_dates::DueFilter, require_project,
    search_term,
};
use crate::{ApiError, Central, Reply, WorkspacePrincipal, check_identifier};

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum ViewMode {
    List,
    Board,
}

impl ViewMode {
    fn as_str(&self) -> &'static str {
        match self {
            Self::List => "list",
            Self::Board => "board",
        }
    }
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Filters {
    #[serde(skip_serializing_if = "Option::is_none")]
    q: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<IssueStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<IssuePriority>,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    due: Option<DueFilter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    assignee: Option<AssigneeFilter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sort: Option<IssueSort>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewView {
    name: String,
    mode: ViewMode,
    filters: Filters,
}

#[derive(Deserialize, Serialize)]
struct SavedView {
    id: String,
    name: String,
    mode: ViewMode,
    filters: Filters,
}

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route(
            "/v1/projects/{project}/saved-views",
            get(list::<Q>).post(create::<Q>),
        )
        .route(
            "/v1/projects/{project}/saved-views/{view}",
            delete(remove::<Q>),
        )
}

async fn list<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    check_identifier(&project)?;
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    let views = sqlx::query_scalar::<_, DbJson<SavedView>>(
        "SELECT jsonb_build_object('id',id,'name',name,'mode',mode,'filters',filters)
         FROM pika_saved_issue_views WHERE project_id=$1 AND account_key=$2 ORDER BY lower(name),id",
    )
    .bind(project)
    .bind(&account.key)
    .fetch_all(pool)
    .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(views.into_iter().map(|view| view.0).collect::<Vec<_>>()),
    )
        .into_response())
}

async fn create<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(mut body): Json<NewView>,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    check_identifier(&project)?;
    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        return Err(ApiError::Invalid(
            "view name must contain 1 to 64 characters",
        ));
    }
    body.filters.q = search_term(body.filters.q.as_deref())?.map(str::to_owned);
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    if let Some(label) = &body.filters.label {
        check_identifier(label)?;
        let exists = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM pika_project_labels WHERE project_id=$1 AND id=$2)",
        )
        .bind(&project)
        .bind(label)
        .fetch_one(pool)
        .await?;
        if !exists {
            return Err(ApiError::Invalid("label does not belong to the project"));
        }
    }
    let view = sqlx::query_scalar::<_, DbJson<SavedView>>(
        "INSERT INTO pika_saved_issue_views (project_id,account_key,name,mode,filters)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (project_id,account_key,lower(name)) DO NOTHING
         RETURNING jsonb_build_object('id',id,'name',name,'mode',mode,'filters',filters)",
    )
    .bind(&project)
    .bind(&account.key)
    .bind(name)
    .bind(body.mode.as_str())
    .bind(DbJson(&body.filters))
    .fetch_optional(pool)
    .await?;
    if let Some(view) = view {
        return Ok((StatusCode::CREATED, Json(view.0)).into_response());
    }
    let existing = sqlx::query_scalar::<_, DbJson<SavedView>>(
        "SELECT jsonb_build_object('id',id,'name',name,'mode',mode,'filters',filters)
         FROM pika_saved_issue_views WHERE project_id=$1 AND account_key=$2 AND lower(name)=lower($3)",
    )
    .bind(project)
    .bind(&account.key)
    .bind(name)
    .fetch_optional(pool)
    .await?
    .ok_or(ApiError::Conflict)?.0;
    if existing.mode != body.mode || existing.filters != body.filters {
        return Err(ApiError::Conflict);
    }
    Ok(Json(existing).into_response())
}

async fn remove<Q>(
    State(central): State<Central<Q>>,
    Path((project, view)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    check_identifier(&project)?;
    check_identifier(&view)?;
    sqlx::query(
        "DELETE FROM pika_saved_issue_views WHERE project_id=$1 AND account_key=$2 AND id=$3",
    )
    .bind(project)
    .bind(&account.key)
    .bind(view)
    .execute(central.reviews.pool())
    .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
