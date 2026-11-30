use std::collections::BTreeSet;

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use pika_pi_queue::Queue;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction, types::Json as DbJson};

use super::{
    GroupMembership, ImplementationRequest, cancel_in, cancellable, group_plan, local_identifier,
    lock_task, reply, submit_in, trace, validate_instructions,
};
use crate::{
    ApiError, Central, Reply, WorkspaceAccess, check_identifier,
    reviews::TraceParent,
    telemetry::{Span, span_id},
};

const ID_PREFIX: &str = "group-";
const MAX_TARGETS: usize = 8;

fn trace_root_id(trace_id: &str, group_id: &str) -> String {
    span_id(trace_id, &format!("implementation-group:{group_id}"), 0)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    request_id: String,
    pub(super) outcome: String,
    pub(super) targets: Vec<Target>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) planning_project: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Target {
    pub(super) project: String,
    pub(super) issue_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) constraints: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) criteria: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) depends_on: Vec<String>,
}

impl Request {
    pub(super) fn validate(&self, access: WorkspaceAccess) -> Result<(), ApiError> {
        if !local_identifier(&self.request_id, 64) {
            return Err(ApiError::Invalid("invalid task group request identifier"));
        }
        if !(2..=MAX_TARGETS).contains(&self.targets.len()) {
            return Err(ApiError::Invalid("a task group requires 2 to 8 projects"));
        }
        validate_instructions(&self.outcome, &[], &[])?;
        let mut projects = BTreeSet::new();
        for target in &self.targets {
            check_identifier(&target.project)?;
            if let Some(issue) = &target.issue_id {
                check_identifier(issue)?;
            } else if access == WorkspaceAccess::Operator {
                return Err(ApiError::Invalid(
                    "each task group project requires an issue",
                ));
            }
            if !projects.insert(&target.project) {
                return Err(ApiError::Invalid(
                    "a task group must target distinct projects",
                ));
            }
            validate_instructions(
                target.outcome.as_deref().unwrap_or(&self.outcome),
                &target.constraints,
                &target.criteria,
            )?;
        }
        for target in &self.targets {
            let mut dependencies = BTreeSet::new();
            for prerequisite in &target.depends_on {
                if prerequisite == &target.project
                    || !projects.contains(prerequisite)
                    || !dependencies.insert(prerequisite)
                {
                    return Err(ApiError::Invalid(
                        "a task can depend only on distinct other projects in its group",
                    ));
                }
            }
        }
        if self
            .planning_project
            .as_ref()
            .is_some_and(|project| !projects.contains(project))
        {
            return Err(ApiError::Invalid(
                "the planner project must be one of the group targets",
            ));
        }
        let mut ordered = BTreeSet::new();
        while ordered.len() < projects.len() {
            let count = ordered.len();
            for target in &self.targets {
                if target
                    .depends_on
                    .iter()
                    .all(|project| ordered.contains(project))
                {
                    ordered.insert(&target.project);
                }
            }
            if ordered.len() == count {
                return Err(ApiError::Invalid("task group dependencies must be acyclic"));
            }
        }
        Ok(())
    }
}

pub(crate) fn routes<Q: Queue + Clone + 'static>() -> Router<Central<Q>> {
    Router::new()
        .route("/v1/task-groups", get(list::<Q>).post(submit::<Q>))
        .route("/v1/task-groups/{id}", get(detail::<Q>))
        .route("/v1/task-groups/{id}/events", get(events::<Q>))
        .route("/v1/task-groups/{id}/cancel", post(cancel::<Q>))
}

async fn submit<Q>(
    State(central): State<Central<Q>>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> Reply {
    let access = central.workspace_access(&headers)?;
    request.validate(access)?;
    let id = format!("{ID_PREFIX}{}", request.request_id);
    let document = json!(request);
    let upstream = TraceParent::from_headers(&headers);
    let trace_pending = central.reviews.trace_sender().is_some()
        && upstream
            .as_ref()
            .is_none_or(|context| context.flags & 1 != 0);
    let mut tx = central.reviews.pool().begin().await?;
    let trace_id = sqlx::query_scalar::<_, String>(
        "INSERT INTO pika_implementation_task_groups(id,request,trace_id,upstream_traceparent,trace_pending)
         VALUES($1,$2,COALESCE($3,replace(gen_random_uuid()::text,'-','')),$4,$5)
         ON CONFLICT (id) DO NOTHING RETURNING trace_id",
    )
    .bind(&id)
    .bind(DbJson(&document))
    .bind(upstream.as_ref().map(|context| &context.trace))
    .bind(upstream.as_ref().map(TraceParent::header))
    .bind(trace_pending)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(trace_id) = trace_id {
        let group_context = TraceParent {
            parent: trace_root_id(&trace_id, &id),
            trace: trace_id.clone(),
            flags: upstream.map_or(1, |context| context.flags),
        };
        if let Some(project) = request.planning_project.as_deref() {
            group_plan::stage(
                &central,
                &mut tx,
                &id,
                &trace_id,
                Some(&group_context),
                access,
                project,
                &request,
            )
            .await?;
        } else {
            create_children(
                &central,
                &mut tx,
                &id,
                &trace_id,
                Some(&group_context),
                access,
                request,
            )
            .await?;
        }
    } else {
        let DbJson(saved) = sqlx::query_scalar::<_, DbJson<Value>>(
            "SELECT task_group.request FROM pika_implementation_task_groups task_group
             JOIN pika_implementation_task_group_details details USING (id)
             WHERE task_group.id=$1 AND (NOT $2 OR details.operator_visible)",
        )
        .bind(&id)
        .bind(access == WorkspaceAccess::Operator)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(ApiError::NotFound)?;
        if document != saved {
            return Err(ApiError::Conflict);
        }
    }
    tx.commit().await?;
    reply(StatusCode::ACCEPTED, load(&central, access, &id).await?)
}

pub(super) async fn export_completed<Q>(central: &Central<Q>) -> Result<(), ApiError> {
    let Some(sender) = central.reviews.trace_sender() else {
        return Ok(());
    };
    let Ok(permit) = sender.try_reserve() else {
        return Ok(());
    };
    let mut tx = central.reviews.pool().begin().await?;
    let groups = sqlx::query_as::<_, (String, String, Option<String>, String, i64, i64)>(
        "SELECT task_group.id, task_group.trace_id, task_group.upstream_traceparent, details.state,
                (extract(epoch FROM task_group.created_at)*1000)::bigint,
                (extract(epoch FROM GREATEST(task_group.created_at,plan.checked_at,(
                    SELECT max(event.created_at) FROM pika_implementation_tasks task
                    JOIN pika_implementation_task_events event ON event.task_id=task.id
                    WHERE task.group_id=task_group.id
                 )))*1000)::bigint
         FROM pika_implementation_task_groups task_group
         JOIN pika_implementation_task_group_details details USING (id)
         LEFT JOIN pika_implementation_group_plans plan ON plan.group_id=task_group.id
         WHERE task_group.trace_pending AND details.state IN ('succeeded','failed','cancelled')
         ORDER BY task_group.created_at, task_group.id
         LIMIT 32 FOR UPDATE OF task_group SKIP LOCKED",
    )
    .fetch_all(&mut *tx)
    .await?;
    if groups.is_empty() {
        return Ok(());
    }
    let ids = groups
        .iter()
        .map(|group| group.0.as_str())
        .collect::<Vec<_>>();
    sqlx::query("UPDATE pika_implementation_task_groups SET trace_pending=false WHERE id=ANY($1)")
        .bind(ids)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let spans = groups
        .into_iter()
        .map(|(id, trace, upstream, state, start, end)| {
            let upstream = upstream.as_deref().and_then(TraceParent::parse);
            Span {
                trace: &trace,
                id: &trace_root_id(&trace, &id),
                parent: upstream.as_ref().map(|context| context.parent.as_str()),
                name: "pika.implementation.group",
                start: start as f64,
                end: end as f64,
                outcome: &state,
            }
            .encode(&[
                ("pika.run.id", &id),
                ("pika.workflow.kind", "implementation-group"),
            ])
        })
        .collect::<Vec<_>>();
    permit.send(json!(spans));
    Ok(())
}

pub(super) async fn create_children<Q>(
    central: &Central<Q>,
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    trace_id: &str,
    upstream: Option<&TraceParent>,
    access: WorkspaceAccess,
    request: Request,
) -> Result<(), ApiError> {
    let mut projects = Vec::new();
    let mut prerequisites = Vec::new();
    for (position, target) in (0..).zip(request.targets) {
        for prerequisite in target.depends_on {
            projects.push(target.project.clone());
            prerequisites.push(prerequisite);
        }
        let request_id = sqlx::query_scalar::<_, String>(
            "SELECT 'group-' || replace(gen_random_uuid()::text,'-','')",
        )
        .fetch_one(&mut **tx)
        .await?;
        submit_in(
            central,
            access,
            ImplementationRequest {
                request_id,
                project: target.project,
                issue_id: target.issue_id,
                follow_up_task_id: None,
                outcome: target.outcome.unwrap_or_else(|| request.outcome.clone()),
                constraints: target.constraints,
                criteria: target.criteria,
                input_artifacts: Default::default(),
                skills: Default::default(),
                sandbox: Default::default(),
            },
            upstream,
            Some(GroupMembership {
                id,
                position,
                trace_id,
            }),
            tx,
        )
        .await?;
    }
    if !projects.is_empty() {
        sqlx::query(
            "INSERT INTO pika_implementation_task_dependencies(group_id,project,prerequisite_project)
             SELECT $1,project,prerequisite FROM unnest($2::text[],$3::text[]) edge(project,prerequisite)",
        )
        .bind(id)
        .bind(projects)
        .bind(prerequisites)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn load<Q>(
    central: &Central<Q>,
    access: WorkspaceAccess,
    id: &str,
) -> Result<Value, ApiError> {
    let DbJson(group) = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT document FROM pika_implementation_task_group_details
         WHERE id=$1 AND (NOT $2 OR operator_visible)",
    )
    .bind(id)
    .bind(access == WorkspaceAccess::Operator)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    Ok(group)
}

async fn detail<Q>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let access = central.workspace_access(&headers)?;
    reply(StatusCode::OK, load(&central, access, &id).await?)
}

async fn list<Q>(State(central): State<Central<Q>>, headers: HeaderMap) -> Reply {
    let access = central.workspace_access(&headers)?;
    let items = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT document FROM pika_implementation_task_group_details
         WHERE (NOT $1 OR operator_visible) ORDER BY created_at DESC,id DESC LIMIT 100",
    )
    .bind(access == WorkspaceAccess::Operator)
    .fetch_all(central.reviews.pool())
    .await?;
    reply(StatusCode::OK, json!({"items":items}))
}

#[derive(Deserialize)]
struct Cursor {
    #[serde(default)]
    after: i64,
    #[serde(default)]
    progress_only: bool,
}

async fn events<Q>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    Query(cursor): Query<Cursor>,
    headers: HeaderMap,
) -> Reply {
    let access = central.workspace_access(&headers)?;
    if cursor.after < 0 {
        return Err(ApiError::Invalid("expected a non-negative event cursor"));
    }
    let DbJson(page) = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_build_object('state',state,'phase',document->>'phase','events',COALESCE((
            SELECT jsonb_agg(event || jsonb_build_object('cursor',cursor,'taskId',task_id,
                'project',project,'createdAtMs',(extract(epoch FROM created_at)*1000)::bigint) ORDER BY cursor)
            FROM (SELECT events.*,task.project FROM pika_implementation_tasks task
                JOIN pika_implementation_task_events events ON events.task_id=task.id
                WHERE task.group_id=$1 AND events.cursor > $2
                  AND (NOT $4 OR events.event->>'kind' IS DISTINCT FROM 'implementation_tool')
                ORDER BY events.cursor LIMIT 100) page
         ),'[]'::jsonb)) FROM pika_implementation_task_group_details
         WHERE id=$1 AND (NOT $3 OR operator_visible)",
    )
    .bind(&id)
    .bind(cursor.after)
    .bind(access == WorkspaceAccess::Operator)
    .bind(cursor.progress_only)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    reply(StatusCode::OK, page)
}

async fn cancel<Q: Queue>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let access = central.workspace_access(&headers)?;
    load(&central, access, &id).await?;
    let mut tx = central.reviews.pool().begin().await?;
    if let Some(cancelled) = group_plan::cancel(&central, &mut tx, &id).await? {
        tx.commit().await?;
        cancelled.export(&central, &id).await;
        return reply(StatusCode::ACCEPTED, load(&central, access, &id).await?);
    }
    let ids = sqlx::query_scalar::<_, String>(
        "SELECT id FROM pika_implementation_tasks WHERE group_id=$1 ORDER BY id",
    )
    .bind(&id)
    .fetch_all(&mut *tx)
    .await?;
    let mut locked = Vec::with_capacity(ids.len());
    for id in ids {
        let task = lock_task(&mut tx, &id, access == WorkspaceAccess::Operator).await?;
        locked.push((id, task));
    }
    let mut cancelled = Vec::new();
    for (child, task) in locked {
        if cancellable(&task) && cancel_in(&mut tx, &child, &task).await? {
            cancelled.push(child);
        }
    }
    tx.commit().await?;
    for child in cancelled {
        trace::export(&central, &child);
    }
    reply(StatusCode::ACCEPTED, load(&central, access, &id).await?)
}
