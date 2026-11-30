use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
    response::IntoResponse,
};
use pika_pi_queue::Queue;
use serde::Deserialize;
use serde_json::json;
use sqlx::{PgPool, types::Json as DbJson};

use crate::{ApiError, Central, Reply, check_identifier};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Archive {
    version: i64,
    archived: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SelectedIssue {
    id: String,
    version: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ArchiveBatch {
    issues: Vec<SelectedIssue>,
    archived: bool,
}

type ArchiveRow = (String, i64, Option<DbJson<String>>);

pub(super) async fn set<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
    Json(input): Json<Archive>,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    let (mut rows, _) = change_archive(
        central.reviews.pool(),
        &project,
        vec![SelectedIssue {
            id: issue,
            version: input.version,
        }],
        input.archived,
        DbJson(principal.activity_actor()),
    )
    .await?;
    let (_, version, archived_at) = rows.pop().ok_or(ApiError::Storage)?;
    Ok(Json(json!({
        "version": version,
        "archived": archived_at.is_some(),
        "archivedAt": archived_at.map(|value| value.0),
    }))
    .into_response())
}

pub(super) async fn set_batch<Q: Queue>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(input): Json<ArchiveBatch>,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    let (_, updated) = change_archive(
        central.reviews.pool(),
        &project,
        input.issues,
        input.archived,
        DbJson(principal.activity_actor()),
    )
    .await?;
    Ok(Json(json!({"updated":updated})).into_response())
}

async fn change_archive(
    pool: &PgPool,
    project: &str,
    mut selected: Vec<SelectedIssue>,
    archived: bool,
    actor: DbJson<serde_json::Value>,
) -> Result<(Vec<ArchiveRow>, usize), ApiError> {
    check_identifier(project)?;
    if selected.is_empty() || selected.len() > 100 {
        return Err(ApiError::Invalid("select 1 to 100 issues"));
    }
    selected.sort_unstable_by(|left, right| left.id.cmp(&right.id));
    if selected.windows(2).any(|pair| pair[0].id == pair[1].id) {
        return Err(ApiError::Invalid("select each issue only once"));
    }
    for issue in &selected {
        check_identifier(&issue.id)?;
        if issue.version < 1 {
            return Err(ApiError::Invalid("invalid issue version"));
        }
    }
    let ids = selected
        .iter()
        .map(|issue| issue.id.as_str())
        .collect::<Vec<_>>();
    let versions = selected
        .iter()
        .map(|issue| issue.version)
        .collect::<Vec<_>>();
    let mut tx = pool.begin().await?;
    let locked = sqlx::query_as::<_, (String, i64, Option<DbJson<String>>, i64)>(
        "SELECT i.id, i.version, to_jsonb(i.archived_at), input.expected_version
         FROM pika_issues i
         JOIN unnest($2::text[], $3::bigint[]) AS input(id,expected_version) ON input.id=i.id
         WHERE i.project_id=$1 ORDER BY i.id FOR NO KEY UPDATE OF i",
    )
    .bind(project)
    .bind(&ids)
    .bind(&versions)
    .fetch_all(&mut *tx)
    .await?;
    if locked.len() != selected.len() {
        return Err(ApiError::NotFound);
    }
    let pending = locked
        .iter()
        .filter_map(|(id, _, date, _)| (date.is_some() != archived).then_some(id.as_str()))
        .collect::<Vec<_>>();
    if pending.is_empty() {
        tx.commit().await?;
        return Ok((
            locked
                .into_iter()
                .map(|(id, version, date, _)| (id, version, date))
                .collect(),
            0,
        ));
    }
    if locked
        .iter()
        .any(|(_, version, _, expected)| version != expected)
    {
        return Err(ApiError::Conflict);
    }
    sqlx::query("SELECT set_config('pika.issue_actor', $1::jsonb::text, true)")
        .bind(actor)
        .execute(&mut *tx)
        .await?;
    let rows = sqlx::query_as::<_, ArchiveRow>(
        "UPDATE pika_issues SET archived_at=CASE WHEN $3 THEN statement_timestamp() END,
                version=version+1, updated_at=statement_timestamp()
         WHERE project_id=$1 AND id=ANY($2::text[]) RETURNING id, version, to_jsonb(archived_at)",
    )
    .bind(project)
    .bind(&pending)
    .bind(archived)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let updated = rows.len();
    Ok((rows, updated))
}
