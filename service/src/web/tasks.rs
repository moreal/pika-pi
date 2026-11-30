use super::{
    App, ResponseError, Submission, Web, answer_run, cancel_run, error_response, json_request_body,
    json_response, run_events, run_status, stored_run, submit_request,
};
use crate::{Cancellation, Outcome, unix_ms, valid_id};
use crate::{
    cancellation::OutputLimitExceeded,
    implementation::{digest, remote_review, verification::VERIFICATION_ARTIFACT_LIMIT},
};
use axum::{
    Extension, Router,
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use pika_pi_domain::{
    artifacts::InputArtifacts, implementation_follow_up::ImplementationFollowUp,
    project_sandbox::ProjectSandbox, project_skills::ProjectSkills,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, env, sync::Arc};
use subtle::ConstantTimeEq;

const MAX_INSTRUCTIONS: usize = 16_384;
const VERIFICATION_ARTIFACT_NOT_FOUND: ResponseError = (404, "Verification artifact not found.");
const PROJECT_RESUME_TOKEN_HEADER: &str = "x-pika-project-resume-token";
const RESUME_TOKEN_HASH: &str = "centralResumeTokenHash";
const FIELDS: [&str; 8] = [
    "requestId",
    "project",
    "outcome",
    "constraints",
    "criteria",
    "issueId",
    "inputArtifacts",
    "followUp",
];
const STATES: [&str; 6] = [
    "queued",
    "running",
    "waiting",
    "succeeded",
    "failed",
    "cancelled",
];

#[derive(Clone)]
pub(super) struct Contract;

pub(super) fn routes() -> Router<Arc<Web>> {
    Router::new()
        .route(
            "/v1/tasks",
            get(list)
                .post(submit_request)
                .layer(Extension(Submission::Task)),
        )
        .route("/v1/tasks/{id}", get(run_status))
        .route("/v1/tasks/{id}/events", get(run_events))
        .route(
            "/v1/tasks/{id}/verification-artifacts/{sha256}",
            get(verification_artifact),
        )
        .route("/v1/tasks/{id}/answer", post(answer_run))
        .route("/v1/tasks/{id}/cancel", post(cancel_run))
        .route(
            "/v1/projects/{project}/operator-session",
            get(operator_session),
        )
        .route(
            "/internal/project-executor/identity",
            get(executor_identity),
        )
        .route("/internal/project-tasks/{id}", get(project_task))
        .route(
            "/internal/project-tasks/{id}/verification-artifacts/{sha256}",
            get(project_verification_artifact),
        )
        .route(
            "/internal/project-tasks/{id}/review-snapshot",
            get(review_snapshot),
        )
        .route(
            "/internal/project-tasks/{id}/remote-review",
            post(remote_review_receipt),
        )
        .route(
            "/internal/project-tasks/{id}/cancel-before-start",
            post(cancel_before_start),
        )
        .route(
            "/internal/project-tasks/{id}/resume-budget",
            post(resume_budget),
        )
        .layer(Extension(Contract))
}

pub(super) fn configured_project() -> Outcome<String> {
    match env::var("PIKA_PROJECT_ID") {
        Ok(project) if valid_project_id(&project) => Ok(project),
        Err(env::VarError::NotPresent) => Ok("local".to_owned()),
        _ => Err("PIKA_PROJECT_ID must be a project identifier.".into()),
    }
}

fn valid_project_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && !matches!(id, "." | "..")
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

pub(super) fn standalone_review_input(body: &[u8]) -> Outcome<Value> {
    #[derive(Deserialize)]
    struct Input {
        #[serde(default)]
        sandbox: ProjectSandbox,
        #[serde(flatten)]
        review: Value,
    }

    let input: Input = serde_json::from_slice(body)?;
    if !input.sandbox.is_empty() {
        return Err(
            "Project sandbox restrictions are only supported for implementation tasks.".into(),
        );
    }
    Ok(input.review)
}

async fn executor_identity(State(web): State<Arc<Web>>) -> Response {
    json_response(
        200,
        json!({"project":web.app.project,"instanceId":web.app.instance_id,
            "projectTaskSkills":true,"projectTaskSandbox":true,"projectTaskFollowUp":true}),
    )
}

async fn operator_session(State(web): State<Arc<Web>>, Path(project): Path<String>) -> Response {
    if project != web.app.project {
        return error_response(404, "Project not found.");
    }
    web.blocking(move |web| {
        let project_key = match crate::implementation::current_project_key() {
            Ok(key) => key,
            Err(error) => {
                eprintln!("project checkout: {error}");
                return error_response(404, "Project operator session is unavailable.");
            }
        };
        let session = || -> Outcome<Value> {
            let id = web.app.operator_session_id(&project_key)?;
            let turns = web.app.database.operator_turns(&id)?;
            Ok(json!({"id":id,"project":project,"turns":turns}))
        };
        match session() {
            Ok(session) => json_response(200, session),
            Err(error) => {
                eprintln!("load operator session: {error}");
                error_response(500, "Could not load project operator session.")
            }
        }
    })
    .await
}

async fn verification_artifact(
    State(web): State<Arc<Web>>,
    Path((id, sha256)): Path<(String, String)>,
) -> Response {
    web.blocking(move |web| {
        match stored_run(web, &id)
            .and_then(|run| load_verification_artifact(&web.app, &run, &id, &sha256))
        {
            Ok(artifact) => json_response(200, artifact),
            Err((status, message)) => error_response(status, message),
        }
    })
    .await
}

async fn project_verification_artifact(
    State(web): State<Arc<Web>>,
    Path((id, sha256)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    web.blocking(move |web| {
        match protected_project_task(&web.app, &id, resume_token(&headers))
            .and_then(|run| load_verification_artifact(&web.app, &run, &id, &sha256))
        {
            Ok(artifact) => json_response(200, artifact),
            Err((status, message)) => error_response(status, message),
        }
    })
    .await
}

fn load_verification_artifact(
    app: &App,
    run: &Value,
    id: &str,
    sha256: &str,
) -> Result<Value, ResponseError> {
    if sha256.len() != 64 || !lower_hex(sha256) || run["kind"] != "implementation" {
        return Err(VERIFICATION_ARTIFACT_NOT_FOUND);
    }
    let reference = run["implementationVerification"]["checks"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|check| {
            matches!(
                check["status"].as_str(),
                Some("passed" | "failed" | "timed_out")
            ) && check["artifact"]["sha256"] == sha256
        })
        .ok_or(VERIFICATION_ARTIFACT_NOT_FOUND)?;
    let invalid = (500, "Stored verification artifact is invalid.");
    let size = reference["artifact"]["sizeBytes"]
        .as_u64()
        .filter(|size| (1..=VERIFICATION_ARTIFACT_LIMIT as u64).contains(size))
        .ok_or(invalid)?;
    let artifact = app
        .database
        .verification_artifact(id, sha256)
        .map_err(|_| (500, "Could not load verification artifact."))?
        .ok_or(VERIFICATION_ARTIFACT_NOT_FOUND)?;
    let bytes = artifact.to_string();
    if bytes.len() as u64 != size || digest(&bytes) != sha256 {
        return Err(invalid);
    }
    Ok(artifact)
}

fn state(phase: &Value) -> Option<&'static str> {
    match phase.as_str()? {
        "queued" => Some("queued"),
        "delegated" | "reviewed" => Some("running"),
        "waiting" => Some("waiting"),
        "completed" => Some("succeeded"),
        "failed" | "error" => Some("failed"),
        "cancelled" => Some("cancelled"),
        _ => None,
    }
}

pub(super) fn in_project(run: &Value, project: &str) -> bool {
    run.get("project").is_none_or(|stored| stored == project)
}

pub(super) fn run_response(status: u16, mut run: Value, project: &str) -> Response {
    let Some(state) = state(&run["phase"]) else {
        return error_response(500, "Stored run has an unknown phase.");
    };
    run["project"] = json!(project);
    run["state"] = json!(state);
    run["outcome"] = run["prompt"].clone();
    public_run_response(status, run)
}

pub(super) fn public_run_response(status: u16, mut run: Value) -> Response {
    if let Some(fields) = run.as_object_mut() {
        fields.remove(RESUME_TOKEN_HASH);
        fields.remove("remoteReview");
        fields.remove(crate::implementation::PREPARED_COMMIT_SHA);
    }
    if run["id"]
        .as_str()
        .is_some_and(|id| is_central_task(id, &run))
    {
        run["answerViaCentral"] = json!(true);
    }
    if run["kind"] == "implementation" {
        match implementation_review_plan(&run) {
            Ok(plan) => run["implementationReviewPlan"] = plan,
            Err((status, message)) => return error_response(status, message),
        }
    }
    match project_artifact_manifest(&mut run) {
        Ok(Some(manifest)) => run["inputArtifacts"] = manifest,
        Ok(None) => {}
        Err((code, message)) => return error_response(code, message),
    }
    json_response(status, run)
}

fn implementation_review_plan(run: &Value) -> Result<Value, ResponseError> {
    crate::implementation::review_plan(run).map_err(|_| (500, "Stored review plan is invalid."))
}

fn project_artifact_manifest(run: &mut Value) -> Result<Option<Value>, ResponseError> {
    let input = run
        .get_mut("taskRequest")
        .and_then(Value::as_object_mut)
        .and_then(|request| request.get_mut("inputArtifacts"));
    let Some(input) = input else {
        return Ok(None);
    };
    let artifacts: InputArtifacts = serde_json::from_value(input.take())
        .map_err(|_| (500, "Stored task input artifacts are invalid."))?;
    let manifest = json!(artifacts.manifest());
    *input = manifest.clone();
    Ok(Some(manifest))
}

pub(super) fn events_response(mut result: Value) -> Response {
    let Some(current) = state(&result["phase"]) else {
        return error_response(500, "Stored run has an unknown phase.");
    };
    let Some(events) = result["events"].as_array_mut() else {
        return error_response(500, "Could not load run events.");
    };
    for event in events {
        let Some(value) = state(&event["phase"]) else {
            return error_response(500, "Stored run event has an unknown phase.");
        };
        event["state"] = json!(value);
    }
    result["state"] = json!(current);
    json_response(200, result)
}

async fn list(State(web): State<Arc<Web>>, uri: Uri) -> Response {
    let mut source = reqwest::Url::parse("http://localhost/").expect("valid filter URL");
    source.set_query(uri.query());
    let mut filters = BTreeMap::new();
    for (key, value) in source.query_pairs() {
        if !matches!(key.as_ref(), "project" | "state") || filters.insert(key, value).is_some() {
            return error_response(400, "Expected unique project or state filters.");
        }
    }
    let project_filter = filters.get("project");
    let state_filter = filters.get("state");
    if project_filter.is_some_and(|project| !valid_project_id(project)) {
        return error_response(400, "Expected a valid project ID.");
    }
    if state_filter.is_some_and(|state| !STATES.contains(&state.as_ref())) {
        return error_response(
            400,
            "Expected queued, running, waiting, succeeded, failed or cancelled.",
        );
    }
    let project = web.app.project.clone();
    if project_filter.is_some_and(|filter| filter != &project) {
        return json_response(200, json!({"project":project,"tasks":[]}));
    }
    let state_filter = state_filter.map(|state| state.as_ref().to_owned());
    web.blocking(move |web| {
        let runs = match web.app.database.runs() {
            Ok(values) => values,
            Err(error) => {
                eprintln!("list tasks: {error}");
                return error_response(500, "Could not load tasks.");
            }
        };
        let mut tasks = Vec::new();
        for run in runs.into_iter().filter(|run| in_project(run, &project)) {
            let Some(task_state) = state(&run["phase"]) else {
                return error_response(500, "Stored run has an unknown phase.");
            };
            if state_filter
                .as_deref()
                .is_none_or(|filter| filter == task_state)
            {
                tasks.push(json!({
                    "id":run["id"],"project":project,"state":task_state,"phase":run["phase"],
                    "issueId":run["issueId"],"outcome":run["prompt"],"prompt":run["prompt"],
                    "revision":run["revision"],"commitSha":run["commitSha"],
                    "submittedAtMs":run["submittedAtMs"],"finishedAtMs":run["finishedAtMs"],
                }));
            }
        }
        json_response(200, json!({"project":project,"tasks":tasks}))
    })
    .await
}

#[derive(Deserialize)]
struct TaskInput {
    #[serde(default)]
    skills: ProjectSkills,
    #[serde(default)]
    sandbox: ProjectSandbox,
    #[serde(flatten)]
    body: Value,
}

struct TaskRequest<'a> {
    request_id: &'a str,
    project: &'a str,
    outcome: &'a str,
    constraints: Vec<&'a str>,
    criteria: Vec<&'a str>,
    issue_id: Option<&'a str>,
    input_artifacts: InputArtifacts,
    follow_up: Option<ImplementationFollowUp>,
    skills: &'a ProjectSkills,
    sandbox: &'a ProjectSandbox,
}

fn instruction(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.trim().is_empty())
}

fn instructions<'a>(input: &'a Value, key: &'static str) -> Result<Vec<&'a str>, &'static str> {
    let invalid = match key {
        "constraints" => "Expected constraints to be an array of nonempty strings.",
        _ => "Expected criteria to be an array of nonempty strings.",
    };
    let Some(values) = input.get(key) else {
        return Ok(Vec::new());
    };
    values
        .as_array()
        .ok_or(invalid)?
        .iter()
        .map(|value| instruction(value).ok_or(invalid))
        .collect()
}

impl<'a> TaskRequest<'a> {
    fn parse(request: &'a TaskInput) -> Result<Self, &'static str> {
        let input = &request.body;
        let object = input.as_object().ok_or("Expected a task object.")?;
        if object.keys().any(|key| !FIELDS.contains(&key.as_str())) {
            return Err("Unknown task field.");
        }
        let request_id = input["requestId"]
            .as_str()
            .filter(|id| valid_id(id) && id.len() <= 64)
            .ok_or("Expected a request ID of at most 64 ASCII letters, digits or hyphens.")?;
        let project = input["project"]
            .as_str()
            .filter(|id| valid_project_id(id))
            .ok_or("Expected a project ID.")?;
        let outcome =
            instruction(&input["outcome"]).ok_or("Expected a nonempty Markdown outcome.")?;
        let constraints = instructions(input, "constraints")?;
        let criteria = instructions(input, "criteria")?;
        let description_bytes = outcome.len()
            + constraints
                .iter()
                .chain(&criteria)
                .map(|line| line.len())
                .sum::<usize>();
        if description_bytes > MAX_INSTRUCTIONS {
            return Err("Task outcome, constraints and criteria must fit within 16 KiB total.");
        }
        let issue_id = input
            .get("issueId")
            .map(|value| {
                value
                    .as_str()
                    .filter(|id| valid_id(id))
                    .ok_or("Expected a valid issue ID.")
            })
            .transpose()?;
        let input_artifacts = input
            .get("inputArtifacts")
            .map(|value| serde_json::from_value(value.clone()))
            .transpose()
            .map_err(
                |_| "Expected valid input artifacts whose SHA-256 hashes match their content.",
            )?
            .unwrap_or_default();
        let follow_up: Option<ImplementationFollowUp> = input
            .get("followUp")
            .map(|value| serde_json::from_value(value.clone()))
            .transpose()
            .map_err(|_| "Expected valid previous implementation context.")?;
        if follow_up.as_ref().is_some_and(|context| !context.valid()) {
            return Err("Previous implementation context does not meet its limits.");
        }
        Ok(Self {
            request_id,
            project,
            outcome,
            constraints,
            criteria,
            issue_id,
            input_artifacts,
            follow_up,
            skills: &request.skills,
            sandbox: &request.sandbox,
        })
    }

    fn document(&self) -> Value {
        let mut request = json!({
            "requestId":self.request_id,"project":self.project,"outcome":self.outcome,
            "constraints":self.constraints,"criteria":self.criteria,
        });
        if let Some(issue_id) = self.issue_id {
            request["issueId"] = json!(issue_id);
        }
        if !self.input_artifacts.is_empty() {
            request["inputArtifacts"] = json!(self.input_artifacts);
        }
        if let Some(context) = &self.follow_up {
            request["followUp"] = json!(context);
        }
        if !self.skills.is_empty() {
            request["skills"] = json!(self.skills);
        }
        if !self.sandbox.is_empty() {
            request["sandbox"] = json!(self.sandbox);
        }
        request
    }

    fn requirements(&self, app: &App) -> Result<Value, ResponseError> {
        let mut requirements = json!({
            "version":1,"goal":self.outcome,"criteria":self.criteria,"constraints":self.constraints,
        });
        if let Some(issue_id) = self.issue_id {
            match app.issue_requirements(issue_id) {
                Ok(Some(issue)) => {
                    requirements["version"] = issue["version"].clone();
                    requirements["issueRequirements"] = issue;
                }
                Ok(None) => return Err((404, "Issue not found.")),
                Err(error) => {
                    eprintln!("load task issue: {error}");
                    return Err((500, "Could not load issue."));
                }
            }
        }
        Ok(requirements)
    }
}

fn replay(app: &App, id: &str, request: &Value) -> Result<Option<Value>, ResponseError> {
    match app.database.run(id) {
        Ok(Some(run)) if run["taskRequest"] == *request => Ok(Some(run)),
        Ok(Some(_)) => Err((409, "Request ID already belongs to a different task.")),
        Ok(None) => Ok(None),
        Err(error) => {
            eprintln!("load task for replay: {error}");
            Err((500, "Could not load task."))
        }
    }
}

fn hex_id(value: &str) -> bool {
    value.len() == 32 && lower_hex(value)
}

pub(super) struct TraceParent {
    trace_id: String,
    parent_id: String,
}

pub(super) fn trace_parent(headers: &HeaderMap) -> Option<TraceParent> {
    let mut values = headers.get_all("traceparent").iter();
    let value = values.next()?.to_str().ok()?;
    if values.next().is_some() {
        return None;
    }
    let mut fields = value.split('-');
    let [Some("00"), Some(trace), Some(parent), Some(flags)] =
        [fields.next(), fields.next(), fields.next(), fields.next()]
    else {
        return None;
    };
    let parent_valid =
        parent.len() == 16 && parent.bytes().any(|byte| byte != b'0') && lower_hex(parent);
    (fields.next().is_none()
        && hex_id(trace)
        && trace.bytes().any(|byte| byte != b'0')
        && parent_valid
        && flags.len() == 2
        && lower_hex(flags))
    .then(|| TraceParent {
        trace_id: trace.to_owned(),
        parent_id: parent.to_owned(),
    })
}

fn lower_hex(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(super) fn resume_token(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(PROJECT_RESUME_TOKEN_HEADER).iter();
    let value = values.next()?.to_str().ok()?;
    (values.next().is_none() && value.len() == 64 && lower_hex(value)).then_some(value)
}

fn resume_token_hash(token: Option<&str>) -> Result<String, ResponseError> {
    let token = token.ok_or((
        409,
        "Central task requires the project executor's resume token.",
    ))?;
    Ok(format!("{:x}", Sha256::digest(token.as_bytes())))
}

pub(super) fn verify_resume_token(run: &Value, token: Option<&str>) -> Result<(), ResponseError> {
    let Some(expected) = run.get(RESUME_TOKEN_HASH) else {
        return Ok(());
    };
    let supplied = resume_token_hash(token)?;
    if expected
        .as_str()
        .is_some_and(|expected| expected.as_bytes().ct_eq(supplied.as_bytes()).into())
    {
        return Ok(());
    }
    Err((409, "Project resume token does not match this task."))
}

pub(super) fn set_trace(app: &App, run: &mut Value, parent: Option<&TraceParent>) -> Outcome<()> {
    if let Some(parent) = parent {
        run["traceId"] = json!(parent.trace_id);
        run["traceParentSpanId"] = json!(parent.parent_id);
    } else {
        run["traceId"] = json!(app.database.new_id()?);
    }
    Ok(())
}

fn central_request_id(id: &str) -> Option<&str> {
    let request_id = id.strip_prefix("task-")?;
    hex_id(request_id.strip_prefix("central-")?).then_some(request_id)
}

pub(super) fn is_central_task(id: &str, run: &Value) -> bool {
    run["kind"] == "implementation"
        && central_request_id(id)
            .is_some_and(|request_id| run["taskRequest"]["requestId"] == request_id)
}

fn project_task_response(app: &App, mut run: Value, token: Option<&str>) -> Response {
    if let Err((status, error)) = verify_resume_token(&run, token) {
        return error_response(status, error);
    }
    let Some(state) = state(&run["phase"]) else {
        return error_response(500, "Stored run has an unknown phase.");
    };
    let cleanup_pending = if state == "cancelled" {
        let Some(id) = run["id"].as_str() else {
            return error_response(500, "Invalid task ID.");
        };
        let Ok(exporting) = app
            .snapshot_exports
            .lock()
            .map(|exports| exports.contains_key(id))
        else {
            return error_response(500, "Could not confirm task cleanup.");
        };
        let Ok(active) = app.active_run.lock() else {
            return error_response(500, "Could not confirm task cleanup.");
        };
        exporting
            || active
                .as_ref()
                .is_some_and(|(active_id, _)| active_id == id)
    } else {
        false
    };
    let resume_protected = run.get(RESUME_TOKEN_HASH).is_some();
    let plan = match implementation_review_plan(&run) {
        Ok(plan) => plan,
        Err((status, message)) => return error_response(status, message),
    };
    let Some(fields) = run.as_object_mut() else {
        return error_response(500, "Stored run is invalid.");
    };
    fields.retain(|key, value| {
        if key == "implementationSummary" {
            return value
                .as_str()
                .is_some_and(|summary| summary.len() <= 16_384 && !summary.contains('\0'));
        }
        matches!(
            key.as_str(),
            "id" | "project"
                | "taskRequest"
                | "phase"
                | "question"
                | "budgetHold"
                | "answers"
                | "commitSha"
                | "revision"
                | "resultTree"
                | "patchSha256"
                | "resultDiff"
                | "implementationReviews"
                | "operatorSessionId"
                | "traceId"
                | "implementationSpans"
                | "implementationVerification"
                | "remoteReview"
                | "error"
                | "startedAtMs"
                | "finishedAtMs"
                | "applicationStartedAtMs"
        )
    });
    run["state"] = json!(state);
    run["cleanupPending"] = json!(cleanup_pending);
    run["implementationReviewPlan"] = plan;
    if resume_protected {
        run["resumeProtected"] = json!(true);
    }
    if let Err((status, message)) = project_artifact_manifest(&mut run) {
        return error_response(status, message);
    }
    json_response(200, run)
}

async fn project_task(
    State(web): State<Arc<Web>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if central_request_id(&id).is_none() {
        return error_response(400, "Expected a Central task ID.");
    }
    web.blocking(move |web| match web.app.database.run(&id) {
        Ok(Some(run)) if run["project"] == web.app.project && is_central_task(&id, &run) => {
            project_task_response(&web.app, run, resume_token(&headers))
        }
        Ok(_) => error_response(404, "Task not found."),
        Err(error) => {
            eprintln!("load Central task: {error}");
            error_response(500, "Could not load task.")
        }
    })
    .await
}

fn protected_project_task(
    app: &App,
    id: &str,
    token: Option<&str>,
) -> Result<Value, ResponseError> {
    if central_request_id(id).is_none() {
        return Err((404, "Task not found."));
    }
    let run = app
        .database
        .run(id)
        .map_err(|error| {
            eprintln!("load protected project task: {error}");
            (500, "Could not load protected project task.")
        })?
        .filter(|run| run["project"] == app.project && is_central_task(id, run))
        .ok_or((404, "Task not found."))?;
    if !run[RESUME_TOKEN_HASH].is_string() {
        return Err((409, "Expected a protected Central task."));
    }
    verify_resume_token(&run, token)?;
    Ok(run)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResumeBudget {
    hold_id: String,
}

async fn resume_budget(
    State(web): State<Arc<Web>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    axum::Json(request): axum::Json<ResumeBudget>,
) -> Response {
    if !hex_id(&request.hold_id) {
        return error_response(400, "Invalid budget hold ID.");
    }
    let token = resume_token(&headers).map(str::to_owned);
    web.blocking(move |web| {
        if let Err((status, error)) = protected_project_task(&web.app, &id, token.as_deref()) {
            return error_response(status, error);
        }
        match web.app.database.resume_budget(&id, &request.hold_id) {
            Ok(true) => {
                let _ = web.wake.send(());
                StatusCode::ACCEPTED.into_response()
            }
            Ok(false) => error_response(409, "This task is no longer waiting on that budget hold."),
            Err(error) => {
                eprintln!("resume budget hold: {error}");
                error_response(500, "Could not resume the task.")
            }
        }
    })
    .await
}

fn awaiting_remote_review(run: &Value) -> bool {
    run["phase"] == "delegated" && run["remoteReview"]["state"] == "pending"
}

struct SnapshotExport<'a> {
    app: &'a App,
    id: &'a str,
    cancellation: Arc<Cancellation>,
}

impl Drop for SnapshotExport<'_> {
    fn drop(&mut self) {
        self.app
            .snapshot_exports
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(self.id);
    }
}

fn start_snapshot_export<'a>(
    app: &'a App,
    id: &'a str,
    token: Option<&str>,
) -> Result<(Value, SnapshotExport<'a>), ResponseError> {
    let run = protected_project_task(app, id, token)?;
    if !awaiting_remote_review(&run) {
        return Err((409, "The task is not waiting for remote review."));
    }
    let mut exports = app
        .snapshot_exports
        .lock()
        .map_err(|_| (500, "Could not start the remote review snapshot."))?;
    if exports.contains_key(id) {
        return Err((409, "The task already has an active snapshot export."));
    }
    let run = protected_project_task(app, id, token)?;
    if !awaiting_remote_review(&run) {
        return Err((409, "The task is not waiting for remote review."));
    }
    let cancellation = Arc::new(Cancellation::for_service(app.worker_fence.clone()));
    exports.insert(id.to_owned(), cancellation.clone());
    Ok((
        run,
        SnapshotExport {
            app,
            id,
            cancellation,
        },
    ))
}

async fn review_snapshot(
    State(web): State<Arc<Web>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    web.nonexclusive_blocking(move |web| {
        let token = resume_token(&headers);
        let (run, export) = match start_snapshot_export(&web.app, &id, token) {
            Ok(export) => export,
            Err((status, message)) => return error_response(status, message),
        };
        let snapshot = remote_review::snapshot(&run, &export.cancellation);
        match protected_project_task(&web.app, &id, token) {
            Ok(current) if awaiting_remote_review(&current) => {}
            Ok(_) => return error_response(409, "The task is not waiting for remote review."),
            Err((status, message)) => return error_response(status, message),
        }
        match snapshot {
            Ok(snapshot) => {
                ([(header::CONTENT_TYPE, "application/json")], snapshot).into_response()
            }
            Err(error) if error.is::<OutputLimitExceeded>() => {
                error_response(413, "The remote review snapshot exceeds 32 MiB.")
            }
            Err(error) if error.is::<remote_review::RevisionUnavailable>() => {
                error_response(400, "The saved review revision is unavailable.")
            }
            Err(error) => {
                eprintln!("produce remote review snapshot: {error}");
                error_response(500, "Could not produce the remote review snapshot.")
            }
        }
    })
    .await
}

async fn remote_review_receipt(
    State(web): State<Arc<Web>>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    let token = resume_token(request.headers()).map(str::to_owned);
    let body = match json_request_body(request).await {
        Ok(body) => body,
        Err((status, message)) => return error_response(status, message),
    };
    let receipt = match serde_json::from_slice::<remote_review::Receipt>(&body)
        .ok()
        .and_then(|receipt| receipt.document().ok())
    {
        Some(receipt) => receipt,
        None => return error_response(400, "Invalid remote review receipt."),
    };
    web.blocking(move |web| {
        let load = || protected_project_task(&web.app, &id, token.as_deref());
        let run = match load() {
            Ok(run) => run,
            Err((status, message)) => return error_response(status, message),
        };
        if run["phase"] == "delegated" && run["remoteReview"]["state"] == "pending" {
            match web.app.database.receive_remote_review(&id, &receipt) {
                Ok(true) => {
                    let _ = web.wake.send(());
                    return StatusCode::NO_CONTENT.into_response();
                }
                Ok(false) => {}
                Err(error) => {
                    eprintln!("save remote review receipt: {error}");
                    return error_response(500, "Could not save the remote review receipt.");
                }
            }
        }
        match load() {
            Ok(current)
                if current["phase"] != "cancelled" && current["remoteReview"] == receipt =>
            {
                StatusCode::NO_CONTENT.into_response()
            }
            Ok(_) => error_response(409, "The task cannot accept this remote review receipt."),
            Err((status, message)) => error_response(status, message),
        }
    })
    .await
}

async fn cancel_before_start(
    State(web): State<Arc<Web>>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    let Some(request_id) = central_request_id(&id).map(str::to_owned) else {
        return error_response(400, "Expected a Central task ID.");
    };
    let parent = trace_parent(request.headers());
    let token = resume_token(request.headers()).map(str::to_owned);
    let body = match json_request_body(request).await {
        Ok(body) => body,
        Err((status, error)) => return error_response(status, error),
    };
    web.blocking(move |web| {
        let result = record_cancellation(&web.app, &id, &request_id, &body, parent.as_ref());
        match result {
            Ok(run) => project_task_response(&web.app, run, token.as_deref()),
            Err((status, error)) => error_response(status, error),
        }
    })
    .await
}

fn record_cancellation(
    app: &App,
    id: &str,
    central_request_id: &str,
    body: &[u8],
    parent: Option<&TraceParent>,
) -> Result<Value, ResponseError> {
    let input = serde_json::from_slice::<TaskInput>(body)
        .map_err(|_| (400, "Expected a valid JSON task request."))?;
    let request = TaskRequest::parse(&input).map_err(|error| (400, error))?;
    if request.request_id != central_request_id || request.issue_id.is_some() {
        return Err((
            400,
            "Expected the matching Central request without an issue ID.",
        ));
    }
    if request.project != app.project {
        return Err((404, "Project not found."));
    }
    let now = unix_ms().map_err(|_| (500, "Could not record task cancellation."))?;
    let mut run = json!({
        "id":id,"kind":"implementation","project":request.project,"prompt":request.outcome,
        "phase":"cancelled","submittedAtMs":now,"finishedAtMs":now,"taskRequest":request.document()
    });
    set_trace(app, &mut run, parent).map_err(|_| (500, "Could not allocate task trace."))?;
    match app.database.insert_run(id, &run) {
        Ok(true) => Ok(run),
        Ok(false) => {
            replay(app, id, &run["taskRequest"])?.ok_or((500, "Could not find the persisted task."))
        }
        Err(error) => {
            eprintln!("save task cancellation: {error}");
            Err((500, "Could not record task cancellation."))
        }
    }
}

pub(super) fn submit(
    web: &Web,
    body: &[u8],
    parent: Option<&TraceParent>,
    fenced: bool,
    token: Option<&str>,
) -> Response {
    let app = &web.app;
    let input = match serde_json::from_slice::<TaskInput>(body) {
        Ok(input) => input,
        Err(_) => return error_response(400, "Expected a valid JSON task request."),
    };
    let request = match TaskRequest::parse(&input) {
        Ok(request) => request,
        Err(message) => return error_response(400, message),
    };
    if request.project != app.project {
        return error_response(404, "Project not found.");
    }
    let id = format!("task-{}", request.request_id);
    let central = central_request_id(&id).is_some();
    if central && !fenced {
        return error_response(409, "Central task admission requires the project executor.");
    }
    let document = request.document();
    match replay(app, &id, &document) {
        Ok(None) => {}
        Ok(Some(run)) => return replay_response(app, run, token),
        Err((status, error)) => return error_response(status, error),
    }
    let token_hash = if central {
        match resume_token_hash(token) {
            Ok(hash) => Some(hash),
            Err((status, error)) => return error_response(status, error),
        }
    } else {
        None
    };
    let requirements = match request.requirements(app) {
        Ok(requirements) => requirements,
        Err((status, error)) => return error_response(status, error),
    };
    let mut run = match app.implementation_run(
        &id,
        request.issue_id,
        request.outcome,
        requirements,
        central,
    ) {
        Ok(run) => run,
        Err(error) => return error_response(400, &error.to_string()),
    };
    if !request.skills.is_empty() && run["implementationBackend"] != "pi" {
        return error_response(
            400,
            "Project skill selection requires the Pi implementation backend.",
        );
    }
    if !request.sandbox.is_empty() && run["implementationBackend"] != "pi" {
        return error_response(
            400,
            "Project sandbox restrictions require the Pi implementation backend.",
        );
    }
    run["taskRequest"] = document;
    if let Some(hash) = token_hash {
        run[RESUME_TOKEN_HASH] = json!(hash);
    }
    if set_trace(app, &mut run, parent).is_err() {
        return error_response(500, "Could not allocate task trace.");
    }
    match app.database.insert_run(&id, &run) {
        Ok(true) => {
            let _ = web.wake.send(());
            run_response(202, run, &app.project)
        }
        Ok(false) => match replay(app, &id, &run["taskRequest"]) {
            Ok(Some(run)) => replay_response(app, run, token),
            Err((status, error)) => error_response(status, error),
            Ok(None) => error_response(500, "Could not find the persisted task."),
        },
        Err(error) => {
            eprintln!("save task: {error}");
            error_response(500, "Could not save task.")
        }
    }
}

fn replay_response(app: &App, run: Value, token: Option<&str>) -> Response {
    match verify_resume_token(&run, token) {
        Ok(()) => run_response(200, run, &app.project),
        Err((status, error)) => error_response(status, error),
    }
}

#[cfg(test)]
mod task_input_tests {
    use super::*;

    fn document(input: Value) -> Result<Value, &'static str> {
        let input = serde_json::from_value::<TaskInput>(input)
            .map_err(|_| "Expected a valid JSON task request.")?;
        Ok(TaskRequest::parse(&input)?.document())
    }

    #[test]
    fn task_request_preserves_explicit_empty_skill_selection_for_replay() {
        let original = json!({"requestId":"example", "project":"fixture", "outcome":"Run"});
        let default = document(original.clone()).unwrap();
        assert!(default.get("skills").is_none());
        let mut input = original.clone();
        input["skills"] = json!({});
        assert_eq!(document(input.clone()).unwrap(), default);
        input["skills"] = json!({"operator": [], "implementation": ["proof"]});
        assert_eq!(document(input.clone()).unwrap()["skills"], input["skills"]);
        assert_ne!(document(input.clone()).unwrap(), default);
        for invalid in [
            json!({"operator": null}),
            json!({"operator": ["proof", "proof"]}),
            json!({"reviewer": ["../proof"]}),
            json!({"unknown": []}),
            Value::Null,
        ] {
            input["skills"] = invalid;
            assert!(document(input.clone()).is_err());
        }
    }

    #[test]
    fn task_request_canonicalizes_empty_sandbox_and_preserves_explicit_restrictions() {
        let original = json!({"requestId":"example", "project":"fixture", "outcome":"Run"});
        let default = document(original.clone()).unwrap();
        let mut input = original;
        for empty in [
            json!({}),
            json!({"operator":{}}),
            json!({"reviewer":{"resources":{}}}),
        ] {
            input["sandbox"] = empty;
            assert_eq!(document(input.clone()).unwrap(), default);
        }
        input["sandbox"] = json!({"operator":{"tools":[]},"implementation":{"timeoutMs":10000}});
        let original_override = document(input.clone()).unwrap();
        assert_eq!(original_override["sandbox"], input["sandbox"]);
        input["sandbox"]["implementation"]["timeoutMs"] = json!(20000);
        assert_ne!(document(input.clone()).unwrap(), original_override);
        input["sandbox"] = Value::Null;
        assert!(document(input).is_err());
    }

    #[test]
    fn raw_task_input_rejects_duplicate_skill_or_sandbox_fields() {
        for input in [
            r#"{"skills":{"operator":[],"operator":[]}}"#,
            r#"{"sandbox":{"implementation":{},"implementation":{}}}"#,
            r#"{"sandbox":{},"sandbox":{}}"#,
        ] {
            assert!(serde_json::from_str::<TaskInput>(input).is_err());
        }
    }

    #[test]
    fn standalone_review_rejects_sandbox_restrictions() {
        let original = json!({"prompt":"Review this patch."});
        let mut input = original.clone();
        input["sandbox"] = json!({"reviewer":{"resources":{}}});
        assert_eq!(
            standalone_review_input(&serde_json::to_vec(&input).unwrap()).unwrap(),
            original
        );
        for invalid in [json!({"reviewer":{"tools":[]}}), Value::Null] {
            input["sandbox"] = invalid;
            assert!(standalone_review_input(&serde_json::to_vec(&input).unwrap()).is_err());
        }
    }
}
