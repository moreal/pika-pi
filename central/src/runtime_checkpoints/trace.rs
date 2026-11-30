use pika_pi_queue::{Attempt, AttemptState, Completion, JobSnapshot, LeaseKey, Queue};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::CAPABILITY;
use crate::{
    Central,
    reviews::CHILD_PREFIX,
    telemetry::{Span, span_id},
};

pub(crate) async fn export<Q: Queue>(central: &Central<Q>, key: &LeaseKey, result: &Completion) {
    let Some(sender) = central.reviews.trace_sender() else {
        return;
    };
    let output = match result {
        Completion::Succeeded(output) | Completion::Failed(output) => output,
        Completion::Blocked(_) => return,
    };
    if key.job.starts_with(CHILD_PREFIX) || output.get("checkpointRecovery").is_none() {
        return;
    }
    if let Ok(Some(job)) = central.queue.inspect(&key.job).await
        && let Some(spans) = job_trace(&job, key)
    {
        let _ = sender.try_send(Value::Array(spans));
    }
}

fn job_trace(job: &JobSnapshot, key: &LeaseKey) -> Option<Vec<Value>> {
    if !job
        .job
        .required_capabilities
        .iter()
        .any(|cap| cap == CAPABILITY)
    {
        return None;
    }
    let (current, previous) = job.attempts.split_last()?;
    if current.key != *key || job.job.id != key.job {
        return None;
    }
    let outcome = match current.state {
        AttemptState::Succeeded => "succeeded",
        AttemptState::Failed => "failed",
        _ => return None,
    };
    let recovery = current.output.as_ref()?.get("checkpointRecovery")?;
    let generation = i32::try_from(recovery["generation"].as_i64()?).ok()?;
    let start = recovery["startedAtMs"].as_f64()?;
    let duration = recovery["durationMs"].as_f64()?;
    let end = start + duration;
    if !(0 < generation
        && generation < key.generation
        && start > 0.0
        && duration >= 0.0
        && end < 10_000_000_000_000.0)
    {
        return None;
    }
    let source = previous
        .iter()
        .find(|attempt| attempt.key.generation == generation && attempt.key.job == key.job)?;
    let finished = current.finished_at_ms?;
    let trace = hex::encode(&Sha256::digest(format!("pika-runtime-job:{}", key.job))[..16]);
    let root = span_id(&trace, "runtime", 0);
    let previous_id = span_id(&trace, "runtime.attempt", generation);
    let current_id = span_id(&trace, "runtime.attempt", key.generation);
    let tags = [
        ("pika.workflow.kind", "runtime"),
        ("pika.run.id", key.job.as_str()),
    ];
    let mut spans = vec![
        Span {
            trace: &trace,
            id: &root,
            parent: None,
            name: "pika.runtime",
            start: job.submitted_at_ms as f64,
            end: finished as f64,
            outcome,
        }
        .encode(&tags),
    ];
    for (attempt, id) in [
        (source, previous_id.as_str()),
        (current, current_id.as_str()),
    ] {
        spans.push(attempt_span(attempt, &trace, &root, id, &tags)?);
    }
    let mut span = Span {
        trace: &trace,
        id: &span_id(&trace, "runtime.recovery", key.generation),
        parent: Some(&current_id),
        name: "pika.runtime.recovery",
        start,
        end,
        outcome: "restored",
    }
    .encode(&tags);
    span["links"] = json!([{"traceId":trace,"spanId":previous_id}]);
    spans.push(span);
    Some(spans)
}

fn attempt_span(
    attempt: &Attempt,
    trace: &str,
    root: &str,
    id: &str,
    tags: &[(&str, &str)],
) -> Option<Value> {
    let outcome = match attempt.state {
        AttemptState::Blocked => "blocked",
        AttemptState::Cancelled => "cancelled",
        AttemptState::Expired => "expired",
        AttemptState::Failed => "failed",
        AttemptState::Succeeded => "succeeded",
        AttemptState::Leased => return None,
    };
    Some(
        Span {
            trace,
            id,
            parent: Some(root),
            name: "pika.device.attempt",
            start: attempt.started_at_ms as f64,
            end: attempt.finished_at_ms? as f64,
            outcome,
        }
        .encode(tags),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use pika_pi_queue::{Job, JobState};

    fn restored_job() -> JobSnapshot {
        let key = LeaseKey {
            job: "durable-01".into(),
            generation: 1,
            device: "first".into(),
            worker: "worker".into(),
        };
        let source = Attempt {
            key: key.clone(),
            state: AttemptState::Expired,
            output: None,
            started_at_ms: 1000,
            expires_at_ms: 1200,
            finished_at_ms: Some(1200),
            resumed_at_ms: None,
            cleanup_confirmed_at_ms: None,
        };
        let restored = Attempt {
            key: LeaseKey {
                generation: 2,
                device: "second".into(),
                ..key
            },
            state: AttemptState::Succeeded,
            output: Some(json!({
                "checkpointRecovery": {"generation": 1, "startedAtMs": 1280.5, "durationMs": 20.5}
            })),
            started_at_ms: 1250,
            expires_at_ms: 1500,
            finished_at_ms: Some(1400),
            resumed_at_ms: None,
            cleanup_confirmed_at_ms: None,
        };
        JobSnapshot {
            job: Job {
                id: "durable-01".into(),
                project: "project".into(),
                profile: "durable".into(),
                required_capabilities: vec![CAPABILITY.into()],
                input: Value::Null,
                max_attempts: 2,
            },
            state: JobState::Succeeded,
            attempts: vec![source, restored],
            submitted_at_ms: 990,
        }
    }

    #[test]
    fn runtime_recovery_is_parented_to_restoring_attempt_and_links_to_source() {
        let job = restored_job();
        let spans = job_trace(&job, &job.attempts[1].key).unwrap();
        let [root, source, restored, recovery] = spans.as_slice() else {
            panic!("expected a job, two attempts and one recovery span");
        };
        assert_eq!(root["name"], "pika.runtime");
        assert_eq!(source["name"], "pika.device.attempt");
        assert_eq!(restored["name"], "pika.device.attempt");
        assert_eq!(source["parentSpanId"], root["spanId"]);
        assert_eq!(restored["parentSpanId"], root["spanId"]);
        assert_eq!(recovery["name"], "pika.runtime.recovery");
        assert_eq!(recovery["startTimeUnixNano"], "1280500000");
        assert_eq!(recovery["endTimeUnixNano"], "1301000000");
        assert_eq!(recovery["parentSpanId"], restored["spanId"]);
        assert_eq!(
            recovery["links"],
            json!([{"traceId": root["traceId"], "spanId": source["spanId"]}]),
        );
    }

    #[test]
    fn runtime_recovery_requires_an_opted_in_job_and_an_existing_older_source() {
        let mut job = restored_job();
        let current = job.attempts[1].key.clone();
        job.job.required_capabilities.clear();
        assert!(job_trace(&job, &current).is_none());
        job.job.required_capabilities.push(CAPABILITY.into());
        job.attempts[0].key.job = "a-different-job".into();
        assert!(job_trace(&job, &current).is_none());
        job.attempts[0].key.job = job.job.id.clone();
        let output = job.attempts[1].output.as_mut().unwrap();
        output["checkpointRecovery"]["generation"] = json!(2);
        assert!(job_trace(&job, &current).is_none());
        let output = job.attempts[1].output.as_mut().unwrap();
        output["checkpointRecovery"]["generation"] = json!(1);
        output["checkpointRecovery"]["durationMs"] = json!(-0.1);
        assert!(job_trace(&job, &current).is_none());
    }
}
