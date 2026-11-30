mod cancellation;
use cancellation::Cancellation;
mod implementation;
mod project;
mod review_dispatch;
mod storage;

use storage::{SqliteStore, Store};
mod web;

use serde_json::{Value, json};
use std::env;
use std::error::Error;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

type Outcome<T> = Result<T, Box<dyn Error>>;

fn command(mut process: Command, input: &[u8]) -> Outcome<String> {
    let label = process.get_program().to_string_lossy().into_owned();
    let mut child = process
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    child
        .stdin
        .take()
        .ok_or("missing process stdin")?
        .write_all(input)?;
    let output = child.wait_with_output()?;
    if !output.status.success() {
        return Err(format!(
            "{label} exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stdout)
        )
        .into());
    }
    Ok(String::from_utf8(output.stdout)?)
}

fn string(value: &Value, key: &str) -> Outcome<String> {
    Ok(value[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("missing {key}"))?
        .to_owned())
}

fn list<'a>(value: &'a Value, key: &str) -> Outcome<&'a [Value]> {
    Ok(value[key]
        .as_array()
        .ok_or_else(|| format!("missing array {key}"))?)
}

fn checked_json(argv: &[String], input: &Value, cancellation: &Cancellation) -> Outcome<Value> {
    let (executable, args) = argv.split_first().ok_or("empty command")?;
    let mut process = Command::new(executable);
    process.args(args);
    let raw = cancellation.command(process, &serde_json::to_vec(input)?)?;
    let result: Value = serde_json::from_str(&raw)?;
    if result.get("ok") == Some(&Value::Bool(false)) || result.get("error").is_some() {
        return Err(format!("runtime returned {result}").into());
    }
    Ok(result)
}

fn argv(name: &str) -> Outcome<Vec<String>> {
    let args: Vec<String> = serde_json::from_str(&env::var(name)?)?;
    if args
        .first()
        .is_none_or(|program| !Path::new(program).is_absolute())
    {
        return Err(format!("{name} must start with an absolute executable").into());
    }
    Ok(args)
}

struct Runtime {
    orchestrator: Vec<String>,
    workers: Value,
    hatchet: Vec<String>,
    review_completions: Option<PathBuf>,
}

fn job_command(runtime: &Runtime, profile: &str, digest: &str) -> Outcome<Vec<String>> {
    let args: Vec<String> = serde_json::from_value(runtime.workers[profile].clone())?;
    let artifact = args
        .iter()
        .position(|arg| arg == "--artifact")
        .ok_or("missing artifact staging")?;
    if args.get(artifact + 2).map(String::as_str) != Some(digest) {
        return Err("worker artifact digest differs from submitted digest".into());
    }
    Ok(args)
}

fn unix_ms() -> Outcome<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

fn trace_context(request: &mut Value, run_id: &str, parent: &Value) {
    if run_id.len() == 32
        && run_id != "00000000000000000000000000000000"
        && run_id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        request["traceId"] = json!(run_id);
        if parent.is_string() {
            request["parentSpanId"] = parent.clone();
        }
    }
}

fn advance(
    database: &dyn Store,
    id: &str,
    runtime: &Runtime,
    cancellation: &Cancellation,
) -> Outcome<Value> {
    cancellation.check()?;
    let mut run = database.load_run(id)?;
    let phase = string(&run, "phase")?;
    let start = Instant::now();
    if run["startedAtMs"].is_null() && phase == "queued" {
        run["startedAtMs"] = json!(unix_ms()?);
    }
    let mut prompt = string(&run, "prompt")?;
    if let Some(requirements) = run["requirements"].as_object() {
        prompt.push_str("\n\nIssue requirements at submission:\n");
        prompt.push_str(&serde_json::to_string(requirements)?);
    }
    match phase.as_str() {
        "queued" => {
            let mut request = json!({
                "version":1,"command":"review","role":"orchestrator","phase":"plan","prompt":prompt
            });
            trace_context(&mut request, id, &Value::Null);
            let plan = checked_json(&runtime.orchestrator, &request, cancellation)?;
            let actions = list(&plan, "actions")?;
            if actions.len() != 3 || actions[2]["type"] != "wait" {
                return Err("expected two delegations followed by wait".into());
            }
            let mut profiles = Vec::new();
            for action in &actions[..2] {
                if action["type"] != "delegate" {
                    return Err("expected delegation".into());
                }
                string(action, "scope")?;
                profiles.push(string(action, "profile")?);
            }
            profiles.sort();
            if profiles != ["correctness", "tests"] {
                return Err("expected two distinct review profiles".into());
            }
            if let Some(trace_id) = plan["span"]["traceId"].as_str() {
                run["traceId"] = json!(trace_id);
            }
            run["plan"] = plan;
            run["phase"] = json!("delegated");
        }
        "delegated" => {
            let digest = string(&run, "patchSha256")?;
            let mut jobs = Vec::new();
            for (index, action) in list(&run["plan"], "actions")?[..2].iter().enumerate() {
                let profile = string(action, "profile")?;
                let scope = string(action, "scope")?;
                let command = job_command(runtime, &profile, &digest)?;
                let parent = run["plan"]["toolEvents"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|event| {
                        event["name"] == "delegate" && event["request"]["profile"] == profile
                    })
                    .map(|event| &event["span"]["spanId"])
                    .unwrap_or(&run["plan"]["span"]["spanId"]);
                let mut input = json!({
                    "version":1,"command":"review","role":"reviewer","profile":profile,
                    "prompt":format!("{prompt}\n{scope}")
                });
                trace_context(&mut input, run["traceId"].as_str().unwrap_or(id), parent);
                let mut job =
                    json!({"jobId":format!("{id}-{profile}"),"command":command,"input":input});
                if runtime.review_completions.is_some() {
                    job["slot"] = json!(index + 1);
                }
                jobs.push(job);
            }
            review_dispatch::collect(database, id, &mut run, &jobs, runtime, cancellation)?;
            run["phase"] = json!("reviewed");
        }
        "reviewed" => {
            let reports = list(&run, "results")?
                .iter()
                .map(|result| result["result"]["report"].clone())
                .collect::<Vec<_>>();
            let mut request = json!({
                "version":1,"command":"review","role":"orchestrator","phase":"synthesize",
                "prompt":prompt,"reports":reports
            });
            if let Some(failures) = run["reviewFailures"].as_array() {
                request["failedProfiles"] = json!(
                    failures
                        .iter()
                        .map(|value| &value["profile"])
                        .collect::<Vec<_>>()
                );
            }
            trace_context(
                &mut request,
                run["traceId"].as_str().unwrap_or(id),
                &run["plan"]["span"]["spanId"],
            );
            let final_turn = checked_json(&runtime.orchestrator, &request, cancellation)?;
            let actions = list(&final_turn, "actions")?;
            if actions.len() != 1 || actions[0]["type"] != "finalize" {
                return Err("expected final review action".into());
            }
            list(&actions[0], "findings")?;
            run["review"] = actions[0].clone();
            run["finalTurn"] = final_turn;
            run["phase"] = json!("completed");
        }
        "completed" => return Ok(run),
        _ => return Err(format!("unsupported phase {phase}").into()),
    }
    run["phaseDurationMs"][&phase] = json!(start.elapsed().as_millis() as u64);
    if run["phase"] == "completed" {
        run["finishedAtMs"] = json!(unix_ms()?);
    }
    database.save_run(id, &phase, &run)?;
    Ok(run)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 100 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

struct ReviewSubmission<'a> {
    id: &'a str,
    issue_id: &'a str,
    project: Option<&'a str>,
    revision: &'a str,
    digest: &'a str,
    prompt: &'a str,
    requirements: Option<&'a Value>,
}

fn submit(database: &dyn Store, request: ReviewSubmission<'_>) -> Outcome<Value> {
    let ReviewSubmission {
        id,
        issue_id,
        project,
        revision,
        digest,
        prompt,
        requirements,
    } = request;
    if prompt.trim().is_empty()
        || digest.len() != 64
        || !digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("expected SHA-256 and nonempty prompt".into());
    }
    let mut submission = json!({"id":id,"issueId":issue_id,"revision":revision,"patchSha256":digest,"prompt":prompt,"phase":"queued","requirements":requirements,"submittedAtMs":unix_ms()?});
    if let Some(project) = project {
        submission["project"] = json!(project);
    }
    database.insert_run(id, &submission)?;
    let run = database.load_run(id)?;
    for field in ["project", "issueId", "revision", "patchSha256", "prompt"] {
        if submission[field] != run[field] {
            return Err("run ID conflicts with a different submission".into());
        }
    }
    Ok(run)
}

fn main() -> Outcome<()> {
    if env::args_os()
        .nth(1)
        .is_some_and(|value| value == "__supervise")
    {
        return cancellation::supervise(&env::args_os().skip(2).collect::<Vec<_>>());
    }
    let args = env::args().skip(1).collect::<Vec<_>>();
    if args == ["check-model"] {
        return implementation::check_model();
    }
    if let [operation, address, state, assets, profiles] = args.as_slice()
        && operation == "serve"
    {
        std::fs::create_dir_all(state)?;
        let state = Path::new(state).canonicalize()?;
        let owner = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(state.join("service.lock"))?;
        owner
            .try_lock()
            .map_err(|error| format!("Could not take ownership of the service state: {error}"))?;
        let worker_fence = state.join("workers.lock");
        let workers = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&worker_fence)?;
        workers.lock()?;
        drop(workers);
        let database =
            SqliteStore::open_for_service(state.join("jobs.sqlite"), worker_fence.clone())?;
        database.interrupt_abandoned_attempts(unix_ms()?)?;
        return web::serve(
            address,
            state,
            worker_fence,
            Path::new(assets),
            Path::new(profiles),
            Box::new(database),
        );
    }
    let [operation, database, id, rest @ ..] = args.as_slice() else {
        return Err("usage: pika-pi-service submit|status|advance DATABASE RUN_ID [REVISION PATCH_SHA256 PROMPT], or serve ADDRESS STATE_DIR ASSETS PROFILES".into());
    };
    if !valid_id(id) {
        return Err("run ID must contain only ASCII letters, digits and hyphens".into());
    }
    let path = PathBuf::from(database);
    if path.canonicalize().is_ok_and(|path| {
        path.file_name().is_some_and(|name| name == "jobs.sqlite")
            && path
                .parent()
                .is_some_and(|dir| dir.join("service.lock").is_file())
    }) {
        return Err(
            "The local service owns this database. Use the task API to manage its runs.".into(),
        );
    }
    let database = SqliteStore::open(path)?;
    let run = match (operation.as_str(), rest) {
        ("submit", [revision, digest, prompt]) => submit(
            &database,
            ReviewSubmission {
                id,
                issue_id: id,
                project: None,
                revision,
                digest,
                prompt,
                requirements: None,
            },
        )?,
        ("status", []) => database.load_run(id)?,
        ("advance", []) => {
            let worker = argv("PIKA_WORKER")?;
            let workers = json!({"correctness": worker, "tests": worker});
            advance(
                &database,
                id,
                &Runtime {
                    orchestrator: argv("PIKA_ORCHESTRATOR")?,
                    workers,
                    hatchet: argv("PIKA_HATCHET")?,
                    review_completions: None,
                },
                &Cancellation::default(),
            )?
        }
        _ => return Err("invalid operation or argument count".into()),
    };
    println!("{}", serde_json::to_string(&run)?);
    Ok(())
}
