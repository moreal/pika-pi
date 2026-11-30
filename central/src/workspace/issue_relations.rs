use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, put},
};
use pika_pi_queue::Queue;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, types::Json as DbJson};

use super::require_issue;
use crate::{ApiError, Central, Reply, WorkspacePrincipal, check_identifier};

pub(super) async fn lock_dependency_changes(db: &mut PgConnection) -> Result<(), ApiError> {
    const DEPENDENCY_GRAPH_LOCK: i64 = 52_473_820_176_610_839;
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(DEPENDENCY_GRAPH_LOCK)
        .execute(db)
        .await?;
    Ok(())
}

pub(super) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route(
            "/v1/projects/{project}/issues/{issue}/relations",
            get(list::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues/{issue}/relations/{kind}/{target_project}/{target_issue}",
            put(add::<Q>).delete(remove::<Q>),
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Related,
    Blocks,
    BlockedBy,
}

#[derive(Deserialize)]
struct Relation {
    project: String,
    issue: String,
    kind: Kind,
    target_project: String,
    target_issue: String,
}

type IssueRef<'a> = (&'a str, &'a str);

pub(super) struct Edge<'a> {
    pub(super) kind: &'static str,
    pub(super) source: IssueRef<'a>,
    pub(super) target: IssueRef<'a>,
}

impl Edge<'_> {
    pub(super) async fn record(
        &self,
        db: &mut PgConnection,
        added: bool,
        actor: &WorkspacePrincipal,
    ) -> Result<(), ApiError> {
        let (source_project, source_issue) = self.source;
        let (target_project, target_issue) = self.target;
        let is_duplicate = self.kind == "duplicate_of";
        sqlx::query(
            "INSERT INTO pika_issue_relation_events
                (kind, source_project, source_issue, source_title, target_project, target_issue, target_title, added, author, is_duplicate)
             SELECT $1, source.project_id, source.id, source.title, target.project_id, target.id, target.title, $6, $7, $8
             FROM pika_issues source CROSS JOIN pika_issues target
             WHERE source.project_id = $2 AND source.id = $3 AND target.project_id = $4 AND target.id = $5",
        )
        .bind(if is_duplicate { "related" } else { self.kind })
        .bind(source_project)
        .bind(source_issue)
        .bind(target_project)
        .bind(target_issue)
        .bind(added)
        .bind(DbJson(actor.activity_actor()))
        .bind(is_duplicate)
        .execute(db)
        .await?;
        Ok(())
    }
}

impl Relation {
    fn issues(&self) -> (IssueRef<'_>, IssueRef<'_>) {
        (
            (&self.project, &self.issue),
            (&self.target_project, &self.target_issue),
        )
    }

    fn edge(&self) -> Edge<'_> {
        let (here, there) = self.issues();
        let (kind, source, target) = match self.kind {
            Kind::Related if here > there => ("related", there, here),
            Kind::Related => ("related", here, there),
            Kind::Blocks => ("blocks", here, there),
            Kind::BlockedBy => ("blocks", there, here),
        };
        Edge {
            kind,
            source,
            target,
        }
    }

    fn validate(&self) -> Result<(), ApiError> {
        for id in [
            &self.project,
            &self.issue,
            &self.target_project,
            &self.target_issue,
        ] {
            check_identifier(id)?;
        }
        let (here, there) = self.issues();
        if here == there {
            return Err(ApiError::Invalid("Select a different issue."));
        }
        Ok(())
    }
}

async fn list<Q: Queue>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    check_identifier(&issue)?;
    let pool = central.reviews.pool();
    require_issue(pool, &project, &issue).await?;
    let links = sqlx::query_scalar::<_, DbJson<Value>>(
        "WITH links AS (
            SELECT kind, target_project AS project, target_issue AS issue
            FROM pika_issue_relations WHERE source_project = $1 AND source_issue = $2
            UNION ALL
            SELECT CASE kind WHEN 'blocks' THEN 'blocked_by' ELSE kind END, source_project, source_issue
            FROM pika_issue_relations WHERE target_project = $1 AND target_issue = $2
            UNION ALL
            SELECT 'duplicate_of', duplicate_of_project_id, duplicate_of_issue_id
            FROM pika_issues WHERE project_id = $1 AND id = $2 AND duplicate_of_issue_id IS NOT NULL
            UNION ALL
            SELECT 'has_duplicate', project_id, id
            FROM pika_issues WHERE duplicate_of_project_id = $1 AND duplicate_of_issue_id = $2
        )
        SELECT jsonb_build_object('kind', l.kind, 'project', l.project, 'issue', l.issue,
            'title', i.title, 'status', i.status)
        FROM links l JOIN pika_issues i ON i.project_id = l.project AND i.id = l.issue
        ORDER BY l.kind, l.project, l.issue",
    )
    .bind(project)
    .bind(issue)
    .fetch_all(pool)
    .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"relations": links})),
    )
        .into_response())
}

async fn add<Q: Queue>(
    State(central): State<Central<Q>>,
    headers: HeaderMap,
    Path(relation): Path<Relation>,
) -> Reply {
    let actor = central.workspace_principal(&headers)?;
    relation.validate()?;
    let pool = central.reviews.pool();
    let edge = relation.edge();
    let (source_project, source_issue) = edge.source;
    let (target_project, target_issue) = edge.target;
    require_issue(pool, source_project, source_issue).await?;
    require_issue(pool, target_project, target_issue).await?;

    let mut tx = pool.begin().await?;
    if edge.kind == "blocks" {
        lock_dependency_changes(&mut tx).await?;
        let cycle = sqlx::query_scalar::<_, bool>(
            "WITH RECURSIVE reachable(project, issue) AS (
                SELECT $1::text, $2::text
                UNION
                SELECT e.target_project, e.target_issue FROM pika_issue_relations e
                JOIN reachable r ON r.project = e.source_project AND r.issue = e.source_issue
                WHERE e.kind = 'blocks'
            )
            SELECT EXISTS (SELECT 1 FROM reachable WHERE project = $3 AND issue = $4)",
        )
        .bind(target_project)
        .bind(target_issue)
        .bind(source_project)
        .bind(source_issue)
        .fetch_one(&mut *tx)
        .await?;
        if cycle {
            return Err(ApiError::IssueDependencyCycle);
        }
    }
    let added = sqlx::query(
        "INSERT INTO pika_issue_relations (kind, source_project, source_issue, target_project, target_issue)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
    )
    .bind(edge.kind)
    .bind(source_project)
    .bind(source_issue)
    .bind(target_project)
    .bind(target_issue)
    .execute(&mut *tx)
    .await?
    .rows_affected() == 1;
    if added {
        edge.record(&mut tx, true, &actor).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn remove<Q: Queue>(
    State(central): State<Central<Q>>,
    headers: HeaderMap,
    Path(relation): Path<Relation>,
) -> Reply {
    let actor = central.workspace_principal(&headers)?;
    relation.validate()?;
    let pool = central.reviews.pool();
    require_issue(pool, &relation.project, &relation.issue).await?;
    let edge = relation.edge();
    let (source_project, source_issue) = edge.source;
    let (target_project, target_issue) = edge.target;
    let mut tx = pool.begin().await?;
    if edge.kind == "blocks" {
        lock_dependency_changes(&mut tx).await?;
    }
    let removed = sqlx::query(
        "DELETE FROM pika_issue_relations
         WHERE kind = $1 AND source_project = $2 AND source_issue = $3 AND target_project = $4 AND target_issue = $5",
    )
    .bind(edge.kind)
    .bind(source_project)
    .bind(source_issue)
    .bind(target_project)
    .bind(target_issue)
    .execute(&mut *tx)
    .await?
    .rows_affected() == 1;
    if removed {
        edge.record(&mut tx, false, &actor).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
