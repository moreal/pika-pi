use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, header},
    response::IntoResponse,
};
use pika_pi_queue::Queue;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::types::Json as DbJson;

use super::{require_issue, require_project};
use crate::{ApiError, Central, Reply, WorkspacePrincipal, check_identifier};

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ActivityFilter {
    Comment,
    Relation,
    Work,
}

impl ActivityFilter {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Comment => "comment",
            Self::Relation => "relation",
            Self::Work => "work",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ActivityQuery {
    kind: Option<ActivityFilter>,
    before: Option<String>,
    at: Option<String>,
}

fn decode_cursor(value: &str) -> Result<(&str, i64), ApiError> {
    let error = || ApiError::Invalid("invalid issue activity cursor");
    let (kind, sequence) = value.split_once(':').ok_or_else(error)?;
    if !matches!(
        kind,
        "created" | "edited" | "comment" | "review" | "implementation" | "assignment" | "relation"
    ) {
        return Err(error());
    }
    let sequence = sequence
        .parse::<i64>()
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(error)?;
    Ok((kind, sequence))
}

pub(super) async fn list<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    Query(query): Query<ActivityQuery>,
    headers: HeaderMap,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    let account = match &principal {
        WorkspacePrincipal::Account(account) => Some(account.key.as_str()),
        _ => None,
    };
    check_identifier(&project)?;
    check_identifier(&issue)?;
    if query.before.is_some() && query.at.is_some() {
        return Err(ApiError::Invalid("activity accepts a single cursor"));
    }
    let anchor = query
        .at
        .as_deref()
        .or(query.before.as_deref())
        .map(decode_cursor)
        .transpose()?;
    let pool = central.reviews.pool();
    require_issue(pool, &project, &issue).await?;
    let (found, DbJson(mut events)) = sqlx::query_as::<_, (bool, DbJson<Vec<Value>>)>(
        "WITH activity AS NOT MATERIALIZED (
            SELECT created_at, 'created' AS kind, 1::bigint AS sequence,
                   jsonb_build_object('author', created_by-'accountKey') AS payload
            FROM pika_issues WHERE project_id=$1 AND id=$2 AND $3::text IS NULL
            UNION ALL
            SELECT created_at, 'edited', version, jsonb_build_object('changes', changes, 'author', author-'accountKey')
            FROM pika_issue_edits WHERE project_id=$1 AND issue_id=$2 AND $3 IS NULL
            UNION ALL
            SELECT created_at, 'comment', cursor, jsonb_build_object(
                'body', body, 'author', author-'accountKey', 'commentId', id, 'revision', revision,
                'editedAt', edited_at, 'canEdit', COALESCE(author->>'accountKey'=$6, false),
                'mentions', ARRAY(SELECT display_name FROM pika_workspace_members
                    WHERE id=ANY(mentioned_member_ids) ORDER BY lower(display_name), id))
            FROM pika_issue_comments WHERE project_id=$1 AND issue_id=$2 AND ($3 IS NULL OR $3='comment')
            UNION ALL
            SELECT created_at, 'assignment', cursor, jsonb_build_object('assigned', assigned,
                'author', COALESCE(actor-'accountKey', jsonb_build_object('kind','account','name',assignee_name)))
                || CASE WHEN actor IS NOT NULL THEN jsonb_build_object('assigneeName', assignee_name) ELSE '{}'::jsonb END
            FROM pika_issue_assignment_events WHERE project_id=$1 AND issue_id=$2 AND $3 IS NULL
            UNION ALL
            SELECT created_at, 'relation', cursor, jsonb_build_object(
                'relationship', CASE WHEN is_duplicate THEN 'duplicate_of' ELSE kind END,
                'added', added, 'author', author-'accountKey',
                'target', jsonb_build_object('project', target_project, 'issue', target_issue, 'title', target_title))
            FROM pika_issue_relation_events
            WHERE source_project=$1 AND source_issue=$2 AND ($3 IS NULL OR $3='relation')
            UNION ALL
            SELECT created_at, 'relation', cursor, jsonb_build_object(
                'relationship', CASE WHEN is_duplicate THEN 'has_duplicate'
                                     WHEN kind='blocks' THEN 'blocked_by' ELSE kind END,
                'added', added, 'author', author-'accountKey',
                'target', jsonb_build_object('project', source_project, 'issue', source_issue, 'title', source_title))
            FROM pika_issue_relation_events
            WHERE target_project=$1 AND target_issue=$2 AND ($3 IS NULL OR $3='relation')
            UNION ALL
            SELECT event.created_at, 'review', event.cursor, jsonb_build_object(
                'taskId', workflow.id, 'phase', event.phase,
                'outcome', COALESCE(workflow.request->'task'->>'outcome', workflow.request->>'prompt'))
            FROM pika_review_workflows workflow
            JOIN pika_review_task_events event ON event.workflow_id=workflow.id
            WHERE workflow.request->>'project'=$1 AND workflow.request->>'issueId'=$2 AND ($3 IS NULL OR $3='work')
            UNION ALL
            SELECT event.created_at, 'implementation', event.cursor, jsonb_build_object(
                'taskId', task.id, 'phase', event.event->>'phase', 'state', event.event->>'state',
                'action', event.event->>'kind', 'outcome', task.request->>'outcome')
            FROM pika_implementation_tasks task
            JOIN pika_implementation_task_events event ON event.task_id=task.id
            WHERE task.project=$1 AND task.issue_id=$2 AND ($3 IS NULL OR $3='work')
        ), anchor AS (
            SELECT created_at, kind, sequence FROM activity WHERE kind=$4 AND sequence=$5
        ), page AS (
            SELECT * FROM activity
            WHERE $4::text IS NULL OR (created_at,kind,sequence) < (SELECT * FROM anchor)
               OR ($7 AND (kind, sequence)=($4, $5))
            ORDER BY created_at DESC, kind DESC, sequence DESC LIMIT 31
        )
        SELECT $4::text IS NULL OR EXISTS (SELECT 1 FROM anchor), COALESCE((
            SELECT jsonb_agg(payload || jsonb_build_object('id', kind||':'||sequence, 'kind', kind,
                'at', created_at) ORDER BY created_at DESC, kind DESC, sequence DESC) FROM page
        ), '[]'::jsonb)",
    )
    .bind(project)
    .bind(issue)
    .bind(query.kind.as_ref().map(ActivityFilter::as_str))
    .bind(anchor.map(|(kind, _)| kind))
    .bind(anchor.map(|(_, sequence)| sequence))
    .bind(account)
    .bind(query.at.is_some())
    .fetch_one(pool)
    .await?;
    if !found {
        return Err(ApiError::NotFound);
    }
    let next = if events.len() > 30 {
        events.pop();
        events.last().map(|event| event["id"].clone())
    } else {
        None
    };
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"events": events, "nextCursor": next})),
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ProjectActivityFilter {
    Comment,
    Work,
}

impl ProjectActivityFilter {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Comment => "comment",
            Self::Work => "work",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProjectActivityQuery {
    kind: Option<ProjectActivityFilter>,
    before: Option<String>,
}

pub(super) async fn project<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    Query(query): Query<ProjectActivityQuery>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    let anchor = query
        .before
        .as_deref()
        .map(|value| {
            let (issue, event) = value
                .split_once('/')
                .ok_or(ApiError::Invalid("invalid project activity cursor"))?;
            check_identifier(issue)?;
            let (kind, sequence) = decode_cursor(event)?;
            Ok::<_, ApiError>((issue, kind, sequence))
        })
        .transpose()?;
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    let (found, DbJson(mut events)) = sqlx::query_as::<_, (bool, DbJson<Vec<Value>>)>(
        "WITH activity AS NOT MATERIALIZED (
            SELECT id AS issue_id, created_at, 'created' AS kind, 1::bigint AS sequence,
                   jsonb_build_object('author', created_by-'accountKey') AS payload
            FROM pika_issues WHERE project_id=$1 AND $2::text IS NULL
            UNION ALL
            SELECT issue_id, created_at, 'edited', version, jsonb_build_object('changes', changes, 'author', author-'accountKey')
            FROM pika_issue_edits WHERE project_id=$1 AND $2 IS NULL
            UNION ALL
            SELECT issue_id, created_at, 'comment', cursor, jsonb_build_object(
                'excerpt', CASE WHEN length(body)>240 THEN left(body, 239)||'…' ELSE body END,
                'editedAt', edited_at, 'author', author-'accountKey')
            FROM pika_issue_comments WHERE project_id=$1 AND ($2 IS NULL OR $2='comment')
            UNION ALL
            SELECT issue_id, created_at, 'assignment', cursor, jsonb_build_object('assigned', assigned,
                'author', COALESCE(actor-'accountKey', jsonb_build_object('kind','account','name',assignee_name)))
                || CASE WHEN actor IS NOT NULL THEN jsonb_build_object('assigneeName', assignee_name) ELSE '{}'::jsonb END
            FROM pika_issue_assignment_events WHERE project_id=$1 AND $2 IS NULL
            UNION ALL
            SELECT workflow.issue_id, event.created_at, 'review', event.cursor, jsonb_build_object(
                'taskId', workflow.id, 'phase', event.phase,
                'outcome', COALESCE(workflow.request->'task'->>'outcome', workflow.request->>'prompt', 'Review'))
            FROM pika_review_workflows workflow
            JOIN pika_review_task_events event ON event.workflow_id=workflow.id
            WHERE workflow.request->>'project'=$1 AND workflow.issue_id IS NOT NULL AND ($2 IS NULL OR $2='work')
            UNION ALL
            SELECT task.issue_id, event.created_at, 'implementation', event.cursor, jsonb_build_object(
                'taskId', task.id, 'phase', event.event->>'phase', 'state', event.event->>'state',
                'action', event.event->>'kind', 'outcome', COALESCE(task.request->>'outcome', 'Implementation'))
            FROM pika_implementation_tasks task
            JOIN pika_implementation_task_events event ON event.task_id=task.id
            WHERE task.project=$1 AND task.issue_id IS NOT NULL AND ($2 IS NULL OR $2='work')
              AND ((event.event->>'kind') IS NULL OR (event.event->>'kind') IN ('answer_accepted', 'cancellation_requested'))
        ), anchor AS (
            SELECT created_at, kind, sequence, issue_id FROM activity WHERE (issue_id, kind, sequence)=($3,$4,$5)
        ), page AS (
            SELECT * FROM activity
            WHERE $3::text IS NULL OR (created_at,kind,sequence,issue_id) < (SELECT * FROM anchor)
            ORDER BY created_at DESC, kind DESC, sequence DESC, issue_id DESC LIMIT 31
        )
        SELECT $3::text IS NULL OR EXISTS (SELECT 1 FROM anchor), COALESCE((
            SELECT jsonb_agg(payload || jsonb_build_object('id', kind||':'||sequence, 'kind', kind,
                'at', page.created_at, 'issueId', issue_id, 'issueKey', issue.issue_key, 'issueTitle', issue.title)
                ORDER BY page.created_at DESC, kind DESC, sequence DESC, issue_id DESC)
            FROM page JOIN pika_issues issue ON (issue.project_id, issue.id)=($1,page.issue_id)
        ), '[]'::jsonb)",
    )
    .bind(project)
    .bind(query.kind.as_ref().map(ProjectActivityFilter::as_str))
    .bind(anchor.map(|(issue, _, _)| issue))
    .bind(anchor.map(|(_, kind, _)| kind))
    .bind(anchor.map(|(_, _, sequence)| sequence))
    .fetch_one(pool)
    .await?;
    if !found {
        return Err(ApiError::NotFound);
    }
    let next = if events.len() > 30 {
        events.pop();
        events.last().and_then(|event| {
            Some(format!(
                "{}/{}",
                event["issueId"].as_str()?,
                event["id"].as_str()?
            ))
        })
    } else {
        None
    };
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"events": events, "nextCursor": next})),
    )
        .into_response())
}
