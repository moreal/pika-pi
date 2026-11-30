use crate::{Cancellation, Outcome, Runtime, Store, checked_json, list, string, valid_id};
use serde_json::{Value, json};
use std::fs::{DirBuilder, OpenOptions, symlink_metadata};
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::thread;
use std::time::Duration;

const MAX_COMPLETION_BYTES: u64 = 16 * 1024 * 1024;

pub fn collect(
    database: &dyn Store,
    id: &str,
    run: &mut Value,
    jobs: &[Value],
    runtime: &Runtime,
    cancellation: &Cancellation,
) -> Outcome<()> {
    let mut slots = vec![None; jobs.len()];
    for key in ["results", "reviewFailures"] {
        for completion in run[key].as_array().into_iter().flatten() {
            accept(jobs, &mut slots, completion)?;
        }
    }
    let Some(directory) = runtime.review_completions.as_deref() else {
        let response = checked_json(&runtime.hatchet, &json!({"jobs":jobs}), cancellation)?;
        for completion in list(&response, "results")? {
            accept(jobs, &mut slots, completion)?;
        }
        copy_completions(run, &slots);
        return ready(&slots);
    };
    open_directory(directory)?;
    if import_completions(directory, jobs, &mut slots)? {
        save_completions(database, id, run, &slots, cancellation)?;
    }
    let pending: Vec<_> = jobs
        .iter()
        .zip(&slots)
        .filter_map(|(job, slot)| slot.is_none().then_some(job))
        .collect();
    if pending.is_empty() {
        return ready(&slots);
    }
    let request = json!({"jobs":pending,"completionDirectory":directory});
    thread::scope(|scope| -> Outcome<()> {
        let bridge = scope.spawn(|| {
            checked_json(&runtime.hatchet, &request, cancellation)
                .map_err(|error| error.to_string())
        });
        while !bridge.is_finished() {
            cancellation.check()?;
            if import_completions(directory, jobs, &mut slots)? {
                save_completions(database, id, run, &slots, cancellation)?;
            }
            thread::sleep(Duration::from_millis(40));
        }
        let response = bridge.join().map_err(|_| "Review bridge thread panicked")?;
        cancellation.check()?;
        let mut changed = import_completions(directory, jobs, &mut slots)?;
        if let Ok(response) = &response {
            for completion in list(response, "results")? {
                changed |= accept(jobs, &mut slots, completion)?;
            }
        }
        if changed {
            save_completions(database, id, run, &slots, cancellation)?;
        }
        ready(&slots).map_err(|error| match response {
            Ok(_) => error,
            Err(bridge_error) => format!("{error}: {bridge_error}").into(),
        })
    })
}

fn open_directory(directory: &Path) -> Outcome<()> {
    if let Err(error) = DirBuilder::new().mode(0o700).create(directory)
        && error.kind() != ErrorKind::AlreadyExists
    {
        return Err(error.into());
    }
    let metadata = symlink_metadata(directory)?;
    if !metadata.is_dir() || metadata.mode() & 0o077 != 0 || directory.canonicalize()? != directory
    {
        return Err("Expected a private review completion directory".into());
    }
    Ok(())
}

fn import_completions(
    directory: &Path,
    jobs: &[Value],
    slots: &mut [Option<Value>],
) -> Outcome<bool> {
    let mut changed = false;
    for (index, job) in jobs.iter().enumerate() {
        if slots[index].is_some() {
            continue;
        }
        let job_id = string(job, "jobId")?;
        if !valid_id(&job_id) {
            return Err("Invalid review job ID".into());
        }
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(directory.join(format!("{job_id}.json")))
        {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !file.metadata()?.is_file() {
            return Err("Review completion must be a regular file".into());
        }
        let mut bytes = Vec::new();
        file.take(MAX_COMPLETION_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_COMPLETION_BYTES {
            return Err("Review completion is too large".into());
        }
        let completion: Value = serde_json::from_slice(&bytes)?;
        if completion["jobId"] != job["jobId"] {
            return Err("Review completion filename does not match its job".into());
        }
        changed |= accept(jobs, slots, &completion)?;
    }
    Ok(changed)
}

fn accept(jobs: &[Value], slots: &mut [Option<Value>], completion: &Value) -> Outcome<bool> {
    let id = string(completion, "jobId")?;
    let index = jobs
        .iter()
        .position(|job| job["jobId"] == id)
        .ok_or("Review completion belongs to another job")?;
    let profile = string(&jobs[index]["input"], "profile")?;
    let result = if completion["error"].is_object() {
        let mut failure = json!({
            "jobId":id, "profile":profile, "error":{"code":"review_failed","message":"Reviewer failed. See service output."}
        });
        for field in ["deviceId", "workerId", "runId", "taskId", "attemptId"] {
            if let Some(value) = completion[field].as_str().filter(|value| !value.is_empty()) {
                failure[field] = json!(value);
            }
        }
        failure
    } else {
        for field in ["deviceId", "workerId", "runId", "taskId", "attemptId"] {
            string(completion, field)?;
        }
        let report = &completion["result"]["report"];
        if report["profile"] != profile {
            return Err("Review completion profile does not match its job".into());
        }
        list(report, "findings")?;
        completion.clone()
    };
    if let Some(previous) = &slots[index] {
        if *previous != result {
            return Err("Review completion changed after it was accepted".into());
        }
        return Ok(false);
    }
    slots[index] = Some(result);
    Ok(true)
}

fn copy_completions(run: &mut Value, slots: &[Option<Value>]) {
    let (failures, successes): (Vec<_>, Vec<_>) = slots
        .iter()
        .flatten()
        .partition(|result| result["error"].is_object());
    run["results"] = json!(successes);
    if !failures.is_empty() {
        run["reviewFailures"] = json!(failures);
    }
}

fn save_completions(
    database: &dyn Store,
    id: &str,
    run: &mut Value,
    slots: &[Option<Value>],
    cancellation: &Cancellation,
) -> Outcome<()> {
    cancellation.check()?;
    copy_completions(run, slots);
    database.save_run(id, "delegated", run)
}

fn ready(slots: &[Option<Value>]) -> Outcome<()> {
    if slots.iter().any(Option::is_none) {
        return Err("Review bridge did not return all pending completions".into());
    }
    if slots
        .iter()
        .flatten()
        .all(|result| result["error"].is_object())
    {
        return Err("All reviewers failed".into());
    }
    Ok(())
}
