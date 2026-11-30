use std::collections::HashSet;

use serde_json::{Value, json};
use sqlx::{PgPool, types::Json as DbJson};

use crate::{
    ApiError, Central,
    budget::ModelCall,
    reviews::TraceParent,
    telemetry::{Span, TraceSender, span_id},
};

const MAX_AGENT_SPANS: usize = 64;
const WORKFLOW_TAG: (&str, &str) = ("pika.workflow.kind", "implementation");

pub(super) fn root_id(trace: &str, task: &str) -> String {
    span_id(trace, &format!("implementation:{task}"), 0)
}

fn child_id(trace: &str, root: &str, child: &str) -> String {
    span_id(trace, &format!("{root}:{child}"), 0)
}

pub(crate) fn export_model_call<Q>(
    central: &Central<Q>,
    project: String,
    call: ModelCall,
    session: String,
    role: String,
) {
    let Some(sender) = central.reviews.trace_sender().cloned() else {
        return;
    };
    let pool = central.reviews.pool().clone();
    tokio::spawn(async move {
        let row = sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT trace_id, upstream_traceparent FROM pika_implementation_tasks
             WHERE id=$1 AND project=$2",
        )
        .bind(&call.run)
        .bind(&project)
        .fetch_optional(&pool)
        .await;
        let Ok(Some((trace, upstream))) = row else {
            return;
        };
        let upstream = upstream.as_deref().and_then(TraceParent::parse);
        if let Some(span) = model_call(&project, &call, &trace, upstream.as_ref(), &session, &role)
        {
            let _ = sender.try_send(json!([span]));
        }
    });
}

fn model_call(
    project: &str,
    call: &ModelCall,
    trace: &str,
    upstream: Option<&TraceParent>,
    session: &str,
    role: &str,
) -> Option<Value> {
    if upstream.is_some_and(|context| context.flags & 1 == 0) {
        return None;
    }
    let root = root_id(trace, &call.run);
    let parent = child_id(trace, &root, session);
    Some(call.span(
        project,
        trace,
        &parent,
        &[
            WORKFLOW_TAG,
            ("pika.agent.role", role),
            ("pika.session.id", session),
        ],
    ))
}

pub(super) fn attach_assignment(task: &mut Value) -> Result<(), ApiError> {
    let object = task.as_object_mut().ok_or(ApiError::Storage)?;
    let upstream = object
        .remove("upstream")
        .and_then(|value| TraceParent::parse(value.as_str()?));
    let trace = object.remove("traceId").ok_or(ApiError::Storage)?;
    let trace = trace.as_str().ok_or(ApiError::Storage)?;
    let task_id = object["id"].as_str().ok_or(ApiError::Storage)?;
    let flags = upstream.map_or(1, |context| context.flags);
    let header = format!("00-{trace}-{}-{flags:02x}", root_id(trace, task_id));
    object.insert("traceparent".into(), json!(header));
    Ok(())
}

pub(super) fn epoch(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .filter(|time| (1..10_000_000_000_000).contains(time))
}

pub(super) fn application_times(observation: &Value) -> Option<(i64, i64)> {
    let run_started = epoch(&observation["startedAtMs"])?;
    let application_started = epoch(&observation["applicationStartedAtMs"])?;
    let finished = epoch(&observation["finishedAtMs"])?;
    (run_started <= application_started && application_started <= finished)
        .then_some((application_started, finished))
}

const TIMED_SPANS: [(&str, usize, &[&str]); 2] = [
    ("toolSpans", 16, super::attempts::TOOL_NAMES),
    ("preparationSpans", 2, &["checkout", "apply_review_patch"]),
];

fn timed_spans(value: &Value, maximum: usize, names: &[&str], start: i64, end: i64) -> Vec<Value> {
    let Some(operations) = value.as_array().filter(|list| list.len() <= maximum) else {
        return Vec::new();
    };
    operations
        .iter()
        .filter_map(|operation| {
            let name = operation["name"]
                .as_str()
                .filter(|name| names.contains(name))?;
            let state = operation["state"]
                .as_str()
                .filter(|state| matches!(*state, "succeeded" | "failed"))?;
            let started =
                epoch(&operation["startedAtMs"]).filter(|time| (start..=end).contains(time))?;
            let finished =
                epoch(&operation["finishedAtMs"]).filter(|time| (started..=end).contains(time))?;
            Some(json!({"name":name,"state":state,"startedAtMs":started,"finishedAtMs":finished}))
        })
        .collect()
}

pub(super) fn accepted_spans(task: &Value, observation: &Value) -> Option<Value> {
    if observation["traceId"] != task["traceId"] {
        return None;
    }
    let local_id = task["localRequestId"].as_str()?;
    let prefix = format!("task-{local_id}-");
    let submitted = observation["implementationSpans"].as_array()?;
    if submitted.len() > MAX_AGENT_SPANS {
        return None;
    }
    let mut seen = HashSet::new();
    let spans = submitted.iter().filter_map(|span| {
        let role = span["role"].as_str()?;
        let session = span["sessionId"].as_str()?;
        let state = span["state"].as_str()?;
        let start = epoch(&span["startedAtMs"])?;
        let end = epoch(&span["finishedAtMs"])?;
        if !matches!(role, "operator" | "implementation" | "correctness" | "tests")
            || !matches!(state, "succeeded" | "failed" | "cancelled")
            || session.len() > 160
            || !session.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            || !session.starts_with(&prefix)
            || end < start
            || !seen.insert(session)
        {
            return None;
        }
        let mut projected = json!({"role":role,"sessionId":session,"state":state,"startedAtMs":start,"finishedAtMs":end});
        for (field, maximum, names) in TIMED_SPANS {
            let timings = timed_spans(&span[field], maximum, names, start, end);
            if !timings.is_empty() {
                projected[field] = json!(timings);
            }
        }
        Some(projected)
    }).collect::<Vec<_>>();
    Some(json!(spans))
}

pub(super) fn export<Q>(central: &Central<Q>, task: &str) {
    let Some(sender) = central.reviews.trace_sender().cloned() else {
        return;
    };
    let pool = central.reviews.pool().clone();
    let task = task.to_owned();
    tokio::spawn(async move { export_task(&pool, &sender, &task).await });
}

async fn export_task(pool: &PgPool, sender: &TraceSender, task: &str) {
    let Ok((trace, upstream, state, created, finished, DbJson(observation))) =
        sqlx::query_as::<_, (String, Option<String>, String, i64, i64, DbJson<Value>)>(
            "SELECT trace_id, upstream_traceparent, state,
                    (extract(epoch FROM created_at)*1000)::bigint,
                    (SELECT (extract(epoch FROM max(created_at))*1000)::bigint
                     FROM pika_implementation_task_events WHERE task_id=$1),
                    observation
             FROM pika_implementation_tasks WHERE id=$1",
        )
        .bind(task)
        .fetch_one(pool)
        .await
    else {
        return;
    };
    let upstream = upstream.as_deref().and_then(TraceParent::parse);
    if upstream
        .as_ref()
        .is_some_and(|context| context.flags & 1 == 0)
    {
        return;
    }
    let root = root_id(&trace, task);
    let tags = [("pika.run.id", task), WORKFLOW_TAG];
    let mut spans = vec![
        Span {
            trace: &trace,
            id: &root,
            parent: upstream.as_ref().map(|context| context.parent.as_str()),
            name: "pika.implementation",
            start: created as f64,
            end: finished as f64,
            outcome: &state,
        }
        .encode(&tags),
    ];
    let waits = sqlx::query_as::<_, (i64, i64, i64)>(
        "WITH ordered AS (
            SELECT cursor, created_at, event->>'state' AS state,
                   lag(event->>'state') OVER (ORDER BY cursor) AS previous
            FROM pika_implementation_task_events WHERE task_id=$1
         ), transitions AS (
            SELECT cursor, created_at, state, lead(created_at) OVER (ORDER BY cursor) AS next
            FROM ordered WHERE state IS DISTINCT FROM previous
         )
         SELECT cursor, (extract(epoch FROM created_at)*1000)::bigint,
                (extract(epoch FROM next)*1000)::bigint
         FROM transitions WHERE state='waiting' AND next IS NOT NULL ORDER BY cursor LIMIT 64",
    )
    .bind(task)
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let child = |suffix: &str,
                 name: &str,
                 start: i64,
                 end: i64,
                 outcome: &str,
                 details: &[(&str, &str)]| {
        Span {
            trace: &trace,
            id: &child_id(&trace, &root, suffix),
            parent: Some(&root),
            name,
            start: start as f64,
            end: end as f64,
            outcome,
        }
        .encode(details)
    };
    if let Some(started) = epoch(&observation["startedAtMs"]) {
        spans.push(child(
            "queue",
            "pika.queue.wait",
            created,
            started.min(finished),
            "claimed",
            &tags,
        ));
    }
    if matches!(state.as_str(), "succeeded" | "failed")
        && let Some((start, end)) = application_times(&observation)
    {
        spans.push(child(
            "apply",
            "pika.implementation.apply",
            start,
            end,
            &state,
            &tags,
        ));
    }
    for (cursor, start, end) in waits {
        spans.push(child(
            &format!("wait:{cursor}"),
            "pika.operator.wait",
            start,
            end,
            "finished",
            &tags,
        ));
    }
    let encode_attempt = |span: &Value, detail: Option<&Value>| {
        let role = span["role"].as_str()?;
        let session = span["sessionId"].as_str()?;
        let start = epoch(&span["startedAtMs"])?;
        let end = epoch(&span["finishedAtMs"])?;
        let status = span["state"].as_str()?;
        let mut tags = vec![
            ("pika.run.id", task),
            WORKFLOW_TAG,
            ("pika.agent.role", role),
            ("pika.session.id", session),
        ];
        let retry_of = span.get("retryOf");
        if let Some(previous) = retry_of {
            tags.push((
                "pika.attempt.kind",
                if previous.is_null() {
                    "initial"
                } else {
                    "retry"
                },
            ));
        }
        let mut attempt = child(session, "pika.agent", start, end, status, &tags);
        if let Some(previous) = retry_of.and_then(Value::as_str) {
            attempt["links"] = json!([{
                "traceId": trace,
                "spanId": child_id(&trace, &root, previous),
                "flags": 1
            }]);
        }
        let mut batch = vec![attempt];
        let parent = child_id(&trace, &root, session);
        if let Some(detail) = detail {
            for (field, maximum, names) in TIMED_SPANS {
                for (index, operation) in timed_spans(&detail[field], maximum, names, start, end)
                    .into_iter()
                    .enumerate()
                {
                    let name = operation["name"].as_str()?;
                    let mut attributes = vec![
                        ("pika.run.id", task),
                        WORKFLOW_TAG,
                        ("pika.agent.role", role),
                    ];
                    let (id_prefix, span_name) = match name {
                        "checkout" => (name, "pika.sandbox.prepare"),
                        "apply_review_patch" => (name, "pika.input.transfer"),
                        _ => {
                            attributes.push(("pika.tool.name", name));
                            ("tool", "pika.tool")
                        }
                    };
                    let id = child_id(&trace, &parent, &format!("{id_prefix}:{index}"));
                    batch.push(
                        Span {
                            trace: &trace,
                            id: &id,
                            parent: Some(&parent),
                            name: span_name,
                            start: epoch(&operation["startedAtMs"])? as f64,
                            end: epoch(&operation["finishedAtMs"])? as f64,
                            outcome: operation["state"].as_str()?,
                        }
                        .encode(&attributes),
                    );
                }
            }
        }
        Some(batch)
    };
    let checks = &observation["implementationVerification"]["checks"];
    for (index, check) in checks.as_array().into_iter().flatten().take(64).enumerate() {
        if let (Some(start), Some(duration), Some(status)) = (
            epoch(&check["startedAtMs"]),
            check["durationMs"].as_i64(),
            check["status"].as_str(),
        ) && (0..86_400_000).contains(&duration)
        {
            let outcome = match status {
                "passed" => "succeeded",
                "failed" | "timed_out" => "failed",
                "interrupted" => "cancelled",
                _ => continue,
            };
            spans.push(child(
                &format!("check:{index}"),
                "pika.implementation.verify",
                start,
                start + duration,
                outcome,
                &tags,
            ));
        }
    }
    if sender.try_send(json!(spans)).is_err() {
        return;
    }
    let mut legacy: Vec<_> = observation["implementationSpans"]
        .as_array()
        .into_iter()
        .flatten()
        .collect();
    let mut cursor = 0_i64;
    loop {
        let Ok(page) = sqlx::query_as::<_, (i64, DbJson<Value>)>(
            "SELECT cursor,event->'attempt' FROM pika_implementation_task_events
             WHERE task_id=$1 AND cursor>$2 AND event->>'kind'='implementation_attempt'
               AND event->'attempt'->>'state' <> 'running'
             ORDER BY cursor LIMIT 128",
        )
        .bind(task)
        .bind(cursor)
        .fetch_all(pool)
        .await
        else {
            return;
        };
        if page.is_empty() {
            break;
        }
        let mut batch = Vec::with_capacity(page.len());
        for (event_cursor, DbJson(span)) in page {
            cursor = event_cursor;
            let detail = legacy
                .iter()
                .position(|prior| prior["sessionId"] == span["sessionId"])
                .map(|index| legacy.swap_remove(index));
            if let Some(encoded) = encode_attempt(&span, detail) {
                batch.extend(encoded);
            }
        }
        if !batch.is_empty() && sender.send(json!(batch)).await.is_err() {
            return;
        }
    }
    let remaining: Vec<_> = legacy
        .into_iter()
        .filter_map(|span| encode_attempt(span, Some(span)))
        .flatten()
        .collect();
    if !remaining.is_empty() {
        let _ = sender.send(json!(remaining)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::{accepted_spans, attach_assignment, child_id, model_call, root_id};
    use crate::{
        budget::{ModelCall, ModelCallOutcome, ModelCallTiming, Units},
        reviews::TraceParent,
    };
    use serde_json::json;

    #[test]
    fn model_call_belongs_to_its_implementation_attempt_and_reports_observed_speed() {
        let mut upstream = TraceParent {
            trace: "a".repeat(32),
            parent: "b".repeat(16),
            flags: 1,
        };
        let mut call = ModelCall {
            request_id: "request".into(),
            run: "implementation-one".into(),
            provider: "fixture-provider".into(),
            model: "fixture-model".into(),
            usage: Some(Units {
                input: 20,
                output: 10,
                cache_read: 5,
                cache_write: 0,
            }),
            timing: ModelCallTiming {
                started_at_ms: 1000.0,
                duration_ms: 900.0,
                outcome: ModelCallOutcome::Failed,
                first_output_ms: Some(100.0),
                last_output_ms: Some(600.0),
            },
        };
        let session = format!("task-central-123-implementation-{}", "e".repeat(32));
        let span = model_call(
            "project",
            &call,
            &upstream.trace,
            Some(&upstream),
            &session,
            "implementation",
        )
        .unwrap();
        let attribute = |key: &str| {
            span["attributes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|entry| entry["key"] == key)
                .map(|entry| &entry["value"])
                .unwrap()
        };
        assert_eq!(span["traceId"], upstream.trace);
        assert_eq!(
            span["parentSpanId"],
            child_id(
                &upstream.trace,
                &root_id(&upstream.trace, &call.run),
                &session
            )
        );
        assert_eq!(span["status"]["code"], 2);
        assert_eq!(
            attribute("pika.workflow.kind")["stringValue"],
            "implementation"
        );
        assert_eq!(
            attribute("pika.agent.role")["stringValue"],
            "implementation"
        );
        assert_eq!(attribute("pika.session.id")["stringValue"], session);
        assert_eq!(attribute("gen_ai.usage.input_tokens")["intValue"], "25");
        assert_eq!(
            attribute("pika.model.time_to_first_output")["doubleValue"],
            0.1
        );
        assert_eq!(
            attribute("pika.model.output_tokens_per_second")["doubleValue"],
            20.0
        );

        call.usage = None;
        let unknown = model_call(
            "project",
            &call,
            &upstream.trace,
            Some(&upstream),
            &session,
            "implementation",
        )
        .unwrap();
        assert_eq!(unknown["spanId"], span["spanId"]);
        assert!(!unknown.to_string().contains("gen_ai.usage."));
        assert!(
            !unknown
                .to_string()
                .contains("pika.model.output_tokens_per_second")
        );
        assert!(
            unknown
                .to_string()
                .contains("pika.model.time_to_first_output")
        );
        upstream.flags = 0;
        assert!(
            model_call(
                "project",
                &call,
                &upstream.trace,
                Some(&upstream),
                &session,
                "implementation"
            )
            .is_none()
        );
    }

    #[test]
    fn assigns_stored_trace_and_projects_only_matching_agent_metadata() {
        let trace = "c".repeat(32);
        let mut task = json!({
            "id":"implementation-one",
            "traceId":trace,
            "upstream":format!("00-{trace}-{}-01", "d".repeat(16)),
            "localRequest":{},
        });
        attach_assignment(&mut task).unwrap();
        let root = root_id(&trace, "implementation-one");
        assert_eq!(
            task,
            json!({"id":"implementation-one","traceparent":format!("00-{trace}-{root}-01"),"localRequest":{}}),
        );

        let key = "central-abcdef";
        let task = json!({"traceId":trace,"localRequestId":key});
        let session = format!("task-{key}-implementation-1");
        let mut observation = json!({
            "traceId":trace,
            "implementationSpans":[{
                "role":"implementation","sessionId":session,"state":"succeeded",
                "startedAtMs":50,"finishedAtMs":75,"prompt":"private","result":"private",
                "toolSpans":[
                    {"name":"command","state":"failed","startedAtMs":52,"finishedAtMs":64,"output":"private"},
                    {"name":"read","state":"succeeded","startedAtMs":65,"finishedAtMs":67,"path":"private"},
                    {"name":"webfetch","state":"succeeded","startedAtMs":68,"finishedAtMs":69,"url":"private","body":"private"},
                    {"name":"write","state":"succeeded","startedAtMs":70,"finishedAtMs":71,"path":"secret","content":"private"},
                    {"name":"edit","state":"succeeded","startedAtMs":60,"finishedAtMs":80},
                    {"name":"private command","state":"succeeded","startedAtMs":60,"finishedAtMs":65}
                ],
                "preparationSpans":[
                    {"name":"checkout","state":"succeeded","startedAtMs":50,"finishedAtMs":52,"path":"private"},
                    {"name":"apply_review_patch","state":"failed","startedAtMs":60,"finishedAtMs":90}
                ]
            },{
                "role":"tests","sessionId":"another-project","state":"succeeded",
                "startedAtMs":50,"finishedAtMs":75,
            }],
        });
        assert_eq!(
            accepted_spans(&task, &observation).unwrap(),
            json!([{
                "role":"implementation","sessionId":session,"state":"succeeded",
                "startedAtMs":50,"finishedAtMs":75,
                "toolSpans":[
                    {"name":"command","state":"failed","startedAtMs":52,"finishedAtMs":64},
                    {"name":"read","state":"succeeded","startedAtMs":65,"finishedAtMs":67},
                    {"name":"webfetch","state":"succeeded","startedAtMs":68,"finishedAtMs":69},
                    {"name":"write","state":"succeeded","startedAtMs":70,"finishedAtMs":71}
                ],
                "preparationSpans":[{"name":"checkout","state":"succeeded","startedAtMs":50,"finishedAtMs":52}],
            }]),
        );
        observation["traceId"] = json!("b".repeat(32));
        assert!(accepted_spans(&task, &observation).is_none());
    }
}
