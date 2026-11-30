use super::{Cancellation, Outcome, digest, operator, project_key, root, string};
use crate::cancellation::{OutputLimitExceeded, WorkerExit};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

const SNAPSHOT_LIMIT: usize = 32 * 1024 * 1024;
const CONTEXT_LIMIT: usize = 64 * 1024;
const UNAVAILABLE_REVISION_EXIT: i32 = 65;
const SNAPSHOT_TOO_LARGE_EXIT: i32 = 66;

#[derive(Debug)]
pub(crate) struct RevisionUnavailable;

impl std::fmt::Display for RevisionUnavailable {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("The requested commit is unavailable in the project checkout.")
    }
}

impl std::error::Error for RevisionUnavailable {}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Receipt {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    phase: Phase,
    findings: Vec<Finding>,
    #[serde(rename = "findingsOmitted", skip_serializing_if = "Option::is_none")]
    findings_omitted: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Completed,
    Partial,
    Failed,
    Cancelled,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Finding {
    file: String,
    line: u32,
    evidence: String,
    message: String,
    severity: Severity,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Severity {
    Info,
    Warning,
    Error,
}

impl Receipt {
    pub(crate) fn document(&self) -> Outcome<Value> {
        let linked = self.id.as_deref().is_some_and(|id| {
            id.strip_prefix("implementation-review-")
                .is_some_and(|suffix| {
                    suffix.len() == 32
                        && suffix
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                })
        });
        let rejected = self.id.is_none()
            && matches!(self.phase, Phase::Failed)
            && self.findings.is_empty()
            && self.findings_omitted.is_none()
            && self
                .error
                .as_deref()
                .is_some_and(|error| !error.trim().is_empty());
        if !(linked || rejected)
            || self.findings_omitted == Some(0)
            || self
                .error
                .as_ref()
                .is_some_and(|error| error.len() > 16_384 || error.contains('\0'))
            || self.findings.iter().any(|finding| {
                finding.file.is_empty() || finding.line == 0 || finding.message.is_empty()
            })
        {
            return Err("Invalid remote review receipt.".into());
        }
        let mut document = serde_json::to_value(self)?;
        document["state"] = json!("received");
        Ok(document)
    }
}

pub(super) fn executable() -> Outcome<PathBuf> {
    configured_executable()?
        .ok_or_else(|| "Remote review requires PIKA_REVIEW_SNAPSHOT_EXECUTABLE.".into())
}

pub(crate) fn configured_executable() -> Outcome<Option<PathBuf>> {
    let Some(executable) = env::var_os("PIKA_REVIEW_SNAPSHOT_EXECUTABLE").map(PathBuf::from) else {
        return Ok(None);
    };
    if !executable.is_absolute() || !executable.is_file() {
        return Err(
            "PIKA_REVIEW_SNAPSHOT_EXECUTABLE must name an absolute executable path.".into(),
        );
    }
    Ok(Some(executable))
}

pub(crate) fn is_full_revision(revision: &str) -> bool {
    matches!(revision.len(), 40 | 64)
        && revision
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(crate) fn snapshot(run: &Value, cancellation: &Cancellation) -> Outcome<String> {
    let workspace = root()?;
    let revision = string(run, "revision")?;
    if !is_full_revision(&revision)
        || run["projectKey"] != project_key(&workspace)?
        || run["patchSha256"] != digest(&string(run, "resultDiff")?)
        || !operator::saved_swarm(run)?.is_some_and(|plan| plan.remote_review)
    {
        return Err("The requested snapshot does not match the saved candidate.".into());
    }
    export_workspace(&executable()?, &workspace, &revision, cancellation)
}

pub(crate) fn export_workspace(
    executable: &Path,
    workspace: &Path,
    revision: &str,
    cancellation: &Cancellation,
) -> Outcome<String> {
    if !is_full_revision(revision) {
        return Err(RevisionUnavailable.into());
    }
    let mut process = Command::new(executable);
    process.arg(workspace).arg(revision);
    let snapshot = cancellation
        .bounded_output(process, SNAPSHOT_LIMIT, Duration::from_secs(30))
        .map_err(|error| {
            match error
                .downcast_ref::<WorkerExit>()
                .and_then(|exit| exit.0.code())
            {
                Some(UNAVAILABLE_REVISION_EXIT) => RevisionUnavailable.into(),
                Some(SNAPSHOT_TOO_LARGE_EXIT) => OutputLimitExceeded.into(),
                _ => error,
            }
        })?;
    let metadata: Value = serde_json::from_str(&snapshot)?;
    if metadata["version"] != 1 || metadata["revision"] != revision || !metadata["files"].is_array()
    {
        return Err("The snapshot helper did not return the pinned baseline manifest.".into());
    }
    Ok(snapshot)
}

pub(super) fn context(review: &Value) -> Outcome<String> {
    let findings = review["findings"]
        .as_array()
        .ok_or("Missing remote review findings.")?;
    let mut context = String::from("[");
    let mut included = 0;
    for finding in findings {
        let entry = finding.to_string();
        if context.len() + entry.len() + 2 > CONTEXT_LIMIT {
            break;
        }
        if context.len() > 1 {
            context.push(',');
        }
        context.push_str(&entry);
        included += 1;
    }
    context.push(']');
    let omitted =
        review["findingsOmitted"].as_u64().unwrap_or(0) + (findings.len() - included) as u64;
    if omitted > 0 {
        use std::fmt::Write;
        write!(
            context,
            "\n{omitted} additional remote review findings were omitted."
        )?;
    }
    Ok(context)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_a_central_review_id_unless_submission_was_rejected() {
        let parse = |receipt| {
            serde_json::from_value::<Receipt>(receipt)
                .unwrap()
                .document()
        };
        let failure =
            json!({"phase":"failed","findings":[],"error":"Central denied the selected workflow."});
        assert_eq!(parse(failure.clone()).unwrap()["state"], "received");
        let mut missing = failure.clone();
        missing["phase"] = json!("partial");
        assert!(parse(missing).is_err());
        let mut blank = failure.clone();
        blank["error"] = json!(" ");
        assert!(parse(blank).is_err());
        let mut denied_with_omissions = failure.clone();
        denied_with_omissions["findingsOmitted"] = json!(1);
        assert!(parse(denied_with_omissions).is_err());
        let mut linked = failure;
        linked["id"] = json!("wrong-id");
        assert!(parse(linked.clone()).is_err());
        linked["id"] = json!(format!("implementation-review-{}", "2".repeat(32)));
        linked["findingsOmitted"] = json!(0);
        assert!(parse(linked.clone()).is_err());
        linked["findingsOmitted"] = json!(2);
        let linked = parse(linked).unwrap();
        assert_eq!(linked["findingsOmitted"], 2);
        assert!(
            context(&linked)
                .unwrap()
                .contains("2 additional remote review findings were omitted.")
        );
    }
}
