use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, put},
};
use pika_pi_queue::Queue;
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, types::Json as DbJson};

use super::{IssuePriority, IssueStatus, pagination, require_project};
use crate::{ApiError, Central, Reply, check_identifier};

const PAGE_SIZE: usize = 100;

#[derive(Deserialize, Serialize, PartialEq)]
struct Content {
    name: String,
    title: String,
    description: String,
    criteria: String,
    status: IssueStatus,
    priority: IssuePriority,
}

impl Content {
    fn validate(&mut self) -> Result<(), ApiError> {
        self.name = self.name.trim().to_owned();
        if self.name.is_empty()
            || self.name.chars().count() > 64
            || self.name.chars().any(char::is_control)
        {
            return Err(ApiError::Invalid(
                "template name must contain 1 to 64 characters",
            ));
        }
        for (value, limit) in [
            (&self.title, 512),
            (&self.description, 32_768),
            (&self.criteria, 16_384),
        ] {
            if value.len() > limit || value.contains('\0') {
                return Err(ApiError::Invalid(
                    "a template field is invalid or exceeds its allowed length",
                ));
            }
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
struct Template {
    id: String,
    version: i64,
    archived: bool,
    #[serde(skip_serializing)]
    last_change_archival: bool,
    #[serde(flatten)]
    content: Content,
}

impl Template {
    fn needs_update(
        &self,
        expected: i64,
        unchanged: bool,
        archival: bool,
    ) -> Result<bool, ApiError> {
        if self.version == expected {
            return Ok(!unchanged);
        }
        if unchanged
            && self.last_change_archival == archival
            && expected.checked_add(1) == Some(self.version)
        {
            return Ok(false);
        }
        Err(ApiError::Conflict)
    }
}

#[derive(Deserialize)]
struct Save {
    version: Option<i64>,
    #[serde(flatten)]
    content: Content,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Archival {
    version: i64,
    archived: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct List {
    after: Option<String>,
    #[serde(default)]
    include_archived: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TemplatePage {
    templates: Vec<Template>,
    next_cursor: Option<String>,
}

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route("/v1/projects/{project}/issue-templates", get(list::<Q>))
        .route(
            "/v1/projects/{project}/issue-templates/{template}",
            put(save::<Q>),
        )
        .route(
            "/v1/projects/{project}/issue-templates/{template}/archival",
            put(set_archival::<Q>),
        )
}

async fn list<Q>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Query(query): Query<List>,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    let after = pagination(query.after)?;
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    let mut rows = sqlx::query_scalar::<_, DbJson<Template>>(
        "SELECT to_jsonb(t) FROM pika_issue_templates t
         WHERE t.project_id=$1 AND t.id>$2 AND ($3 OR NOT t.archived)
         ORDER BY t.id LIMIT $4",
    )
    .bind(project)
    .bind(after)
    .bind(query.include_archived)
    .bind((PAGE_SIZE + 1) as i64)
    .fetch_all(pool)
    .await?;
    let has_more = rows.len() > PAGE_SIZE;
    rows.truncate(PAGE_SIZE);
    let next_cursor = rows.last().filter(|_| has_more).map(|row| row.0.id.clone());
    let page = TemplatePage {
        templates: rows.into_iter().map(|row| row.0).collect(),
        next_cursor,
    };
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(page)).into_response())
}

fn validate_path(project: &str, template: &str, version: Option<i64>) -> Result<(), ApiError> {
    check_identifier(project)?;
    check_identifier(template)?;
    if version.is_some_and(|version| version < 1) {
        return Err(ApiError::Invalid("invalid issue template version"));
    }
    Ok(())
}

async fn lock_template(
    db: &mut PgConnection,
    project: &str,
    template: &str,
) -> Result<Option<Template>, ApiError> {
    Ok(sqlx::query_scalar::<_, DbJson<Template>>(
        "SELECT to_jsonb(t) FROM pika_issue_templates t WHERE t.project_id=$1 AND t.id=$2 FOR UPDATE",
    )
    .bind(project)
    .bind(template)
    .fetch_optional(db)
    .await?
    .map(|row| row.0))
}

async fn save<Q>(
    State(central): State<Central<Q>>,
    Path((project, template)): Path<(String, String)>,
    headers: HeaderMap,
    Json(mut input): Json<Save>,
) -> Reply {
    central.workspace_access(&headers)?;
    validate_path(&project, &template, input.version)?;
    input.content.validate()?;
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    let mut tx = pool.begin().await?;
    let content = input.content;
    let (status, saved) = if let Some(version) = input.version {
        let current = lock_template(&mut tx, &project, &template)
            .await?
            .ok_or(ApiError::NotFound)?;
        let saved = if current.needs_update(version, current.content == content, false)? {
            sqlx::query_scalar::<_, DbJson<Template>>(
                "UPDATE pika_issue_templates t
                 SET name=$3,title=$4,description=$5,criteria=$6,status=$7,priority=$8,
                     version=t.version+1,last_change_archival=false
                 WHERE t.project_id=$1 AND t.id=$2 RETURNING to_jsonb(t)",
            )
            .bind(&project)
            .bind(&template)
            .bind(content.name)
            .bind(content.title)
            .bind(content.description)
            .bind(content.criteria)
            .bind(content.status.as_str())
            .bind(content.priority.as_str())
            .fetch_one(&mut *tx)
            .await
            .map_err(|error| {
                if error
                    .as_database_error()
                    .is_some_and(|db| db.is_unique_violation())
                {
                    ApiError::IssueTemplateNameConflict
                } else {
                    error.into()
                }
            })?
            .0
        } else {
            current
        };
        (StatusCode::OK, saved)
    } else {
        let inserted = sqlx::query_scalar::<_, DbJson<Template>>(
            "INSERT INTO pika_issue_templates AS t
                 (project_id,id,name,title,description,criteria,status,priority)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING to_jsonb(t)",
        )
        .bind(&project)
        .bind(&template)
        .bind(&content.name)
        .bind(&content.title)
        .bind(&content.description)
        .bind(&content.criteria)
        .bind(content.status.as_str())
        .bind(content.priority.as_str())
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(saved) = inserted {
            (StatusCode::CREATED, saved.0)
        } else {
            let current = lock_template(&mut tx, &project, &template)
                .await?
                .ok_or(ApiError::IssueTemplateNameConflict)?;
            if current.version != 1 || current.archived || current.content != content {
                return Err(ApiError::Conflict);
            }
            (StatusCode::OK, current)
        }
    };
    tx.commit().await?;
    Ok((status, Json(saved)).into_response())
}

async fn set_archival<Q>(
    State(central): State<Central<Q>>,
    Path((project, template)): Path<(String, String)>,
    headers: HeaderMap,
    Json(input): Json<Archival>,
) -> Reply {
    central.workspace_access(&headers)?;
    validate_path(&project, &template, Some(input.version))?;
    let mut tx = central.reviews.pool().begin().await?;
    let current = lock_template(&mut tx, &project, &template)
        .await?
        .ok_or(ApiError::NotFound)?;
    let saved = if current.needs_update(input.version, current.archived == input.archived, true)? {
        sqlx::query_scalar::<_, DbJson<Template>>(
            "UPDATE pika_issue_templates t SET archived=$3,version=t.version+1,last_change_archival=true
             WHERE t.project_id=$1 AND t.id=$2 RETURNING to_jsonb(t)",
        )
        .bind(project)
        .bind(template)
        .bind(input.archived)
        .fetch_one(&mut *tx)
        .await?
        .0
    } else {
        current
    };
    tx.commit().await?;
    Ok(Json(saved).into_response())
}
