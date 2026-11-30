use std::collections::{BTreeMap, BTreeSet};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{post, put},
};
use pika_pi_domain::{
    artifacts::InputArtifacts,
    implementation_follow_up::{
        Clarification, FinalState, ImplementationFollowUp, MAX_ANSWER_BYTES, MAX_ANSWERS,
        MAX_OUTCOME_BYTES, valid_commit,
    },
    project_sandbox::ProjectSandbox,
    project_skills::ProjectSkills,
};
use pika_pi_queue::{ExecutionResources, Queue};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Postgres, Transaction, types::Json as DbJson};

use crate::{
    ApiError, Central, Reply, WorkspaceAccess, check_identifier, execution_resources::fits,
    reviews::TraceParent,
};

pub(super) mod attempts;
mod dependencies;
pub(crate) mod executors;
pub(crate) use executors::Executors;
pub(crate) mod group_plan;
pub(crate) mod groups;
mod remote_reviews;
mod retries;
pub(super) use retries::retry;
pub(super) mod trace;
pub(crate) mod verification_artifacts;

pub(crate) const ID_PREFIX: &str = "implementation-";
const MAX_INSTRUCTIONS: usize = 16_384;

pub(crate) struct ImplementationRequest {
    pub request_id: String,
    pub project: String,
    pub issue_id: Option<String>,
    pub follow_up_task_id: Option<String>,
    pub outcome: String,
    pub constraints: Vec<String>,
    pub criteria: Vec<String>,
    pub input_artifacts: InputArtifacts,
    pub skills: ProjectSkills,
    pub sandbox: ProjectSandbox,
}

fn local_identifier(text: &str, limit: usize) -> bool {
    !text.is_empty()
        && text.len() <= limit
        && text
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
}

fn terminal(state: &str) -> bool {
    matches!(state, "succeeded" | "failed" | "cancelled")
}

fn state_for(phase: &str) -> Option<&'static str> {
    match phase {
        "queued" => Some("queued"),
        "delegated" | "reviewed" => Some("running"),
        "waiting" => Some("waiting"),
        "completed" => Some("succeeded"),
        "failed" | "error" => Some("failed"),
        "cancelled" => Some("cancelled"),
        _ => None,
    }
}

fn budget_hold(value: &Value) -> Result<(&str, i64), ApiError> {
    let id = value["id"].as_str().filter(|id| {
        id.len() == 32
            && id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    });
    let amount = value["requiredNanoUsd"].as_str().and_then(|value| {
        let amount: i64 = value.parse().ok()?;
        (amount >= 0 && amount.to_string() == value).then_some(amount)
    });
    match (id, amount, value.as_object()) {
        (Some(id), Some(amount), Some(fields)) if fields.len() == 2 => Ok((id, amount)),
        _ => Err(ApiError::Invalid("invalid implementation budget hold")),
    }
}

async fn available_budget(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
) -> Result<Option<i64>, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT CASE WHEN budget_nano_usd IS NOT NULL THEN
            GREATEST(-1, budget_nano_usd - COALESCE((
                SELECT SUM(COALESCE(cost_nano_usd,reserved_nano_usd))
                FROM pika_model_requests WHERE project = $1
            ), 0))::bigint END
         FROM pika_projects WHERE id = $1",
    )
    .bind(project)
    .fetch_one(&mut **tx)
    .await?)
}

fn validate_instructions(
    outcome: &str,
    constraints: &[String],
    criteria: &[String],
) -> Result<(), ApiError> {
    if outcome.trim().is_empty()
        || constraints
            .iter()
            .chain(criteria)
            .any(|entry| entry.trim().is_empty())
    {
        return Err(ApiError::Invalid("task instructions must be nonempty"));
    }
    if outcome.len()
        + constraints
            .iter()
            .chain(criteria)
            .map(String::len)
            .sum::<usize>()
        > MAX_INSTRUCTIONS
    {
        return Err(ApiError::Invalid(
            "task instructions must fit within 16 KiB",
        ));
    }
    Ok(())
}

pub(crate) async fn exists<Q>(central: &Central<Q>, id: &str) -> Result<bool, ApiError> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pika_implementation_tasks WHERE id = $1)")
            .bind(id)
            .fetch_one(central.reviews.pool())
            .await?,
    )
}

pub(crate) async fn submit<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    request: ImplementationRequest,
) -> Reply {
    let access = central.workspace_access(headers)?;
    let pool = central.reviews.pool();
    let mut tx = pool.begin().await?;
    let upstream = TraceParent::from_headers(headers);
    let (id, status) =
        submit_in(central, access, request, upstream.as_ref(), None, &mut tx).await?;
    tx.commit().await?;
    reply(status, load(pool, access, &id).await?)
}

struct GroupMembership<'a> {
    id: &'a str,
    position: i32,
    trace_id: &'a str,
}

fn limited_text(value: &str, maximum: usize) -> String {
    let value = value.trim();
    value[..value.floor_char_boundary(maximum)].to_owned()
}

async fn follow_up_context(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
    issue: Option<&str>,
    task: &str,
) -> Result<ImplementationFollowUp, ApiError> {
    let issue = issue.ok_or(ApiError::Invalid("a follow-up requires an issue"))?;
    let (outcome, state, commit): (String, String, Option<String>) = sqlx::query_as(
        "SELECT request->>'outcome', state, observation->>'commitSha'
         FROM pika_implementation_tasks WHERE id=$1 AND project=$2 AND issue_id=$3",
    )
    .bind(task)
    .bind(project)
    .bind(issue)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(ApiError::NotFound)?;
    let state = match state.as_str() {
        "succeeded" => FinalState::Succeeded,
        "failed" => FinalState::Failed,
        "cancelled" => FinalState::Cancelled,
        _ => {
            return Err(ApiError::Invalid(
                "the previous implementation must be finished",
            ));
        }
    };
    let mut clarifications = sqlx::query_as::<_, (String, String)>(
        "SELECT q.question, a.answer FROM pika_implementation_task_questions q
         JOIN pika_implementation_task_answers a USING (task_id, question_id)
         WHERE q.task_id=$1 ORDER BY q.position DESC LIMIT $2",
    )
    .bind(task)
    .bind(MAX_ANSWERS as i64)
    .fetch_all(&mut **tx)
    .await?;
    clarifications.reverse();
    let context = ImplementationFollowUp {
        task_id: task.to_owned(),
        state,
        outcome: limited_text(&outcome, MAX_OUTCOME_BYTES),
        commit_sha: commit.filter(|value| valid_commit(value)),
        clarifications: clarifications
            .into_iter()
            .map(|(question, answer)| Clarification {
                question: limited_text(&question, MAX_ANSWER_BYTES),
                answer: limited_text(&answer, MAX_ANSWER_BYTES),
            })
            .collect(),
    };
    if !context.valid() {
        return Err(ApiError::Storage);
    }
    Ok(context)
}

async fn submit_in<Q>(
    central: &Central<Q>,
    access: WorkspaceAccess,
    request: ImplementationRequest,
    upstream: Option<&TraceParent>,
    group: Option<GroupMembership<'_>>,
    tx: &mut Transaction<'_, Postgres>,
) -> Result<(String, StatusCode), ApiError> {
    if !local_identifier(&request.request_id, 64) {
        return Err(ApiError::Invalid("invalid project or request identifier"));
    }
    check_identifier(&request.project)?;
    if let Some(issue) = &request.issue_id {
        check_identifier(issue)?;
    } else if access == WorkspaceAccess::Operator {
        return Err(ApiError::Invalid(
            "an implementation request requires an issue",
        ));
    }
    validate_instructions(&request.outcome, &request.constraints, &request.criteria)?;
    let id = format!("{ID_PREFIX}{}", request.request_id);
    let mut document = json!({"requestId":request.request_id,"project":request.project,"issueId":request.issue_id,
        "outcome":request.outcome,"constraints":request.constraints,"criteria":request.criteria});
    if let Some(task) = &request.follow_up_task_id {
        check_identifier(task)?;
        document["followUpTaskId"] = json!(task);
    }
    if !request.input_artifacts.is_empty() {
        document["inputArtifacts"] = json!(request.input_artifacts.manifest());
    }
    if !request.skills.is_empty() {
        document["skills"] = json!(request.skills);
    }
    if !request.sandbox.is_empty() {
        document["sandbox"] = json!(request.sandbox);
    }
    lock_request_id(tx, &id).await?;
    if let Some((DbJson(saved), saved_group, was_retry)) =
        sqlx::query_as::<_, (DbJson<Value>, Option<String>, bool)>(
            "SELECT request, group_id, retry_of_task_id IS NOT NULL FROM pika_implementation_tasks WHERE id = $1",
        )
        .bind(&id)
        .fetch_optional(&mut **tx)
        .await?
    {
        if was_retry || saved != document || saved_group.as_deref() != group.as_ref().map(|group| group.id) {
            return Err(ApiError::Conflict);
        }
        return Ok((id, StatusCode::OK));
    }
    require_available_request_id(tx, &id).await?;
    if !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM pika_projects WHERE id = $1)")
        .bind(&request.project)
        .fetch_one(&mut **tx)
        .await?
    {
        return Err(ApiError::NotFound);
    }
    let issue = if let Some(issue) = &request.issue_id {
        let (DbJson(requirements), is_duplicate) = sqlx::query_as::<_, (DbJson<Value>, bool)>(
            "SELECT jsonb_build_object('title',title,'description',description,'criteria',criteria,'version',version),
                    duplicate_of_issue_id IS NOT NULL
             FROM pika_issues WHERE project_id = $1 AND id = $2 FOR SHARE")
            .bind(&request.project).bind(issue).fetch_optional(&mut **tx).await?.ok_or(ApiError::NotFound)?;
        crate::workspace::ensure_issue_accepts_new_work(is_duplicate)?;
        Some(requirements)
    } else {
        None
    };
    let executor_id = central
        .implementation_executors
        .id(&mut **tx, &request.project)
        .await?
        .ok_or(ApiError::ImplementationExecutorUnavailable)?;
    let mut constraints = request.constraints;
    let mut criteria = request.criteria;
    if let Some(issue) = &issue {
        if let Some(description) = issue["description"].as_str().filter(|description| {
            !description.trim().is_empty() && description.trim() != request.outcome.trim()
        }) {
            constraints.push(description.to_owned());
        }
        if let Some(saved) = issue["criteria"]
            .as_str()
            .filter(|criteria| !criteria.trim().is_empty())
        {
            criteria.push(saved.to_owned());
        }
    }
    validate_instructions(&request.outcome, &constraints, &criteria)?;
    let (local_key, trace_seed): (String, String) = sqlx::query_as(
        "SELECT 'central-' || replace(gen_random_uuid()::text, '-', ''),
                replace(gen_random_uuid()::text, '-', '')",
    )
    .fetch_one(&mut **tx)
    .await?;
    let trace_id = upstream
        .map(|context| context.trace.as_str())
        .or_else(|| group.as_ref().map(|group| group.trace_id))
        .unwrap_or(&trace_seed);
    let mut local = json!({"requestId":local_key,"project":request.project,"outcome":request.outcome,"constraints":constraints,"criteria":criteria});
    if let Some(task) = &request.follow_up_task_id {
        local["followUp"] = json!(
            follow_up_context(tx, &request.project, request.issue_id.as_deref(), task).await?
        );
    }
    if !request.input_artifacts.is_empty() {
        local["inputArtifacts"] = json!(request.input_artifacts);
    }
    for field in ["skills", "sandbox"] {
        if let Some(value) = document.get(field) {
            local[field] = value.clone();
        }
    }
    sqlx::query("INSERT INTO pika_implementation_tasks(id,project,issue_id,executor_id,request,local_request,issue_requirements,trace_id,upstream_traceparent,group_id,group_position,follow_up_task_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)")
        .bind(&id).bind(&request.project).bind(&request.issue_id).bind(executor_id).bind(DbJson(document)).bind(DbJson(local))
        .bind(issue.map(DbJson)).bind(trace_id).bind(upstream.map(TraceParent::header))
        .bind(group.as_ref().map(|group| group.id)).bind(group.as_ref().map(|group| group.position))
        .bind(&request.follow_up_task_id)
        .execute(&mut **tx).await?;
    append_event(tx, &id, json!({"phase":"queued","state":"queued"})).await?;
    Ok((id, StatusCode::ACCEPTED))
}

async fn lock_request_id(tx: &mut Transaction<'_, Postgres>, id: &str) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 317))")
        .bind(id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn require_available_request_id(
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
) -> Result<(), ApiError> {
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM pika_review_workflows WHERE id=$1)
             OR EXISTS(SELECT 1 FROM pika_implementation_retry_requests WHERE requested_task_id=$1)",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await?
    {
        return Err(ApiError::Conflict);
    }
    Ok(())
}

fn reply(status: StatusCode, document: Value) -> Reply {
    Ok((status, Json(document)).into_response())
}

async fn load(pool: &PgPool, access: WorkspaceAccess, id: &str) -> Result<Value, ApiError> {
    Ok(sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT observation || jsonb_build_object('id',id,'project',project,'issueId',issue_id,'kind','implementation',
         'outcome',request->'outcome','prompt',request->'outcome','taskRequest',request,'inputArtifacts',request->'inputArtifacts','state',state,'phase',phase,'traceId',trace_id,
         'executionInstructions',jsonb_build_object('constraints',COALESCE(local_request->'constraints','[]'::jsonb),
         'criteria',COALESCE(local_request->'criteria','[]'::jsonb)),
         'issueRequirements',issue_requirements,'cancelRequested',cancel_requested,'followUp',local_request->'followUp',
         'canRetry',pika_implementation_can_retry(pika_implementation_tasks) AND NOT EXISTS (
             SELECT 1 FROM pika_issues issue WHERE issue.project_id=pika_implementation_tasks.project
               AND issue.id=pika_implementation_tasks.issue_id AND issue.duplicate_of_issue_id IS NOT NULL
         ) AND NOT EXISTS (
             SELECT 1 FROM pika_implementation_tasks rerun
             WHERE rerun.retry_root_task_id=COALESCE(pika_implementation_tasks.retry_root_task_id,pika_implementation_tasks.id)
               AND rerun.project=pika_implementation_tasks.project AND rerun.issue_id=pika_implementation_tasks.issue_id
               AND pika_implementation_may_have_applied(rerun)
         ),'retryOfTaskId',retry_of_task_id,
         'dispatched',dispatched,
         'answerPending',COALESCE(action->>'kind'='answer',false),
         'createdAtMs',(extract(epoch FROM created_at)*1000)::bigint)
         || CASE WHEN state='queued' AND NOT dispatched AND NOT cancel_requested THEN
           CASE WHEN pika_implementation_has_pending_prerequisites(group_id,project)
               THEN jsonb_build_object('queueBlock',jsonb_build_object('reason','prerequisites'))
             ELSE COALESCE((SELECT jsonb_build_object('queueBlock',jsonb_build_object(
                   'reason','executor_upgrade','features',ARRAY(
                     SELECT field FROM unnest(binding.unsupported_task_fields) AS field
                     WHERE pika_implementation_tasks.local_request ? field
                   )))
                 FROM pika_implementation_executor_bindings binding
                 WHERE (binding.project,binding.executor_id)=(pika_implementation_tasks.project,pika_implementation_tasks.executor_id)
                   AND binding.last_poll_at > clock_timestamp()-interval '120 seconds'
                   AND pika_implementation_tasks.local_request ?| binding.unsupported_task_fields), '{}'::jsonb)
           END ELSE '{}'::jsonb END
         || jsonb_build_object('activeSessions',CASE WHEN state='running' THEN COALESCE((
          SELECT jsonb_agg(active.attempt ORDER BY active.cursor DESC)
          FROM (
            SELECT event->'attempt' AS attempt,cursor FROM pika_implementation_task_events started
            WHERE task_id=$1 AND event->>'kind'='implementation_attempt'
              AND event->'attempt'->>'state'='running'
              AND NOT EXISTS (
                SELECT 1 FROM pika_implementation_task_events later
                WHERE later.task_id=started.task_id AND later.event->>'kind'='implementation_attempt'
                  AND later.event->'attempt'->>'sessionId'=started.event->'attempt'->>'sessionId'
                  AND later.cursor>started.cursor
              )
            ORDER BY cursor DESC LIMIT 64
          ) active
         ),'[]'::jsonb) ELSE '[]'::jsonb END)
         || COALESCE((SELECT jsonb_build_object('groupId',id)
         FROM pika_implementation_task_group_details WHERE id=pika_implementation_tasks.group_id AND (NOT $2 OR operator_visible)), '{}'::jsonb)
         || COALESCE((SELECT jsonb_build_object('remoteReview',jsonb_build_object('id', review.id, 'phase', review.phase))
         FROM pika_implementation_remote_reviews link JOIN pika_review_workflows review ON review.id=link.review_id
         WHERE link.task_id=pika_implementation_tasks.id),'{}'::jsonb)
         || jsonb_build_object('followUps',COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id',child.id,'outcome',child.request->>'outcome','state',child.state)
             ORDER BY child.created_at DESC, child.id DESC)
          FROM (SELECT id,request,state,created_at FROM pika_implementation_tasks
                WHERE follow_up_task_id=$1 AND project=pika_implementation_tasks.project
                  AND issue_id=pika_implementation_tasks.issue_id
                ORDER BY created_at DESC,id DESC LIMIT 12) child
         ),'[]'::jsonb))
         || jsonb_build_object('retries',COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id',child.id,'outcome',child.request->>'outcome','state',child.state)
             ORDER BY child.created_at DESC, child.id DESC)
          FROM (SELECT rerun.id,rerun.request,rerun.state,rerun.created_at
                FROM pika_implementation_tasks rerun JOIN (
                    SELECT id FROM pika_implementation_tasks WHERE retry_root_task_id=$1
                    UNION SELECT id FROM pika_implementation_tasks WHERE retry_of_task_id=$1
                    UNION SELECT retry_task_id FROM pika_implementation_retry_requests WHERE source_task_id=$1
                ) lineage USING (id)
                WHERE rerun.project=pika_implementation_tasks.project
                  AND rerun.issue_id=pika_implementation_tasks.issue_id
                ORDER BY rerun.created_at DESC,rerun.id DESC LIMIT 12) child
         ),'[]'::jsonb))
         || jsonb_build_object('clarifications', (
          SELECT COALESCE(jsonb_agg(jsonb_build_object('id',question_id,'question',question,
          'reason',reason,'answer',answer) ORDER BY position NULLS FIRST, old_cursor, question_id), '[]'::jsonb)
         FROM (SELECT q.question_id,q.question,q.reason,a.answer,q.position,NULL::bigint AS old_cursor
               FROM pika_implementation_task_questions q
               LEFT JOIN pika_implementation_task_answers a USING (task_id,question_id) WHERE q.task_id=$1
               UNION ALL
               SELECT a.question_id,NULL,NULL,a.answer,NULL,
                 (SELECT min(cursor) FROM pika_implementation_task_events e WHERE e.task_id=a.task_id
                   AND e.event->>'kind'='answer_accepted' AND e.event->>'questionId'=a.question_id)
               FROM pika_implementation_task_answers a WHERE a.task_id=$1 AND NOT EXISTS
                 (SELECT 1 FROM pika_implementation_task_questions q
                  WHERE q.task_id=a.task_id AND q.question_id=a.question_id)) history))
         FROM pika_implementation_tasks WHERE id=$1 AND (NOT $2 OR issue_id IS NOT NULL)")
        .bind(id).bind(access == WorkspaceAccess::Operator).fetch_optional(pool).await?.ok_or(ApiError::NotFound)?.0)
}

pub(crate) async fn detail<Q: Queue>(central: &Central<Q>, headers: &HeaderMap, id: &str) -> Reply {
    let access = central.workspace_access(headers)?;
    let mut task = load(central.reviews.pool(), access, id).await?;
    if task["state"] == "queued"
        && task["dispatched"] == false
        && task["cancelRequested"] == false
        && task.get("queueBlock").is_none()
    {
        let project = task["project"].as_str().ok_or(ApiError::Storage)?;
        let reason = if central
            .implementation_executors
            .model_check_blocks_task(central.reviews.pool(), project, id)
            .await?
        {
            Some("executor_model_check_failed")
        } else {
            let slots = central.live_execution_slots().await?;
            if slots.shared_remaining == 0 {
                Some("shared_capacity")
            } else if slots.implementation_remaining == 0 {
                Some("implementation_capacity")
            } else {
                None
            }
        };
        if let Some(reason) = reason {
            task["queueBlock"] = json!({"reason":reason});
        }
    }
    reply(StatusCode::OK, task)
}

pub(super) async fn input_artifact<Q>(
    State(central): State<Central<Q>>,
    Path((project, issue, id, name)): Path<(String, String, String, String)>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    for identifier in [&project, &issue, &id] {
        check_identifier(identifier)?;
    }
    let (DbJson(inputs), sha256, bytes) = sqlx::query_as::<_, (DbJson<InputArtifacts>, String, i64)>(
        "SELECT COALESCE(local_request->'inputArtifacts','[]'::jsonb),
                manifest->>'sha256', (manifest->>'bytes')::bigint
         FROM pika_implementation_tasks
         CROSS JOIN LATERAL jsonb_array_elements(COALESCE(request->'inputArtifacts','[]'::jsonb)) AS manifest
         WHERE id=$1 AND project=$2 AND issue_id=$3 AND manifest->>'name'=$4",
    )
    .bind(id)
    .bind(project)
    .bind(issue)
    .bind(&name)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    let bytes = usize::try_from(bytes).map_err(|_| ApiError::Storage)?;
    let content = inputs.content(&name, &sha256, bytes).ok_or(ApiError::Storage)?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        [(header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\""))],
        content.to_owned(),
    )
        .into_response())
}

async fn append_event(
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    event: Value,
) -> Result<(), ApiError> {
    sqlx::query(
        "SELECT group_row.id FROM pika_implementation_task_groups group_row
        JOIN pika_implementation_tasks task ON task.group_id=group_row.id
        WHERE task.id=$1 FOR NO KEY UPDATE OF group_row",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    sqlx::query("INSERT INTO pika_implementation_task_events(task_id,event) VALUES($1,$2)")
        .bind(id)
        .bind(DbJson(event))
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(crate) async fn events<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    id: &str,
    after: i64,
    progress_only: bool,
) -> Reply {
    let access = central.workspace_access(headers)?;
    if after < 0 {
        return Err(ApiError::Invalid("expected a non-negative event cursor"));
    }
    let DbJson(result) = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_build_object('phase',phase,'state',state,'events',COALESCE((
         SELECT jsonb_agg(event || jsonb_build_object('cursor',cursor,'createdAtMs',(extract(epoch FROM created_at)*1000)::bigint) ORDER BY cursor)
         FROM (SELECT event,cursor,created_at FROM pika_implementation_task_events
               WHERE task_id=$1 AND cursor>$2 AND (NOT $4 OR event->>'kind' IS DISTINCT FROM 'implementation_tool')
               ORDER BY cursor LIMIT 100) e
         ),'[]'::jsonb)) FROM pika_implementation_tasks WHERE id=$1 AND (NOT $3 OR issue_id IS NOT NULL)")
        .bind(id).bind(after).bind(access == WorkspaceAccess::Operator).bind(progress_only)
        .fetch_optional(central.reviews.pool()).await?.ok_or(ApiError::NotFound)?;
    reply(StatusCode::OK, result)
}

#[derive(Deserialize)]
pub(crate) struct SessionQuery {
    tool_after: Option<i64>,
}

pub(crate) async fn session<Q>(
    State(central): State<Central<Q>>,
    Path((task, session)): Path<(String, String)>,
    Query(query): Query<SessionQuery>,
    headers: HeaderMap,
) -> Reply {
    let access = central.workspace_access(&headers)?;
    check_identifier(&task)?;
    if !local_identifier(&session, 160) {
        return Err(ApiError::Invalid("invalid execution session ID"));
    }
    if query.tool_after.is_some_and(|cursor| cursor < 0) {
        return Err(ApiError::Invalid("expected a non-negative tool cursor"));
    }
    let DbJson(result) = sqlx::query_scalar::<_, DbJson<Value>>(
        "WITH journal AS MATERIALIZED (
            SELECT cursor,event->'tool' AS tool FROM pika_implementation_task_events
            WHERE task_id=$1 AND event->>'kind'='implementation_tool' AND event->>'sessionId'=$2
              AND cursor>$4::bigint
            ORDER BY cursor LIMIT 101
         )
         SELECT jsonb_build_object('project',project,'issueId',issue_id,'attempt',(
            SELECT (event->'attempt') || COALESCE((
                SELECT jsonb_build_object('toolSpans',jsonb_agg(tool ORDER BY cursor))
                FROM (
                    SELECT event->'tool' AS tool,cursor FROM pika_implementation_task_events
                    WHERE task_id=$1 AND event->>'kind'='implementation_tool' AND event->>'sessionId'=$2
                    ORDER BY cursor LIMIT 16
                ) tool_events
                HAVING count(*)>0
            ),'{}'::jsonb)
            FROM pika_implementation_task_events
            WHERE task_id=$1 AND event->>'kind'='implementation_attempt'
              AND event->'attempt'->>'sessionId'=$2
            ORDER BY cursor DESC LIMIT 1
         )) || CASE WHEN $4::bigint IS NOT NULL THEN jsonb_build_object(
            'toolEvents',COALESCE((
                SELECT jsonb_agg(tool || jsonb_build_object('cursor',cursor) ORDER BY cursor)
                FROM (SELECT cursor,tool FROM journal ORDER BY cursor LIMIT 100) page
            ),'[]'::jsonb),
            'nextToolCursor',CASE WHEN (SELECT count(*) FROM journal)>100 THEN (
                SELECT cursor FROM journal ORDER BY cursor LIMIT 1 OFFSET 99
            ) END
         ) ELSE '{}'::jsonb END
         FROM pika_implementation_tasks WHERE id=$1 AND (NOT $3 OR issue_id IS NOT NULL)",
    )
    .bind(task)
    .bind(session)
    .bind(access == WorkspaceAccess::Operator)
    .bind(query.tool_after)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(result)).into_response())
}

async fn lock_task(
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    restricted: bool,
) -> Result<Value, ApiError> {
    Ok(sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_build_object('project',project,'executorId',executor_id,'state',state,'phase',phase,'action',action,
         'cancelRequested',cancel_requested,'dispatched',dispatched,'executionSlot',execution_slot,'after',local_cursor,'observation',observation,
         'traceId',trace_id,'localRequestId',local_request->>'requestId','issueId',issue_id,
         'instructions',jsonb_build_object('outcome',local_request->'outcome','constraints',local_request->'constraints','criteria',local_request->'criteria'),
         'upstreamTraceparent',upstream_traceparent)
         FROM pika_implementation_tasks WHERE id=$1 AND (NOT $2 OR issue_id IS NOT NULL) FOR UPDATE")
        .bind(id).bind(restricted).fetch_optional(&mut **tx).await?.ok_or(ApiError::NotFound)?.0)
}

async fn authorize_executor_headers<'a, Q>(
    central: &Central<Q>,
    project: &str,
    headers: &'a HeaderMap,
) -> Result<&'a str, ApiError> {
    let value = |key: &str| {
        headers
            .get(key)
            .and_then(|header| header.to_str().ok())
            .ok_or(ApiError::Unauthorized)
    };
    let executor = value("x-pika-executor-id")?;
    let instance = value("x-pika-project-instance")?;
    authenticate_executor(central, project, executor, instance, headers, false).await?;
    Ok(executor)
}

async fn lock_executor_task(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
    id: &str,
    executor: &str,
) -> Result<Value, ApiError> {
    let task = lock_task(tx, id, false).await?;
    if task["project"] != project || task["executorId"] != executor || task["dispatched"] != true {
        return Err(ApiError::NotFound);
    }
    Ok(task)
}

async fn next_action_id(tx: &mut Transaction<'_, Postgres>) -> Result<String, ApiError> {
    Ok(sqlx::query_scalar("SELECT gen_random_uuid()::text")
        .fetch_one(&mut **tx)
        .await?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Answer {
    question_id: String,
    answer: String,
}

pub(crate) async fn answer<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    id: &str,
    body: Value,
) -> Reply {
    let access = central.workspace_access(headers)?;
    let input: Answer =
        serde_json::from_value(body).map_err(|_| ApiError::Invalid("expected a task answer"))?;
    if !local_identifier(&input.question_id, 100)
        || input.answer.trim().is_empty()
        || input.answer.len() > 4096
    {
        return Err(ApiError::Invalid(
            "expected question ID and answer up to 4 KiB",
        ));
    }
    let pool = central.reviews.pool();
    let mut tx = pool.begin().await?;
    let task = lock_task(&mut tx, id, access == WorkspaceAccess::Operator).await?;
    let previous = sqlx::query_scalar::<_, String>(
        "SELECT answer FROM pika_implementation_task_answers WHERE task_id=$1 AND question_id=$2",
    )
    .bind(id)
    .bind(&input.question_id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(previous) = previous {
        if previous != input.answer {
            return Err(ApiError::Conflict);
        }
    } else {
        if task["state"] != "waiting"
            || task["cancelRequested"] == true
            || !task["action"].is_null()
            || task["observation"]["question"]["id"] != input.question_id
        {
            return Err(ApiError::Conflict);
        }
        let action = json!({"id":next_action_id(&mut tx).await?,"kind":"answer","questionId":input.question_id,"answer":input.answer});
        sqlx::query("INSERT INTO pika_implementation_task_answers(task_id,question_id,answer) VALUES($1,$2,$3)")
            .bind(id).bind(&input.question_id).bind(&input.answer).execute(&mut *tx).await?;
        sqlx::query(
            "UPDATE pika_implementation_tasks SET action=$2,last_polled_at=NULL WHERE id=$1",
        )
        .bind(id)
        .bind(DbJson(action))
        .execute(&mut *tx)
        .await?;
        append_event(&mut tx, id, json!({"kind":"answer_accepted","phase":"waiting","state":"waiting","questionId":input.question_id})).await?;
    }
    tx.commit().await?;
    reply(StatusCode::ACCEPTED, load(pool, access, id).await?)
}

pub(crate) async fn cancel<Q>(central: &Central<Q>, headers: &HeaderMap, id: &str) -> Reply {
    let access = central.workspace_access(headers)?;
    let pool = central.reviews.pool();
    let mut tx = pool.begin().await?;
    let task = lock_task(&mut tx, id, access == WorkspaceAccess::Operator).await?;
    let cancelled_now = cancel_in(&mut tx, id, &task).await?;
    tx.commit().await?;
    if cancelled_now {
        trace::export(central, id);
    }
    reply(StatusCode::ACCEPTED, load(pool, access, id).await?)
}

fn cancellable(task: &Value) -> bool {
    task["phase"] != "reviewed" && !task["state"].as_str().is_some_and(terminal)
}

async fn cancel_in(
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    task: &Value,
) -> Result<bool, ApiError> {
    if task["cancelRequested"] != true {
        if !cancellable(task) {
            return Err(ApiError::Conflict);
        }
        if task["dispatched"] == true {
            let action = json!({"id":next_action_id(tx).await?,"kind":"cancel"});
            sqlx::query("UPDATE pika_implementation_tasks SET cancel_requested=true,action=$2,last_polled_at=NULL WHERE id=$1")
                .bind(id).bind(DbJson(action)).execute(&mut **tx).await?;
            append_event(tx, id, json!({"kind":"cancellation_requested","phase":task["phase"],"state":task["state"]})).await?;
            remote_reviews::cancel_in(tx, id).await?;
        } else {
            sqlx::query("UPDATE pika_implementation_tasks SET cancel_requested=true,phase='cancelled',state='cancelled' WHERE id=$1")
                .bind(id).execute(&mut **tx).await?;
            append_event(tx, id, json!({"phase":"cancelled","state":"cancelled"})).await?;
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn executor_routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route("/v1/project-executor/{project}/poll", post(poll::<Q>))
        .route(
            "/v1/project-executor/{project}/{id}/sync",
            post(sync::<Q>).layer(DefaultBodyLimit::max(6 * 1024 * 1024)),
        )
        .route(
            "/v1/project-executor/{project}/{id}/remote-review",
            axum::routing::get(remote_reviews::status::<Q>)
                .put(remote_reviews::submit::<Q>)
                .layer(DefaultBodyLimit::max(
                    crate::review_snapshots::MAX_SNAPSHOT_BYTES,
                )),
        )
        .route(
            "/v1/project-executor/{project}/{id}/verification-artifacts/{sha256}",
            put(verification_artifacts::upload::<Q>)
                .layer(DefaultBodyLimit::max(verification_artifacts::MAX_BYTES)),
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Poll {
    executor_id: String,
    local_instance: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PollCapabilities {
    #[serde(default)]
    project_task_skills: bool,
    #[serde(default)]
    project_task_sandbox: bool,
    #[serde(default)]
    project_task_follow_up: bool,
}

impl PollCapabilities {
    fn unsupported_fields(&self) -> Vec<&'static str> {
        [
            ("skills", self.project_task_skills),
            ("sandbox", self.project_task_sandbox),
            ("followUp", self.project_task_follow_up),
        ]
        .into_iter()
        .filter_map(|(field, supported)| (!supported).then_some(field))
        .collect()
    }
}

pub(super) async fn authenticate_executor<Q>(
    central: &Central<Q>,
    project: &str,
    executor: &str,
    instance: &str,
    headers: &HeaderMap,
    create: bool,
) -> Result<executors::ExecutorAuthentication, ApiError> {
    let mut tx = central.reviews.pool().begin().await?;
    let authentication = central
        .implementation_executors
        .authorize(&mut *tx, project, executor, headers)
        .await?;
    bind_instance(&mut tx, project, executor, instance, create).await?;
    tx.commit().await?;
    Ok(authentication)
}

async fn bind_instance(
    db: &mut PgConnection,
    project: &str,
    executor: &str,
    instance: &str,
    create: bool,
) -> Result<(), ApiError> {
    if instance.len() != 32
        || !instance
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(ApiError::Invalid("invalid local executor instance ID"));
    }
    if create {
        sqlx::query(
            "INSERT INTO pika_implementation_executor_bindings(project,executor_id,instance_id)
             SELECT id,$2,$3 FROM pika_projects WHERE id=$1 ON CONFLICT DO NOTHING",
        )
        .bind(project)
        .bind(executor)
        .bind(instance)
        .execute(&mut *db)
        .await?;
    }
    let bound = sqlx::query_scalar::<_, String>("SELECT instance_id FROM pika_implementation_executor_bindings WHERE project=$1 AND executor_id=$2")
        .bind(project).bind(executor).fetch_optional(db).await?.ok_or(ApiError::NotFound)?;
    if bound != instance {
        return Err(ApiError::Conflict);
    }
    Ok(())
}

enum ExecutorReservation {
    Existing,
    Unweighted,
    Weighted(ExecutionResources),
}

impl ExecutorReservation {
    async fn admission<Q>(
        central: &Central<Q>,
        tx: &mut Transaction<'_, Postgres>,
        project: &str,
        executor: &str,
        available: Option<ExecutionResources>,
    ) -> Result<Option<Self>, ApiError> {
        let Some(policy) = &central.execution_resource_policy else {
            return Ok(Some(Self::Unweighted));
        };
        let Some(available) = available else {
            return Ok(None);
        };
        let active: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pika_implementation_tasks
             WHERE project=$1 AND executor_id=$2 AND execution_slot)",
        )
        .bind(project)
        .bind(executor)
        .fetch_one(&mut **tx)
        .await?;
        if active {
            return Ok(Some(Self::Existing));
        }
        Ok(policy
            .executor(project, executor)
            .filter(|cost| fits(*cost, available))
            .map(Self::Weighted))
    }

    async fn reserve(
        self,
        tx: &mut Transaction<'_, Postgres>,
        project: &str,
        executor: &str,
    ) -> Result<(), ApiError> {
        match self {
            Self::Existing => {}
            Self::Unweighted => {
                sqlx::query(
                    "DELETE FROM pika_implementation_executor_resources reservation
                     WHERE project=$1 AND executor_id=$2 AND NOT EXISTS (
                         SELECT 1 FROM pika_implementation_tasks
                         WHERE project=reservation.project AND executor_id=reservation.executor_id
                           AND execution_slot
                     )",
                )
                .bind(project)
                .bind(executor)
                .execute(&mut **tx)
                .await?;
            }
            Self::Weighted(cost) => {
                sqlx::query(
                    "INSERT INTO pika_implementation_executor_resources
                     (project,executor_id,cpu_percent,memory_bytes,max_processes)
                     VALUES($1,$2,$3,$4,$5)
                     ON CONFLICT (project,executor_id) DO UPDATE SET
                     cpu_percent=EXCLUDED.cpu_percent,memory_bytes=EXCLUDED.memory_bytes,
                     max_processes=EXCLUDED.max_processes",
                )
                .bind(project)
                .bind(executor)
                .bind(cost.cpu_percent)
                .bind(cost.memory_bytes)
                .bind(cost.max_processes)
                .execute(&mut **tx)
                .await?;
            }
        }
        Ok(())
    }
}

async fn poll<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    Query(capabilities): Query<PollCapabilities>,
    headers: HeaderMap,
    Json(input): Json<Poll>,
) -> Reply {
    let unsupported_fields = capabilities.unsupported_fields();
    let authentication = authenticate_executor(
        &central,
        &project,
        &input.executor_id,
        &input.local_instance,
        &headers,
        true,
    )
    .await?;
    let (mut tx, slots, resources_remaining) =
        central.execution_admission().await?;
    authentication
        .lock_poll_grant(&mut tx, &project, &input.executor_id)
        .await?;
    let model_check_failed: bool = sqlx::query_scalar(
        "SELECT pika_executor_model_check_blocks_dispatch($1,$2,$3)",
    )
        .bind(&project)
        .bind(&input.executor_id)
        .bind(authentication.credential_digest().as_slice())
        .fetch_one(&mut *tx)
        .await?;
    let mut remaining = if model_check_failed {
        0
    } else {
        slots.implementation_remaining.min(slots.shared_remaining)
    };
    let mut reservation = if remaining > 0 {
        ExecutorReservation::admission(
            &central,
            &mut tx,
            &project,
            &input.executor_id,
            resources_remaining,
        )
        .await?
    } else {
        None
    };
    if reservation.is_none() {
        remaining = 0;
    }
    let candidates = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_strip_nulls(jsonb_build_object('id',task.id,'localRequest',local_request,
            'after',local_cursor,'action',action,'traceId',trace_id,'upstream',task.upstream_traceparent,'resumeToken',resume_token,
            'budgetHold',CASE WHEN task.state='waiting' AND NOT cancel_requested THEN task.observation->'budgetHold' END,
            'hasSlot',execution_slot,
            'needsSlot',NOT execution_slot AND NOT cancel_requested
                AND (NOT dispatched OR action->>'kind' IS NOT DISTINCT FROM 'answer'
                     OR COALESCE(task.phase='delegated' AND task.state='running' AND review.phase=ANY($4),false)),
            'observeOnlyAllowed',dispatched AND (task.state='waiting' OR review.id IS NOT NULL)))
         FROM pika_implementation_tasks task
         LEFT JOIN pika_implementation_remote_reviews link ON link.task_id=task.id
         LEFT JOIN pika_review_workflows review ON review.id=link.review_id
         WHERE project=$1 AND executor_id=$2 AND task.state IN ('queued','running','waiting')
             AND NOT (local_request ?| $5::text[])
             AND (execution_slot OR (dispatched AND (task.state='waiting' OR review.id IS NOT NULL))
                  OR ($3 AND NOT dispatched
                      AND NOT pika_implementation_has_pending_prerequisites(task.group_id,task.project)))
         ORDER BY (action->>'kind' IS NOT DISTINCT FROM 'cancel') DESC, last_polled_at NULLS FIRST,
                  task.created_at, task.id
         LIMIT 8 FOR UPDATE OF task SKIP LOCKED",
    ).bind(&project).bind(&input.executor_id).bind(remaining > 0)
        .bind(&remote_reviews::TERMINAL_PHASES[..]).bind(&unsupported_fields)
        .fetch_all(&mut *tx).await?;
    let mut tasks = Vec::with_capacity(candidates.len());
    let mut budget = None;
    for DbJson(mut task) in candidates {
        let fields = task.as_object_mut().ok_or(ApiError::Storage)?;
        let mut needs_slot = fields
            .remove("needsSlot")
            .and_then(|value| value.as_bool())
            .ok_or(ApiError::Storage)?;
        let has_slot = fields.remove("hasSlot") == Some(Value::Bool(true));
        let hold = fields.remove("budgetHold");
        let mut resume = None;
        if let Some(hold) = &hold {
            let (hold_id, required) = budget_hold(hold)?;
            if has_slot {
                resume = Some(hold_id);
            } else if remaining > 0 && !fields.contains_key("action") {
                if budget.is_none() {
                    budget = Some(available_budget(&mut tx, &project).await?);
                }
                if budget.flatten().is_none_or(|balance| balance >= required) {
                    needs_slot = true;
                    resume = Some(hold_id);
                    if let Some(Some(balance)) = &mut budget {
                        *balance -= required;
                    }
                }
            }
        }
        let observe_only_allowed = fields
            .remove("observeOnlyAllowed")
            .and_then(|value| value.as_bool())
            .ok_or(ApiError::Storage)?;
        let acquire = needs_slot && remaining > 0;
        if needs_slot && !acquire {
            if !observe_only_allowed {
                continue;
            }
            fields.remove("action");
        }
        if let Some(hold_id) = resume.filter(|_| has_slot || acquire) {
            fields.insert("resumeBudget".into(), json!(hold_id));
        }
        let id = task["id"].as_str().ok_or(ApiError::Storage)?;
        if acquire && let Some(reservation) = reservation.take() {
            reservation
                .reserve(&mut tx, &project, &input.executor_id)
                .await?;
        }
        sqlx::query("UPDATE pika_implementation_tasks SET dispatched=true,execution_slot=execution_slot OR $2,last_polled_at=clock_timestamp() WHERE id=$1")
            .bind(id).bind(acquire).execute(&mut *tx).await?;
        remaining -= i64::from(acquire);
        trace::attach_assignment(&mut task)?;
        tasks.push(task);
    }
    sqlx::query(
        "UPDATE pika_implementation_executor_bindings SET last_poll_at=clock_timestamp(), unsupported_task_fields=$4
         WHERE project=$1 AND executor_id=$2 AND instance_id=$3
           AND (last_poll_at IS NULL OR last_poll_at < clock_timestamp()-interval '5 seconds'
                OR unsupported_task_fields IS DISTINCT FROM $4)",
    )
    .bind(&project)
    .bind(&input.executor_id)
    .bind(&input.local_instance)
    .bind(unsupported_fields)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    reply(
        StatusCode::OK,
        json!({"tasks":tasks,"verificationArtifacts":true}),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Sync {
    executor_id: String,
    local_instance: String,
    after: i64,
    events: Vec<Value>,
    observation: Value,
    action_id: Option<String>,
    #[serde(default)]
    rejected: bool,
}

fn sanitize(value: &Value, fields: &[&str]) -> Value {
    Value::Object(
        fields
            .iter()
            .filter_map(|key| {
                value
                    .get(*key)
                    .map(|entry| (key.to_string(), entry.clone()))
            })
            .collect(),
    )
}

const CHECK_FIELDS: &[&str] = &[
    "id",
    "status",
    "attempt",
    "startedAtMs",
    "durationMs",
    "revision",
    "resultTree",
    "patchSha256",
];

fn bounded_object(value: &Value, fields: &[&str]) -> Result<Value, ApiError> {
    if !value.is_object() {
        return Err(ApiError::Invalid("invalid executor evidence object"));
    }
    Ok(sanitize(value, fields))
}

async fn record_question(
    tx: &mut Transaction<'_, Postgres>,
    task_id: &str,
    value: &Value,
) -> Result<Value, ApiError> {
    let invalid = ApiError::Invalid("invalid implementation question");
    let id = value["id"]
        .as_str()
        .filter(|id| local_identifier(id, 100))
        .ok_or(invalid)?;
    let text = |field: &str| {
        value[field]
            .as_str()
            .filter(|text| !text.trim().is_empty() && text.len() <= 4096 && !text.contains('\0'))
            .ok_or(ApiError::Invalid("invalid implementation question"))
    };
    let question = text("question")?;
    let reason = text("reason")?;
    sqlx::query(
        "INSERT INTO pika_implementation_task_questions (task_id,question_id,question,reason)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
    )
    .bind(task_id)
    .bind(id)
    .bind(question)
    .bind(reason)
    .execute(&mut **tx)
    .await?;
    let matches = sqlx::query_scalar::<_, bool>(
        "SELECT question=$3 AND reason=$4 FROM pika_implementation_task_questions
        WHERE task_id=$1 AND question_id=$2",
    )
    .bind(task_id)
    .bind(id)
    .bind(question)
    .bind(reason)
    .fetch_one(&mut **tx)
    .await?;
    if !matches {
        return Err(ApiError::Conflict);
    }
    Ok(json!({"id":id,"question":question,"reason":reason}))
}

fn reviewer_assignment_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 40
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn lowercase_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn implementation_review_plan(value: &Value) -> Result<Value, ApiError> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    let invalid = || ApiError::Invalid("invalid implementation review plan");
    let name = value["name"]
        .as_str()
        .filter(|name| reviewer_assignment_id(name))
        .ok_or_else(invalid)?;
    let slots = value["slots"]
        .as_array()
        .filter(|slots| (2..=8).contains(&slots.len()))
        .ok_or_else(invalid)?;
    let concurrency = value["concurrency"]
        .as_u64()
        .filter(|limit| (1..=slots.len() as u64).contains(limit))
        .ok_or_else(invalid)?;
    let mut ids = BTreeSet::new();
    let mut roles = BTreeSet::new();
    let roster = slots
        .iter()
        .map(|slot| {
            let id = slot["id"]
                .as_str()
                .filter(|id| reviewer_assignment_id(id) && ids.insert(*id))
                .ok_or_else(invalid)?;
            let role = slot["role"]
                .as_str()
                .filter(|role| matches!(*role, "correctness" | "tests"))
                .ok_or_else(invalid)?;
            roles.insert(role);
            Ok(json!({"id":id,"role":role}))
        })
        .collect::<Result<Vec<_>, ApiError>>()?;
    if roles.len() != 2 {
        return Err(invalid());
    }
    Ok(json!({"name":name,"concurrency":concurrency,"slots":roster}))
}

fn reviews_match_plan(reviews: &Value, plan: &Value) -> bool {
    let reviews = reviews.as_array().into_iter().flatten();
    if plan.is_null() {
        return reviews
            .into_iter()
            .all(|review| review.get("workflow").is_none());
    }
    let mut remaining = plan["slots"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|slot| Some((slot["id"].as_str()?, &slot["role"])))
        .collect::<BTreeMap<_, _>>();
    let mut sessions = BTreeSet::new();
    reviews.into_iter().all(|review| {
        review["workflow"] == plan["name"]
            && review["slot"]
                .as_str()
                .and_then(|id| remaining.remove(id))
                .is_some_and(|role| *role == review["focus"])
            && review["sessionId"]
                .as_str()
                .is_some_and(|id| sessions.insert(id))
    })
}

fn implementation_reviews(value: &Value, task: &Value) -> Result<Value, ApiError> {
    let rows = value
        .as_array()
        .ok_or(ApiError::Invalid("expected implementation review evidence"))?;
    let request_id = task["localRequestId"].as_str().ok_or(ApiError::Storage)?;
    rows.iter()
        .map(|review| {
            let focus = review["focus"]
                .as_str()
                .filter(|focus| matches!(*focus, "correctness" | "tests"));
            let hash = review["patchSha256"]
                .as_str()
                .is_some_and(|hash| lowercase_hex(hash, 64));
            let Some(focus) = focus.filter(|_| {
                hash && review["approved"].is_boolean()
                    && review["reason"]
                        .as_str()
                        .is_some_and(|reason| reason.len() <= MAX_INSTRUCTIONS)
            }) else {
                return Err(ApiError::Invalid("invalid implementation review evidence"));
            };
            let mut fields = vec!["focus", "approved", "reason", "patchSha256"];
            if review.get("workflow").is_some()
                || review.get("slot").is_some()
                || review.get("sessionId").is_some()
            {
                let prefix = format!("task-{request_id}-{focus}-");
                if !["workflow", "slot"]
                    .iter()
                    .all(|key| review[*key].as_str().is_some_and(reviewer_assignment_id))
                    || !review["sessionId"]
                        .as_str()
                        .and_then(|id| id.strip_prefix(&prefix))
                        .is_some_and(|suffix| lowercase_hex(suffix, 32))
                {
                    return Err(ApiError::Invalid(
                        "invalid implementation review assignment",
                    ));
                }
                fields.extend(["workflow", "slot", "sessionId"]);
            }
            Ok(sanitize(review, &fields))
        })
        .collect::<Result<Vec<_>, _>>()
        .map(Value::Array)
}

fn phase_state(value: &Value) -> Result<(&str, &str), ApiError> {
    let phase = value["phase"]
        .as_str()
        .ok_or(ApiError::Invalid("expected implementation phase"))?;
    let state = state_for(phase).ok_or(ApiError::Invalid("invalid implementation phase"))?;
    if value["state"] != state {
        return Err(ApiError::Invalid(
            "implementation state does not match phase",
        ));
    }
    Ok((phase, state))
}

fn git_oid(value: &Value) -> bool {
    value.as_str().is_some_and(|id| {
        matches!(id.len(), 40 | 64)
            && id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            && id.bytes().any(|byte| byte != b'0')
    })
}

fn reviewer_spans(value: &Value) -> impl Iterator<Item = &Value> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|span| matches!(span["role"].as_str(), Some("correctness" | "tests")))
}

fn replayed_review_observation(incoming: &Value, projected: &Value, previous: &Value) -> bool {
    if remote_reviews::has_local_review_activity(&json!({
        "implementationVerification": incoming["implementationVerification"],
        "commitSha": incoming["commitSha"],
    })) {
        return false;
    }
    let unchanged = |key: &str| {
        projected
            .get(key)
            .is_none_or(|value| *value == previous[key])
    };
    let reviews_unchanged = unchanged("implementationReviews")
        || (previous["implementationReviews"].is_null()
            && projected["implementationReviews"]
                .as_array()
                .is_some_and(Vec::is_empty));
    let spans_unchanged = match projected.get("implementationSpans") {
        Some(spans) => reviewer_spans(spans).eq(reviewer_spans(&previous["implementationSpans"])),
        None => reviewer_spans(&incoming["implementationSpans"])
            .next()
            .is_none(),
    };
    reviews_unchanged
        && spans_unchanged
        && [
            "implementationReviewPlan",
            "revision",
            "resultTree",
            "resultDiff",
            "patchSha256",
        ]
        .into_iter()
        .all(unchanged)
}

async fn sync<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(input): Json<Sync>,
) -> Reply {
    authenticate_executor(
        &central,
        &project,
        &input.executor_id,
        &input.local_instance,
        &headers,
        false,
    )
    .await?;
    if input.after < 0 || input.events.len() > 100 {
        return Err(ApiError::Invalid("invalid executor event page"));
    }
    let (phase, state) = phase_state(&input.observation)?;
    if let Some(hold) = input.observation.get("budgetHold") {
        if state != "waiting" || input.observation.get("question").is_some() {
            return Err(ApiError::Invalid(
                "budget holds require a task waiting for budget",
            ));
        }
        budget_hold(hold)?;
    }
    let mut cursor = input.after;
    let mut last = None;
    let mut page = Vec::new();
    for event in &input.events {
        cursor = event["cursor"]
            .as_i64()
            .filter(|value| *value > cursor)
            .ok_or(ApiError::Invalid("invalid executor event cursor"))?;
        if last.is_some_and(|(_, state)| terminal(state)) {
            return Err(ApiError::Invalid("event follows terminal state"));
        }
        last = Some(phase_state(event)?);
        if let Some(kind @ ("implementation_attempt" | "implementation_tool")) =
            event["kind"].as_str()
        {
            if last != Some(("delegated", "running")) {
                return Err(ApiError::Invalid(
                    "implementation session event must belong to delegated work",
                ));
            }
            page.push(json!({
                "phase":"delegated","state":"running","kind":kind,
            }));
            continue;
        }
        let mut projected = sanitize(
            event,
            &[
                "phase",
                "state",
                "kind",
                "error",
                "commitSha",
                "resultsCompleted",
                "resultsFailed",
                "verification",
            ],
        );
        if let Some(verification) = event.get("verification") {
            projected["verification"] = bounded_object(verification, CHECK_FIELDS)?;
        }
        page.push(projected);
    }
    if last.is_some_and(|last| last != (phase, state))
        || (input.rejected && (!page.is_empty() || input.after != 0 || state != "failed"))
    {
        return Err(ApiError::Invalid(
            "executor event page does not match observation",
        ));
    }
    if state == "succeeded"
        && (!git_oid(&input.observation["commitSha"])
            || input
                .events
                .last()
                .is_none_or(|event| event["commitSha"] != input.observation["commitSha"]))
    {
        return Err(ApiError::Invalid(
            "successful implementation requires a matching committed revision",
        ));
    }
    let pool = central.reviews.pool();
    let mut tx = pool.begin().await?;
    let task = lock_executor_task(&mut tx, &project, &id, &input.executor_id).await?;
    let remote_review_linked = remote_reviews::exists(&mut tx, &id).await?;
    let old_state = task["state"].as_str().ok_or(ApiError::Storage)?;
    if terminal(old_state) || task["after"] != input.after {
        return Ok(StatusCode::CONFLICT.into_response());
    }
    let has_slot = task["executionSlot"] == true;
    if !has_slot {
        let linked_pending = remote_review_linked
            && old_state == "running"
            && task["phase"] == "delegated"
            && remote_reviews::quiescent_pending(&task["observation"]);
        let observing_link = linked_pending
            && task["cancelRequested"] != true
            && (phase, state) == ("delegated", "running")
            && page.is_empty()
            && input.action_id.is_none()
            && remote_reviews::quiescent_pending(&input.observation);
        let observing_question = (old_state, state) == ("waiting", "waiting")
            && page.is_empty()
            && input.action_id.is_none()
            && (task["observation"]["budgetHold"].is_null()
                || input.observation["question"].is_null())
            && input
                .observation
                .get("budgetHold")
                .is_none_or(|hold| task["observation"]["budgetHold"] == *hold);
        let cancelling = state == "cancelled"
            && (task["cancelRequested"] == true || old_state == "waiting" || linked_pending)
            && page.iter().all(|event| {
                event["state"] == "cancelled"
                    && event.get("verification").is_none()
                    && event.get("resultsCompleted").is_none()
                    && event.get("resultsFailed").is_none()
            });
        if input.rejected
            || !(observing_link || observing_question || cancelling)
            || (linked_pending && remote_reviews::has_local_review_activity(&input.observation))
        {
            return Err(ApiError::Conflict);
        }
    }
    if page.is_empty() && !input.rejected && (task["phase"] != phase || task["state"] != state) {
        return Err(ApiError::Invalid("state change requires an executor event"));
    }
    let request_id = task["localRequestId"].as_str().ok_or(ApiError::Storage)?;
    attempts::project_events(&mut tx, &id, request_id, &input.events, &mut page).await?;
    if terminal(state) {
        if state != "succeeded" {
            remote_reviews::cancel_in(&mut tx, &id).await?;
        }
        if remote_reviews::active(&mut tx, &id).await? {
            tx.commit().await?;
            return Ok(StatusCode::CONFLICT.into_response());
        }
        if state == "succeeded"
            && (remote_review_linked || task["observation"]["remoteReviewRequested"] == true)
            && !remote_reviews::completed(&mut tx, &id).await?
        {
            return Err(ApiError::Conflict);
        }
    }
    let mut observation = sanitize(
        &input.observation,
        &[
            "question",
            "budgetHold",
            "commitSha",
            "revision",
            "resultTree",
            "patchSha256",
            "resultDiff",
            "implementationReviews",
            "implementationVerification",
            "error",
            "startedAtMs",
            "finishedAtMs",
        ],
    );
    if terminal(state)
        && let Some((started, _)) = trace::application_times(&input.observation)
    {
        observation["applicationStartedAtMs"] = json!(started);
    }
    if let Some(summary) = input.observation.get("resultSummary") {
        let digest = summary["patchSha256"]
            .as_str()
            .filter(|digest| lowercase_hex(digest, 64) && observation["patchSha256"] == *digest);
        let markdown = summary["markdown"]
            .as_str()
            .map(str::trim)
            .filter(|markdown| {
                !markdown.is_empty() && markdown.len() <= 16_384 && !markdown.contains('\0')
            });
        let (Some(digest), Some(markdown)) = (digest, markdown) else {
            return Err(ApiError::Invalid("invalid implementation result summary"));
        };
        observation["resultSummary"] = json!({"patchSha256":digest,"markdown":markdown});
    }
    if let Some(requested) = input.observation.get("remoteReviewRequested") {
        if *requested != true || state != "running" || phase != "delegated" {
            return Err(ApiError::Invalid("invalid remote review request state"));
        }
        observation["remoteReviewRequested"] = requested.clone();
    }
    if state == "waiting" {
        if let Some(question) = input.observation.get("question") {
            observation["question"] = record_question(&mut tx, &id, question).await?;
        }
    } else {
        observation
            .as_object_mut()
            .ok_or(ApiError::Storage)?
            .remove("question");
    }
    let previous = &task["observation"];
    if let Some(plan) = input.observation.get("implementationReviewPlan") {
        let plan = implementation_review_plan(plan)?;
        if (plan.is_null() || plan != previous["implementationReviewPlan"])
            && !reviews_match_plan(&previous["implementationReviews"], &plan)
        {
            return Err(ApiError::Invalid(
                "implementation review plan does not match recorded review evidence",
            ));
        }
        observation["implementationReviewPlan"] = plan;
    }
    if remote_review_linked
        && [
            "revision",
            "resultTree",
            "resultDiff",
            "patchSha256",
            "implementationReviewPlan",
        ]
        .iter()
        .any(|name| {
            observation
                .get(name)
                .is_some_and(|value| *value != previous[*name])
        })
    {
        return Err(ApiError::Conflict);
    }
    if let Some(reviews) = input.observation.get("implementationReviews") {
        let reviews = implementation_reviews(reviews, &task)?;
        let effective_plan = observation.get("implementationReviewPlan").or_else(|| {
            previous
                .get("implementationReviewPlan")
                .filter(|plan| !plan.is_null())
        });
        if effective_plan.is_some_and(|plan| !reviews_match_plan(&reviews, plan)) {
            return Err(ApiError::Invalid(
                "implementation review evidence does not match the review plan",
            ));
        }
        observation["implementationReviews"] = reviews;
    }
    if let Some(verification) = input.observation.get("implementationVerification") {
        let mut projected = bounded_object(verification, &["policySha256", "requiredChecks"])?;
        if !projected["requiredChecks"]
            .as_array()
            .is_some_and(|checks| checks.iter().all(|id| id.is_string()))
        {
            return Err(ApiError::Invalid("invalid required verification checks"));
        }
        projected["checks"] = verification_artifacts::report_checks(
            &mut tx,
            &id,
            verification,
            &observation,
            previous,
        )
        .await?;
        observation["implementationVerification"] = projected;
    }
    if let Some(spans) = trace::accepted_spans(&task, &input.observation) {
        observation["implementationSpans"] = spans;
    }
    if !has_slot && !replayed_review_observation(&input.observation, &observation, previous) {
        return Err(ApiError::Conflict);
    }
    if let Some(session) = input.observation["operatorSessionId"]
        .as_str()
        .filter(|id| {
            id.strip_prefix("operator-").is_some_and(|value| {
                value.len() == 64
                    && value
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
        })
        && (task["observation"]["operatorSessionId"].is_null()
            || task["observation"]["operatorSessionId"] == session)
    {
        observation["operatorSessionId"] = json!(session);
    }
    if input.rejected {
        page.push(json!({"phase":"failed","state":"failed","error":observation["error"]}));
    }
    for event in page {
        append_event(&mut tx, &id, event).await?;
    }
    let acknowledged = input
        .action_id
        .as_deref()
        .is_some_and(|id| task["action"]["id"] == id);
    let previous_hold = &task["observation"]["budgetHold"];
    let next_hold = &observation["budgetHold"];
    if !next_hold.is_null() && previous_hold["id"] == next_hold["id"] && previous_hold != next_hold
    {
        return Err(ApiError::Conflict);
    }
    let same_budget_wait = !previous_hold.is_null()
        && observation["question"].is_null()
        && (next_hold.is_null() || previous_hold["id"] == next_hold["id"]);
    let release_slot = terminal(state)
        || (state == "waiting"
            && input.observation["resumeProtected"] == true
            && task["cancelRequested"] != true
            && !same_budget_wait
            && (task["action"]["kind"] != "answer" || acknowledged));
    sqlx::query(
        "UPDATE pika_implementation_tasks SET phase=$2,state=$3,local_cursor=$4,
         observation=(CASE WHEN $3<>'waiting' THEN observation-'question'-'budgetHold'
             WHEN $5::jsonb ? 'budgetHold' THEN observation-'question'
             WHEN $5::jsonb ? 'question' THEN observation-'budgetHold'
             ELSE observation END) || $5,
         action=CASE WHEN $6 THEN NULL ELSE action END,
         execution_slot=execution_slot AND NOT $7 WHERE id=$1",
    )
    .bind(&id)
    .bind(phase)
    .bind(state)
    .bind(cursor)
    .bind(DbJson(observation))
    .bind(acknowledged || terminal(state))
    .bind(release_slot)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    if terminal(state) {
        trace::export(&central, &id);
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}
