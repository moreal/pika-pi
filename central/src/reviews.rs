use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
};

use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use pika_pi_domain::{project_sandbox::ProjectSandbox, project_skills::ProjectSkills};
use pika_pi_queue::{AttemptState, Job, JobSnapshot, JobState, LeaseKey, Queue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool, Postgres, Transaction, types::Json as DbJson};

use crate::registry::OnlineWorker;
use crate::telemetry::TraceSender;
use crate::{
    ApiError, Central, Reply, StartupError, WorkspaceAccess, check_identifier, review_snapshots,
};

mod criteria;
mod dispatches;
mod evidence;
mod questions;
pub(super) mod sessions;
mod swarm;
mod synthesis;
pub(super) mod tasks;
mod trace;
pub(super) mod transcript;
mod waits;

use evidence::{ChangedLines, LineEvidence, MAX_REPORT_BYTES, SourceReport};
use swarm::{Catalog, PlanProtocol, REVIEW_WORKFLOW, Schedule};

const PROFILES: [&str; 2] = ["correctness", "tests"];
const ACTIVE: [&str; 4] = ["planning", "reviewing", "synthesizing", "cancelling"];
const CLEANUP_GRACE_MS: i64 = 2_000;
pub const CHILD_PREFIX: &str = "review-workflow-";

#[derive(Clone)]
pub struct Reviews {
    pool: PgPool,
    trace_sender: Option<TraceSender>,
    swarm: Catalog,
}

#[derive(Deserialize, Serialize)]
pub struct Request {
    id: String,
    project: String,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "issueId")]
    issue_id: Option<String>,
    revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workflow: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "sourceSnapshotSha256"
    )]
    source_snapshot_sha256: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_patch"
    )]
    patch: Option<String>,
    prompt: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    criteria: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    task: Option<tasks::Instructions>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "retryOf")]
    retry_of: Option<String>,
    #[serde(skip)]
    upstream: Option<TraceParent>,
}

fn deserialize_patch<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum PlanAction {
    Delegate { profile: String, scope: String },
    Wait,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum NamedPlanAction {
    Swarm {
        workflow: String,
        workers: Vec<PlanWorker>,
        #[serde(rename = "proposedCriteria")]
        proposed_criteria: Option<Vec<String>>,
        wait: Option<waits::Condition>,
    },
    Ask {
        question: String,
        reason: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanWorker {
    slot: String,
    scope: String,
    evidence: Option<String>,
    verification: Option<String>,
}

impl PlanWorker {
    fn instructions(self, protocol: &PlanProtocol) -> Option<(String, String)> {
        let Self {
            slot,
            scope,
            evidence,
            verification,
        } = self;
        let prompt = match (protocol, evidence, verification) {
            (PlanProtocol::Named, None, None) => scope,
            (protocol, Some(evidence), Some(verification))
                if protocol.uses_briefs() && valid_brief(&[&scope, &evidence, &verification]) =>
            {
                format!(
                    "{scope}\n\nEvidence to return: {evidence}\nVerification procedure: {verification}"
                )
            }
            _ => return None,
        };
        Some((slot, prompt))
    }
}

#[derive(Clone, Deserialize, Eq, Hash, PartialEq, Serialize)]
struct Finding {
    file: String,
    line: u32,
    evidence: String,
    message: String,
    severity: String,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ReportVerdict {
    Accepted,
    InvalidReport,
    UnsupportedCitation,
}

struct CheckedReport<'a> {
    report: Cow<'a, Value>,
    assessments: Option<&'a Value>,
}

type ReportVerdicts = BTreeMap<String, ReportVerdict>;

const PLAN_ERROR: &str = "Planner did not return two valid review assignments and a wait action";
const SWARM_PLAN_ERROR: &str =
    "Planner did not request the assigned review workflow with a valid brief for every slot";
const NO_VALID_REPORT: &str = "No reviewer returned a valid report";
const SYNTHESIS_ERROR: &str =
    "Synthesis did not match the findings supported by the review reports";
const SESSION_ERROR: &str = "Review lead did not save a matching Pi session checkpoint";
const WAIT_ERROR: &str = "Review lead returned an invalid wait or wake action";

impl Reviews {
    pub async fn connect(url: &str) -> Result<Self, sqlx::Error> {
        let pool = PgPool::connect(url).await?;
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(24780915617490275)")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS pika_review_migrations (version integer PRIMARY KEY)",
        )
        .execute(&mut *tx)
        .await?;
        for (version, migration) in [
            (2, include_str!("../migrations/002_review_workflow.sql")),
            (3, include_str!("../migrations/003_review_issues.sql")),
            (4, include_str!("../migrations/004_workspace.sql")),
            (5, include_str!("../migrations/005_model_budget.sql")),
            (6, include_str!("../migrations/006_device_billing.sql")),
            (
                7,
                include_str!("../migrations/007_review_billing_lookup.sql"),
            ),
            (
                8,
                include_str!("../migrations/008_review_trace_context.sql"),
            ),
            (9, include_str!("../migrations/009_review_snapshots.sql")),
            (10, include_str!("../migrations/010_review_swarm.sql")),
            (11, include_str!("../migrations/011_review_task_events.sql")),
            (12, include_str!("../migrations/012_model_checkpoints.sql")),
            (
                13,
                include_str!("../migrations/013_implementation_tasks.sql"),
            ),
            (
                14,
                include_str!("../migrations/014_implementation_trace_context.sql"),
            ),
            (
                15,
                include_str!("../migrations/015_implementation_concurrency.sql"),
            ),
            (
                16,
                include_str!("../migrations/016_implementation_remote_review.sql"),
            ),
            (
                17,
                include_str!("../migrations/017_model_trace_observations.sql"),
            ),
            (
                18,
                include_str!("../migrations/018_remote_review_execution_handoff.sql"),
            ),
            (
                19,
                include_str!("../migrations/019_runtime_checkpoints.sql"),
            ),
            (
                20,
                include_str!("../migrations/020_review_report_verdicts.sql"),
            ),
            (
                21,
                include_str!("../migrations/021_implementation_verification_artifacts.sql"),
            ),
            (
                22,
                include_str!("../migrations/022_implementation_task_groups.sql"),
            ),
            (23, include_str!("../migrations/023_review_questions.sql")),
            (24, include_str!("../migrations/024_review_criteria.sql")),
            (25, include_str!("../migrations/025_review_dispatches.sql")),
            (26, include_str!("../migrations/026_review_sessions.sql")),
            (27, include_str!("../migrations/027_review_waits.sql")),
            (
                28,
                include_str!("../migrations/028_implementation_task_dependencies.sql"),
            ),
            (29, include_str!("../migrations/029_review_transcripts.sql")),
            (
                30,
                include_str!("../migrations/030_implementation_group_plans.sql"),
            ),
            (
                31,
                include_str!("../migrations/031_review_synthesis_summary.sql"),
            ),
            (
                32,
                include_str!("../migrations/032_execution_resources.sql"),
            ),
            (
                33,
                include_str!("../migrations/033_implementation_group_traces.sql"),
            ),
            (34, include_str!("../migrations/034_issue_triage.sql")),
            (35, include_str!("../migrations/035_implementation_questions.sql")),
            (36, include_str!("../migrations/036_executor_presence.sql")),
            (37, include_str!("../migrations/037_issue_activity.sql")),
            (38, include_str!("../migrations/038_issue_authors.sql")),
            (39, include_str!("../migrations/039_issue_assignments.sql")),
            (40, include_str!("../migrations/040_workspace_notifications.sql")),
            (41, include_str!("../migrations/041_implementation_follow_ups.sql")),
            (42, include_str!("../migrations/042_issue_relations.sql")),
            (43, include_str!("../migrations/043_issue_relation_events.sql")),
            (44, include_str!("../migrations/044_issue_unblocked_notifications.sql")),
            (45, include_str!("../migrations/045_issue_open_blocker_count.sql")),
            (46, include_str!("../migrations/046_batch_issue_unblocked_notifications.sql")),
            (47, include_str!("../migrations/047_issue_labels.sql")),
            (48, include_str!("../migrations/048_saved_issue_views.sql")),
            (49, include_str!("../migrations/049_sub_issues.sql")),
            (50, include_str!("../migrations/050_issue_due_dates.sql")),
            (51, include_str!("../migrations/051_comment_edits.sql")),
            (52, include_str!("../migrations/052_workspace_commit_search.sql")),
            (53, include_str!("../migrations/053_implementation_session_events.sql")),
            (54, include_str!("../migrations/054_workspace_executor_grants.sql")),
            (55, include_str!("../migrations/055_executor_billing_owner.sql")),
            (56, include_str!("../migrations/056_implementation_retries.sql")),
            (57, include_str!("../migrations/057_duplicate_issues.sql")),
            (58, include_str!("../migrations/058_issue_templates.sql")),
            (59, include_str!("../migrations/059_implementation_tool_events.sql")),
            (60, include_str!("../migrations/060_issue_keys.sql")),
            (61, include_str!("../migrations/061_issue_archive.sql")),
            (62, include_str!("../migrations/062_team_issue_assignments.sql")),
            (63, include_str!("../migrations/063_comment_mentions.sql")),
            (64, include_str!("../migrations/064_workspace_comment_search.sql")),
            (65, include_str!("../migrations/065_task_question_notifications.sql")),
            (66, include_str!("../migrations/066_project_work_activity.sql")),
            (67, include_str!("../migrations/067_notification_questions.sql")),
            (68, include_str!("../migrations/068_executor_model_check.sql")),
            (69, include_str!("../migrations/069_executor_poll_capabilities.sql")),
            (70, include_str!("../migrations/070_issue_task_updates.sql")),
            (71, include_str!("../migrations/071_workspace_task_result_search.sql")),
            (72, include_str!("../migrations/072_executor_model_check_reason.sql")),
            (73, include_str!("../migrations/073_executor_model_check_dispatch.sql")),
            (74, include_str!("../migrations/074_device_model_check_dispatch.sql")),
            (75, include_str!("../migrations/075_workspace_notification_updates.sql")),
            (76, include_str!("../migrations/076_implementation_question_updates.sql")),
        ] {
            let pending = sqlx::query(
                "INSERT INTO pika_review_migrations VALUES ($1) ON CONFLICT DO NOTHING",
            )
            .bind(version)
            .execute(&mut *tx)
            .await?
            .rows_affected()
                == 1;
            if pending {
                sqlx::raw_sql(migration).execute(&mut *tx).await?;
            }
        }
        tx.commit().await?;
        Ok(Self {
            pool,
            trace_sender: None,
            swarm: Catalog::default(),
        })
    }

    pub fn set_swarm(&mut self, config: &str) -> Result<(), StartupError> {
        self.swarm = Catalog::parse(config)?;
        Ok(())
    }

    pub fn set_trace_sender(&mut self, sender: Option<TraceSender>) {
        self.trace_sender = sender;
    }

    pub(crate) fn trace_sender(&self) -> Option<&TraceSender> {
        self.trace_sender.as_ref()
    }

    pub(super) fn export_model_call(
        &self,
        project: String,
        call: crate::budget::ModelCall,
        key: LeaseKey,
    ) {
        let Some(sender) = self.trace_sender.clone() else {
            return;
        };
        let pool = self.pool.clone();
        tokio::spawn(async move {
            let row = sqlx::query_as::<_, (Option<String>, Option<DbJson<Schedule>>)>(
                "SELECT upstream_traceparent, swarm_schedule FROM pika_review_workflows
                 WHERE id = $1 AND request->>'project' = $2",
            )
            .bind(&call.run)
            .bind(&project)
            .fetch_optional(&pool)
            .await;
            let Ok(Some((upstream, schedule))) = row else {
                return;
            };
            let upstream = upstream.as_deref().and_then(TraceParent::parse);
            let schedule = schedule.map(|value| value.0).unwrap_or_default();
            if let Some(span) =
                trace::model_call(&project, &call, &key, &schedule, upstream.as_ref())
            {
                let _ = sender.try_send(json!([span]));
            }
        });
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    async fn submit(&self, request: &Request) -> Result<bool, ApiError> {
        let mut tx = self.pool.begin().await?;
        let inserted = self.submit_in(&mut tx, request, true).await?;
        tx.commit().await?;
        Ok(inserted)
    }

    pub(crate) async fn submit_implementation_in(
        &self,
        db: &mut PgConnection,
        request: &Request,
    ) -> Result<bool, ApiError> {
        self.submit_in(db, request, false).await
    }

    async fn submit_in(
        &self,
        db: &mut PgConnection,
        request: &Request,
        validate_review_criteria: bool,
    ) -> Result<bool, ApiError> {
        request.validate()?;
        if let Some(sha256) = &request.source_snapshot_sha256 {
            review_snapshots::require_snapshot(
                &mut *db,
                &request.project,
                &request.revision,
                sha256,
            )
            .await?;
        }
        let schedule = self.swarm.schedule(
            request.workflow.as_deref().unwrap_or(REVIEW_WORKFLOW),
            &request.project,
        );
        let valid_patch = request
            .patch
            .as_deref()
            .is_none_or(evidence::is_review_patch);
        let valid_capabilities =
            schedule.is_none_or(|schedule| schedule.fits_capabilities(request.patch.is_none()));
        let valid_criteria = !validate_review_criteria
            || (criteria::valid(request.authored_criteria())
                && request.review_prompt().len() <= 8192);
        let can_insert = schedule.is_some() && valid_patch && valid_criteria && valid_capabilities;
        let duplicate_conflict = if can_insert && validate_review_criteria
            && let Some(issue) = &request.issue_id
        {
            match crate::workspace::lock_issue_for_new_work(&mut *db, &request.project, issue).await {
                Ok(()) => None,
                Err(error @ ApiError::IssueDuplicateConflict(_)) => Some(error),
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        let inserted = sqlx::query(
            "INSERT INTO pika_review_workflows (id, request, upstream_traceparent, swarm_schedule)
             SELECT $1, $2, $3, $4 WHERE $5 ON CONFLICT DO NOTHING",
        )
        .bind(&request.id)
        .bind(DbJson(request))
        .bind(request.upstream.as_ref().map(TraceParent::header))
        .bind(schedule.map(DbJson))
        .bind(can_insert && duplicate_conflict.is_none())
        .execute(&mut *db)
        .await
        .map_err(|error| {
            if error
                .as_database_error()
                .and_then(|error| error.constraint())
                == Some("pika_review_issue_fk")
            {
                ApiError::NotFound
            } else {
                ApiError::from(error)
            }
        })?
        .rows_affected()
            == 1;
        if !inserted {
            let same: Option<bool> =
                sqlx::query_scalar("SELECT request = $2 FROM pika_review_workflows WHERE id = $1")
                    .bind(&request.id)
                    .bind(DbJson(request))
                    .fetch_optional(&mut *db)
                    .await?;
            match same {
                Some(true) => {}
                Some(false) => return Err(ApiError::Conflict),
                None if !valid_patch => {
                    return Err(ApiError::Invalid(
                        "review requires a unified patch with changes; use git diff --no-ext-diff --no-textconv --no-color",
                    ));
                }
                None if !valid_criteria => {
                    return Err(ApiError::Invalid(
                        "review requires up to eight distinct criteria of at most 512 bytes each within the review instruction limit",
                    ));
                }
                None if !valid_capabilities => {
                    return Err(ApiError::Invalid(
                        "source-only review exceeds the workflow's 32 capability limit",
                    ));
                }
                None => return Err(duplicate_conflict.unwrap_or(ApiError::ReviewSwarmForbidden)),
            }
        }
        Ok(inserted)
    }

    pub async fn advance<Q: Queue>(&self, queue: &Q) -> Result<(), ApiError> {
        let ids = sqlx::query_scalar::<_, String>(
            "SELECT id FROM pika_review_workflows WHERE phase = ANY($1) ORDER BY checked_at, id LIMIT 32",
        ).bind(&ACTIVE[..]).fetch_all(&self.pool).await?;
        let mut error = None;
        for id in ids {
            if let Err(err) = self.advance_one(queue, &id).await {
                error = Some(err);
            }
        }
        let published = dispatches::publish(&self.pool, queue).await;
        error.map_or(published, Err)
    }

    async fn advance_one<Q: Queue>(&self, queue: &Q, id: &str) -> Result<(), ApiError> {
        let mut tx = self.pool.begin().await?;
        let row = sqlx::query_as::<_, (DbJson<Request>, String, i64, Option<String>, Option<DbJson<Schedule>>, i16, i16)>(
            "SELECT request, phase, (extract(epoch FROM created_at) * 1000)::bigint, upstream_traceparent, swarm_schedule, plan_round, wake_round
             FROM pika_review_workflows WHERE id = $1 AND phase = ANY($2) FOR UPDATE SKIP LOCKED",
        )
        .bind(id)
        .bind(&ACTIVE[..])
        .fetch_optional(&mut *tx)
        .await?;
        let mut terminal = None;
        if let Some((DbJson(mut request), phase, created, upstream, schedule, round, wake_round)) =
            row
        {
            request.upstream = upstream.as_deref().and_then(TraceParent::parse);
            let schedule = schedule.map(|value| value.0).unwrap_or_default();
            let transition = if phase == "cancelling" {
                revoke_stage_jobs(queue, id, &schedule, round, wake_round).await?;
                let waiting =
                    waiting_for_cleanup(&mut tx, queue, id, &schedule, round, wake_round).await?;
                Transition::at(if waiting { "cancelling" } else { "cancelled" })
            } else {
                let prompt = request.review_prompt();
                let resumed = if round > 0 {
                    Some(questions::prompt(&mut tx, id, &prompt).await?)
                } else {
                    None
                };
                match request
                    .advance(
                        &mut tx,
                        queue,
                        &phase,
                        &schedule,
                        round,
                        wake_round,
                        resumed.as_deref().unwrap_or(&prompt),
                    )
                    .await?
                {
                    Decision::Pending => Transition::at(&phase),
                    Decision::Planned(criteria) => Transition {
                        criteria: Some(criteria),
                        ..Transition::at("reviewing")
                    },
                    Decision::Ask(question) => {
                        question.save(&mut tx, id, round + 1).await?;
                        Transition::at("waiting")
                    }
                    Decision::Failed(message) => {
                        if phase == "reviewing" && wake_round > 0 {
                            revoke_stage_jobs(queue, id, &schedule, round, wake_round).await?;
                        }
                        Transition {
                            error: Some(message),
                            ..Transition::at("failed")
                        }
                    }
                    Decision::ReportsChecked {
                        verdicts,
                        no_reports,
                    } => {
                        let phase = if no_reports.is_some() {
                            "failed"
                        } else {
                            "synthesizing"
                        };
                        Transition {
                            verdicts: Some(verdicts),
                            error: no_reports.as_ref().map(|_| NO_VALID_REPORT),
                            criterion_results: no_reports,
                            ..Transition::at(phase)
                        }
                    }
                    Decision::Done {
                        partial,
                        findings,
                        criterion_results,
                        synthesis_summary,
                    } => Transition {
                        findings: Some(findings),
                        criterion_results: Some(criterion_results),
                        synthesis_summary,
                        ..Transition::at(if partial { "partial" } else { "completed" })
                    },
                }
            };
            let final_phase = transition.phase;
            if final_phase == "waiting" || !ACTIVE.contains(&final_phase) {
                dispatches::discard(&mut tx, id).await?;
            }
            let finished = save(&mut tx, id, transition).await?;
            if self.trace_sender.is_some()
                && final_phase != "waiting"
                && !ACTIVE.contains(&final_phase)
            {
                terminal = Some((
                    request,
                    schedule,
                    final_phase.to_owned(),
                    created,
                    finished,
                    round,
                    wake_round,
                ));
            }
        }
        tx.commit().await?;
        if let (
            Some(sender),
            Some((request, schedule, phase, created, finished, round, wake_round)),
        ) = (&self.trace_sender, terminal)
            && let Ok(spans) = trace::review(
                queue, &request, &schedule, &phase, created, finished, round, wake_round,
            )
            .await
        {
            let _ = sender.try_send(spans);
        }
        Ok(())
    }

    async fn cancel(&self, id: &str) -> Result<Option<(Schedule, i16, i16)>, ApiError> {
        let mut tx = self.pool.begin().await?;
        let schedule = begin_cancellation(&mut tx, id).await?;
        if schedule.is_none() {
            let phase = sqlx::query_scalar::<_, String>(
                "SELECT phase FROM pika_review_workflows WHERE id=$1",
            )
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(ApiError::NotFound)?;
            if phase != "cancelled" {
                return Err(ApiError::Conflict);
            }
        }
        tx.commit().await?;
        Ok(schedule)
    }
}

pub(super) async fn cancel_implementation_in(
    db: &mut PgConnection,
    id: &str,
) -> Result<(), ApiError> {
    begin_cancellation(db, id).await?;
    Ok(())
}

async fn begin_cancellation(
    db: &mut PgConnection,
    id: &str,
) -> Result<Option<(Schedule, i16, i16)>, ApiError> {
    let schedule = sqlx::query_as::<_, (Option<DbJson<Schedule>>, i16, i16)>(
            "UPDATE pika_review_workflows SET phase = 'cancelling', checked_at = '-infinity'
             WHERE id = $1 AND (phase = ANY($2) OR phase = 'waiting') RETURNING swarm_schedule, plan_round, wake_round",
        )
        .bind(id)
        .bind(&ACTIVE[..])
        .fetch_optional(&mut *db)
        .await?;
    if let Some((schedule, round, wake_round)) = schedule {
        dispatches::discard(db, id).await?;
        return Ok(Some((
            schedule.map(|value| value.0).unwrap_or_default(),
            round,
            wake_round,
        )));
    }
    Ok(None)
}

fn review_stages(schedule: &Schedule, round: i16, wake_round: i16) -> impl Iterator<Item = String> {
    (0..=round)
        .map(questions::plan_stage)
        .chain(
            schedule
                .stages()
                .filter(|stage| !matches!(*stage, "plan" | "synthesis"))
                .map(str::to_owned),
        )
        .chain((1..=wake_round).map(waits::stage))
        .chain(["synthesis".into()])
}

async fn revoke_stage_jobs<Q: Queue>(
    queue: &Q,
    id: &str,
    schedule: &Schedule,
    round: i16,
    wake_round: i16,
) -> Result<(), ApiError> {
    for stage in review_stages(schedule, round, wake_round) {
        queue.cancel(&child_id(id, &stage)).await?;
    }
    Ok(())
}

async fn waiting_for_cleanup<Q: Queue>(
    tx: &mut Transaction<'_, Postgres>,
    queue: &Q,
    id: &str,
    schedule: &Schedule,
    round: i16,
    wake_round: i16,
) -> Result<bool, ApiError> {
    let now = sqlx::query_scalar::<_, i64>(
        "SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint",
    )
    .fetch_one(&mut **tx)
    .await?;
    for stage in review_stages(schedule, round, wake_round) {
        if let Some(job) = queue.inspect(&child_id(id, &stage)).await?
            && job.attempts.iter().any(|attempt| {
                attempt.state == AttemptState::Cancelled
                    && attempt.cleanup_confirmed_at_ms.is_none()
                    && now
                        < attempt.expires_at_ms.max(
                            attempt.finished_at_ms.unwrap_or(attempt.expires_at_ms)
                                + CLEANUP_GRACE_MS,
                        )
            })
        {
            return Ok(true);
        }
    }
    Ok(false)
}

#[derive(Default)]
struct Transition<'a> {
    phase: &'a str,
    findings: Option<Vec<Finding>>,
    error: Option<&'static str>,
    verdicts: Option<ReportVerdicts>,
    criteria: Option<Vec<criteria::Criterion>>,
    criterion_results: Option<Vec<criteria::ResultEntry>>,
    synthesis_summary: Option<synthesis::Summary>,
}

impl<'a> Transition<'a> {
    fn at(phase: &'a str) -> Self {
        Self {
            phase,
            ..Self::default()
        }
    }
}

async fn save(
    tx: &mut Transaction<'_, Postgres>,
    id: &str,
    change: Transition<'_>,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "UPDATE pika_review_workflows SET phase=$2, findings=$3, error=$4,
         report_verdicts=COALESCE($5, report_verdicts), effective_criteria=COALESCE($6,effective_criteria),
         criterion_results=COALESCE($7,criterion_results), synthesis_summary=COALESCE($8,synthesis_summary),
         checked_at=clock_timestamp() WHERE id=$1
         RETURNING (extract(epoch FROM checked_at) * 1000)::bigint",
    )
    .bind(id)
    .bind(change.phase)
    .bind(change.findings.map(DbJson))
    .bind(change.error)
    .bind(change.verdicts.map(DbJson))
    .bind(change.criteria.map(DbJson))
    .bind(change.criterion_results.map(DbJson))
    .bind(change.synthesis_summary.map(DbJson))
    .fetch_one(&mut **tx)
    .await
}

enum Decision {
    Pending,
    Planned(Vec<criteria::Criterion>),
    Ask(questions::Question),
    Failed(&'static str),
    ReportsChecked {
        verdicts: ReportVerdicts,
        no_reports: Option<Vec<criteria::ResultEntry>>,
    },
    Done {
        partial: bool,
        findings: Vec<Finding>,
        criterion_results: Vec<criteria::ResultEntry>,
        synthesis_summary: Option<synthesis::Summary>,
    },
}

impl Request {
    pub(super) fn implementation_review(
        id: String,
        project: String,
        issue_id: Option<String>,
        revision: String,
        workflow: String,
        source_snapshot_sha256: String,
        patch: String,
        instructions: Value,
        upstream: TraceParent,
    ) -> Result<Self, ApiError> {
        Ok(Self {
            id,
            project,
            issue_id,
            revision,
            workflow: Some(workflow),
            source_snapshot_sha256: Some(source_snapshot_sha256),
            patch: Some(patch),
            prompt: "Review the linked implementation candidate.".into(),
            criteria: Vec::new(),
            task: Some(serde_json::from_value(instructions).map_err(|_| ApiError::Storage)?),
            retry_of: None,
            upstream: Some(upstream),
        })
    }

    fn authored_criteria(&self) -> &[String] {
        self.task
            .as_ref()
            .map_or(&self.criteria, |task| &task.criteria)
    }

    fn review_prompt(&self) -> String {
        if let Some(task) = &self.task {
            return task.render();
        }
        tasks::render_instructions(&self.prompt, &[], &self.criteria)
    }

    fn trace_id(&self) -> String {
        workflow_trace_id(&self.id, self.upstream.as_ref())
    }

    fn root_span_id(&self, trace: &str) -> String {
        crate::telemetry::span_id(trace, &format!("workflow:{}", self.id), 0)
    }

    fn validate(&self) -> Result<(), ApiError> {
        check_identifier(&self.id)?;
        check_identifier(&self.project)?;
        if let Some(issue) = &self.issue_id {
            check_identifier(issue)?;
        }
        if let Some(workflow) = &self.workflow {
            check_identifier(workflow)?;
        }
        if !review_snapshots::is_full_revision(&self.revision)
            || self.prompt.trim().is_empty()
            || self.prompt.len() > 8_192
            || self.patch.as_deref().is_some_and(|patch| {
                patch.trim().is_empty()
                    || serde_json::to_vec(patch).map_or(true, |bytes| bytes.len() > 900_000)
            })
        {
            return Err(ApiError::Invalid(
                "review requires a full Git revision and instructions within size limits",
            ));
        }
        if self.patch.is_none() && self.source_snapshot_sha256.is_none() {
            return Err(ApiError::Invalid(
                "review requires a patch or source snapshot",
            ));
        }
        Ok(())
    }

    fn job(&self, schedule: &Schedule, stage: &str, profile: &str, mut value: Value) -> Job {
        value["revision"] = json!(self.revision);
        value["version"] = json!(1);
        value["command"] = json!("review");
        if self.patch.is_none() {
            value["sourceOnly"] = json!(true);
        }
        let trace = self.trace_id();
        value["traceId"] = json!(trace);
        if self.upstream.is_some() {
            if questions::plan_round(stage).is_some() {
                value["parentSpanId"] = json!(self.root_span_id(&trace));
            }
            if let Some(parent) = value["parentSpanId"].as_str() {
                value["traceparent"] = json!(format!("00-{trace}-{parent}-01"));
            }
        }
        let source_snapshot = self
            .source_snapshot_sha256
            .as_ref()
            .filter(|_| PROFILES.contains(&profile));
        if let Some(sha256) = source_snapshot {
            value["sourceSnapshotSha256"] = json!(sha256);
        }
        let bytes = value.to_string();
        let sha256 = hex::encode(Sha256::digest(bytes.as_bytes()));
        let mut input =
            json!({"artifact":{"content_base64":STANDARD.encode(bytes), "sha256":sha256}});
        if let Some(sha256) = source_snapshot {
            input["sourceSnapshotSha256"] = json!(sha256);
        }
        if let Some(timeout_ms) = schedule.slot_timeout_ms(stage) {
            input["sandboxTimeoutMs"] = json!(timeout_ms);
        }
        if let Some(resources) = schedule.slot_resources(stage) {
            input["sandboxResources"] = json!(resources);
        }
        Job {
            id: child_id(&self.id, stage),
            project: self.project.clone(),
            profile: profile.into(),
            required_capabilities: schedule.job_capabilities(stage, profile, self.patch.is_none()),
            input,
            max_attempts: 3,
        }
    }

    async fn advance<Q: Queue>(
        &self,
        db: &mut PgConnection,
        queue: &Q,
        phase: &str,
        schedule: &Schedule,
        round: i16,
        wake_round: i16,
        prompt: &str,
    ) -> Result<Decision, ApiError> {
        let plan_protocol = &schedule.plan_protocol;
        let authored = self.authored_criteria();
        let may_propose = authored.is_empty() && plan_protocol.uses_briefs();
        let plan_stage = questions::plan_stage(round);
        let may_ask = phase == "planning"
            && plan_protocol.uses_briefs()
            && round < questions::MAX_ROUNDS;
        let pending = dispatches::pending(db, &self.id).await?;
        let plan_id = child_id(&self.id, &plan_stage);
        let plan = queue.inspect(&plan_id).await?;
        if phase == "planning" && plan.is_none() && !pending.contains(&plan_id) {
            let mut input = json!({"role":"orchestrator","phase":"plan","prompt":prompt});
            if schedule.durable_waits {
                input["waitCursor"] = json!(waits::cursor(db, &self.id).await?);
            }
            if !matches!(plan_protocol, PlanProtocol::Legacy) {
                input["workflow"] = json!(schedule.name);
                if schedule.uses_slots() {
                    input["workers"] = json!(schedule.assignments());
                }
                if plan_protocol.uses_briefs() {
                    input["structuredBriefs"] = json!(true);
                }
                if may_ask {
                    input["allowClarification"] = json!(true);
                }
                if may_propose {
                    input["proposeCriteria"] = json!(true);
                }
            }
            dispatches::stage(
                db,
                &self.id,
                self.job(schedule, &plan_stage, "orchestrator", input),
            )
            .await?;
            return Ok(Decision::Pending);
        }
        let Some(plan) = plan.filter(is_finished) else {
            return Ok(Decision::Pending);
        };
        if may_ask
            && let Some(output) = self.output(&plan)
            && let Ok([NamedPlanAction::Ask { question, reason }]) =
                <[NamedPlanAction; 1]>::deserialize(&output["actions"])
        {
            let question = questions::Question { question, reason };
            if question.valid() {
                if schedule.resume_session && !sessions::accept(db, &self.id, &plan, output).await?
                {
                    return Ok(Decision::Failed(SESSION_ERROR));
                }
                return Ok(Decision::Ask(question));
            }
        }
        let Some((plan_output, mut assignment)) = self
            .output(&plan)
            .and_then(|plan| planned_scopes(plan, schedule).map(|scopes| (plan, scopes)))
        else {
            return Ok(Decision::Failed(match plan_protocol {
                PlanProtocol::Legacy => PLAN_ERROR,
                _ => SWARM_PLAN_ERROR,
            }));
        };
        if phase == "planning" {
            if schedule.resume_session
                && !sessions::accept(db, &self.id, &plan, plan_output).await?
            {
                return Ok(Decision::Failed(SESSION_ERROR));
            }
            if let Some(wait) = assignment.wait.take() {
                let issued = if schedule.durable_waits {
                    waits::cursor(db, &self.id).await?
                } else {
                    0
                };
                if !schedule.durable_waits
                    || !waits::register(db, &self.id, 1, issued, &schedule.workers, wait).await?
                {
                    return Ok(Decision::Failed(WAIT_ERROR));
                }
            }
        }
        let plan = plan_output;
        let effective = if may_propose {
            &assignment.proposed
        } else {
            authored
        };
        let criteria = criteria::enumerate(effective);
        let structured_criteria = plan_protocol.uses_briefs()
            && !criteria.is_empty()
            && criteria::valid(effective);

        let awaiting = if phase == "reviewing" && wake_round > 0 {
            waits::active(db, &self.id, wake_round).await?
        } else {
            None
        };
        let mut workers = Vec::with_capacity(schedule.workers.len());
        for slot in &schedule.workers {
            let id = child_id(&self.id, slot);
            let job = queue.inspect(&id).await?;
            workers.push((job, pending.contains(&id)));
        }
        if matches!(phase, "planning" | "reviewing") {
            let occupied = workers
                .iter()
                .filter(|(job, pending)| job.as_ref().map_or(*pending, |job| !is_finished(job)))
                .count();
            let mut available = schedule.concurrency.saturating_sub(occupied);
            for (slot, (job, waiting)) in schedule.workers.iter().zip(&workers) {
                if available == 0 {
                    break;
                }
                if job.is_some() || *waiting {
                    continue;
                }
                let profile = schedule.agent(slot);
                let (_, worker_instructions) = assignment
                    .scopes
                    .iter()
                    .find(|(name, _)| name == slot)
                    .ok_or(ApiError::Storage)?;
                let parent = delegation_span(plan, plan_protocol, slot)
                    .map(|span| &span["spanId"])
                    .unwrap_or(&plan["span"]["spanId"]);
                let mut input = json!({
                    "role":"reviewer","profile":profile,
                    "prompt":format!("{prompt}\n\n{worker_instructions}"),"parentSpanId":parent,
                });
                if let Some(patch) = &self.patch {
                    input["patch"] = json!(patch);
                }
                if structured_criteria {
                    input["criteria"] = json!(criteria);
                }
                dispatches::stage(db, &self.id, self.job(schedule, slot, profile, input)).await?;
                available -= 1;
            }
        }
        if phase == "planning" {
            return Ok(Decision::Planned(criteria));
        }

        let synthesis = if phase == "synthesizing" {
            let Some(job) = finished(queue, &self.id, "synthesis").await? else {
                return Ok(Decision::Pending);
            };
            Some(job)
        } else {
            None
        };
        if awaiting.is_none()
            && workers
                .iter()
                .any(|(job, _)| !job.as_ref().is_some_and(is_finished))
        {
            return Ok(Decision::Pending);
        }
        let source = if self.patch.is_none()
            && workers.iter().any(|(job, _)| {
                job.as_ref()
                    .is_some_and(|job| job.state == JobState::Succeeded)
            }) {
            let sha256 = self
                .source_snapshot_sha256
                .as_deref()
                .ok_or(ApiError::Storage)?;
            Some(
                review_snapshots::SnapshotLines::load(db, &self.project, &self.revision, sha256)
                    .await?,
            )
        } else {
            None
        };
        let changed = self
            .patch
            .as_deref()
            .filter(|_| plan_protocol.uses_briefs())
            .map(ChangedLines::from_patch);
        if let Some(wait) = awaiting {
            let mut completed = Vec::new();
            for (slot, (job, _)) in schedule.workers.iter().zip(&workers) {
                if let Some(job) = job.as_ref().filter(|job| is_finished(job)) {
                    let state = json!(job.state);
                    let mut event = json!({"kind":"child_result","slot":slot,"state":state});
                    if let Ok(CheckedReport { report, .. }) = self.review_report(
                        job,
                        schedule.agent(slot),
                        changed.as_ref(),
                        source.as_ref(),
                        schedule.grounded_synthesis,
                    ) {
                        let report = json!({"profile":report["profile"],"evidence":report["evidence"],"findings":report["findings"]});
                        if report.to_string().len() <= MAX_REPORT_BYTES {
                            event["report"] = report;
                        }
                    }
                    let finished_at = job
                        .attempts
                        .last()
                        .and_then(|attempt| attempt.finished_at_ms);
                    let cursor =
                        waits::record(db, &self.id, &format!("child:{slot}"), finished_at, event)
                            .await?;
                    completed.push(json!({"slot":slot,"state":state,"cursor":cursor}));
                }
            }
            if let Some(decision) = self
                .advance_wait(
                    db,
                    queue,
                    schedule,
                    prompt,
                    wake_round,
                    wait,
                    completed,
                    &plan["span"]["spanId"],
                )
                .await?
            {
                return Ok(decision);
            }
        }

        let Some(mut slots) = schedule
            .workers
            .iter()
            .zip(workers)
            .map(|(slot, (worker, _))| worker.filter(is_finished).map(|worker| (slot, worker)))
            .collect::<Option<Vec<_>>>()
        else {
            return Ok(Decision::Pending);
        };
        if !schedule.uses_slots() {
            slots.sort_by_key(|(slot, _)| slot.as_str());
        }
        let mut reports = Vec::new();
        let mut assessments = Vec::new();
        let mut failures = Vec::new();
        let mut verdicts = ReportVerdicts::new();
        let mut ledger = synthesis::Ledger::default();
        for (slot, worker) in slots {
            if worker.state != JobState::Succeeded {
                failures.push(slot);
                continue;
            }
            match self.review_report(
                &worker,
                schedule.agent(slot),
                changed.as_ref(),
                source.as_ref(),
                schedule.grounded_synthesis,
            ) {
                Ok(checked) => {
                    let mut report = checked.report.into_owned();
                    if let Some(entries) = checked.assessments {
                        assessments.push((slot.clone(), entries.clone()));
                        if let Some(fields) = report.as_object_mut() {
                            fields.remove("assessments");
                        }
                    }
                    if schedule.uses_slots() {
                        report["slot"] = json!(slot);
                    }
                    if schedule.grounded_synthesis {
                        ledger.record(slot, findings(&report).ok_or(ApiError::Storage)?);
                    }
                    reports.push(report);
                    verdicts.insert(slot.clone(), ReportVerdict::Accepted);
                }
                Err(verdict) => {
                    failures.push(slot);
                    verdicts.insert(slot.clone(), verdict);
                }
            }
        }
        let lines = source
            .as_ref()
            .map(|source| source as &dyn LineEvidence)
            .or_else(|| changed.as_ref().map(|changed| changed as &dyn LineEvidence));
        let criterion_results = criteria::settle(&criteria, &assessments, lines);
        if reports.is_empty() {
            return Ok(if phase == "reviewing" {
                Decision::ReportsChecked {
                    verdicts,
                    no_reports: Some(criterion_results),
                }
            } else {
                Decision::Failed(NO_VALID_REPORT)
            });
        }
        let grounded = schedule
            .grounded_synthesis
            .then(|| ledger.grounded(&failures, &criterion_results));
        if phase == "reviewing" {
            let wake_span = self.wake_span(queue, wake_round).await?;
            let parent = wake_span.as_ref().unwrap_or(&plan["span"]["spanId"]);
            let mut input = json!({
                "role":"orchestrator","phase":"synthesize","prompt":prompt,
                "reports":reports,"parentSpanId":parent,
            });
            if structured_criteria {
                input["criterionResults"] = json!(criterion_results);
            }
            if let Some(grounded) = grounded {
                grounded.add_input(&mut input);
            }
            if schedule.uses_slots() {
                input["workflow"] = json!(schedule.name);
                input["workers"] = json!(schedule.assignments());
                input["failedSlots"] = json!(failures);
            } else {
                input["failedProfiles"] = json!(failures);
            }
            let synthesis_id = child_id(&self.id, "synthesis");
            if !pending.contains(&synthesis_id) && queue.inspect(&synthesis_id).await?.is_none() {
                dispatches::stage(
                    db,
                    &self.id,
                    self.job(schedule, "synthesis", "orchestrator", input),
                )
                .await?;
            }
            return Ok(Decision::ReportsChecked {
                verdicts,
                no_reports: None,
            });
        }

        let synthesis = synthesis.ok_or(ApiError::Storage)?;
        let Some(output) = self.output(&synthesis) else {
            return Ok(Decision::Failed(SYNTHESIS_ERROR));
        };
        let result = match grounded {
            Some(grounded) => grounded
                .settle(&output["actions"])
                .map(|(findings, summary)| (findings, Some(summary))),
            None => synthesis::legacy_findings(&output["actions"], &reports)
                .map(|findings| (findings, None)),
        };
        let Some((findings, synthesis_summary)) = result else {
            return Ok(Decision::Failed(SYNTHESIS_ERROR));
        };
        if schedule.resume_session && !sessions::accept(db, &self.id, &synthesis, output).await? {
            return Ok(Decision::Failed(SESSION_ERROR));
        }
        Ok(Decision::Done {
            partial: !failures.is_empty(),
            findings,
            criterion_results,
            synthesis_summary,
        })
    }

    async fn advance_wait<Q: Queue>(
        &self,
        db: &mut PgConnection,
        queue: &Q,
        schedule: &Schedule,
        prompt: &str,
        round: i16,
        wait: waits::Awaiting,
        completed: Vec<Value>,
        parent: &Value,
    ) -> Result<Option<Decision>, ApiError> {
        let stage = waits::stage(round);
        let Some(cursor) = wait.event_cursor else {
            if let Some((cursor, event)) = waits::select_event(db, &self.id, round, wait).await? {
                let prior = self.wake_span(queue, round - 1).await?;
                let input = json!({"role":"orchestrator","phase":"wake","workflow":schedule.name,
                    "workers":schedule.assignments(),"prompt":prompt,"waitCursor":cursor,"event":event,
                    "completed":completed,"mayWait":round < waits::MAX_ROUNDS,
                    "parentSpanId":prior.as_ref().unwrap_or(parent)});
                dispatches::stage(
                    db,
                    &self.id,
                    self.job(schedule, &stage, "orchestrator", input),
                )
                .await?;
            }
            return Ok(Some(Decision::Pending));
        };
        let Some(job) = finished(queue, &self.id, &stage).await? else {
            return Ok(Some(Decision::Pending));
        };
        let Some(output) = self.output(&job) else {
            return Ok(Some(Decision::Failed(WAIT_ERROR)));
        };
        let Ok([action]) = <[waits::Action; 1]>::deserialize(&output["actions"]) else {
            return Ok(Some(Decision::Failed(WAIT_ERROR)));
        };
        if !sessions::accept(db, &self.id, &job, output).await? {
            return Ok(Some(Decision::Failed(SESSION_ERROR)));
        }
        match action {
            waits::Action::Wait(condition) => {
                if !waits::register(
                    db,
                    &self.id,
                    round + 1,
                    cursor,
                    &schedule.workers,
                    condition,
                )
                .await?
                {
                    return Ok(Some(Decision::Failed(WAIT_ERROR)));
                }
                waits::handled(db, &self.id, round).await?;
                Ok(Some(Decision::Pending))
            }
            waits::Action::Continue => {
                waits::handled(db, &self.id, round).await?;
                Ok(None)
            }
        }
    }

    async fn wake_span<Q: Queue>(&self, queue: &Q, round: i16) -> Result<Option<Value>, ApiError> {
        if round == 0 {
            return Ok(None);
        }
        let wake = finished(queue, &self.id, &waits::stage(round)).await?;
        Ok(wake
            .as_ref()
            .and_then(|job| self.output(job))
            .map(|output| output["span"]["spanId"].clone()))
    }

    fn review_report<'a>(
        &self,
        worker: &'a JobSnapshot,
        profile: &str,
        changed: Option<&ChangedLines<'_>>,
        source: Option<&review_snapshots::SnapshotLines>,
        grounded_synthesis: bool,
    ) -> Result<CheckedReport<'a>, ReportVerdict> {
        let report = self
            .output(worker)
            .map(|output| &output["report"])
            .filter(|report| report["profile"] == profile && report["evidence"].is_array())
            .ok_or(ReportVerdict::InvalidReport)?;
        let assessments = report.get("assessments");
        if self.patch.is_none() || grounded_synthesis {
            let report = SourceReport::parse(report).ok_or(ReportVerdict::InvalidReport)?;
            if grounded_synthesis && report.findings.len() > synthesis::MAX_FINDINGS_PER_WORKER {
                return Err(ReportVerdict::InvalidReport);
            }
            let lines = source
                .map(|source| source as &dyn LineEvidence)
                .or_else(|| changed.map(|changed| changed as &dyn LineEvidence));
            if !lines.is_some_and(|lines| report.supported_by(lines)) {
                return Err(ReportVerdict::UnsupportedCitation);
            }
            return Ok(CheckedReport {
                report: Cow::Owned(json!(report)),
                assessments: assessments.filter(|entries| entries.to_string().len() <= 16 * 1024),
            });
        }
        let findings = findings(report).ok_or(ReportVerdict::InvalidReport)?;
        if changed.is_some_and(|changed| !changed.supports(&report["evidence"], &findings)) {
            return Err(ReportVerdict::UnsupportedCitation);
        }
        Ok(CheckedReport {
            report: Cow::Borrowed(report),
            assessments,
        })
    }

    fn output<'a>(&self, snapshot: &'a JobSnapshot) -> Option<&'a Value> {
        let output = snapshot.attempts.last()?.output.as_ref()?;
        (snapshot.state == JobState::Succeeded
            && output["artifactSha256"] == snapshot.job.input["artifact"]["sha256"]
            && snapshot
                .job
                .input
                .get("sourceSnapshotSha256")
                .is_none_or(|sha256| output.get("sourceSnapshotSha256") == Some(sha256))
            && output["revision"] == self.revision
            && output["span"]["traceId"] == self.trace_id()
            && output["span"]["spanId"].as_str().is_some_and(valid_span)
            && output["sessionId"]
                .as_str()
                .is_some_and(|id| !id.is_empty()))
        .then_some(output)
    }
}

fn findings(report: &Value) -> Option<Vec<Finding>> {
    let findings: Vec<Finding> = serde_json::from_value(report["findings"].clone()).ok()?;
    findings
        .iter()
        .all(|f| {
            !f.file.is_empty()
                && f.line > 0
                && !f.message.is_empty()
                && matches!(f.severity.as_str(), "info" | "warning" | "error")
        })
        .then_some(findings)
}

fn valid_span(id: &str) -> bool {
    valid_trace_id(id, 16)
}

fn valid_trace_id(id: &str, width: usize) -> bool {
    id.len() == width && !id.bytes().all(|b| b == b'0') && id.bytes().all(lower_hex)
}

fn lower_hex(byte: u8) -> bool {
    byte.is_ascii_digit() || matches!(byte, b'a'..=b'f')
}

pub(super) struct TraceParent {
    pub(super) trace: String,
    pub(super) parent: String,
    pub(super) flags: u8,
}

impl TraceParent {
    pub(super) fn parse(header: &str) -> Option<Self> {
        let mut fields = header.split('-');
        let (Some("00"), Some(trace), Some(parent), Some(flags), None) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            return None;
        };
        if !valid_trace_id(trace, 32)
            || !valid_span(parent)
            || flags.len() != 2
            || !flags.bytes().all(lower_hex)
        {
            return None;
        }
        Some(Self {
            trace: trace.into(),
            parent: parent.into(),
            flags: u8::from_str_radix(flags, 16).ok()?,
        })
    }

    pub(super) fn header(&self) -> String {
        format!("00-{}-{}-{:02x}", self.trace, self.parent, self.flags)
    }

    pub(super) fn from_headers(headers: &HeaderMap) -> Option<Self> {
        let mut values = headers.get_all("traceparent").iter();
        let value = values.next()?.to_str().ok()?;
        if values.next().is_some() {
            return None;
        }
        Self::parse(value)
    }
}

fn valid_brief(fields: &[&str]) -> bool {
    fields.iter().all(|field| !field.trim().is_empty())
        && fields.iter().map(|field| field.len()).sum::<usize>() <= 4_000
}

struct PlanAssignment {
    scopes: Vec<(String, String)>,
    proposed: Vec<String>,
    wait: Option<waits::Condition>,
}

fn planned_scopes(plan: &Value, schedule: &Schedule) -> Option<PlanAssignment> {
    let actions = &plan["actions"];
    let mut proposed = Vec::new();
    let mut wait = None;
    let scopes = match &schedule.plan_protocol {
        PlanProtocol::Legacy => {
            let [
                PlanAction::Delegate {
                    profile: first,
                    scope: first_scope,
                },
                PlanAction::Delegate {
                    profile: second,
                    scope: second_scope,
                },
                PlanAction::Wait,
            ] = <[PlanAction; 3]>::deserialize(actions).ok()?
            else {
                return None;
            };
            vec![(first, first_scope), (second, second_scope)]
        }
        protocol => {
            let [
                NamedPlanAction::Swarm {
                    workflow,
                    workers,
                    proposed_criteria,
                    wait: condition,
                },
            ] = <[NamedPlanAction; 1]>::deserialize(actions).ok()?
            else {
                return None;
            };
            if workflow != schedule.name {
                return None;
            }
            wait = condition;
            if let Some(items) = proposed_criteria {
                if items.is_empty() || !criteria::valid(&items) {
                    return None;
                }
                proposed = items;
            }
            workers
                .into_iter()
                .map(|worker| worker.instructions(protocol))
                .collect::<Option<Vec<_>>>()?
        }
    };
    let mut seen = std::collections::HashSet::new();
    (scopes.len() == schedule.workers.len()
        && scopes.iter().all(|(slot, instructions)| {
            schedule.workers.contains(slot)
                && seen.insert(slot)
                && (schedule.plan_protocol.uses_briefs() || valid_brief(&[instructions]))
        }))
    .then_some(PlanAssignment {
        scopes,
        proposed,
        wait,
    })
}

fn delegation_span<'a>(
    plan: &'a Value,
    protocol: &PlanProtocol,
    profile: &str,
) -> Option<&'a Value> {
    plan["toolEvents"]
        .as_array()?
        .iter()
        .find(|tool| {
            let matches_tool = match protocol {
                PlanProtocol::Legacy => {
                    tool["name"] == "delegate" && tool["request"]["profile"] == profile
                }
                _ => tool["name"] == "swarm",
            };
            matches_tool
                && tool["ok"] == true
                && tool["span"]["traceId"] == plan["span"]["traceId"]
                && tool["span"]["parentSpanId"] == plan["span"]["spanId"]
                && tool["span"]["spanId"].as_str().is_some_and(valid_span)
        })
        .map(|tool| &tool["span"])
}

fn workflow_trace_id(workflow: &str, upstream: Option<&TraceParent>) -> String {
    upstream.map_or_else(
        || hex::encode(&Sha256::digest(format!("pika-review-trace:{workflow}"))[..16]),
        |context| context.trace.clone(),
    )
}

fn child_id(workflow: &str, stage: &str) -> String {
    format!(
        "{CHILD_PREFIX}{}{stage}",
        hex::encode(Sha256::digest(workflow))
    )
}

pub(super) async fn review_job_run(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
    job: &str,
) -> Result<Option<String>, sqlx::Error> {
    let Some((digest, stage)) = job
        .strip_prefix(CHILD_PREFIX)
        .and_then(|suffix| suffix.split_at_checked(64))
    else {
        return Ok(None);
    };
    let row = sqlx::query_as::<_, (String, Option<DbJson<Schedule>>, i16, i16)>(
        "SELECT id, swarm_schedule, plan_round, wake_round FROM pika_review_workflows WHERE encode(sha256(id::bytea),'hex') = $1 AND request->>'project' = $2",
    ).bind(digest).bind(project).fetch_optional(&mut **tx).await?;
    Ok(row.and_then(|(id, schedule, round, wake_round)| {
        review_stages(
            &schedule.map(|value| value.0).unwrap_or_default(),
            round,
            wake_round,
        )
        .any(|valid| valid == stage)
        .then_some(id)
    }))
}

async fn finished<Q: Queue>(
    queue: &Q,
    id: &str,
    stage: &str,
) -> Result<Option<JobSnapshot>, ApiError> {
    let job = queue.inspect(&child_id(id, stage)).await?;
    Ok(job.filter(is_finished))
}

fn is_finished(job: &JobSnapshot) -> bool {
    matches!(
        job.state,
        JobState::Succeeded | JobState::Failed | JobState::Cancelled
    )
}

#[derive(Deserialize)]
pub(super) struct StandaloneRequest {
    #[serde(flatten)]
    review: Request,
    #[serde(default)]
    skills: ProjectSkills,
    #[serde(default)]
    sandbox: ProjectSandbox,
}

pub(super) async fn submit<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    headers: HeaderMap,
    Json(input): Json<StandaloneRequest>,
) -> Reply {
    if !input.skills.is_empty() {
        return Err(ApiError::Invalid(
            "skill selection is only supported for implementation tasks",
        ));
    }
    if !input.sandbox.is_empty() {
        return Err(ApiError::Invalid(
            "project sandbox restrictions are only supported for implementation tasks",
        ));
    }
    let mut request = input.review;
    request.task = None;
    request.retry_of = None;
    let created = submit_review(&central, &headers, &mut request).await?;
    Ok((
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(json!({"id":request.id})),
    )
        .into_response())
}

async fn submit_review<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    request: &mut Request,
) -> Result<bool, ApiError> {
    match central.workspace_access(headers)? {
        WorkspaceAccess::Administrator => request.upstream = TraceParent::from_headers(headers),
        WorkspaceAccess::Operator if request.issue_id.is_none() => {
            return Err(ApiError::Invalid("operator reviews require an issue"));
        }
        WorkspaceAccess::Operator => {}
    }
    if request.task.is_some() && request.issue_id.is_none() {
        check_identifier(&request.project)?;
        crate::workspace::require_project(central.reviews.pool(), &request.project).await?;
    }
    if request
        .id
        .starts_with(crate::implementation_tasks::ID_PREFIX)
        && !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM pika_review_workflows WHERE id=$1)",
        )
        .bind(&request.id)
        .fetch_one(central.reviews.pool())
        .await?
    {
        return Err(ApiError::Invalid(
            "review identifier uses the implementation namespace",
        ));
    }
    central.reviews.submit(request).await
}

pub async fn get<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    Ok(Json(review_detail(&central, &headers, &id, false).await?).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RetryRequest {
    request_id: String,
}

fn retryable_phase(phase: &str) -> bool {
    matches!(phase, "failed" | "partial")
}

pub(super) async fn retry<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, issue, id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(input): Json<RetryRequest>,
) -> Reply {
    central.workspace_access(&headers)?;
    for identifier in [&project, &issue, &id, &input.request_id] {
        check_identifier(identifier)?;
    }
    if input.request_id.len() > 64 {
        return Err(ApiError::Invalid("requestId must contain at most 64 characters"));
    }
    let (DbJson(mut request), phase, implementation_review) =
        sqlx::query_as::<_, (DbJson<Request>, String, bool)>(
            "SELECT request, phase, EXISTS (
                SELECT 1 FROM pika_implementation_remote_reviews WHERE review_id = workflow.id
             )
             FROM pika_review_workflows workflow
             WHERE id = $1 AND issue_project = $2 AND issue_id = $3",
        )
        .bind(&id)
        .bind(&project)
        .bind(&issue)
        .fetch_optional(central.reviews.pool())
        .await?
        .ok_or(ApiError::NotFound)?;
    if implementation_review || !retryable_phase(&phase) {
        return Err(ApiError::Conflict);
    }
    request.id = format!("task-{}", input.request_id);
    request.retry_of = Some(id);
    let created = central.reviews.submit(&request).await?;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(json!({"id":request.id}))).into_response())
}

pub(super) async fn workflows<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    crate::workspace::require_project(central.reviews.pool(), &project).await?;
    let workflows: Vec<_> = central.reviews.swarm.names(&project).collect();
    Ok(Json(json!({"workflows":workflows})).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkflowCoverageQuery {
    #[serde(default)]
    source_only: bool,
}

#[derive(Serialize)]
struct UncoveredStage<'a> {
    stage: &'a str,
    profile: &'a str,
    capabilities: Vec<String>,
    #[serde(rename = "modelCheckFailed", skip_serializing_if = "std::ops::Not::not")]
    model_check_failed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum WorkerWait {
    NoOnlineWorkers,
    NoMatchingWorker,
    ModelCheckFailed,
    MatchingWorkersBusy,
    CentralCapacity,
    AwaitingClaim,
}

fn matches_review(worker: &OnlineWorker, profile: &str, capabilities: &[String]) -> bool {
    worker.profiles.get(profile).is_some_and(|advertised| {
        capabilities.iter().all(|required| advertised.contains(required))
    })
}

struct ReviewWorkerAvailability {
    online: Vec<OnlineWorker>,
    occupied: BTreeMap<String, BTreeSet<String>>,
    central_full: bool,
}

impl ReviewWorkerAvailability {
    async fn load<Q: Queue>(central: &Central<Q>, project: &str) -> Result<Self, ApiError> {
        let online = central.registry.online_workers(project, central.ttl).await?;
        let devices = online
            .iter()
            .map(|worker| worker.device.as_str())
            .collect::<BTreeSet<_>>();
        let mut occupied = BTreeMap::<String, BTreeSet<String>>::new();
        if !devices.is_empty() {
            let device_ids = devices.into_iter().collect::<Vec<_>>();
            for (device, worker, _) in central.queue.active_workers(&device_ids, project).await? {
                occupied.entry(device).or_default().insert(worker);
            }
        }
        let central_full = !online.is_empty()
            && central.live_execution_slots().await?.shared_remaining == 0;
        Ok(Self {
            online,
            occupied,
            central_full,
        })
    }

    fn wait(&self, profile: &str, capabilities: &[String]) -> WorkerWait {
        if self.online.is_empty() {
            return WorkerWait::NoOnlineWorkers;
        }
        let mut matching = self.online.iter()
            .filter(|worker| matches_review(worker, profile, capabilities))
            .peekable();
        if matching.peek().is_none() {
            return WorkerWait::NoMatchingWorker;
        }
        let mut ready = matching.filter(|worker| worker.can_run(profile)).peekable();
        if ready.peek().is_none() {
            WorkerWait::ModelCheckFailed
        } else if ready.any(|worker| self.occupied.get(&worker.device).is_none_or(|active| {
            active.len() < worker.capacity as usize && !active.contains(&worker.id)
        })) {
            if self.central_full {
                WorkerWait::CentralCapacity
            } else {
                WorkerWait::AwaitingClaim
            }
        } else {
            WorkerWait::MatchingWorkersBusy
        }
    }
}

pub(super) async fn workflow_coverage<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path((project, workflow)): Path<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<WorkflowCoverageQuery>,
) -> Reply {
    central.workspace_access(&headers)?;
    check_identifier(&project)?;
    check_identifier(&workflow)?;
    crate::workspace::require_project(central.reviews.pool(), &project).await?;
    let schedule = central
        .reviews
        .swarm
        .schedule(&workflow, &project)
        .ok_or(ApiError::NotFound)?;
    let workers = central
        .registry
        .online_workers(&project, central.ttl)
        .await?;
    let missing: Vec<_> = schedule
        .stages()
        .filter_map(|stage| {
            let profile = match stage {
                "plan" | "synthesis" => "orchestrator",
                slot => schedule.agent(slot),
            };
            let capabilities = schedule.job_capabilities(stage, profile, query.source_only);
            let mut matching = workers.iter()
                .filter(|worker| matches_review(worker, profile, &capabilities))
                .peekable();
            let has_match = matching.peek().is_some();
            if matching.any(|worker| worker.can_run(profile)) {
                None
            } else {
                Some(UncoveredStage { stage, profile, capabilities, model_check_failed: has_match })
            }
        })
        .collect();
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "onlineWorkers": workers.len(),
            "missing": missing,
            "supportedMode": schedule.fits_capabilities(query.source_only),
        })),
    )
        .into_response())
}

fn public_review_attempts(
    job: &JobSnapshot,
    verdict: Option<&ReportVerdict>,
    redact_output: bool,
) -> Vec<Value> {
    let accepted = matches!(verdict, Some(ReportVerdict::Accepted));
    job.attempts
        .iter()
        .enumerate()
        .map(|(index, attempt)| {
            let mut public = json!(attempt);
            if redact_output {
                public["output"] = (accepted && index + 1 == job.attempts.len())
                    .then(|| {
                        attempt
                            .output
                            .as_ref()?
                            .get("report")
                            .and_then(SourceReport::parse)
                    })
                    .flatten()
                    .map_or(Value::Null, |report| json!({"report":report}));
            }
            if attempt.state == AttemptState::Failed
                && let Some(failure @ ("model_rate_missing" | "model_provider_unauthorized")) =
                    attempt
                        .output
                        .as_ref()
                        .and_then(|output| output["modelFailure"].as_str())
            {
                public["modelFailure"] = json!(failure);
            }
            public
        })
        .collect()
}

async fn review_detail<Q: Queue>(
    central: &Central<Q>,
    headers: &HeaderMap,
    id: &str,
    task_view: bool,
) -> Result<Value, ApiError> {
    let access = central.workspace_access(headers)?;
    check_identifier(id)?;
    let (
        project,
        issue,
        revision,
        prompt,
        phase,
        findings,
        error,
        upstream,
        schedule,
        task,
        snapshot,
        report_verdicts,
        round,
        wake_round,
        review_data,
        progress,
    ) = sqlx::query_as::<
        _,
        (
            String,
            Option<String>,
            String,
            String,
            String,
            Option<DbJson<Vec<Finding>>>,
            Option<String>,
            Option<String>,
            Option<DbJson<Schedule>>,
            Option<DbJson<tasks::Instructions>>,
            Option<String>,
            Option<DbJson<ReportVerdicts>>,
            i16,
            i16,
            DbJson<questions::Details>,
            DbJson<Value>,
        ),
    >(
        "SELECT request->>'project', request->>'issueId', request->>'revision',
                COALESCE(request->'task'->>'outcome', request->>'prompt'),
                phase, findings, error, upstream_traceparent, swarm_schedule, request->'task',
                request->>'sourceSnapshotSha256', report_verdicts, plan_round, wake_round, history.details,
                jsonb_build_object('sourceOnly', NOT (request ? 'patch'), 'synthesisSummary', synthesis_summary,
                    'retryOf', request->>'retryOf',
                    'implementationReview', EXISTS (SELECT 1 FROM pika_implementation_remote_reviews
                        WHERE review_id = workflow.id),
                    'authored', COALESCE(request->'task'->'criteria',request->'criteria','[]'::jsonb),
                    'effective', effective_criteria, 'results', criterion_results,
                    'waitingOn', (SELECT jsonb_build_object('stage', 'wake.r' || round, 'slot', slot,
                        'deadlineMs', (extract(epoch FROM due_at) * 1000)::bigint)
                        FROM pika_review_waits
                        WHERE workflow_id=workflow.id AND round=workflow.wake_round AND event_cursor IS NULL
                        AND workflow.phase='reviewing'))
         FROM pika_review_workflows workflow
         CROSS JOIN LATERAL (
             SELECT jsonb_build_object(
                 'pending', (jsonb_agg(document) FILTER (WHERE workflow.phase='waiting' AND round=workflow.plan_round+1 AND answer IS NULL))->0,
                 'answered', COALESCE(jsonb_agg(document ORDER BY round) FILTER (WHERE answer IS NOT NULL),'[]'::jsonb),
                 'history', COALESCE(jsonb_agg(document ORDER BY round),'[]'::jsonb)) AS details
             FROM (
                 SELECT round, answer, jsonb_strip_nulls(jsonb_build_object('id', 'question-' || round,
                        'question', question, 'reason', reason, 'answer', answer)) AS document
                 FROM pika_review_questions WHERE workflow_id=workflow.id
             ) questions
         ) history WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    if access == WorkspaceAccess::Operator {
        require_review_issue(central.reviews.pool(), &project, issue.as_deref()).await?;
    }
    let DbJson(questions::Details { pending, answered, history }) = review_data;
    let source_only = progress.0["sourceOnly"] == true;
    let mut stages = serde_json::Map::new();
    let cancelled = phase == "cancelled";
    let mut cleanup_required = false;
    let mut cleanup_unconfirmed = false;
    let schedule = schedule.map(|value| value.0).unwrap_or_default();
    let stage_order: Vec<_> = review_stages(&schedule, round, wake_round).collect();
    let available_transcripts = if schedule.record_worker_transcripts {
        transcript::available(central.reviews.pool(), id).await?
    } else {
        Default::default()
    };
    let mut workers = None;
    for stage in &stage_order {
        if let Some(job) = central.queue.inspect(&child_id(id, stage)).await? {
            if cancelled {
                for attempt in &job.attempts {
                    if matches!(
                        attempt.state,
                        AttemptState::Cancelled | AttemptState::Expired
                    ) {
                        cleanup_required = true;
                        cleanup_unconfirmed |= attempt.cleanup_confirmed_at_ms.is_none();
                    }
                }
            }
            let verdict = report_verdicts
                .as_ref()
                .and_then(|verdicts| verdicts.0.get(stage));
            let attempts =
                public_review_attempts(&job, verdict, source_only || schedule.grounded_synthesis);
            let mut detail = json!({"id":job.job.id,"profile":job.job.profile,"state":job.state,"attempts":attempts});
            if job.state == JobState::Queued
                && matches!(phase.as_str(), "planning" | "reviewing" | "synthesizing")
            {
                if workers.is_none() {
                    workers = Some(ReviewWorkerAvailability::load(central, &project).await?);
                }
                if let Some(workers) = &workers {
                    detail["workerWait"] = json!({
                        "state": workers.wait(&job.job.profile, &job.job.required_capabilities),
                        "profile": job.job.profile,
                        "requiredCapabilities": job.job.required_capabilities,
                    });
                }
            }
            if let Some(verdict) = verdict {
                detail["reportVerdict"] = json!(verdict);
            }
            let accepted = matches!(verdict, Some(ReportVerdict::Accepted));
            if let Some((attempt, session_id)) = transcript::published_attempt(&job, accepted)
                && available_transcripts
                    .iter()
                    .any(|(slot, generation, session)| {
                        slot == stage
                            && *generation == attempt.key.generation
                            && session == session_id
                    })
                && let Some(last) = detail["attempts"]
                    .as_array_mut()
                    .and_then(|attempts| attempts.last_mut())
            {
                last["transcriptAvailable"] = json!(true);
            }
            stages.insert(stage.clone(), detail);
        }
    }
    let cancellation_cleanup = cancelled.then_some(if cleanup_unconfirmed {
        "unconfirmed"
    } else if cleanup_required {
        "confirmed"
    } else {
        "not_required"
    });
    let mut result = json!({
        "id":id,"project":project,"issueId":issue,"revision":revision,"prompt":prompt,"workflow":schedule.name,
        "traceId":workflow_trace_id(id, upstream.as_deref().and_then(TraceParent::parse).as_ref()),"phase":phase,
        "findings":findings.map(|value|value.0),"error":error,"stages":stages,"stageOrder":stage_order,
        "cancellationCleanup":cancellation_cleanup,"question":pending,"clarifications":answered,"questionHistory":history,
        "criteria":progress.0["authored"],"effectiveCriteria":progress.0["effective"],"criterionResults":progress.0["results"],
        "waitingOn":progress.0["waitingOn"],
    });
    if task_view || snapshot.is_some() {
        result["sourceSnapshotSha256"] = json!(snapshot);
    }
    if source_only {
        result["sourceOnly"] = json!(true);
    }
    if let Some(original) = progress.0["retryOf"].as_str() {
        result["retryOf"] = json!(original);
    }
    if issue.is_some() && retryable_phase(&phase) && progress.0["implementationReview"] == false {
        result["canRetry"] = json!(true);
    }
    if !progress.0["synthesisSummary"].is_null() {
        result["synthesisSummary"] = progress.0["synthesisSummary"].clone();
    }
    if task_view {
        tasks::add_fields(&mut result)?;
        let task = task.map(|task| task.0).unwrap_or_default();
        result["constraints"] = json!(task.constraints);
    }
    Ok(result)
}

#[derive(Deserialize)]
pub struct IssueReviews {
    project: String,
    issue: String,
}

pub async fn list<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Query(query): Query<IssueReviews>,
    headers: HeaderMap,
) -> Reply {
    let access = central.workspace_access(&headers)?;
    check_identifier(&query.project)?;
    check_identifier(&query.issue)?;
    if access == WorkspaceAccess::Operator {
        require_review_issue(central.reviews.pool(), &query.project, Some(&query.issue)).await?;
    }
    Ok(
        Json(issue_history(central.reviews.pool(), &query.project, &query.issue).await?)
            .into_response(),
    )
}

pub async fn issue_history(
    pool: &PgPool,
    project: &str,
    issue: &str,
) -> Result<Vec<Value>, sqlx::Error> {
    let rows = sqlx::query_scalar::<_, DbJson<Value>>(
        "SELECT jsonb_build_object('id', id, 'revision', request->>'revision',
                                  'prompt', COALESCE(request->'task'->>'outcome', request->>'prompt'),
                                  'phase', phase, 'createdAtMs', (extract(epoch FROM created_at) * 1000)::bigint)
         FROM pika_review_workflows WHERE request->>'project' = $1 AND request->>'issueId' = $2
         ORDER BY created_at DESC, id DESC LIMIT 50",
    ).bind(project).bind(issue).fetch_all(pool).await?;
    Ok(rows.into_iter().map(|entry| entry.0).collect())
}

pub async fn cancel<Q: Queue + Clone>(
    State(central): State<Central<Q>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    cancel_review(&central, &headers, &id).await?;
    Ok(StatusCode::ACCEPTED.into_response())
}

async fn cancel_review<Q: Queue>(
    central: &Central<Q>,
    headers: &HeaderMap,
    id: &str,
) -> Result<(), ApiError> {
    authorize_review(central, headers, id).await?;
    if let Some((schedule, round, wake_round)) = central.reviews.cancel(id).await? {
        revoke_stage_jobs(&central.queue, id, &schedule, round, wake_round).await?;
    }
    Ok(())
}

async fn authorize_review<Q>(
    central: &Central<Q>,
    headers: &HeaderMap,
    id: &str,
) -> Result<(), ApiError> {
    let access = central.workspace_access(headers)?;
    check_identifier(id)?;
    let (project, issue) = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT request->>'project', issue_id FROM pika_review_workflows WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(central.reviews.pool())
    .await?
    .ok_or(ApiError::NotFound)?;
    if access == WorkspaceAccess::Operator {
        require_review_issue(central.reviews.pool(), &project, issue.as_deref()).await?;
    }
    Ok(())
}

async fn require_review_issue(
    pool: &PgPool,
    project: &str,
    issue: Option<&str>,
) -> Result<(), ApiError> {
    crate::workspace::require_issue(pool, project, issue.ok_or(ApiError::NotFound)?).await
}

#[cfg(test)]
mod transaction_tests {
    use super::*;

    #[test]
    fn persisted_named_plans_still_schedule_scope_only_workers() {
        let mut schedule: Schedule = serde_json::from_value(json!({
            "workers": ["correctness", "tests"], "concurrency": 1, "plan_protocol": "named",
        }))
        .unwrap();
        let plan = json!({"actions":[{"type":"swarm","workflow":"review","workers":[
            {"slot":"correctness","scope":"Check behavior."},
            {"slot":"tests","scope":"Check coverage."}
        ]}]});
        assert_eq!(
            planned_scopes(&plan, &schedule).map(|assignment| assignment.scopes),
            Some(vec![
                ("correctness".into(), "Check behavior.".into()),
                ("tests".into(), "Check coverage.".into()),
            ])
        );
        schedule.plan_protocol = PlanProtocol::NamedBrief;
        assert!(planned_scopes(&plan, &schedule).is_none());
    }

    #[tokio::test]
    #[ignore = "requires PIKA_CENTRAL_TEST_DATABASE"]
    async fn a_review_can_use_a_snapshot_in_the_same_transaction() {
        let database = std::env::var("PIKA_CENTRAL_TEST_DATABASE").unwrap();
        let reviews = Reviews::connect(&database).await.unwrap();
        let mut tx = reviews.pool().begin().await.unwrap();
        let id: String = sqlx::query_scalar("SELECT gen_random_uuid()::text")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        let revision = "a".repeat(40);
        let content =
            serde_json::to_vec(&json!({"version":1,"revision":revision,"files":[]})).unwrap();
        let digest = hex::encode(Sha256::digest(&content));
        let snapshot = review_snapshots::ValidatedSnapshot::new(&digest, &content).unwrap();
        let request = Request {
            project: id.clone(),
            id: id.clone(),
            revision: revision.clone(),
            source_snapshot_sha256: Some(digest.clone()),
            issue_id: None,
            workflow: None,
            patch: Some(
                "diff --git a/file b/file\nnew file mode 100644\nindex 0000000..e69de29\n".into(),
            ),
            prompt: "Review the fixture.".into(),
            criteria: Vec::new(),
            task: None,
            retry_of: None,
            upstream: None,
        };
        assert!(
            review_snapshots::store(&mut tx, &id, &snapshot)
                .await
                .unwrap()
        );
        assert!(reviews.submit_in(&mut tx, &request, true).await.unwrap());
        assert!(!reviews.submit_in(&mut tx, &request, true).await.unwrap());
        tx.rollback().await.unwrap();

        assert!(matches!(
            review_snapshots::require_snapshot(reviews.pool(), &id, &revision, &digest).await,
            Err(ApiError::NotFound)
        ));
        let submitted: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pika_review_workflows WHERE id = $1)")
                .bind(id)
                .fetch_one(reviews.pool())
                .await
                .unwrap();
        assert!(!submitted);
    }
}
