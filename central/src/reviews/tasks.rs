use std::fmt::Write;

use axum::{
    Json, Router,
    extract::{FromRequest, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use pika_pi_domain::{
    artifacts::InputArtifacts, project_sandbox::ProjectSandbox, project_skills::ProjectSkills,
};
use pika_pi_queue::Queue;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::types::Json as DbJson;

use super::{
    Request, authorize_review, cancel_review, require_review_issue, review_detail, submit_review,
};
use crate::implementation_tasks::{self, ImplementationRequest};
use crate::{ApiError, Central, Reply, WorkspaceAccess, WorkspacePrincipal, check_identifier};

pub(crate) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route("/v1/tasks", get(list::<Q>).post(submit::<Q>))
        .route("/v1/tasks/{id}", get(detail::<Q>))
        .route("/v1/tasks/{id}/review-patch", get(review_patch::<Q>))
        .route("/v1/tasks/{id}/events", get(events::<Q>))
        .route(
            "/v1/tasks/{id}/sessions/{session}",
            get(implementation_tasks::session::<Q>),
        )
        .route(
            "/v1/tasks/{id}/verification-artifacts/{sha256}",
            get(implementation_tasks::verification_artifacts::download::<Q>),
        )
        .route("/v1/tasks/{id}/answer", post(answer::<Q>))
        .route("/v1/tasks/{id}/cancel", post(cancel::<Q>))
}

#[derive(Default, Deserialize, Serialize)]
pub(super) struct Instructions {
    outcome: String,
    pub(super) constraints: Vec<String>,
    pub(super) criteria: Vec<String>,
}

impl Instructions {
    pub(super) fn render(&self) -> String {
        render_instructions(&self.outcome, &self.constraints, &self.criteria)
    }
}

pub(super) fn render_instructions(
    outcome: &str,
    constraints: &[String],
    criteria: &[String],
) -> String {
    let mut prompt = outcome.to_owned();
    for (heading, instructions) in [
        ("Constraints", constraints),
        ("Acceptance criteria", criteria),
    ] {
        if !instructions.is_empty() {
            write!(prompt, "\n\n{heading}:").expect("writing to a String succeeds");
            for instruction in instructions {
                write!(prompt, "\n- {instruction}").expect("writing to a String succeeds");
            }
        }
    }
    prompt
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TaskRequest {
    request_id: String,
    project: String,
    outcome: String,
    issue_id: Option<String>,
    follow_up_task_id: Option<String>,
    #[serde(default)]
    constraints: Vec<String>,
    #[serde(default)]
    criteria: Vec<String>,
    review: Option<ReviewInput>,
    #[serde(default)]
    input_artifacts: InputArtifacts,
    #[serde(default)]
    skills: ProjectSkills,
    #[serde(default)]
    sandbox: ProjectSandbox,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewInput {
    revision: String,
    #[serde(default, deserialize_with = "super::deserialize_patch")]
    patch: Option<String>,
    source_snapshot_sha256: Option<String>,
    workflow: Option<String>,
}

impl TaskRequest {
    fn into_review(self, review: ReviewInput) -> Result<Request, ApiError> {
        if self.follow_up_task_id.is_some() {
            return Err(ApiError::Invalid(
                "followUpTaskId requires an implementation task",
            ));
        }
        if !self.skills.is_empty() {
            return Err(ApiError::Invalid(
                "skill selection is only supported for implementation tasks",
            ));
        }
        if !self.sandbox.is_empty() {
            return Err(ApiError::Invalid(
                "project sandbox restrictions are only supported for implementation tasks",
            ));
        }
        if !self.input_artifacts.is_empty() {
            return Err(ApiError::Invalid(
                "review inputs use the revision and a patch or source snapshot",
            ));
        }
        check_identifier(&self.request_id)?;
        if self.request_id.len() > 64 {
            return Err(ApiError::Invalid("requestId must be at most 64 bytes"));
        }
        if self.outcome.trim().is_empty() {
            return Err(ApiError::Invalid("task outcome must be nonempty"));
        }
        if self
            .constraints
            .iter()
            .chain(&self.criteria)
            .any(|entry| entry.trim().is_empty())
        {
            return Err(ApiError::Invalid(
                "task constraints and acceptance criteria must be nonempty",
            ));
        }
        let task = Instructions {
            outcome: self.outcome,
            constraints: self.constraints,
            criteria: self.criteria,
        };
        Ok(Request {
            id: format!("task-{}", self.request_id),
            project: self.project,
            issue_id: self.issue_id,
            revision: review.revision,
            workflow: review.workflow,
            source_snapshot_sha256: review.source_snapshot_sha256,
            patch: review.patch,
            prompt: task.render(),
            criteria: Vec::new(),
            task: Some(task),
            retry_of: None,
            upstream: None,
        })
    }
}

async fn submit<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    headers: HeaderMap,
    Json(mut input): Json<TaskRequest>,
) -> Reply {
    let Some(review) = input.review.take() else {
        return implementation_tasks::submit(
            &central,
            &headers,
            ImplementationRequest {
                request_id: input.request_id,
                project: input.project,
                issue_id: input.issue_id,
                follow_up_task_id: input.follow_up_task_id,
                outcome: input.outcome,
                constraints: input.constraints,
                criteria: input.criteria,
                input_artifacts: input.input_artifacts,
                skills: input.skills,
                sandbox: input.sandbox,
            },
        )
        .await;
    };
    let mut request = input.into_review(review)?;
    let created = submit_review(&central, &headers, &mut request).await?;
    let status = if created {
        StatusCode::ACCEPTED
    } else {
        StatusCode::OK
    };
    Ok((
        status,
        Json(review_detail(&central, &headers, &request.id, true).await?),
    )
        .into_response())
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum TaskState {
    Queued,
    Running,
    Waiting,
    Succeeded,
    Failed,
    Cancelled,
}

impl TaskState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

const REVIEW_PHASES: [&str; 9] = [
    "planning",
    "waiting",
    "reviewing",
    "synthesizing",
    "cancelling",
    "completed",
    "partial",
    "failed",
    "cancelled",
];

fn task_state(phase: &str) -> Result<TaskState, ApiError> {
    match phase {
        "planning" => Ok(TaskState::Queued),
        "waiting" => Ok(TaskState::Waiting),
        "reviewing" | "synthesizing" | "cancelling" => Ok(TaskState::Running),
        "completed" | "partial" => Ok(TaskState::Succeeded),
        "failed" => Ok(TaskState::Failed),
        "cancelled" => Ok(TaskState::Cancelled),
        _ => Err(ApiError::Storage),
    }
}

pub(super) fn add_fields(result: &mut Value) -> Result<(), ApiError> {
    result["state"] = json!(task_state(
        result["phase"].as_str().ok_or(ApiError::Storage)?
    )?);
    result["outcome"] = result["prompt"].clone();
    result["kind"] = json!("review");
    Ok(())
}

async fn is_implementation<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    id: &str,
) -> Result<bool, ApiError> {
    if !id.starts_with(implementation_tasks::ID_PREFIX) {
        return Ok(false);
    }
    central.workspace_access(headers)?;
    check_identifier(id)?;
    implementation_tasks::exists(central, id).await
}

async fn detail<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    if is_implementation(&central, &headers, &id).await? {
        return implementation_tasks::detail(&central, &headers, &id).await;
    }
    Ok(Json(review_detail(&central, &headers, &id, true).await?).into_response())
}

async fn review_patch<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    authorize_review(&central, &headers, &id).await?;
    let patch = sqlx::query_scalar::<_, String>(
        "SELECT request->>'patch' FROM pika_review_workflows
         WHERE id=$1 AND jsonb_typeof(request->'patch')='string'",
    )
    .bind(id)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        patch,
    )
        .into_response())
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum TaskKind {
    Review,
    Implementation,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum TaskAssignee {
    Me,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskFilters {
    project: Option<String>,
    issue: Option<String>,
    state: Option<TaskState>,
    kind: Option<TaskKind>,
    assignee: Option<TaskAssignee>,
    after: Option<String>,
    limit: Option<u8>,
    #[serde(default)]
    issue_linked: bool,
    #[serde(default)]
    needs_answer: bool,
}

async fn list<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Query(filters): Query<TaskFilters>,
    headers: HeaderMap,
) -> Reply {
    let access = central.workspace_access(&headers)?;
    let assignee = match filters.assignee {
        Some(TaskAssignee::Me) => match central.workspace_principal(&headers)? {
            WorkspacePrincipal::Account(account) => Some(account),
            _ => {
                return Err(ApiError::Invalid(
                    "Sign in with Authentik to filter by your assignments.",
                ));
            }
        },
        None => None,
    };
    let restricted =
        access == WorkspaceAccess::Operator || filters.issue_linked || assignee.is_some();
    let limit = usize::from(filters.limit.unwrap_or(50));
    if !(1..=50).contains(&limit) {
        return Err(ApiError::Invalid("task limit must be between 1 and 50"));
    }
    if let Some(project) = &filters.project {
        check_identifier(project)?;
    }
    if let Some(after) = &filters.after {
        check_identifier(after)?;
    }
    if let Some(issue) = &filters.issue {
        check_identifier(issue)?;
        let project = filters
            .project
            .as_deref()
            .ok_or(ApiError::Invalid("issue requires a project filter"))?;
        if restricted {
            require_review_issue(central.reviews.pool(), project, Some(issue)).await?;
        }
    }
    let phases: Vec<_> = REVIEW_PHASES
        .into_iter()
        .filter(|phase| {
            filters
                .state
                .is_none_or(|state| task_state(phase).is_ok_and(|current| current == state))
        })
        .collect();
    let (anchor_visible, DbJson(mut tasks)) = sqlx::query_as::<_, (bool, DbJson<Vec<Value>>)>(
        "WITH visible AS NOT MATERIALIZED (
            SELECT review.id, review.request->>'project' AS project, review.issue_project, review.issue_id, review.phase,
                   review.created_at, review.request->>'revision' AS revision,
                   COALESCE(review.request->'task'->>'outcome', review.request->>'prompt') AS outcome,
                   'review' AS kind, NULL::text AS state, review.phase = 'cancelling' AS cancel_requested,
                   NULL::jsonb AS budget_hold, NOT (review.request ? 'patch') AS source_only,
                   review.phase = 'waiting' AND EXISTS (SELECT 1 FROM pika_review_questions question
                       WHERE question.workflow_id=review.id AND question.round=review.plan_round+1
                         AND question.answer IS NULL) AS needs_answer
            FROM pika_review_workflows AS review
            WHERE $7 AND ($1::text IS NULL OR review.request->>'project' = $1)
              AND ($2::text IS NULL OR review.issue_id = $2)
              AND (NOT $3 OR EXISTS (SELECT 1 FROM pika_issues AS issue
                  WHERE issue.project_id = review.issue_project AND issue.id = review.issue_id))
            UNION ALL
            SELECT implementation.id, implementation.project, implementation.project, implementation.issue_id, implementation.phase,
                   implementation.created_at, implementation.observation->>'revision', implementation.request->>'outcome',
                   'implementation', implementation.state, implementation.cancel_requested,
                   implementation.observation->'budgetHold', false,
                   implementation.state='waiting' AND NOT implementation.cancel_requested
                     AND implementation.observation->'question'->>'id' IS NOT NULL
                     AND NOT EXISTS (SELECT 1 FROM pika_implementation_task_answers answer
                         WHERE answer.task_id=implementation.id
                           AND answer.question_id=implementation.observation->'question'->>'id')
            FROM pika_implementation_tasks AS implementation
            WHERE $8 AND ($1::text IS NULL OR implementation.project = $1)
              AND ($2::text IS NULL OR implementation.issue_id = $2)
              AND (NOT $3 OR EXISTS (SELECT 1 FROM pika_issues AS issue
                  WHERE issue.project_id = implementation.project AND issue.id = implementation.issue_id))
         ), anchor AS (SELECT created_at, id FROM visible WHERE id = $5), page AS (
            SELECT * FROM visible WHERE ($6::text IS NULL OR state = $6 OR (kind = 'review' AND phase = ANY($4)))
              AND (NOT $9 OR needs_answer)
              AND ($11::text IS NULL OR EXISTS (SELECT 1 FROM pika_issue_assignments AS assignment
                  WHERE (assignment.project_id, assignment.issue_id) = (visible.issue_project, visible.issue_id)
                    AND assignment.account_key = $11))
              AND ($5::text IS NULL OR (created_at, id) < (SELECT created_at, id FROM anchor))
            ORDER BY created_at DESC, id DESC LIMIT $10
         )
         SELECT $5::text IS NULL OR EXISTS (SELECT 1 FROM anchor), COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
                 'id', id, 'project', project, 'issueId', issue_id,
                 'revision', revision, 'prompt', outcome, 'outcome', outcome,
                 'kind', kind, 'state', state, 'phase', phase, 'cancelRequested', cancel_requested,
                 'needsAnswer', needs_answer,
                 'projectName', (SELECT p.name FROM pika_projects p WHERE p.id=page.project),
                 'issueTitle', (SELECT i.title FROM pika_issues i WHERE i.project_id=page.project AND i.id=page.issue_id),
                 'createdAtMs', (extract(epoch FROM created_at) * 1000)::bigint
             ) || CASE WHEN budget_hold IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('budgetHold',budget_hold) END
               || CASE WHEN source_only THEN jsonb_build_object('sourceOnly',true) ELSE '{}'::jsonb END
               ORDER BY created_at DESC, id DESC) FROM page
         ), '[]'::jsonb)",
    ).bind(filters.project).bind(filters.issue).bind(restricted).bind(phases).bind(filters.after)
        .bind(filters.state.map(TaskState::as_str))
        .bind(filters.kind != Some(TaskKind::Implementation)).bind(filters.kind != Some(TaskKind::Review))
        .bind(filters.needs_answer).bind(limit as i64 + 1).bind(assignee.as_ref().map(|account| &account.key))
        .fetch_one(central.reviews.pool()).await?;
    if !anchor_visible {
        return Err(ApiError::NotFound);
    }
    let next = if tasks.len() > limit {
        tasks.truncate(limit);
        tasks.last().map(|task| &task["id"]).cloned()
    } else {
        None
    };
    for task in &mut tasks {
        if task["kind"] == "review" {
            add_fields(task)?;
        }
    }
    Ok(Json(json!({"tasks": tasks, "nextCursor": next})).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EventQuery {
    #[serde(default)]
    after: i64,
    #[serde(default)]
    progress_only: bool,
}

async fn events<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    Query(query): Query<EventQuery>,
    headers: HeaderMap,
) -> Reply {
    if is_implementation(&central, &headers, &id).await? {
        return implementation_tasks::events(
            &central,
            &headers,
            &id,
            query.after,
            query.progress_only,
        )
        .await;
    }
    authorize_review(&central, &headers, &id).await?;
    if query.after < 0 {
        return Err(ApiError::Invalid("expected a non-negative event cursor"));
    }
    let (phase, DbJson(events)) = sqlx::query_as::<_, (String, DbJson<Vec<PhaseEvent>>)>(
        "SELECT phase, COALESCE((
            SELECT jsonb_agg(jsonb_build_object('cursor', cursor, 'phase', event.phase,
              'createdAtMs', (extract(epoch FROM event.created_at) * 1000)::bigint) ORDER BY cursor)
            FROM (SELECT cursor, phase, created_at FROM pika_review_task_events
                  WHERE workflow_id = $1 AND cursor > $2 ORDER BY cursor LIMIT 100) AS event
         ), '[]'::jsonb) FROM pika_review_workflows WHERE id = $1",
    )
    .bind(&id)
    .bind(query.after)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    let events = events.into_iter().map(|event| {
        Ok(json!({"cursor": event.cursor, "phase": event.phase, "state": task_state(&event.phase)?, "createdAtMs": event.created_at_ms}))
    }).collect::<Result<Vec<_>, ApiError>>()?;
    Ok(
        Json(json!({"events": events, "phase": phase, "state": task_state(&phase)?}))
            .into_response(),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhaseEvent {
    cursor: i64,
    phase: String,
    created_at_ms: i64,
}

async fn answer<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    request: axum::extract::Request,
) -> Reply {
    let headers = request.headers().clone();
    let implementation = is_implementation(&central, &headers, &id).await?;
    if !implementation {
        authorize_review(&central, &headers, &id).await?;
    }
    let Json(body) = match Json::<Value>::from_request(request, &central).await {
        Ok(body) => body,
        Err(error) => return Ok(error.into_response()),
    };
    if implementation {
        implementation_tasks::answer(&central, &headers, &id, body).await
    } else {
        super::questions::answer(&central, &headers, &id, body).await
    }
}

async fn cancel<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    if is_implementation(&central, &headers, &id).await? {
        return implementation_tasks::cancel(&central, &headers, &id).await;
    }
    cancel_review(&central, &headers, &id).await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(review_detail(&central, &headers, &id, true).await?),
    )
        .into_response())
}
