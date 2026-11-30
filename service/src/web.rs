mod central;
mod tasks;

use super::Cancellation;
use super::storage::Store;
use super::{Outcome, ReviewSubmission, Runtime, advance, checked_json, string, submit, valid_id};
use crate::unix_ms;
use axum::body::{Bytes, to_bytes};
use axum::extract::{Path as RoutePath, Request, State};
use axum::http::{HeaderValue, Method, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Router};
use pika_pi_domain::trace_viewer::TraceViewer;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as SyncMutex, mpsc};
use std::time::Duration;
use tokio::sync::Mutex;

const MAX_REQUEST: usize = 1024 * 1024;
const PROJECT_INSTANCE_HEADER: &str = "x-pika-project-instance";
type ResponseError = (u16, &'static str);

struct App {
    central: Option<central::Central>,
    trace_viewer: Option<TraceViewer>,
    project: String,
    instance_id: String,
    state: PathBuf,
    worker_fence: PathBuf,
    database: Box<dyn Store>,
    assets: PathBuf,
    profiles: Value,
    host: String,
    active_run: SyncMutex<Option<(String, Arc<Cancellation>)>>,
    snapshot_exports: SyncMutex<BTreeMap<String, Arc<Cancellation>>>,
}

impl App {
    fn runtime(&self, id: &str, digest: &str) -> Outcome<Runtime> {
        let patch = self.state.join(format!("{id}.patch"));
        let patch = patch.to_str().ok_or("non-UTF-8 state path")?;
        let launcher = |profile: &str| -> Outcome<Vec<String>> {
            let entries = &self.profiles["profiles"][profile];
            let mut args: Vec<String> = serde_json::from_value(entries.clone())?;
            let separator = args
                .iter()
                .position(|value| value == "--")
                .ok_or("missing launcher separator")?;
            args.splice(
                separator..separator,
                ["--artifact".into(), patch.into(), digest.into()],
            );
            args.extend(["--artifact".into(), "@PIKA_SANDBOX_INPUT@".into()]);
            Ok(args)
        };
        Ok(Runtime {
            orchestrator: launcher("orchestrator")?,
            workers: json!({"correctness": launcher("correctness")?, "tests": launcher("tests")?}),
            hatchet: serde_json::from_value(self.profiles["hatchet"].clone())?,
            review_completions: Some(self.state.join(format!("{id}.review-completions"))),
        })
    }

    fn drain(&self) -> Outcome<()> {
        for id in self.database.pending_runs()? {
            let cancellation = Arc::new(Cancellation::for_service(self.worker_fence.clone()));
            *self
                .active_run
                .lock()
                .map_err(|_| "Active run lock unavailable")? =
                Some((id.clone(), cancellation.clone()));
            let result = self.execute_run(&id, &cancellation);
            *self
                .active_run
                .lock()
                .map_err(|_| "Active run lock unavailable")? = None;
            let id = id.as_str();
            if let Err(error) = result {
                let mut current = self.database.load_run(id)?;
                eprintln!("run {id}: {error}");
                let phase = string(&current, "phase")?;
                if current["kind"] == "implementation" && phase == "reviewed" {
                    // Leave the run replayable when saving the application result fails.
                    return Err(error);
                }
                if matches!(
                    phase.as_str(),
                    "completed" | "failed" | "cancelled" | "waiting"
                ) {
                    continue;
                }
                if let Some(super::implementation::BudgetHold(required)) = error.downcast_ref() {
                    current["phase"] = json!("waiting");
                    current["budgetHold"] = json!({
                        "id":self.database.new_id()?,
                        "requiredNanoUsd":required.to_string()
                    });
                    if let Err(error) = self.database.save_run(id, &phase, &current) {
                        if self.database.load_run(id)?["phase"] != "cancelled" {
                            return Err(error);
                        }
                    }
                    continue;
                }
                current["phase"] = json!("failed");
                current["finishedAtMs"] = json!(unix_ms()?);
                let message = if current["kind"] == "implementation" {
                    let verification = current
                        .get_mut("implementationVerification")
                        .and_then(|verification| verification.get_mut("checks"))
                        .and_then(Value::as_array_mut)
                        .and_then(|checks| checks.last_mut());
                    let verification_failure = verification.and_then(|check| {
                        match check["status"].as_str()? {
                            "running" => check["status"] = json!("interrupted"),
                            "failed" => return Some("A required verification check failed."),
                            "timed_out" => return Some("A required verification check timed out."),
                            _ => {}
                        }
                        None
                    });
                    if current["implementationReviews"]
                        .as_array()
                        .is_some_and(|reviews| {
                            reviews.iter().any(|review| review["approved"] == false)
                        })
                    {
                        "Independent review requested changes. The patch was not applied."
                            .to_owned()
                    } else if let Some(message) = verification_failure {
                        message.to_owned()
                    } else if let Some(limit) =
                        error.downcast_ref::<super::implementation::AgentLimitError>()
                    {
                        limit.to_string()
                    } else {
                        format!("Implementation stopped during {phase}. See service output.")
                    }
                } else {
                    format!("Review failed during {phase}. See service output.")
                };
                current["error"] = json!(message);
                self.database.save_run(id, &phase, &current)?;
            }
        }
        Ok(())
    }

    fn execute_run(&self, id: &str, cancellation: &Cancellation) -> Outcome<()> {
        let mut run = self.database.load_run(id)?;
        if run["phase"] == "cancelled" || !tasks::in_project(&run, &self.project) {
            return Ok(());
        }
        if run["kind"] == "implementation" {
            super::implementation::execute(self.database.as_ref(), &self.state, id, cancellation)?;
        } else {
            let runtime = self.runtime(id, &string(&run, "patchSha256")?)?;
            while run["phase"] != "completed" {
                run = advance(self.database.as_ref(), id, &runtime, cancellation)?;
            }
        }
        Ok(())
    }

    fn generate_issue_draft(&self, title: &Value, active: &Value, context: &str) -> Outcome<Value> {
        if context.len() > 8_192 {
            return Err("context exceeds 8 KiB".into());
        }
        let prompt = json!({"title":title,"goal":active["goal"],"criteria":active["criteria"],"context":context});
        let launcher: Vec<String> =
            serde_json::from_value(self.profiles["profiles"]["orchestrator"].clone())?;
        let turn = checked_json(
            &launcher,
            &json!({
                "version":1,"command":"review","role":"orchestrator","phase":"refine","prompt":prompt.to_string()
            }),
            &Cancellation::for_service(self.worker_fence.clone()),
        )?;
        Ok(
            json!({"proposal":refinement_fields(&turn["proposal"])?,"context":context,"sessionId":turn["sessionId"],"execution":turn}),
        )
    }

    fn preview_issue(&self, body: &[u8]) -> Outcome<Value> {
        let input: Value = serde_json::from_slice(body)?;
        let issue = issue_input(&input)?;
        let context = input["context"].as_str().unwrap_or("").trim();
        let draft = self.generate_issue_draft(&issue["title"], &issue, context)?;
        let id = self.database.new_id()?;
        let id = id.as_str();
        let preview = json!({"issue":issue,"draft":draft});
        let now = unix_ms()?;
        let cutoff = now.saturating_sub(24 * 60 * 60 * 1_000);
        self.database.save_preview(id, &preview, now, cutoff)?;
        Ok(
            json!({"id":id,"title":issue["title"],"proposal":draft["proposal"],"sessionId":draft["sessionId"]}),
        )
    }

    fn refine_issue(&self, body: &[u8], adopt: bool) -> Outcome<Value> {
        let input: Value = serde_json::from_slice(body)?;
        let id = string(&input, "issueId")?;
        if !valid_id(&id) {
            return Err("invalid issue ID".into());
        }
        let saved = self.database.issue(&id)?;
        let mut issue = match &saved {
            Some(issue) => issue.clone(),
            None if !adopt => {
                let first = self.database.load_run(&id)?;
                if first["issueId"].as_str().unwrap_or(&id) != id {
                    return Err("expected an issue ID".into());
                }
                json!({"id":id,"title":first["prompt"],"goal":first["prompt"],"criteria":"",
                    "phase":"open","runCount":0,"latestRunId":null})
            }
            None => return Err("unknown draft".into()),
        };
        let current = issue["acceptedRequirements"]["version"]
            .as_u64()
            .unwrap_or(1);
        let mut drafts = issue["refinements"].as_array().cloned().unwrap_or_default();
        if adopt {
            let draft_id = input["draftId"].as_u64().ok_or("missing draft ID")?;
            let draft = drafts
                .iter()
                .find(|draft| draft["id"] == draft_id)
                .ok_or("unknown draft")?;
            if draft["baseVersion"] != current {
                return Err(
                    "The requirements changed. Generate a new draft before adopting it.".into(),
                );
            }
            let mut accepted = refinement_fields(&input)?;
            accepted["version"] = json!(current + 1);
            accepted["draftId"] = json!(draft_id);
            let mut versions = issue["requirementVersions"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            versions.push(accepted.clone());
            issue["requirementVersions"] = json!(versions);
            issue["acceptedRequirements"] = accepted;
        } else {
            let context = input["context"].as_str().unwrap_or("").trim();
            let active = issue.get("acceptedRequirements").unwrap_or(&issue);
            let mut draft = self.generate_issue_draft(&issue["title"], active, context)?;
            draft["id"] = json!(drafts.len() + 1);
            draft["baseVersion"] = json!(current);
            drafts.push(draft);
            issue["refinements"] = json!(drafts);
        }
        if !self.database.save_issue(&id, &issue, saved.as_ref())? {
            return Err("Issue changed while saving. Refresh and try again.".into());
        }
        Ok(issue)
    }

    fn create_issue(&self, body: &[u8]) -> Outcome<Value> {
        let input: Value = serde_json::from_slice(body)?;
        let original = issue_input(&input)?;
        let id = self.database.new_id()?;
        let id = id.as_str();
        let mut issue = original.clone();
        issue["id"] = json!(id);
        issue["phase"] = json!("open");
        issue["runCount"] = json!(0);
        issue["latestRunId"] = Value::Null;
        if let Some(preview) = input.get("previewId") {
            let preview = preview
                .as_str()
                .filter(|id| valid_id(id))
                .ok_or("invalid preview ID")?;
            let cutoff = unix_ms()?.saturating_sub(24 * 60 * 60 * 1_000);
            let record = self
                .database
                .preview(preview, cutoff)?
                .ok_or("Draft expired or was already used. Generate a new draft.")?;
            if record["issue"] != original {
                return Err("The original issue changed. Generate a new draft.".into());
            }
            let mut draft = record["draft"].clone();
            draft["id"] = json!(1);
            draft["baseVersion"] = json!(1);
            let mut accepted = refinement_fields(&input["requirements"])?;
            accepted["version"] = json!(2);
            accepted["draftId"] = json!(1);
            issue["refinements"] = json!([draft]);
            issue["requirementVersions"] = json!([accepted]);
            issue["acceptedRequirements"] = accepted;
            if !self.database.consume_preview(preview, cutoff, id, &issue)? {
                return Err("Draft was already used. Generate a new draft.".into());
            }
        } else if !self.database.save_issue(id, &issue, None)? {
            return Err("Issue ID already exists.".into());
        }
        Ok(issue)
    }

    fn create_implementation(
        &self,
        body: &[u8],
        parent: Option<&tasks::TraceParent>,
    ) -> Outcome<Value> {
        let input: Value = serde_json::from_slice(body)?;
        let issue_id = string(&input, "issueId")?;
        let prompt = string(&input, "prompt")?;
        if !valid_id(&issue_id) || prompt.len() > 16_384 {
            return Err("Expected an issue ID and instructions up to 16 KiB.".into());
        }
        let request_id = input
            .get("requestId")
            .map(|value| {
                value
                    .as_str()
                    .filter(|id| valid_id(id) && id.len() <= 64)
                    .ok_or("Expected a request ID of at most 64 ASCII letters, digits or hyphens.")
            })
            .transpose()?;
        let id = match request_id {
            Some(key) => format!("implementation-{key}"),
            None => self.database.new_id()?,
        };
        if request_id.is_some()
            && let Some(run) = self.database.run(&id)?
        {
            return matching_implementation(run, &self.project, &issue_id, &prompt);
        }
        let requirements = self
            .issue_requirements(&issue_id)?
            .ok_or("Issue not found.")?;
        let mut run =
            self.implementation_run(&id, Some(&issue_id), &prompt, requirements, false)?;
        tasks::set_trace(self, &mut run, parent)?;
        if !self.database.insert_run(&id, &run)? {
            if request_id.is_some() {
                return matching_implementation(
                    self.database.load_run(&id)?,
                    &self.project,
                    &issue_id,
                    &prompt,
                );
            }
            return Err("Implementation run ID already exists.".into());
        }
        Ok(run)
    }

    fn issue_requirements(&self, id: &str) -> Outcome<Option<Value>> {
        Ok(self.database.issue(id)?.map(|issue| {
            issue.get("acceptedRequirements").cloned().unwrap_or_else(
                || json!({"version":1,"goal":issue["goal"],"criteria":issue["criteria"]}),
            )
        }))
    }

    fn implementation_run(
        &self,
        id: &str,
        issue_id: Option<&str>,
        prompt: &str,
        requirements: Value,
        central: bool,
    ) -> Outcome<Value> {
        let baseline = super::implementation::baseline(central)?;
        let operator_session_id = self.operator_session_id(&baseline.project_key)?;
        let mut run = json!({"id":id,"kind":"implementation","project":self.project,"issueId":issue_id,
            "revision":baseline.revision,"projectKey":baseline.project_key,"targetRef":baseline.target_ref,
            "implementationBackend":baseline.backend,
            "operatorSessionId":operator_session_id,"patchSha256":"","prompt":prompt,"phase":"queued",
            "requirements":requirements,"submittedAtMs":unix_ms()?});
        if let Some(model) = baseline.model {
            run["implementationModel"] = json!(model);
        }
        run["implementationVerification"] =
            super::implementation::verification::Policy::configured()?.initial();
        Ok(run)
    }

    fn operator_session_id(&self, project_key: &str) -> Outcome<String> {
        let key = format!(
            "pika-project-operator\n{}\n{project_key}\n{}",
            self.project, self.instance_id
        );
        Ok(format!("operator-{}", super::implementation::digest(&key)))
    }

    fn create(&self, body: &[u8]) -> Outcome<Value> {
        let input = tasks::standalone_review_input(body)?;
        let prompt = string(&input, "prompt")?;
        let (revision, patch) = if input.get("patch").is_some() {
            let revision = input
                .get("revision")
                .map(|value| value.as_str().ok_or("invalid revision"))
                .transpose()?
                .unwrap_or("")
                .trim()
                .to_owned();
            (revision, string(&input, "patch")?)
        } else {
            super::project::snapshot()?
        };
        if !patch.starts_with("diff --git ") || prompt.len() > 16_384 || revision.len() > 200 {
            return Err(
                "expected a Git unified patch, prompt up to 16 KiB, and revision up to 200 bytes"
                    .into(),
            );
        }
        let digest = super::implementation::digest(&patch);
        let id = self.database.new_id()?;
        let id = id.as_str();
        let issue_id = match input.get("issueId") {
            None => id,
            Some(issue) => issue
                .as_str()
                .filter(|value| valid_id(value))
                .ok_or("invalid issue ID")?,
        };
        let saved_issue = self.database.issue(issue_id)?;
        if issue_id != id && saved_issue.is_none() {
            let issue = self.database.load_run(issue_id)?;
            if !tasks::in_project(&issue, &self.project)
                || issue["issueId"].as_str().unwrap_or(issue_id) != issue_id
            {
                return Err("expected the issue ID, not a follow-up run ID".into());
            }
        }
        let requirements = saved_issue.as_ref().map(|issue| {
            issue
                .get("acceptedRequirements")
                .cloned()
                .unwrap_or_else(|| {
                    json!({
                        "version":1,"goal":issue["goal"],"criteria":issue["criteria"]
                    })
                })
        });
        let artifact = self.state.join(format!("{id}.patch"));
        fs::write(&artifact, patch.as_bytes())?;
        match submit(
            self.database.as_ref(),
            ReviewSubmission {
                id,
                issue_id,
                project: Some(&self.project),
                revision: &revision,
                digest: &digest,
                prompt: &prompt,
                requirements: requirements.as_ref(),
            },
        ) {
            Ok(run) => Ok(run),
            Err(error) => {
                let _ = fs::remove_file(artifact);
                Err(error)
            }
        }
    }

    fn inventory(&self) -> Outcome<Value> {
        let records = self.database.runs()?;
        let mut runs = Vec::new();
        let mut issues = BTreeMap::new();
        let mut issue_order = Vec::new();
        for issue in self.database.issues()? {
            let id = string(&issue, "id")?;
            issue_order.push(id.clone());
            issues.insert(id, issue);
        }
        let mut tool_calls = Vec::new();
        let mut sessions = Vec::new();
        for issue in issues.values() {
            for draft in issue["refinements"].as_array().into_iter().flatten() {
                record_refinement(draft, issue["id"].as_str(), &mut sessions, &mut tool_calls);
            }
        }
        let cutoff = unix_ms()?.saturating_sub(24 * 60 * 60 * 1_000);
        for preview in self.database.previews(cutoff)? {
            record_refinement(&preview["draft"], None, &mut sessions, &mut tool_calls);
        }
        let mut devices = BTreeMap::new();
        let mut workers = BTreeMap::new();
        for run in records
            .into_iter()
            .filter(|run| tasks::in_project(run, &self.project))
        {
            let id = string(&run, "id")?;
            let issue_id = run["issueId"].as_str().unwrap_or(&id);
            let issue = issues.entry(issue_id.to_owned()).or_insert_with(|| {
                issue_order.push(issue_id.to_owned());
                json!({
                    "id":issue_id, "title":run["prompt"], "latestRunId":id,
                    "phase":run["phase"], "runCount":0
                })
            });
            let count = issue["runCount"].as_u64().unwrap_or(0);
            if count == 0 {
                issue["latestRunId"] = json!(id);
                issue["phase"] = run["phase"].clone();
                issue["latestRunKind"] = run["kind"].clone();
                issue["latestRunCommitSha"] = run["commitSha"].clone();
            }
            issue["runCount"] = json!(count + 1);
            if issue_id == id {
                issue["title"] = run["prompt"].clone();
            }
            runs.push(json!({
                "id":id, "issueId":issue_id, "phase":run["phase"], "prompt":run["prompt"],
                "revision":run["revision"], "kind":run["kind"], "commitSha":run["commitSha"]
            }));
            for execution in run["implementationSessions"]
                .as_array()
                .into_iter()
                .flatten()
            {
                if let Some(mut session) = session_summary(
                    execution,
                    &id,
                    execution["profile"].as_str().unwrap_or("implementation"),
                    "Implementation run",
                    None,
                ) {
                    session["issueId"] = json!(issue_id);
                    sessions.push(session);
                }
            }
            for (key, stage) in [("plan", "Planning"), ("finalTurn", "Synthesis")] {
                if let Some(mut session) =
                    session_summary(&run[key], &id, "orchestrator", stage, None)
                {
                    session["issueId"] = json!(issue_id);
                    record_tools(&run[key], &session, &mut tool_calls);
                    sessions.push(session);
                }
            }
            for result in run["results"].as_array().into_iter().flatten() {
                let device = string(result, "deviceId")?;
                let worker = string(result, "workerId")?;
                if let Some(profile) = result["result"]["report"]["profile"].as_str()
                    && let Some(mut session) = session_summary(
                        &result["result"],
                        &id,
                        profile,
                        "Review",
                        Some((&device, &worker)),
                    )
                {
                    session["issueId"] = json!(issue_id);
                    record_tools(&result["result"], &session, &mut tool_calls);
                    sessions.push(session);
                }
                devices.entry(device.clone()).or_insert_with(|| {
                    json!({
                        "id": device, "latestRunId": id
                    })
                });
                workers.entry((device.clone(), worker.clone())).or_insert_with(|| json!({
                    "id": worker, "deviceId":device, "latestRunId":id,
                    "profile":result["result"]["report"]["profile"], "attemptId":result["attemptId"]
                }));
            }
        }
        Ok(json!({
            "project":self.project,"runs":runs,"issues":issue_order.iter().filter_map(|id| issues.get(id)).collect::<Vec<_>>(),
            "devices":devices.into_values().collect::<Vec<_>>(),
            "workers":workers.into_values().collect::<Vec<_>>(),
            "profiles":self.profiles["profileDetails"].as_array().cloned().unwrap_or_default(),
            "sessions":sessions, "toolCalls":tool_calls
        }))
    }

    fn asset(&self, name: &str) -> Response {
        match fs::read(self.assets.join(name)) {
            Ok(bytes) => {
                let mime = match name.rsplit('.').next() {
                    Some("html") => "text/html; charset=utf-8",
                    Some("js") => "text/javascript; charset=utf-8",
                    Some("css") => "text/css; charset=utf-8",
                    Some("svg") => "image/svg+xml",
                    Some("woff2") => "font/woff2",
                    _ => "application/octet-stream",
                };
                (StatusCode::OK, [(header::CONTENT_TYPE, mime)], bytes).into_response()
            }
            Err(_) => error_response(404, "Asset not found."),
        }
    }
}

fn matching_implementation(
    run: Value,
    project: &str,
    issue_id: &str,
    prompt: &str,
) -> Outcome<Value> {
    if run["kind"] != "implementation"
        || !tasks::in_project(&run, project)
        || run["issueId"] != issue_id
        || run["prompt"] != prompt
    {
        return Err("Request ID already belongs to a different implementation request.".into());
    }
    Ok(run)
}

fn extract_issue_title(request: &str) -> String {
    let line = request.lines().next().unwrap_or_default();
    let end = line.char_indices().find_map(|(index, character)| {
        let ends_sentence = matches!(character, '。' | '！' | '？')
            || (matches!(character, '.' | '!' | '?')
                && line[index + character.len_utf8()..].starts_with(char::is_whitespace));
        (index > 0 && ends_sentence).then_some(index)
    });
    let summary = line[..end.unwrap_or(line.len())]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if summary.chars().count() <= 64 {
        return summary;
    }
    let prefix: String = summary.chars().take(64).collect();
    let boundary = prefix
        .rfind(' ')
        .filter(|index| prefix[..*index].chars().count() >= 32);
    format!("{}…", &prefix[..boundary.unwrap_or(prefix.len())])
}

fn issue_input(input: &Value) -> Outcome<Value> {
    if let Some(request) = input.get("request") {
        let request = request.as_str().ok_or("invalid issue request")?.trim();
        if request.is_empty() || request.len() > 8_192 {
            return Err("Describe the work in 8 KiB or less.".into());
        }
        return Ok(json!({"title":extract_issue_title(request),"goal":request,"criteria":""}));
    }

    let title = string(input, "title")?;
    let goal = string(input, "goal")?;
    let criteria = input
        .get("criteria")
        .map(|value| value.as_str().ok_or("invalid criteria"))
        .transpose()?
        .unwrap_or("")
        .trim();
    if title.len() > 200 || goal.len() > 8_192 || criteria.len() > 8_192 {
        return Err("issue title, goal, or criteria exceed the allowed length".into());
    }
    Ok(json!({"title":title.trim(),"goal":goal.trim(),"criteria":criteria}))
}

fn refinement_fields(input: &Value) -> Outcome<Value> {
    let mut result = json!({});
    for field in ["goal", "scope", "criteria", "questions"] {
        let value = input[field]
            .as_str()
            .ok_or_else(|| format!("missing {field}"))?
            .trim();
        if value.len() > 8_192 || (field != "questions" && value.is_empty()) {
            return Err(format!("invalid {field}").into());
        }
        result[field] = json!(value);
    }
    Ok(result)
}

fn record_tools(runtime: &Value, session: &Value, calls: &mut Vec<Value>) {
    for event in runtime["toolEvents"].as_array().into_iter().flatten() {
        let (Some(session_id), Some(tool_id)) = (session["id"].as_str(), event["id"].as_str())
        else {
            continue;
        };
        calls.push(json!({
            "id":format!("{session_id}:{tool_id}"), "toolId":tool_id, "sessionId":session_id,
            "runId":session["runId"], "issueId":session["issueId"], "profile":session["profile"],
            "name":event["name"], "ok":event["ok"], "durationMs":event["span"]["durationMs"]
        }));
    }
}

fn record_refinement(
    draft: &Value,
    issue: Option<&str>,
    sessions: &mut Vec<Value>,
    calls: &mut Vec<Value>,
) {
    let Some(id) = draft["sessionId"].as_str() else {
        return;
    };
    let runtime = &draft["execution"];
    let session = json!({
        "id":id, "runId":null, "issueId":issue, "profile":"orchestrator",
        "stage":"Refinement", "deviceId":null, "workerId":null,
        "messageCount":runtime["messages"].as_array().map(Vec::len), "execution":runtime
    });
    record_tools(runtime, &session, calls);
    sessions.push(session);
}

fn session_summary(
    runtime: &Value,
    run_id: &str,
    profile: &str,
    stage: &str,
    worker: Option<(&str, &str)>,
) -> Option<Value> {
    Some(json!({
        "id":runtime["sessionId"].as_str()?, "runId":run_id, "profile":profile,
        "stage":stage, "deviceId":worker.map(|(device, _)| device), "workerId":worker.map(|(_, worker)| worker),
        "messageCount":runtime["messages"].as_array().map(Vec::len)
    }))
}

struct Web {
    app: Arc<App>,
    wake: mpsc::Sender<()>,
    requests: Arc<Mutex<()>>,
}

impl Web {
    async fn blocking(
        self: Arc<Self>,
        handler: impl FnOnce(&Self) -> Response + Send + 'static,
    ) -> Response {
        let request = self.requests.clone().lock_owned().await;
        self.nonexclusive_blocking(move |web| {
            let _request = request;
            handler(web)
        })
        .await
    }

    async fn nonexclusive_blocking(
        self: Arc<Self>,
        handler: impl FnOnce(&Self) -> Response + Send + 'static,
    ) -> Response {
        match tokio::task::spawn_blocking(move || handler(&self)).await {
            Ok(response) => response,
            Err(error) => {
                eprintln!("request: {error}");
                error_response(500, "Could not process request.")
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Submission {
    Run,
    Implementation,
    Task,
    Issue,
    Preview,
    Refinement,
    Requirements,
}

async fn submit_request(
    State(web): State<Arc<Web>>,
    Extension(submission): Extension<Submission>,
    request: Request,
) -> Response {
    let parent = match submission {
        Submission::Task | Submission::Implementation => tasks::trace_parent(request.headers()),
        _ => None,
    };
    let fenced = request.headers().contains_key(PROJECT_INSTANCE_HEADER);
    let token = tasks::resume_token(request.headers()).map(str::to_owned);
    match json_request_body(request).await {
        Ok(body) => {
            web.blocking(move |web| {
                submission.respond(web, body, parent.as_ref(), fenced, token.as_deref())
            })
            .await
        }
        Err((status, error)) => error_response(status, error),
    }
}

async fn json_request_body(request: Request) -> Result<Bytes, ResponseError> {
    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next());
    if content_type != Some("application/json") {
        return Err((415, "Expected application/json."));
    }
    match to_bytes(request.into_body(), MAX_REQUEST).await {
        Ok(body) => Ok(body),
        Err(ref error)
            if std::error::Error::source(error)
                .is_some_and(|source| source.is::<http_body_util::LengthLimitError>()) =>
        {
            Err((413, "Request exceeds 1 MiB."))
        }
        Err(_) => Err((400, "Could not read request.")),
    }
}

impl Submission {
    fn respond(
        self,
        web: &Web,
        body: Bytes,
        parent: Option<&tasks::TraceParent>,
        fenced: bool,
        token: Option<&str>,
    ) -> Response {
        let app = &web.app;
        let (status, result) = match self {
            Self::Run => (202, app.create(&body)),
            Self::Implementation => (202, app.create_implementation(&body, parent)),
            Self::Task => return tasks::submit(web, &body, parent, fenced, token),
            Self::Issue => (201, app.create_issue(&body)),
            Self::Preview => (200, app.preview_issue(&body)),
            Self::Refinement | Self::Requirements => (
                200,
                app.refine_issue(&body, matches!(self, Self::Requirements)),
            ),
        };
        match result {
            Ok(value) => {
                if matches!(self, Self::Run | Self::Implementation) {
                    let _ = web.wake.send(());
                }
                json_response(status, value)
            }
            Err(error) => error_response(400, &error.to_string()),
        }
    }
}

async fn inventory(State(web): State<Arc<Web>>) -> Response {
    web.blocking(|web| match web.app.inventory() {
        Ok(inventory) => json_response(200, inventory),
        Err(error) => {
            eprintln!("inventory: {error}");
            error_response(500, "Could not load inventory.")
        }
    })
    .await
}

fn stored_run(web: &Web, id: &str) -> Result<Value, ResponseError> {
    if !valid_id(id) {
        return Err((404, "Run not found."));
    }
    match web.app.database.run(id) {
        Ok(Some(run)) if tasks::in_project(&run, &web.app.project) => Ok(run),
        Ok(_) => Err((404, "Run not found.")),
        Err(error) => {
            eprintln!("load run: {error}");
            Err((500, "Could not load run."))
        }
    }
}

fn run_response(web: &Web, status: u16, run: Value, task: bool) -> Response {
    if task {
        tasks::run_response(status, run, &web.app.project)
    } else {
        tasks::public_run_response(status, run)
    }
}

async fn run_status(
    State(web): State<Arc<Web>>,
    RoutePath(id): RoutePath<String>,
    task: Option<Extension<tasks::Contract>>,
) -> Response {
    let task = task.is_some();
    web.blocking(move |web| match stored_run(web, &id) {
        Ok(run) => run_response(web, 200, run, task),
        Err((status, error)) => error_response(status, error),
    })
    .await
}

async fn answer_run(
    State(web): State<Arc<Web>>,
    RoutePath(id): RoutePath<String>,
    task: Option<Extension<tasks::Contract>>,
    request: Request,
) -> Response {
    let task = task.is_some();
    let fenced = request.headers().contains_key(PROJECT_INSTANCE_HEADER);
    let token = tasks::resume_token(request.headers()).map(str::to_owned);
    if !valid_id(&id) {
        return error_response(404, "Run not found.");
    }
    if request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        != Some("application/json")
    {
        return error_response(415, "Expected application/json.");
    }
    let body = match to_bytes(request.into_body(), MAX_REQUEST).await {
        Ok(body) => body,
        Err(_) => return error_response(400, "Could not read answer."),
    };
    let input: Value = match serde_json::from_slice(&body) {
        Ok(input) => input,
        Err(_) => return error_response(400, "Expected a JSON answer."),
    };
    let (question, answer) = match (string(&input, "questionId"), string(&input, "answer")) {
        (Ok(question), Ok(answer)) if valid_id(&question) && answer.len() <= 16_384 => {
            (question, answer)
        }
        _ => return error_response(400, "Expected a question ID and an answer up to 16 KiB."),
    };
    web.blocking(move |web| {
        let run = match stored_run(web, &id) {
            Ok(run) => run,
            Err((status, error)) => return error_response(status, error),
        };
        if tasks::is_central_task(&id, &run) {
            if !fenced {
                return error_response(409, "Answer this task through Central.");
            }
            if let Err((status, error)) = tasks::verify_resume_token(&run, token.as_deref()) {
                return error_response(status, error);
            }
        }
        match web
            .app
            .database
            .answer_run(&id, &question, &answer, unix_ms().unwrap_or_default())
        {
            Ok(Some(run)) => {
                let _ = web.wake.send(());
                run_response(web, 202, run, task)
            }
            Ok(None) => match web.app.database.run(&id) {
                Ok(Some(run))
                    if run["answers"].as_array().is_some_and(|answers| {
                        answers
                            .iter()
                            .any(|entry| entry["id"] == question && entry["answer"] == answer)
                    }) =>
                {
                    run_response(web, 202, run, task)
                }
                Ok(Some(_)) => {
                    error_response(409, "This question is no longer waiting for that answer.")
                }
                Ok(None) => error_response(404, "Run not found."),
                Err(error) => {
                    eprintln!("load run for answer: {error}");
                    error_response(500, "Could not load run.")
                }
            },
            Err(error) => {
                eprintln!("save run answer: {error}");
                error_response(500, "Could not save answer.")
            }
        }
    })
    .await
}

async fn cancel_run(
    State(web): State<Arc<Web>>,
    RoutePath(id): RoutePath<String>,
    task: Option<Extension<tasks::Contract>>,
) -> Response {
    let task = task.is_some();
    web.blocking(move |web| {
        if !valid_id(&id) {
            return error_response(404, "Run not found.");
        }
        if let Err((status, error)) = stored_run(web, &id) {
            return error_response(status, error);
        }
        let result = (|| -> Outcome<Option<Value>> {
            let cancelled = {
                let exports = web
                    .app
                    .snapshot_exports
                    .lock()
                    .map_err(|_| "Snapshot export lock unavailable")?;
                let cancelled = web.app.database.cancel_run(&id, unix_ms()?)?;
                if cancelled.is_some()
                    && let Some(export) = exports.get(&id)
                {
                    export.cancel();
                }
                cancelled
            };
            if let Some(run) = cancelled {
                let active = web
                    .app
                    .active_run
                    .lock()
                    .map_err(|_| "Active run lock unavailable")?;
                if let Some((active_id, cancellation)) = active.as_ref()
                    && active_id == &id
                {
                    cancellation.cancel();
                }
                return Ok(Some(run));
            }
            web.app.database.run(&id)
        })();
        match result {
            Ok(Some(run)) if run["phase"] == "cancelled" => run_response(web, 200, run, task),
            Ok(Some(_)) => error_response(409, "This run can no longer be cancelled."),
            Ok(None) => error_response(404, "Run not found."),
            Err(error) => {
                eprintln!("run cancellation: {error}");
                error_response(500, "Could not cancel run.")
            }
        }
    })
    .await
}

async fn run_events(
    State(web): State<Arc<Web>>,
    RoutePath(id): RoutePath<String>,
    task: Option<Extension<tasks::Contract>>,
    uri: Uri,
) -> Response {
    let task = task.is_some();
    let after = match uri.query() {
        None => 0,
        Some(query) => match query
            .strip_prefix("after=")
            .and_then(|value| value.parse::<i64>().ok())
        {
            Some(cursor) if cursor >= 0 => cursor,
            _ => return error_response(400, "Expected a non-negative event cursor."),
        },
    };
    web.blocking(move |web| {
        if !valid_id(&id) {
            return error_response(404, "Run not found.");
        }
        if let Err((status, error)) = stored_run(web, &id) {
            return error_response(status, error);
        }
        match web.app.database.run_events(&id, after) {
            Ok(Some(events)) if task => tasks::events_response(events),
            Ok(Some(events)) => json_response(200, events),
            Ok(None) => error_response(404, "Run not found."),
            Err(error) => {
                eprintln!("run events: {error}");
                error_response(500, "Could not load run events.")
            }
        }
    })
    .await
}

async fn index(State(web): State<Arc<Web>>) -> Response {
    web.blocking(|web| web.app.asset("index.html")).await
}

async fn static_asset(State(web): State<Arc<Web>>, uri: Uri) -> Response {
    let asset = &uri.path()["/assets/".len()..];
    if asset.is_empty()
        || !asset
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
    {
        return error_response(404, "Asset not found.");
    }
    let name = format!("assets/{asset}");
    web.blocking(move |web| web.app.asset(&name)).await
}

async fn route_not_found() -> Response {
    error_response(404, "Route not found.")
}

async fn request_policy(State(web): State<Arc<Web>>, request: Request, next: Next) -> Response {
    let host = request.headers().get(header::HOST);
    let origin = request.headers().get(header::ORIGIN);
    let allowed = host.is_some_and(|host| host == web.app.host.as_str())
        && origin.is_none_or(|origin| origin == format!("http://{}", web.app.host).as_str());
    let mut instances = request.headers().get_all(PROJECT_INSTANCE_HEADER).iter();
    let matches_instance = match instances.next() {
        Some(instance) => instance == web.app.instance_id.as_str() && instances.next().is_none(),
        None => !request.uri().path().starts_with("/internal/project-tasks/"),
    };
    let mut response = if !allowed {
        error_response(403, "Request origin is not allowed.")
    } else if !matches_instance {
        error_response(409, "Project executor state does not match.")
    } else if request.method() == Method::HEAD {
        route_not_found().await
    } else {
        next.run(request).await
    };
    response.headers_mut().remove(header::ALLOW);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn router(web: Arc<Web>) -> Router {
    Router::new()
        .merge(tasks::routes())
        .route("/v1/trace-viewer", get(trace_viewer))
        .route(
            "/api/runs",
            post(submit_request).layer(Extension(Submission::Run)),
        )
        .route(
            "/api/implementations",
            post(submit_request).layer(Extension(Submission::Implementation)),
        )
        .route(
            "/api/issues",
            post(submit_request).layer(Extension(Submission::Issue)),
        )
        .route(
            "/api/issue-previews",
            post(submit_request).layer(Extension(Submission::Preview)),
        )
        .route(
            "/api/issue-refinements",
            post(submit_request).layer(Extension(Submission::Refinement)),
        )
        .route(
            "/api/issue-requirements",
            post(submit_request).layer(Extension(Submission::Requirements)),
        )
        .route("/api/inventory", get(inventory))
        .route(
            "/api/issues/{issue}/central-reviews",
            get(central::list).post(central::submit),
        )
        .route(
            "/api/issues/{issue}/central-reviews/{id}",
            get(central::detail),
        )
        .route(
            "/api/issues/{issue}/central-reviews/{id}/cancel",
            post(central::cancel),
        )
        .route(
            "/api/issues/{issue}/central-reviews/{id}/answer",
            post(central::answer),
        )
        .route(
            "/api/issues/{issue}/central-reviews/{id}/transcripts/{stage}/{generation}",
            get(central::transcript),
        )
        .route("/api/run-cancellations/{id}", post(cancel_run))
        .route("/api/run-answers/{id}", post(answer_run))
        .route("/api/run-events/{id}", get(run_events))
        .route(
            "/api/runs/",
            get(|| async { error_response(404, "Run not found.") }),
        )
        .route("/api/runs/{*id}", get(run_status))
        .route("/", get(index))
        .route("/issues", get(index))
        .route("/runs", get(index))
        .route("/sessions", get(index))
        .route("/agents", get(index))
        .route("/tool-calls", get(index))
        .route("/devices", get(index))
        .route("/workers", get(index))
        .route("/profiles", get(index))
        .route("/issues/{*record}", get(index))
        .route("/runs/{*record}", get(index))
        .route("/sessions/{*record}", get(index))
        .route("/devices/{*record}", get(index))
        .route("/profiles/{*record}", get(index))
        .route("/assets/", get(static_asset))
        .route("/assets/{*name}", get(static_asset))
        .fallback(route_not_found)
        .method_not_allowed_fallback(route_not_found)
        .layer(middleware::from_fn_with_state(web.clone(), request_policy))
        .with_state(web)
}

async fn trace_viewer(State(web): State<Arc<Web>>) -> Response {
    let template = web.app.trace_viewer.as_ref().map(TraceViewer::template);
    json_response(200, json!({"template": template}))
}

fn error_response(status: u16, message: &str) -> Response {
    json_response(status, json!({"error":message}))
}

fn json_response(status: u16, value: Value) -> Response {
    (
        StatusCode::from_u16(status).expect("valid response status"),
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        value.to_string(),
    )
        .into_response()
}

pub fn serve(
    address: &str,
    state: PathBuf,
    worker_fence: PathBuf,
    assets: &Path,
    profiles: &Path,
    database: Box<dyn Store>,
) -> Outcome<()> {
    let address: SocketAddr = address.parse()?;
    if !address.ip().is_loopback() || address.port() == 0 {
        return Err("serve requires a loopback address and a fixed port".into());
    }
    let assets = assets.canonicalize()?;
    if !assets.join("index.html").is_file() {
        return Err("build the web assets before starting the service".into());
    }
    let profiles: Value = serde_json::from_slice(&fs::read(profiles)?)?;
    let app = Arc::new(App {
        central: central::Central::configure()?,
        trace_viewer: TraceViewer::from_env()?,
        project: tasks::configured_project()?,
        instance_id: database.instance_id()?,
        state,
        worker_fence,
        database,
        assets,
        profiles,
        host: address.to_string(),
        active_run: SyncMutex::new(None),
        snapshot_exports: SyncMutex::new(BTreeMap::new()),
    });
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_io()
        .enable_time()
        .build()?;
    let listener = std::net::TcpListener::bind(address)?;
    listener.set_nonblocking(true)?;
    super::implementation::retry_model_settlements(&runtime, &app.state)?;
    let (wake, work) = mpsc::channel();
    let runner = app.clone();
    std::thread::spawn(move || {
        loop {
            if let Err(error) = runner.drain() {
                eprintln!("scheduler: {error}");
            }
            match work.recv_timeout(Duration::from_secs(2)) {
                Ok(()) | Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    });
    let routes = router(Arc::new(Web {
        app,
        wake,
        requests: Arc::new(Mutex::new(())),
    }));
    runtime.block_on(async {
        let listener = tokio::net::TcpListener::from_std(listener)?;
        println!("http://{address}");
        axum::serve(listener, routes).await?;
        Ok(())
    })
}
