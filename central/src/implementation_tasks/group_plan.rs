use std::collections::{BTreeMap, BTreeSet};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use pika_pi_queue::{AttemptState, Job, JobSnapshot, JobState, LeaseKey, Queue};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{Acquire as _, Postgres, Transaction, types::Json as DbJson};

use super::groups::{self, Request, Target};
use crate::{
    ApiError, Central, WorkspaceAccess,
    budget::ModelCall,
    reviews::TraceParent,
    telemetry::{Span, span_id},
};

pub(crate) const JOB_PREFIX: &str = "implementation-group-plan-";
const CAPABILITY: &str = "implementation.group.plan";
const INVALID_PLAN: &str = "The planner returned an invalid or out-of-scope task plan.";
const PLANNER_FAILED: &str = "No successful plan was produced.";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InputTarget<'a> {
    project: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcome: Option<&'a str>,
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    constraints: &'a [String],
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    criteria: &'a [String],
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    depends_on: &'a [String],
}

impl<'a> From<&'a Target> for InputTarget<'a> {
    fn from(target: &'a Target) -> Self {
        Self {
            project: &target.project,
            outcome: target.outcome.as_deref(),
            constraints: &target.constraints,
            criteria: &target.criteria,
            depends_on: &target.depends_on,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    targets: Vec<PlannedTarget>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PlannedTarget {
    project: String,
    outcome: String,
    #[serde(default)]
    constraints: Vec<String>,
    #[serde(default)]
    criteria: Vec<String>,
    #[serde(default)]
    depends_on: Vec<String>,
}

pub(super) async fn stage<Q>(
    central: &Central<Q>,
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    trace_id: &str,
    upstream: Option<&TraceParent>,
    access: WorkspaceAccess,
    project: &str,
    request: &Request,
) -> Result<(), ApiError> {
    for target in &request.targets {
        let allowed = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM pika_projects WHERE id=$1)
                AND ($2::text IS NULL OR EXISTS(
                    SELECT 1 FROM pika_issues WHERE project_id=$1 AND id=$2))",
        )
        .bind(&target.project)
        .bind(&target.issue_id)
        .fetch_one(&mut **tx)
        .await?;
        if !allowed {
            return Err(ApiError::NotFound);
        }
        if let Some(issue) = &target.issue_id {
            crate::workspace::lock_issue_for_new_work(&mut **tx, &target.project, issue).await?;
        }
        if central
            .implementation_executors
            .id(&mut **tx, &target.project)
            .await?
            .is_none()
        {
            return Err(ApiError::ImplementationExecutorUnavailable);
        }
    }
    let targets: Vec<_> = request.targets.iter().map(InputTarget::from).collect();
    let artifact = json!({
        "version":1,"command":"implementation-group-plan","traceId":trace_id,
        "prompt":request.outcome,"targets":targets,
    })
    .to_string();
    let job = Job {
        id: format!("{JOB_PREFIX}{id}"),
        project: project.to_owned(),
        profile: "orchestrator".into(),
        required_capabilities: vec![CAPABILITY.into(), "model.broker".into()],
        input: json!({"artifact":{
            "sha256":hex::encode(Sha256::digest(artifact.as_bytes())),
            "content_base64":STANDARD.encode(artifact.as_bytes()),
        }}),
        max_attempts: 3,
    };
    sqlx::query(
        "INSERT INTO pika_implementation_group_plans(group_id,project,operator_requested,upstream_traceparent,job)
         VALUES($1,$2,$3,$4,$5)",
    )
    .bind(id)
    .bind(project)
    .bind(access == WorkspaceAccess::Operator)
    .bind(upstream.map(TraceParent::header))
    .bind(DbJson(job))
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(crate) async fn advance<Q: Queue>(central: &Central<Q>) -> Result<(), ApiError> {
    let ids = sqlx::query_scalar::<_, String>(
        "SELECT group_id FROM pika_implementation_group_plans WHERE state='pending'
         ORDER BY checked_at,group_id LIMIT 32",
    )
    .fetch_all(central.reviews.pool())
    .await?;
    let mut error = None;
    for id in ids {
        if let Err(problem) = advance_group(central, &id).await {
            error = Some(problem);
        }
    }
    let exported = groups::export_completed(central).await;
    error.map_or(exported, Err)
}

type PendingPlan = (DbJson<Request>, String, bool, Option<String>, DbJson<Job>);

async fn advance_group<Q: Queue>(central: &Central<Q>, id: &str) -> Result<(), ApiError> {
    let mut tx = central.reviews.pool().begin().await?;
    let Some((DbJson(request), trace_id, operator_requested, upstream_traceparent, DbJson(job))) =
        sqlx::query_as::<_, PendingPlan>(
            "SELECT task_group.request,task_group.trace_id,plan.operator_requested,plan.upstream_traceparent,plan.job
             FROM pika_implementation_group_plans plan
             JOIN pika_implementation_task_groups task_group ON task_group.id=plan.group_id
             WHERE plan.group_id=$1 AND plan.state='pending' FOR UPDATE OF plan SKIP LOCKED",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
    else {
        return Ok(());
    };

    let Some(snapshot) = central.queue.inspect(&job.id).await? else {
        central.queue.submit(&job).await?;
        checked(&mut tx, id).await?;
        tx.commit().await?;
        return Ok(());
    };
    let terminal = if snapshot.job != job {
        Some(("failed", Some(INVALID_PLAN)))
    } else {
        match snapshot.state {
            JobState::Queued | JobState::Leased | JobState::Blocked => None,
            JobState::Failed | JobState::Cancelled => Some(("failed", Some(PLANNER_FAILED))),
            JobState::Succeeded => {
                let access = if operator_requested {
                    WorkspaceAccess::Operator
                } else {
                    WorkspaceAccess::Administrator
                };
                let request = result(&snapshot).and_then(|plan| apply(request, plan, access));
                let upstream = upstream_traceparent.as_deref().and_then(TraceParent::parse);
                if let Some(request) = request
                    && activate(
                        central,
                        &mut tx,
                        id,
                        &trace_id,
                        upstream.as_ref(),
                        access,
                        request,
                    )
                    .await?
                {
                    Some(("applied", None))
                } else {
                    Some(("failed", Some(INVALID_PLAN)))
                }
            }
        }
    };
    if let Some((outcome, error)) = terminal {
        transition(&mut tx, id, outcome, error).await?;
    } else {
        checked(&mut tx, id).await?;
    }
    tx.commit().await?;
    if let Some((outcome, _)) = terminal
        && snapshot.job == job
    {
        emit_plan(
            central,
            id,
            &trace_id,
            upstream_traceparent.as_deref(),
            &snapshot,
            outcome,
        );
    }
    Ok(())
}

async fn activate<Q>(
    central: &Central<Q>,
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    trace_id: &str,
    upstream: Option<&TraceParent>,
    access: WorkspaceAccess,
    request: Request,
) -> Result<bool, ApiError> {
    let mut activation = tx.begin().await?;
    match groups::create_children(
        central,
        &mut activation,
        id,
        trace_id,
        upstream,
        access,
        request,
    )
    .await
    {
        Ok(()) => {
            activation.commit().await?;
            Ok(true)
        }
        Err(
            ApiError::Invalid(_) | ApiError::NotFound | ApiError::ImplementationExecutorUnavailable
            | ApiError::IssueDuplicateConflict(_),
        ) => {
            activation.rollback().await?;
            Ok(false)
        }
        Err(error) => Err(error),
    }
}

fn result(snapshot: &JobSnapshot) -> Option<Plan> {
    let attempt = snapshot.attempts.last()?;
    let value = attempt.output.as_ref()?;
    let expected = snapshot.job.input.pointer("/artifact/sha256")?.as_str()?;
    if attempt.state != AttemptState::Succeeded
        || value.get("artifactSha256")?.as_str()? != expected
    {
        return None;
    }
    Plan::deserialize(value.get("plan")?).ok()
}

fn apply(mut request: Request, plan: Plan, access: WorkspaceAccess) -> Option<Request> {
    if plan.targets.len() != request.targets.len() {
        return None;
    }
    let mut supplied = BTreeMap::new();
    for target in plan.targets {
        let mut dependencies = BTreeSet::new();
        if !target
            .depends_on
            .iter()
            .all(|dependency| dependencies.insert(dependency))
        {
            return None;
        }
        if supplied.insert(target.project.clone(), target).is_some() {
            return None;
        }
    }
    for base in &mut request.targets {
        let target = supplied.remove(&base.project)?;
        if let Some(authored) = base.outcome.replace(target.outcome)
            && base.outcome.as_deref() != Some(&authored)
        {
            append_distinct(&mut base.constraints, [authored]);
        }
        append_distinct(&mut base.constraints, target.constraints);
        append_distinct(&mut base.criteria, target.criteria);
        append_distinct(&mut base.depends_on, target.depends_on);
    }
    request.validate(access).ok()?;
    Some(request)
}

fn append_distinct(dst: &mut Vec<String>, src: impl IntoIterator<Item = String>) {
    for value in src {
        if !dst.contains(&value) {
            dst.push(value);
        }
    }
}

async fn checked(tx: &mut Transaction<'_, Postgres>, id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE pika_implementation_group_plans SET checked_at=clock_timestamp() WHERE group_id=$1",
    )
    .bind(id)
    .execute(&mut **tx)
    .await
    .map(|_| ())
}

async fn transition(
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    state: &str,
    error: Option<&str>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE pika_implementation_group_plans SET state=$2,error=$3,checked_at=clock_timestamp() WHERE group_id=$1",
    )
    .bind(id)
    .bind(state)
    .bind(error)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) struct CancelledPlan {
    job: Job,
    trace: String,
    upstream: Option<String>,
}

impl CancelledPlan {
    pub(super) async fn export<Q: Queue>(&self, central: &Central<Q>, group: &str) {
        if central.reviews.trace_sender().is_none() {
            return;
        }
        if let Ok(Some(snapshot)) = central.queue.inspect(&self.job.id).await
            && snapshot.job == self.job
        {
            emit_plan(
                central,
                group,
                &self.trace,
                self.upstream.as_deref(),
                &snapshot,
                "cancelled",
            );
        }
    }
}

pub(super) async fn cancel<Q: Queue>(
    central: &Central<Q>,
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
) -> Result<Option<CancelledPlan>, ApiError> {
    let plan = sqlx::query_as::<_, (DbJson<Job>, String, Option<String>)>(
        "SELECT plan.job,task_group.trace_id,plan.upstream_traceparent FROM pika_implementation_group_plans plan
         JOIN pika_implementation_task_groups task_group ON task_group.id=plan.group_id
         WHERE plan.group_id=$1 AND plan.state='pending' FOR UPDATE OF plan",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some((DbJson(job), trace, upstream)) = plan {
        central.queue.cancel(&job.id).await?;
        transition(tx, id, "cancelled", None).await?;
        return Ok(Some(CancelledPlan {
            job,
            trace,
            upstream,
        }));
    }
    Ok(None)
}

pub(crate) async fn job_run(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
    job: &str,
) -> Result<Option<String>, sqlx::Error> {
    let Some(id) = job.strip_prefix(JOB_PREFIX) else {
        return Ok(None);
    };
    sqlx::query_scalar(
        "SELECT group_id FROM pika_implementation_group_plans
         WHERE group_id=$1 AND project=$2 AND state='pending' AND job->>'id'=$3",
    )
    .bind(id)
    .bind(project)
    .bind(job)
    .fetch_optional(&mut **tx)
    .await
}

pub(crate) fn export_model_call<Q>(
    central: &Central<Q>,
    project: String,
    call: ModelCall,
    key: LeaseKey,
) {
    let Some(sender) = central.reviews.trace_sender().cloned() else {
        return;
    };
    let pool = central.reviews.pool().clone();
    tokio::spawn(async move {
        let row = sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT task_group.trace_id,plan.upstream_traceparent FROM pika_implementation_group_plans plan
             JOIN pika_implementation_task_groups task_group ON task_group.id=plan.group_id
             WHERE plan.group_id=$1 AND plan.project=$2 AND plan.job->>'id'=$3",
        )
        .bind(&call.run)
        .bind(&project)
        .bind(&key.job)
        .fetch_optional(&pool)
        .await;
        let Ok(Some((trace, upstream))) = row else {
            return;
        };
        if upstream
            .as_deref()
            .and_then(TraceParent::parse)
            .is_some_and(|context| context.flags & 1 == 0)
        {
            return;
        }
        let parent = attempt_span(&trace, &key.job, key.generation);
        let span = call.span(
            &project,
            &trace,
            &parent,
            &[
                ("pika.workflow.kind", "implementation-group"),
                ("pika.stage", "plan"),
            ],
        );
        let _ = sender.try_send(json!([span]));
    });
}

fn attempt_span(trace: &str, job: &str, generation: i32) -> String {
    span_id(
        trace,
        &format!("implementation-group-plan-attempt:{job}"),
        generation,
    )
}

fn emit_plan<Q>(
    central: &Central<Q>,
    group: &str,
    trace: &str,
    upstream: Option<&str>,
    snapshot: &JobSnapshot,
    outcome: &str,
) {
    let Some(sender) = central.reviews.trace_sender() else {
        return;
    };
    let context = upstream.and_then(TraceParent::parse);
    if context
        .as_ref()
        .is_some_and(|upstream| upstream.flags & 1 == 0)
    {
        return;
    }
    let root = span_id(trace, &format!("implementation-group-plan:{group}"), 0);
    let tags = [
        ("pika.workflow.kind", "implementation-group"),
        ("pika.stage", "plan"),
        ("pika.run.id", group),
    ];
    let mut spans = Vec::new();
    let start = snapshot.submitted_at_ms;
    let mut end = start;
    for attempt in &snapshot.attempts {
        let Some(finished) = attempt.finished_at_ms else {
            continue;
        };
        end = end.max(finished);
        spans.push(
            Span {
                trace,
                id: &attempt_span(trace, &snapshot.job.id, attempt.key.generation),
                parent: Some(&root),
                name: "pika.device.attempt",
                start: attempt.started_at_ms as f64,
                end: finished as f64,
                outcome: match attempt.state {
                    AttemptState::Leased => "leased",
                    AttemptState::Blocked => "blocked",
                    AttemptState::Succeeded => "succeeded",
                    AttemptState::Failed => "failed",
                    AttemptState::Cancelled => "cancelled",
                    AttemptState::Expired => "expired",
                },
            }
            .encode(&tags),
        );
    }
    spans.push(
        Span {
            trace,
            id: &root,
            parent: context.as_ref().map(|upstream| upstream.parent.as_str()),
            name: "pika.implementation.group.plan",
            start: start as f64,
            end: end as f64,
            outcome: if outcome == "applied" {
                "succeeded"
            } else {
                outcome
            },
        }
        .encode(&tags),
    );
    let _ = sender.try_send(json!(spans));
}
