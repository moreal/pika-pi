use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, patch, post, put},
};
use pika_pi_domain::trace_viewer::TraceViewer;
use pika_pi_queue::Queue;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction, types::Json as DbJson};

use crate::{ApiError, Central, Reply, WorkspacePrincipal, check_identifier};

mod due_dates;
mod issue_duplicates;
mod issue_activity;
mod issue_archive;
mod issue_assignment;
pub(crate) mod members;
mod issue_labels;
mod issue_relations;
mod issue_templates;
mod issue_triage;
mod notifications;
mod saved_views;
mod sub_issues;

#[derive(Deserialize)]
struct Project {
    name: String,
}

#[derive(Deserialize)]
struct Issue {
    title: String,
    description: String,
    criteria: String,
    status: Option<IssueStatus>,
    priority: Option<IssuePriority>,
}

#[derive(Deserialize)]
struct NewIssue {
    #[serde(flatten)]
    issue: Issue,
    #[serde(rename = "parentIssueId")]
    parent_issue_id: Option<String>,
    #[serde(rename = "dueDate")]
    due_date: Option<String>,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum IssueStatus {
    #[default]
    Backlog,
    Todo,
    InProgress,
    Done,
    Canceled,
}

impl IssueStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Backlog => "backlog",
            Self::Todo => "todo",
            Self::InProgress => "in_progress",
            Self::Done => "done",
            Self::Canceled => "canceled",
        }
    }
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum IssuePriority {
    #[default]
    None,
    Low,
    Normal,
    High,
    Urgent,
}

impl IssuePriority {
    fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Low => "low",
            Self::Normal => "normal",
            Self::High => "high",
            Self::Urgent => "urgent",
        }
    }
}

impl Issue {
    fn validate(&self) -> Result<(), ApiError> {
        text(&self.title, 512)?;
        text(&self.description, 32_768)?;
        if self.criteria.len() > 16_384 {
            return Err(ApiError::Invalid("criteria exceed the allowed length"));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct IssueEdit {
    version: i64,
    #[serde(flatten)]
    issue: Issue,
    #[serde(default, rename = "dueDate")]
    due_date: due_dates::Change,
}

#[derive(Deserialize)]
struct Comment {
    id: String,
    body: String,
    #[serde(default, rename = "mentionedMemberIds")]
    mentioned_member_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CommentEdit {
    body: String,
    revision: i32,
}

#[derive(Deserialize, Default)]
struct Position<T> {
    after: Option<T>,
}

#[derive(Deserialize)]
struct IssueListQuery {
    after: Option<String>,
    q: Option<String>,
    status: Option<IssueStatus>,
    priority: Option<IssuePriority>,
    blocked: Option<bool>,
    label: Option<String>,
    due: Option<due_dates::DueFilter>,
    on: Option<String>,
    assignee: Option<AssigneeFilter>,
    sort: Option<IssueSort>,
    #[serde(default)]
    archived: bool,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum IssueSort {
    #[default]
    Id,
    Updated,
    Priority,
    DueDate,
}

impl IssueSort {
    fn as_str(self) -> &'static str {
        match self {
            Self::Id => "id",
            Self::Updated => "updated",
            Self::Priority => "priority",
            Self::DueDate => "due_date",
        }
    }
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum AssigneeFilter {
    Me,
    Assigned,
    Unassigned,
}

impl AssigneeFilter {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Me => "me",
            Self::Assigned => "assigned",
            Self::Unassigned => "unassigned",
        }
    }
}

#[derive(Deserialize)]
struct WorkspaceSearchQuery {
    q: String,
    kind: Option<SearchKind>,
    project: Option<String>,
    #[serde(default)]
    include_tasks: bool,
    #[serde(default)]
    include_comments: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SearchKind {
    Issue,
    Project,
    Task,
    Comment,
}

impl SearchKind {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Issue => "issue",
            Self::Project => "project",
            Self::Task => "task",
            Self::Comment => "comment",
        }
    }
}

pub fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .merge(issue_relations::routes::<Q>())
        .merge(issue_duplicates::routes::<Q>())
        .merge(issue_labels::routes::<Q>())
        .merge(issue_templates::routes::<Q>())
        .merge(saved_views::routes::<Q>())
        .merge(sub_issues::routes::<Q>())
        .route("/v1/trace-viewer", get(trace_viewer::<Q>))
        .route("/v1/workspace/search", get(search_workspace::<Q>))
        .route("/v1/workspace/task-updates", get(crate::workspace_task_updates::subscribe_workspace::<Q>))
        .route("/v1/workspace/my-issues", get(issue_assignment::my_issues::<Q>))
        .route("/v1/workspace/members", get(members::list::<Q>))
        .route("/v1/workspace/notifications", get(notifications::list::<Q>))
        .route("/v1/workspace/notifications/unread-count", get(notifications::unread_count::<Q>))
        .route(
            "/v1/workspace/notifications/{id}/read",
            put(notifications::mark_read::<Q>).delete(notifications::mark_unread::<Q>),
        )
        .route(
            "/v1/workspace/notifications/read-through/{id}",
            put(notifications::mark_read_through::<Q>),
        )
        .route("/v1/projects", get(list_projects::<Q>))
        .route(
            "/v1/projects/{project}",
            get(get_project::<Q>).put(put_project::<Q>),
        )
        .route(
            "/v1/projects/{project}/devices",
            get(super::registry::project_devices::<Q>),
        )
        .route(
            "/v1/projects/{project}/executor",
            get(super::implementation_tasks::executors::presence::<Q>),
        )
        .route(
            "/v1/projects/{project}/executor/model-check",
            post(super::implementation_tasks::executors::report_model_check::<Q>),
        )
        .route(
            "/v1/projects/{project}/executor/grant",
            get(super::implementation_tasks::executors::grant_status::<Q>)
                .put(super::implementation_tasks::executors::register_grant::<Q>),
        )
        .route(
            "/v1/projects/{project}/executor/grant/{version}/token",
            put(super::implementation_tasks::executors::replace_token::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues",
            get(list_issues::<Q>).patch(issue_triage::edit::<Q>),
        )
        .route(
            "/v1/projects/{project}/issue-assignments",
            patch(issue_assignment::assign_batch::<Q>),
        )
        .route(
            "/v1/projects/{project}/issue-archive",
            put(issue_archive::set_batch::<Q>),
        )
        .route("/v1/projects/{project}/activity", get(issue_activity::project::<Q>))
        .route(
            "/v1/projects/{project}/issues/{issue}",
            put(put_issue::<Q>)
                .get(get_issue::<Q>)
                .patch(edit_issue::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues/{issue}/comments",
            get(list_comments::<Q>).post(post_comment::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues/{issue}/comments/{comment}",
            patch(edit_comment::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues/{issue}/activity",
            get(issue_activity::list::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues/{issue}/task-updates",
            get(crate::workspace_task_updates::subscribe::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues/{issue}/archive",
            put(issue_archive::set::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues/{issue}/assignee",
            put(issue_assignment::claim::<Q>)
                .delete(issue_assignment::release::<Q>)
                .patch(issue_assignment::assign::<Q>),
        )
        .route(
            "/v1/projects/{project}/issues/{issue}/follow",
            put(notifications::follow::<Q>).delete(notifications::unfollow::<Q>),
        )
}

fn search_term(term: Option<&str>) -> Result<Option<&str>, ApiError> {
    let term = term.map(str::trim).filter(|term| !term.is_empty());
    if term.is_some_and(|term| term.chars().count() > 200 || term.contains('\0')) {
        return Err(ApiError::Invalid("invalid search term"));
    }
    Ok(term)
}

async fn search_workspace<Q>(
    State(central): State<Central<Q>>,
    Query(query): Query<WorkspaceSearchQuery>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    if let Some(project) = &query.project {
        check_identifier(project)?;
    }
    let mut results = match search_term(Some(&query.q))? {
        None => Vec::new(),
        Some(term) => {
            let commit_prefix = ((7..=64).contains(&term.len()) && term.bytes().all(|byte| byte.is_ascii_hexdigit()))
                .then(|| term.to_ascii_lowercase());
            sqlx::query_scalar::<_, DbJson<Value>>(
            "WITH term AS (SELECT lower($1::text) AS value), comment_query AS (
               SELECT websearch_to_tsquery('simple', $1) AS words WHERE $5
             ), comment_matches AS (
               SELECT c.cursor, c.project_id, c.issue_id, c.body, i.title, i.issue_key, p.name,
                      COALESCE(c.edited_at, c.created_at) AS recent, query.words
               FROM pika_issue_comments c
               JOIN pika_issues i ON (i.project_id, i.id)=(c.project_id,c.issue_id)
               JOIN pika_projects p ON p.id=c.project_id
               CROSS JOIN comment_query query
               WHERE i.archived_at IS NULL AND querytree(query.words) NOT IN ('', 'T')
                 AND ($6::text IS NULL OR c.project_id=$6)
                 AND to_tsvector('simple'::regconfig, c.body) @@ query.words
               ORDER BY COALESCE(c.edited_at,c.created_at) DESC,c.cursor DESC LIMIT 26
             ), implementation_candidates AS (
               SELECT id, project, issue_id, request, observation, created_at, 0 AS rank
               FROM pika_implementation_tasks
               WHERE $4 AND id=$1 AND issue_id IS NOT NULL
                 AND ($6::text IS NULL OR project=$6)
               UNION ALL
               SELECT id, project, issue_id, request, observation, created_at, 4 AS rank
               FROM pika_implementation_tasks
               WHERE $4 AND id<>$1 AND issue_id IS NOT NULL AND observation->>'commitSha' IS NOT NULL
                 AND ($6::text IS NULL OR project=$6)
                 AND (observation->>'commitSha') COLLATE \"C\" >= $3
                 AND (observation->>'commitSha') COLLATE \"C\" < ($3 || 'g')
               UNION ALL
               SELECT t.id, t.project, t.issue_id, t.request, t.observation, t.created_at, 6 AS rank
               FROM pika_implementation_tasks t
               JOIN pika_issues i ON (i.project_id,i.id)=(t.project,t.issue_id)
               CROSS JOIN term
               WHERE $4 AND ($6::text IS NULL OR t.project=$6) AND i.archived_at IS NULL
                 AND strpos(lower(t.request->>'outcome'),term.value)>0
             ), implementation_matches AS (
               SELECT DISTINCT ON (id) * FROM implementation_candidates ORDER BY id, rank
             ), result_query AS (
               SELECT words FROM (SELECT websearch_to_tsquery('simple', $1) AS words WHERE $4) query
               WHERE querytree(words) NOT IN ('', 'T')
             ), task_result_matches AS (
               SELECT t.id, t.project, t.issue_id, t.created_at, t.observation->>'commitSha' AS commit_sha,
                      'implementation' AS task_kind, t.request->>'outcome' AS outcome,
                      pika_implementation_result_search_text(t.observation) AS result_text, query.words
               FROM pika_implementation_tasks t CROSS JOIN result_query query
               JOIN pika_issues i ON (i.project_id,i.id)=(t.project,t.issue_id)
               WHERE t.issue_id IS NOT NULL AND t.state='succeeded' AND t.observation->>'commitSha' IS NOT NULL
                 AND i.archived_at IS NULL AND ($6::text IS NULL OR t.project=$6)
                 AND to_tsvector('simple'::regconfig, pika_implementation_result_search_text(t.observation)) @@ query.words
               UNION ALL
               SELECT r.id, r.issue_project, r.issue_id, r.created_at, NULL, 'review',
                      COALESCE(r.request->'task'->>'outcome',r.request->>'prompt'),
                      pika_review_finding_search_text(r.findings), query.words
               FROM pika_review_workflows r CROSS JOIN result_query query
               JOIN pika_issues i ON (i.project_id,i.id)=(r.issue_project,r.issue_id)
               WHERE r.issue_id IS NOT NULL AND r.phase IN ('completed','partial')
                 AND i.archived_at IS NULL AND ($6::text IS NULL OR r.issue_project=$6)
                 AND to_tsvector('simple'::regconfig, pika_review_finding_search_text(r.findings)) @@ query.words
               ORDER BY created_at DESC, project, id, task_kind LIMIT 26
             ), primary_hits AS (
               SELECT jsonb_build_object('kind','project','id',p.id,'title',p.name) AS hit,
                      CASE WHEN lower(p.id)=term.value THEN 1 WHEN lower(p.name)=term.value THEN 3 ELSE 4 END AS rank,
                      p.created_at AS recent,p.id AS project,p.id
               FROM pika_projects p CROSS JOIN term
               WHERE ($2 IS NULL OR $2='project') AND ($6::text IS NULL OR p.id=$6)
                 AND (strpos(lower(p.id),term.value)>0 OR strpos(lower(p.name),term.value)>0)
               UNION ALL
               SELECT jsonb_build_object('kind','issue','id',i.id,'title',i.title,'projectId',i.project_id,
                                         'projectName',p.name,'status',i.status,'issueKey',i.issue_key,
                                         'archived',i.archived_at IS NOT NULL),
                      CASE WHEN i.issue_key=$1 THEN -1
                           WHEN lower(i.issue_key)=term.value OR lower(i.project_id || '/' || i.id)=term.value THEN 0
                           WHEN lower(i.id)=term.value THEN 2
                           WHEN lower(i.title)=term.value THEN 3
                           WHEN strpos(lower(i.title),term.value)>0 OR strpos(lower(i.id),term.value)>0 THEN 5
                           ELSE 6 END,
                      i.updated_at,i.project_id,i.id
               FROM pika_issues i JOIN pika_projects p ON p.id=i.project_id CROSS JOIN term
               WHERE ($2 IS NULL OR $2='issue') AND ($6::text IS NULL OR i.project_id=$6) AND (lower(i.issue_key)=term.value
                 OR lower(i.project_id || '/' || i.id)=term.value OR lower(i.id)=term.value
                 OR (i.archived_at IS NULL AND (strpos(lower(i.id),term.value)>0
                   OR strpos(lower(i.title),term.value)>0 OR strpos(lower(i.description),term.value)>0)))
               UNION ALL
               SELECT jsonb_build_object('kind','task','taskKind','implementation','id',t.id,
                      'title',COALESCE(t.request->>'outcome',i.title),'projectId',t.project,'projectName',p.name,
                      'issueId',t.issue_id,'issueKey',i.issue_key,'commitSha',t.observation->>'commitSha'),
                      t.rank,t.created_at,t.project,t.id
               FROM implementation_matches t
               JOIN pika_issues i ON i.project_id=t.project AND i.id=t.issue_id
               JOIN pika_projects p ON p.id=t.project
               UNION ALL
               SELECT jsonb_build_object('kind','task','taskKind','review','id',r.id,
                      'title',COALESCE(r.request->'task'->>'outcome',r.request->>'prompt',i.title),
                      'projectId',r.issue_project,'projectName',p.name,'issueId',r.issue_id,'issueKey',i.issue_key,'commitSha',NULL),
                      CASE WHEN r.id=$1 THEN 0 ELSE 6 END,r.created_at,r.issue_project,r.id
               FROM pika_review_workflows r
               JOIN pika_issues i ON i.project_id=r.issue_project AND i.id=r.issue_id
               JOIN pika_projects p ON p.id=r.issue_project
               CROSS JOIN term
               WHERE $4 AND ($6::text IS NULL OR r.issue_project=$6) AND (r.id=$1 OR (i.archived_at IS NULL
                 AND strpos(lower(COALESCE(r.request->'task'->>'outcome',r.request->>'prompt')),term.value)>0))
               UNION ALL
               SELECT jsonb_build_object('kind','comment','id','comment:' || c.cursor::text,'title',c.title,
                      'projectId',c.project_id,'projectName',c.name,'issueId',c.issue_id,'issueKey',c.issue_key,
                      'excerpt',left(COALESCE(NULLIF(ts_headline('simple', c.body, c.words,
                          'StartSel=\"\",StopSel=\"\",MaxFragments=1,MinWords=8,MaxWords=24'), ''),c.body),280)),
                      7,c.recent,c.project_id,c.cursor::text
               FROM comment_matches c
             ), hits AS (
               SELECT * FROM primary_hits ORDER BY rank,recent DESC,project,id LIMIT 26
             ), merged_hits AS (
               SELECT * FROM hits
               UNION ALL
               SELECT jsonb_build_object('kind','task','taskKind',r.task_kind,'id',r.id,
                      'title',COALESCE(r.outcome,i.title),'projectId',r.project,'projectName',p.name,
                      'issueId',r.issue_id,'issueKey',i.issue_key,'commitSha',r.commit_sha,
                      'excerpt',left(ts_headline('simple',r.result_text,r.words,
                          'StartSel=\"\",StopSel=\"\",MaxFragments=1,MinWords=8,MaxWords=24'),280)),
                      7,r.created_at,r.project,r.id
               FROM task_result_matches r
               JOIN pika_issues i ON (i.project_id,i.id)=(r.project,r.issue_id)
               JOIN pika_projects p ON p.id=r.project
               WHERE NOT EXISTS (SELECT 1 FROM hits h WHERE h.project=r.project AND h.id=r.id
                 AND h.hit->>'taskKind'=r.task_kind)
             ) SELECT hit FROM merged_hits ORDER BY rank,recent DESC,project,id LIMIT 26",
            )
            .bind(term)
            .bind(query.kind.as_ref().map(SearchKind::as_str))
            .bind(commit_prefix)
            .bind(matches!(query.kind, Some(SearchKind::Task)) || query.kind.is_none() && query.include_tasks)
            .bind(matches!(query.kind, Some(SearchKind::Comment)) || query.kind.is_none() && query.include_comments)
            .bind(query.project)
            .fetch_all(central.reviews.pool())
            .await?
        }
    };
    let has_more = results.len() > 25;
    results.truncate(25);
    let results: Vec<_> = results.into_iter().map(|row| row.0).collect();
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"results":results,"hasMore":has_more})),
    )
        .into_response())
}

async fn trace_viewer<Q>(State(central): State<Central<Q>>, headers: HeaderMap) -> Reply {
    central.workspace_access(&headers)?;
    let template = central.trace_viewer.as_ref().map(TraceViewer::template);
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"template": template})),
    )
        .into_response())
}

fn text(value: &str, max: usize) -> Result<(), ApiError> {
    if value.trim().is_empty() || value.len() > max || value.contains('\0') {
        return Err(ApiError::Invalid(
            "a required field is empty or exceeds its allowed length",
        ));
    }
    Ok(())
}

fn pagination(after: Option<String>) -> Result<String, ApiError> {
    if let Some(cursor) = after {
        check_identifier(&cursor)?;
        Ok(cursor)
    } else {
        Ok(String::new())
    }
}

fn created(new: bool, value: Value) -> Reply {
    Ok((
        if new {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(value),
    )
        .into_response())
}

pub(super) async fn require_project(pool: &PgPool, project: &str) -> Result<(), ApiError> {
    if sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM pika_projects WHERE id = $1)")
        .bind(project)
        .fetch_one(pool)
        .await?
    {
        Ok(())
    } else {
        Err(ApiError::NotFound)
    }
}

pub async fn require_issue(pool: &PgPool, project: &str, issue: &str) -> Result<(), ApiError> {
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM pika_issues WHERE project_id = $1 AND id = $2)",
    )
    .bind(project)
    .bind(issue)
    .fetch_one(pool)
    .await?
    {
        Ok(())
    } else {
        Err(ApiError::NotFound)
    }
}

pub(crate) fn ensure_issue_accepts_new_work(is_duplicate: bool) -> Result<(), ApiError> {
    if is_duplicate {
        return Err(ApiError::IssueDuplicateConflict(
            "Start new work from the original issue.",
        ));
    }
    Ok(())
}

pub(crate) async fn lock_issue_for_new_work(
    db: &mut sqlx::PgConnection,
    project: &str,
    issue: &str,
) -> Result<(), ApiError> {
    let is_duplicate = sqlx::query_scalar(
        "SELECT duplicate_of_issue_id IS NOT NULL FROM pika_issues
         WHERE project_id=$1 AND id=$2 FOR SHARE",
    )
    .bind(project)
    .bind(issue)
    .fetch_optional(db)
    .await?
    .ok_or(ApiError::NotFound)?;
    ensure_issue_accepts_new_work(is_duplicate)
}

async fn list_projects<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Query(position): Query<Position<String>>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    let after = pagination(position.after)?;
    let rows = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT to_jsonb(p)-'issue_count' FROM pika_projects p WHERE id > $1 ORDER BY id LIMIT 100",
    )
    .bind(after)
    .fetch_all(central.reviews.pool())
    .await?;
    Ok(Json(rows.into_iter().map(|row| row.0).collect::<Vec<_>>()).into_response())
}

async fn read_project(pool: &PgPool, id: &str) -> Result<Value, ApiError> {
    let row = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT to_jsonb(p)-'issue_count' FROM pika_projects p WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or(ApiError::NotFound)?;
    Ok(row.0)
}

async fn get_project<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    Ok(Json(read_project(central.reviews.pool(), &project).await?).into_response())
}

async fn put_project<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Project>,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    text(&body.name, 256)?;
    let pool = central.reviews.pool();
    let row = sqlx::query_scalar::<_, DbJson<Value>>(
        "INSERT INTO pika_projects AS p (id, name) VALUES ($1, $2)
         ON CONFLICT DO NOTHING RETURNING to_jsonb(p)-'issue_count'",
    )
    .bind(&project)
    .bind(&body.name)
    .fetch_optional(pool)
    .await?;
    if let Some(row) = row {
        return created(true, row.0);
    }
    let row = read_project(pool, &project).await?;
    if row["name"] != body.name {
        return Err(ApiError::Conflict);
    }
    created(false, row)
}

async fn list_issues<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    Query(query): Query<IssueListQuery>,
    headers: HeaderMap,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    let account = match (&query.assignee, &principal) {
        (Some(AssigneeFilter::Me), WorkspacePrincipal::Account(account)) => {
            Some(account.key.as_str())
        }
        (Some(AssigneeFilter::Me), _) => {
            return Err(ApiError::Invalid(
                "Sign in with Authentik to filter by your assignments.",
            ));
        }
        _ => None,
    };
    check_identifier(&project)?;
    let after = pagination(query.after)?;
    let search = search_term(query.q.as_deref())?;
    if let Some(label) = &query.label {
        check_identifier(label)?;
    }
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    due_dates::validate(pool, query.on.as_deref()).await?;
    let rows = sqlx::query_scalar::<_, DbJson<Value>>(
        "WITH ranked AS NOT MATERIALIZED (
            SELECT issue.*, CASE $12::text
                WHEN 'updated' THEN -extract(epoch FROM issue.updated_at)
                WHEN 'priority' THEN CASE issue.priority
                    WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 WHEN 'low' THEN 3 ELSE 4 END
                WHEN 'due_date' THEN COALESCE(extract(julian FROM issue.due_date), 2147483647)
                ELSE 0 END AS sort_key
            FROM pika_issues issue WHERE issue.project_id=$1
         ), cursor AS (
            SELECT CASE WHEN $12='id' THEN 0 ELSE (SELECT sort_key FROM ranked WHERE id=$2) END AS sort_key
         )
         SELECT (to_jsonb(i)-'created_by'-'sort_key'-'duplicate_previous_status'-'issue_number'-'assignment_version') || jsonb_build_object(
            'assigneeName', COALESCE(m.display_name, a.assignee_name), 'assignmentVersion', i.assignment_version,
            'openBlockerCount', dependencies.open_blockers,
            'labels', pika_labels_for_issue(i.project_id, i.id))
         FROM ranked i LEFT JOIN pika_issue_assignments a ON a.project_id=i.project_id AND a.issue_id=i.id
         LEFT JOIN pika_workspace_members m ON m.account_key=a.account_key
         CROSS JOIN cursor
         CROSS JOIN LATERAL (SELECT pika_issue_open_blocker_count(i.project_id, i.id, i.status) AS open_blockers) dependencies
         CROSS JOIN (SELECT COALESCE($9::text::date, (statement_timestamp() AT TIME ZONE 'UTC')::date) AS today) calendar
         WHERE ($2='' OR (i.sort_key, i.id) > (cursor.sort_key, $2))
         AND (i.archived_at IS NOT NULL) = $13
         AND ($3::text IS NULL OR status = $3)
         AND ($4::text IS NULL OR priority = $4)
         AND ($5::text IS NULL OR lower(i.issue_key) = lower($5) OR strpos(lower(i.id), lower($5)) > 0
             OR strpos(lower(title), lower($5)) > 0 OR strpos(lower(description), lower($5)) > 0)
         AND ($6::boolean IS NULL OR (dependencies.open_blockers > 0) = $6)
         AND ($7::text IS NULL OR EXISTS (SELECT 1 FROM pika_issue_labels link
              WHERE (link.project_id, link.issue_id, link.label_id) = (i.project_id, i.id, $7)))
         AND ($8::text IS NULL OR ($8 = 'none' AND i.due_date IS NULL)
              OR (i.status NOT IN ('done','canceled') AND CASE $8
                  WHEN 'overdue' THEN i.due_date < calendar.today
                  WHEN 'today' THEN i.due_date = calendar.today
                  WHEN 'upcoming' THEN i.due_date > calendar.today
                  ELSE false END))
         AND ($10::text IS NULL OR CASE $10
             WHEN 'me' THEN a.account_key = $11
             WHEN 'assigned' THEN a.account_key IS NOT NULL
             WHEN 'unassigned' THEN a.account_key IS NULL
             ELSE false END)
         ORDER BY i.sort_key, i.id LIMIT 100",
    )
    .bind(project)
    .bind(after)
    .bind(query.status.map(IssueStatus::as_str))
    .bind(query.priority.map(IssuePriority::as_str))
    .bind(search)
    .bind(query.blocked)
    .bind(query.label)
    .bind(query.due.as_ref().map(due_dates::DueFilter::as_str))
    .bind(query.on)
    .bind(query.assignee.as_ref().map(AssigneeFilter::as_str))
    .bind(account)
    .bind(query.sort.unwrap_or_default().as_str())
    .bind(query.archived)
    .fetch_all(pool)
    .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(rows.into_iter().map(|row| row.0).collect::<Vec<_>>()),
    )
        .into_response())
}

async fn read_issue(pool: &PgPool, project: &str, issue: &str) -> Result<Value, ApiError> {
    let row = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT (to_jsonb(i)-'created_by'-'duplicate_previous_status'-'issue_number'-'assignment_version') || jsonb_build_object(
            'labels', pika_labels_for_issue(i.project_id, i.id),
            'duplicateOf', CASE WHEN original.id IS NOT NULL THEN jsonb_build_object(
                'project',original.project_id,'issue',original.id,'title',original.title,'status',original.status
            ) END)
         FROM pika_issues i LEFT JOIN pika_issues original
           ON (original.project_id,original.id)=(i.duplicate_of_project_id,i.duplicate_of_issue_id)
         WHERE i.project_id=$1 AND i.id=$2",
    )
    .bind(project)
    .bind(issue)
    .fetch_optional(pool)
    .await?
    .ok_or(ApiError::NotFound)?;
    Ok(row.0)
}

async fn get_issue<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    check_identifier(&project)?;
    check_identifier(&issue)?;
    let pool = central.reviews.pool();
    let mut row = read_issue(pool, &project, &issue).await?;
    row["reviews"] = json!(crate::reviews::issue_history(pool, &project, &issue).await?);
    row["assignment"] = json!(issue_assignment::read(pool, &project, &issue, &principal).await?);
    row["following"] = match principal {
        WorkspacePrincipal::Account(account) => {
            json!(notifications::is_following(pool, &project, &issue, &account.key).await?)
        }
        _ => Value::Null,
    };
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(row)).into_response())
}

async fn put_issue<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
    Json(new): Json<NewIssue>,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    check_identifier(&project)?;
    check_identifier(&issue)?;
    let body = new.issue;
    body.validate()?;
    let pool = central.reviews.pool();
    require_project(pool, &project).await?;
    due_dates::validate(pool, new.due_date.as_deref()).await?;
    if let Some(parent) = &new.parent_issue_id {
        check_identifier(parent)?;
        if parent == &issue {
            return Err(ApiError::Invalid("An issue cannot be its own parent."));
        }
        require_issue(pool, &project, parent).await?;
    }
    let row = sqlx::query_scalar::<_, DbJson<Value>>(
        "INSERT INTO pika_issues AS i (project_id, id, title, description, criteria, status, priority, created_by, parent_issue_id, due_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text::date) ON CONFLICT (project_id,id) DO NOTHING
         RETURNING to_jsonb(i)-'created_by'-'duplicate_previous_status'-'issue_number'-'assignment_version'",
    )
    .bind(&project)
    .bind(&issue)
    .bind(&body.title)
    .bind(&body.description)
    .bind(&body.criteria)
    .bind(body.status.unwrap_or_default().as_str())
    .bind(body.priority.unwrap_or_default().as_str())
    .bind(DbJson(principal.activity_actor()))
    .bind(&new.parent_issue_id)
    .bind(&new.due_date)
    .fetch_optional(pool)
    .await?;
    if let Some(row) = row {
        return created(true, row.0);
    }
    let row = read_issue(pool, &project, &issue).await?;
    if row["title"] != body.title
        || row["description"] != body.description
        || row["criteria"] != body.criteria
        || new
            .parent_issue_id
            .is_some_and(|parent| row["parent_issue_id"] != parent)
        || new.due_date.is_some_and(|date| row["due_date"] != date)
        || body
            .status
            .is_some_and(|status| row["status"] != status.as_str())
        || body
            .priority
            .is_some_and(|priority| row["priority"] != priority.as_str())
    {
        return Err(ApiError::Conflict);
    }
    created(false, row)
}

async fn edit_issue<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<IssueEdit>,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    check_identifier(&project)?;
    check_identifier(&issue)?;
    body.issue.validate()?;
    let pool = central.reviews.pool();
    let (change_date, due_date) = match body.due_date {
        due_dates::Change::Keep => (false, None),
        due_dates::Change::Set(date) => (true, date),
    };
    due_dates::validate(pool, due_date.as_deref()).await?;
    let mut tx = pool.begin().await?;
    if body.issue.status.is_some() {
        issue_relations::lock_dependency_changes(&mut tx).await?;
    }
    sqlx::query("SELECT set_config('pika.issue_actor', $1::jsonb::text, true)")
        .bind(DbJson(principal.activity_actor()))
        .execute(&mut *tx)
        .await?;
    let row = sqlx::query_scalar::<_, DbJson<Value>>(
        "UPDATE pika_issues AS i SET title = $4, description = $5, criteria = $6,
         status = COALESCE($7, status), priority = COALESCE($8, priority),
         due_date = CASE WHEN $9 THEN $10::text::date ELSE due_date END,
         version = version + 1, updated_at = clock_timestamp()
         WHERE project_id = $1 AND id = $2 AND version = $3
           AND (duplicate_of_issue_id IS NULL OR $7::text IS NULL OR $7='canceled')
         RETURNING to_jsonb(i)-'created_by'-'duplicate_previous_status'-'issue_number'-'assignment_version'",
    )
    .bind(&project)
    .bind(&issue)
    .bind(body.version)
    .bind(&body.issue.title)
    .bind(&body.issue.description)
    .bind(&body.issue.criteria)
    .bind(body.issue.status.map(IssueStatus::as_str))
    .bind(body.issue.priority.map(IssuePriority::as_str))
    .bind(change_date)
    .bind(due_date)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    if let Some(row) = row {
        return Ok(Json(row.0).into_response());
    }
    let current = read_issue(pool, &project, &issue).await?;
    if body.issue.status.is_some_and(|status| status != IssueStatus::Canceled)
        && !current["duplicate_of_issue_id"].is_null()
    {
        return Err(ApiError::IssueDuplicateConflict(issue_duplicates::STATUS_MESSAGE));
    }
    Err(ApiError::Conflict)
}

async fn list_comments<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    Query(position): Query<Position<i64>>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    check_identifier(&issue)?;
    let after = position.after.unwrap_or(0);
    if after < 0 {
        return Err(ApiError::Invalid("comment cursor must be nonnegative"));
    }
    let pool = central.reviews.pool();
    require_issue(pool, &project, &issue).await?;
    let rows = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT to_jsonb(c)-'author'-'mentioned_member_ids' FROM pika_issue_comments c WHERE project_id = $1 AND issue_id = $2 AND cursor > $3
         ORDER BY cursor LIMIT 100",
    ).bind(project).bind(issue).bind(after).fetch_all(pool).await?;
    Ok(Json(rows.into_iter().map(|row| row.0).collect::<Vec<_>>()).into_response())
}

async fn post_comment<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue)): Path<(String, String)>,
    headers: HeaderMap,
    Json(mut body): Json<Comment>,
) -> Reply {
    let principal = central.workspace_principal(&headers)?;
    check_identifier(&project)?;
    check_identifier(&issue)?;
    check_identifier(&body.id)?;
    text(&body.body, 16_384)?;
    if body.mentioned_member_ids.len() > 10
        || !body.mentioned_member_ids.iter().all(|id| members::is_member_id(id))
    {
        return Err(ApiError::Invalid("a comment accepts up to 10 valid workspace member IDs"));
    }
    for id in &mut body.mentioned_member_ids {
        id.make_ascii_lowercase();
    }
    body.mentioned_member_ids.sort_unstable();
    body.mentioned_member_ids.dedup();
    let mut tx = central.reviews.pool().begin().await?;
    lock_issue(&mut tx, &project, &issue).await?;
    if !body.mentioned_member_ids.is_empty() {
        let WorkspacePrincipal::Account(account) = &principal else {
            return Err(ApiError::Unauthorized);
        };
        let recipients: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pika_workspace_members WHERE id=ANY($1::text[]::uuid[]) AND account_key<>$2",
        )
        .bind(&body.mentioned_member_ids)
        .bind(&account.key)
        .fetch_one(&mut *tx)
        .await?;
        if recipients != body.mentioned_member_ids.len() as i64 {
            return Err(ApiError::Invalid("mentions must name other workspace members"));
        }
    }
    let row = sqlx::query_scalar::<_, DbJson<Value>>(
        "INSERT INTO pika_issue_comments AS c (project_id, issue_id, id, body, author, mentioned_member_ids)
         VALUES ($1, $2, $3, $4, $5, $6::text[]::uuid[]) ON CONFLICT (project_id, issue_id, id) DO NOTHING
         RETURNING to_jsonb(c)-'author'-'mentioned_member_ids'",
    ).bind(&project).bind(&issue).bind(&body.id).bind(&body.body)
        .bind(DbJson(principal.activity_actor())).bind(&body.mentioned_member_ids).fetch_optional(&mut *tx).await?;
    let (new, value) = match row {
        Some(row) => (true, row.0),
        None => {
            let row = sqlx::query_scalar::<_, DbJson<Value>>(
                "SELECT to_jsonb(c)-'author'-'mentioned_member_ids' FROM pika_issue_comments c
                 LEFT JOIN pika_issue_comment_originals original ON original.comment_cursor=c.cursor
                 WHERE c.project_id=$1 AND c.issue_id=$2 AND c.id=$3
                   AND c.mentioned_member_ids=$5::text[]::uuid[]
                   AND COALESCE(original.body_sha256, sha256(convert_to(c.body, 'UTF8')))=sha256(convert_to($4, 'UTF8'))",
            ).bind(project).bind(issue).bind(&body.id).bind(&body.body).bind(&body.mentioned_member_ids)
                .fetch_optional(&mut *tx).await?.ok_or(ApiError::Conflict)?;
            (false, row.0)
        }
    };
    tx.commit().await?;
    created(new, value)
}

async fn edit_comment<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue, comment)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(edit): Json<CommentEdit>,
) -> Reply {
    let WorkspacePrincipal::Account(account) = central.workspace_principal(&headers)? else {
        return Err(ApiError::Unauthorized);
    };
    check_identifier(&project)?;
    check_identifier(&issue)?;
    check_identifier(&comment)?;
    text(&edit.body, 16_384)?;
    if edit.revision < 1 {
        return Err(ApiError::Invalid("comment revision must be positive"));
    }
    let mut tx = central.reviews.pool().begin().await?;
    let (cursor, body, revision) = sqlx::query_as::<_, (i64, String, i32)>(
        "SELECT cursor, body, revision FROM pika_issue_comments
         WHERE project_id=$1 AND issue_id=$2 AND id=$3 AND author->>'accountKey'=$4 FOR UPDATE",
    )
    .bind(&project).bind(&issue).bind(&comment).bind(&account.key)
    .fetch_optional(&mut *tx).await?.ok_or(ApiError::NotFound)?;
    if body != edit.body {
        if revision != edit.revision {
            return Err(ApiError::Conflict);
        }
        sqlx::query(
            "WITH original AS (
                INSERT INTO pika_issue_comment_originals (comment_cursor, body_sha256)
                VALUES ($1, sha256(convert_to($2, 'UTF8'))) ON CONFLICT DO NOTHING
             )
             UPDATE pika_issue_comments SET body=$3, revision=revision+1, edited_at=clock_timestamp()
             WHERE cursor=$1",
        )
        .bind(cursor).bind(body).bind(edit.body)
        .execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn lock_issue(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
    issue: &str,
) -> Result<(), ApiError> {
    sqlx::query("SELECT id FROM pika_issues WHERE project_id = $1 AND id = $2 FOR UPDATE")
        .bind(project)
        .bind(issue)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok(())
}
