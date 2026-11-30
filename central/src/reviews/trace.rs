use pika_pi_queue::{AttemptState, JobSnapshot, LeaseKey, Queue, QueueError};
use serde_json::{Value, json};

use super::{
    Request, Schedule, TraceParent, child_id, delegation_span, questions, review_stages,
    valid_span, waits, workflow_trace_id,
};
use crate::budget::ModelCall;
use crate::telemetry::{Span, span_id};

fn review_stage<'a>(run: &str, job: &str, schedule: &'a Schedule) -> Option<(&'a str, &'a str)> {
    let prefix = child_id(run, "");
    let name = job.strip_prefix(&prefix)?;
    if questions::plan_round(name).is_some() {
        return Some(("plan", "orchestrator"));
    }
    if schedule.durable_waits && waits::round(name).is_some() {
        return Some(("wake", "orchestrator"));
    }
    let stage = schedule.stages().find(|stage| *stage == name)?;
    let role = match stage {
        "plan" | "synthesis" => "orchestrator",
        worker => schedule.agent(worker),
    };
    Some((stage, role))
}

pub(super) fn model_call(
    project: &str,
    call: &ModelCall,
    key: &LeaseKey,
    schedule: &Schedule,
    upstream: Option<&TraceParent>,
) -> Option<Value> {
    if key.generation <= 0 || upstream.is_some_and(|parent| parent.flags & 1 == 0) {
        return None;
    }
    let (stage, role) = review_stage(&call.run, &key.job, schedule)?;
    let trace = workflow_trace_id(&call.run, upstream);
    let parent = span_id(&trace, &format!("{}.attempt", key.job), key.generation);
    Some(call.span(
        project,
        &trace,
        &parent,
        &[
            ("pika.workflow.kind", "review"),
            ("pika.stage", stage),
            ("pika.agent.role", role),
        ],
    ))
}

pub(super) async fn review<Q: Queue>(
    queue: &Q,
    request: &Request,
    schedule: &Schedule,
    phase: &str,
    created: i64,
    finished: i64,
    round: i16,
    wake_round: i16,
) -> Result<Value, QueueError> {
    let mut stages = Vec::new();
    for stage in review_stages(schedule, round, wake_round) {
        if let Some(job) = queue.inspect(&child_id(&request.id, &stage)).await? {
            stages.push((stage, job));
        }
    }
    let trace = request.trace_id();
    let root = request.root_span_id(&trace);
    let mut spans = vec![
        Span {
            trace: &trace,
            id: &root,
            parent: request
                .upstream
                .as_ref()
                .map(|upstream| upstream.parent.as_str()),
            name: "pika.review",
            start: created as f64,
            end: finished as f64,
            outcome: phase,
        }
        .encode(&[
            ("pika.run.id", &request.id),
            ("pika.workflow.kind", "review"),
        ]),
    ];

    let plan_stage = questions::plan_stage(round);
    let planner = stages
        .iter()
        .find(|(stage, _)| *stage == plan_stage)
        .and_then(|(_, job)| request.output(job))
        .filter(|output| timing(&output["span"]).is_some());
    let mut prior_wake = None;
    for (stage, job) in &stages {
        let stage = if questions::plan_round(stage).is_some() {
            "plan"
        } else if waits::round(stage).is_some() {
            "wake"
        } else {
            stage.as_str()
        };
        let parent = prior_wake
            .filter(|_| matches!(stage, "wake" | "synthesis"))
            .or_else(|| {
                planner
                    .filter(|_| !matches!(stage, "plan" | "synthesis" | "wake"))
                    .and_then(|plan| delegation_span(plan, &schedule.plan_protocol, stage))
                    .filter(|span| timing(span).is_some())
                    .and_then(|span| span["spanId"].as_str())
            })
            .or_else(|| {
                planner
                    .filter(|_| stage != "plan")
                    .and_then(|plan| plan["span"]["spanId"].as_str())
            })
            .unwrap_or(&root);
        let output = request.output(job);
        record_stage(&mut spans, &trace, parent, stage, job, output, finished);
        if stage == "wake"
            && let Some(span) = output
                .map(|value| &value["span"])
                .filter(|span| timing(span).is_some())
        {
            prior_wake = span["spanId"].as_str();
        }
    }
    Ok(Value::Array(spans))
}

fn record_stage(
    spans: &mut Vec<Value>,
    trace: &str,
    parent: &str,
    stage: &str,
    job: &JobSnapshot,
    output: Option<&Value>,
    finished: i64,
) {
    let tags = [
        ("pika.workflow.kind", "review"),
        ("pika.stage", stage),
        ("pika.agent.role", job.job.profile.as_str()),
    ];
    let queue_name = format!("{}.queue", job.job.id);
    let attempt_name = format!("{}.attempt", job.job.id);
    let mut queued = job.submitted_at_ms;
    if job.attempts.is_empty() {
        spans.push(
            Span {
                trace,
                id: &span_id(trace, &queue_name, 0),
                parent: Some(parent),
                name: "pika.queue.wait",
                start: queued as f64,
                end: finished as f64,
                outcome: "cancelled",
            }
            .encode(&tags),
        );
    }
    for (index, attempt) in job.attempts.iter().enumerate() {
        let generation = attempt.key.generation;
        let attempt_end = attempt.finished_at_ms.unwrap_or(finished);
        let state = match attempt.state {
            AttemptState::Succeeded => "succeeded",
            AttemptState::Failed => "failed",
            AttemptState::Cancelled => "cancelled",
            AttemptState::Blocked => "blocked",
            AttemptState::Expired => "expired",
            AttemptState::Leased => "leased",
        };
        spans.push(
            Span {
                trace,
                id: &span_id(trace, &queue_name, generation),
                parent: Some(parent),
                name: "pika.queue.wait",
                start: queued as f64,
                end: attempt.started_at_ms as f64,
                outcome: "claimed",
            }
            .encode(&tags),
        );
        let attempt_id = span_id(trace, &attempt_name, generation);
        let attempt_kind = match job.attempts[..index].last() {
            Some(previous) if previous.state == AttemptState::Blocked => "budget_resume",
            Some(_) => "retry",
            None => "initial",
        };
        let mut attempt_tags = tags.to_vec();
        attempt_tags.push(("pika.attempt.kind", attempt_kind));
        spans.push(
            Span {
                trace,
                id: &attempt_id,
                parent: Some(parent),
                name: "pika.device.attempt",
                start: attempt.started_at_ms as f64,
                end: attempt_end as f64,
                outcome: state,
            }
            .encode(&attempt_tags),
        );
        if let Some(output) = &attempt.output {
            record_device(spans, trace, &attempt_id, &tags, output);
            record_recovery(
                spans,
                trace,
                &attempt_id,
                &attempt_name,
                &job.attempts[..index],
                &tags,
                &output["modelRecovery"],
            );
        }
        if let Some(output) = output.filter(|_| index + 1 == job.attempts.len()) {
            record_pi(spans, trace, &attempt_id, &tags, output);
        }
        queued = if attempt.state == AttemptState::Blocked {
            let hold_end = attempt.resumed_at_ms.unwrap_or(finished);
            spans.push(
                Span {
                    trace,
                    id: &span_id(trace, &format!("{attempt_id}.budget"), 0),
                    parent: Some(parent),
                    name: "pika.budget.wait",
                    start: attempt_end as f64,
                    end: hold_end as f64,
                    outcome: if attempt.resumed_at_ms.is_some() {
                        "resumed"
                    } else {
                        "cancelled"
                    },
                }
                .encode(&tags),
            );
            hold_end
        } else {
            attempt_end
        };
    }
}

fn record_recovery(
    spans: &mut Vec<Value>,
    trace: &str,
    parent: &str,
    attempt_name: &str,
    previous: &[pika_pi_queue::Attempt],
    tags: &[(&str, &str)],
    recovery: &Value,
) {
    let (Some((start, end)), Some(replays), Some(generations)) = (
        timing(recovery),
        recovery["replays"]
            .as_u64()
            .filter(|count| (1..=64).contains(count)),
        recovery["generations"].as_array(),
    ) else {
        return;
    };
    let links = previous
        .iter()
        .map(|attempt| attempt.key.generation)
        .filter(|generation| {
            generations
                .iter()
                .any(|value| value.as_i64() == Some(i64::from(*generation)))
        })
        .map(|generation| json!({"traceId":trace,"spanId":span_id(trace,attempt_name,generation)}))
        .collect::<Vec<_>>();
    if links.is_empty() || links.len() > replays as usize {
        return;
    }
    let mut span = Span {
        trace,
        id: &span_id(trace, &format!("{parent}.recovery"), 0),
        parent: Some(parent),
        name: "pika.model.recovery",
        start,
        end,
        outcome: "replayed",
    }
    .encode(tags);
    span["links"] = json!(links);
    spans.push(span);
}

fn record_device(
    spans: &mut Vec<Value>,
    trace: &str,
    parent: &str,
    tags: &[(&str, &str)],
    output: &Value,
) {
    for (phase, name) in [
        ("verify", "pika.input.verify"),
        ("prepare", "pika.sandbox.prepare"),
        ("transfer", "pika.input.transfer"),
    ] {
        let Some((start, end)) = timing(&output["deviceTimings"][phase]) else {
            continue;
        };
        spans.push(
            Span {
                trace,
                id: &span_id(trace, &format!("{parent}.{phase}"), 0),
                parent: Some(parent),
                name,
                start,
                end,
                outcome: if phase == "verify" && output["reason"] == "invalid_input_artifact" {
                    "failed"
                } else {
                    "succeeded"
                },
            }
            .encode(tags),
        );
    }
}

fn timing(span: &Value) -> Option<(f64, f64)> {
    let start = span["startedAtMs"].as_f64()?;
    let duration = span["durationMs"].as_f64()?;
    let end = start + duration;
    (start > 0.0 && duration >= 0.0 && end < 10_000_000_000_000.0).then_some((start, end))
}

fn record_pi(
    spans: &mut Vec<Value>,
    trace: &str,
    parent: &str,
    tags: &[(&str, &str)],
    output: &Value,
) {
    let span = &output["span"];
    let (Some(id), Some((start, end))) = (span["spanId"].as_str(), timing(span)) else {
        return;
    };
    let mut agent_tags = tags.to_vec();
    if let Some(session) = output["sessionId"].as_str().filter(|id| {
        id.len() == 36
            && id.bytes().enumerate().all(|(index, byte)| match index {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => byte.is_ascii_hexdigit(),
            })
    }) {
        agent_tags.push(("pika.session.id", session));
    }
    spans.push(
        Span {
            trace,
            id,
            parent: Some(parent),
            name: "pika.agent",
            start,
            end,
            outcome: "succeeded",
        }
        .encode(&agent_tags),
    );
    for tool in output["toolEvents"].as_array().into_iter().flatten() {
        let span = &tool["span"];
        if span["traceId"] != trace || span["parentSpanId"] != id {
            continue;
        }
        let Some(tool_id) = span["spanId"].as_str().filter(|value| valid_span(value)) else {
            continue;
        };
        let Some((start, end)) = timing(span) else {
            continue;
        };
        let Some(
            name @ ("read" | "read_patch" | "read_source" | "review_patch" | "submit_review"
            | "delegate" | "swarm" | "wait" | "continue_review" | "finalize"),
        ) = tool["name"].as_str()
        else {
            continue;
        };
        let mut tool_tags = tags.to_vec();
        tool_tags.push(("pika.tool.name", name));
        spans.push(
            Span {
                trace,
                id: tool_id,
                parent: Some(id),
                name: match name {
                    "delegate" => "pika.delegate",
                    "swarm" => "pika.swarm",
                    _ => "pika.tool",
                },
                start,
                end,
                outcome: if tool["ok"] == true {
                    "succeeded"
                } else {
                    "failed"
                },
            }
            .encode(&tool_tags),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::budget::{ModelCallOutcome, ModelCallTiming, Units};
    use pika_pi_queue::{Attempt, Job, JobState};

    #[test]
    fn device_phase_boundaries_survive_json_parsing() {
        let output = serde_json::from_str(
            r#"{"deviceTimings":{
            "verify":{"startedAtMs":1796128205988.8843,"durationMs":0.028076171875},
            "prepare":{"startedAtMs":1796128205988.9124,"durationMs":0.236328125}
        }}"#,
        )
        .unwrap();
        let mut spans = Vec::new();
        record_device(&mut spans, &"a".repeat(32), &"b".repeat(16), &[], &output);
        assert_eq!(spans.len(), 2);
        assert_eq!(spans[0]["endTimeUnixNano"], spans[1]["startTimeUnixNano"]);
    }

    #[test]
    fn attributes_only_exact_review_children_to_the_persisted_roles() {
        let schedule: Schedule = serde_json::from_value(json!({
            "workers": ["custom-slot"],
            "agents": {"custom-slot":"correctness"},
            "concurrency": 1,
        }))
        .unwrap();
        assert_eq!(
            review_stage("my-run", &child_id("my-run", "plan"), &schedule),
            Some(("plan", "orchestrator"))
        );
        assert_eq!(
            review_stage("my-run", &child_id("my-run", "custom-slot"), &schedule),
            Some(("custom-slot", "correctness"))
        );
        assert_eq!(
            review_stage("my-run", &child_id("my-run", "tests"), &schedule),
            None
        );
        assert_eq!(
            review_stage("my-run", &child_id("another-run", "custom-slot"), &schedule),
            None
        );
        assert_eq!(review_stage("my-run", "standalone", &schedule), None);
    }

    #[test]
    fn model_call_uses_the_device_attempt_parent_and_reports_observed_values() {
        let schedule = Schedule::default();
        let mut call = ModelCall {
            request_id: "request".into(),
            run: "run".into(),
            provider: "fixture-provider".into(),
            model: "fixture-model".into(),
            usage: Some(Units {
                input: 7,
                output: 3,
                cache_read: 2,
                cache_write: 1,
            }),
            timing: ModelCallTiming {
                started_at_ms: 1_000.0,
                duration_ms: 30.0,
                outcome: ModelCallOutcome::Cancelled,
                first_output_ms: Some(15.0),
                last_output_ms: None,
            },
        };
        let key = LeaseKey {
            job: child_id(&call.run, "tests"),
            generation: 3,
            device: "device".into(),
            worker: "worker".into(),
        };
        let mut upstream = TraceParent {
            trace: "a".repeat(32),
            parent: "b".repeat(16),
            flags: 0,
        };
        assert!(model_call("project", &call, &key, &schedule, Some(&upstream)).is_none());
        upstream.flags = 1;
        let span = model_call("project", &call, &key, &schedule, Some(&upstream)).unwrap();
        let attribute = |name: &str| {
            span["attributes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|attribute| attribute["key"] == name)
                .map(|attribute| &attribute["value"])
                .unwrap()
        };
        assert_eq!(span["name"], "gen_ai.chat");
        assert_eq!(span["kind"], 3);
        assert_eq!(span["status"]["code"], 2);
        assert_eq!(span["traceId"], upstream.trace);
        assert_eq!(
            span["parentSpanId"],
            span_id(&upstream.trace, &format!("{}.attempt", key.job), 3)
        );
        assert_eq!(span["endTimeUnixNano"], "1030000000");
        assert_eq!(attribute("pika.agent.role")["stringValue"], "tests");
        assert_eq!(attribute("gen_ai.usage.input_tokens")["intValue"], "10");
        assert_eq!(
            attribute("pika.model.time_to_first_output")["doubleValue"],
            0.015
        );

        call.usage = None;
        call.timing.first_output_ms = None;
        let unknown = model_call("project", &call, &key, &schedule, Some(&upstream)).unwrap();
        assert_eq!(span["spanId"], unknown["spanId"]);
        assert!(!unknown.to_string().contains("gen_ai.usage."));
        assert!(
            !unknown
                .to_string()
                .contains("pika.model.time_to_first_output")
        );
    }

    #[test]
    fn labels_budget_resume_separately_from_failed_lease_retry() {
        let attempts = [
            AttemptState::Blocked,
            AttemptState::Expired,
            AttemptState::Succeeded,
        ]
        .into_iter()
        .enumerate()
        .map(|(index, state)| Attempt {
            key: LeaseKey {
                job: "job".into(),
                generation: index as i32 + 1,
                device: "device".into(),
                worker: "worker".into(),
            },
            state,
            output: None,
            started_at_ms: 1000 + index as i64 * 100,
            expires_at_ms: 1080 + index as i64 * 100,
            finished_at_ms: Some(1080 + index as i64 * 100),
            resumed_at_ms: (state == AttemptState::Blocked).then_some(1090),
            cleanup_confirmed_at_ms: None,
        })
        .collect();
        let job = JobSnapshot {
            job: Job {
                id: "job".into(),
                project: "project".into(),
                profile: "correctness".into(),
                required_capabilities: Vec::new(),
                input: Value::Null,
                max_attempts: 3,
            },
            state: JobState::Succeeded,
            attempts,
            submitted_at_ms: 990,
        };
        let mut spans = Vec::new();
        record_stage(
            &mut spans,
            &"a".repeat(32),
            &"b".repeat(16),
            "custom-slot",
            &job,
            None,
            1300,
        );
        let kinds = spans
            .iter()
            .filter(|span| span["name"] == "pika.device.attempt")
            .map(|span| {
                span["attributes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|attribute| attribute["key"] == "pika.attempt.kind")
                    .unwrap()["value"]["stringValue"]
                    .as_str()
                    .unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(kinds, ["initial", "budget_resume", "retry"]);
    }
}
