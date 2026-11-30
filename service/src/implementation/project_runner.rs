use super::agent_permissions::Access;
use super::model_gateway::Gateway;
use super::project_profiles::ProjectProfiles;
use super::{
    AgentAttempt, Cancellation, ModelMeter, Outcome, configured_model_gateway, project_sandbox,
    runner, string,
};
use crate::storage::OperatorCheckpoint;
use pika_pi_domain::project_sandbox::{ProjectSandbox, valid_toolchain_name};
use pika_pi_domain::project_skills::ProjectSkills;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::ffi::{CStr, OsStr};
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Backend {
    Codex,
    Pi,
}

impl Backend {
    pub(super) fn configured() -> Outcome<Self> {
        match env::var("PIKA_PROJECT_IMPLEMENTATION_BACKEND") {
            Err(env::VarError::NotPresent) => Ok(Self::Codex),
            Ok(value) if value == "codex" => Ok(Self::Codex),
            Ok(value) if value == "pi" => Ok(Self::Pi),
            _ => Err("PIKA_PROJECT_IMPLEMENTATION_BACKEND must be codex or pi.".into()),
        }
    }

    pub(super) fn saved(run: &Value) -> Outcome<Self> {
        run.get("implementationBackend")
            .map(|value| serde_json::from_value(value.clone()).map_err(Into::into))
            .unwrap_or(Ok(Self::Codex))
    }

    pub(super) fn attribution(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Pi => "Pi",
        }
    }
}

pub(super) enum ProjectRunner {
    Codex,
    Pi(PiProject),
}

impl ProjectRunner {
    pub(super) fn load(backend: Backend, revision: &str, model: Option<&str>) -> Outcome<Self> {
        match backend {
            Backend::Codex => Ok(Self::Codex),
            Backend::Pi => {
                let config = configured_model_gateway()?;
                if model.is_some_and(|model| model != config.model()) {
                    return Err(
                        "The saved Pi model differs from the configured provider model.".into(),
                    );
                }
                let runtime = executable("PIKA_PROJECT_PI_RUNTIME")?;
                let broker = executable("PIKA_PROJECT_PI_BROKER")?;
                let linux_runner = if cfg!(target_os = "linux") {
                    Some(executable("PIKA_BWRAP")?)
                } else {
                    None
                };
                let paths = closure_paths("PIKA_PROJECT_PI_RUNTIME_CLOSURE")?;
                Ok(Self::Pi(PiProject {
                    config,
                    runtime,
                    broker,
                    linux_runner,
                    paths,
                    role_paths: BTreeMap::new(),
                    revision: revision.to_owned(),
                    profiles: None,
                    legacy_policy: false,
                }))
            }
        }
    }

    pub(super) fn baseline(&self, central: bool) -> Outcome<Option<String>> {
        match self {
            Self::Codex => {
                runner()?;
                if central {
                    configured_model_gateway()?;
                } else {
                    super::configured_model()?;
                }
                Ok(None)
            }
            Self::Pi(pi) => Ok(Some(pi.config.model().to_owned())),
        }
    }
}

pub(super) struct PiProject {
    config: super::model_gateway::GatewayConfig,
    runtime: PathBuf,
    broker: PathBuf,
    linux_runner: Option<PathBuf>,
    paths: Vec<PathBuf>,
    role_paths: BTreeMap<&'static str, Vec<PathBuf>>,
    revision: String,
    profiles: Option<ProjectProfiles>,
    legacy_policy: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectReceipt {
    result: Value,
    project_checkpoint: Option<OperatorCheckpoint>,
}

struct EgressDirectory(PathBuf);

impl EgressDirectory {
    fn new() -> Outcome<Self> {
        let mut template = *b"/tmp/pika-project-egress-XXXXXX\0";
        if unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) }.is_null() {
            return Err(std::io::Error::last_os_error().into());
        }
        let path = CStr::from_bytes_until_nul(&template)?;
        let mut directory = Self(PathBuf::from(OsStr::from_bytes(path.to_bytes())));
        directory.0 = directory.0.canonicalize()?;
        Ok(directory)
    }
}

impl Drop for EgressDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl PiProject {
    pub(super) fn configure(
        &mut self,
        root: &Path,
        cancellation: &Cancellation,
        saved: Option<&str>,
        skills: &ProjectSkills,
        sandbox: &ProjectSandbox,
    ) -> Outcome<String> {
        let timeout =
            super::agent_timeout(env::var_os("PIKA_IMPLEMENTATION_AGENT_TIMEOUT_MS").as_deref())?;
        let profiles =
            ProjectProfiles::load(root, &self.revision, cancellation, timeout, skills, sandbox)?;
        let roles = ["operator", "implementation", "reviewer"]
            .into_iter()
            .map(|name| profiles.role(name).map(|role| (name, role)))
            .collect::<Outcome<Vec<_>>>()?;
        let selected = roles
            .iter()
            .flat_map(|(_, role)| role.toolchains.iter().map(String::as_str))
            .collect();
        let bundles = toolchain_paths(selected)?;
        let mut policy = Vec::new();
        let mut legacy = Vec::new();
        let mut egress_paths = None;
        let mut role_paths = BTreeMap::new();
        for (name, role) in roles {
            if role.resources.is_some()
                && (!cfg!(target_os = "linux")
                    || ["PIKA_CGROUP_ROOT", "PIKA_CGROUP_JOIN"]
                        .iter()
                        .any(|name| env::var_os(name).is_none_or(|value| value.is_empty())))
            {
                return Err("Project Pi resource limits require a delegated Linux cgroup.".into());
            }
            let mut entry = json!({"role":name,"agent":role.agent,"write":role.write,
                "timeoutMs":role.timeout.as_millis(),"resources":role.resources});
            let mut paths = self.paths.clone();
            if !role.web_origins.is_empty() {
                let shell = entry["agent"]["tools"]
                    .as_array()
                    .is_some_and(|tools| tools.iter().any(|tool| tool == "bash"));
                if shell {
                    if egress_paths.is_none() {
                        egress_paths = Some(closure_paths("PIKA_PROJECT_PI_EGRESS_CLOSURE")?);
                    }
                    paths.extend(egress_paths.iter().flatten().cloned());
                }
                entry["webOrigins"] = json!(role.web_origins);
            }
            if !role.toolchains.is_empty() {
                let toolchains = role
                    .toolchains
                    .iter()
                    .map(|name| (name, &bundles[name.as_str()]))
                    .collect::<BTreeMap<_, _>>();
                paths.extend(toolchains.values().flat_map(|paths| paths.iter().cloned()));
                entry["toolchains"] = json!(toolchains);
            }
            let mut included = BTreeSet::new();
            paths.retain(|path| included.insert(path.clone()));
            role_paths.insert(name, paths);
            let mut legacy_entry = entry.clone();
            legacy_entry["agent"] = json!(role.legacy_agent);
            legacy.push(legacy_entry);
            policy.push(entry);
        }
        let (fingerprint, legacy_policy) = resolve_policy(saved, &policy, &legacy, sandbox)?;
        self.legacy_policy = legacy_policy;
        self.role_paths = role_paths;
        self.profiles = Some(profiles);
        Ok(fingerprint)
    }

    pub(super) fn run(
        &self,
        workspace: &Path,
        access: Access,
        output: &Path,
        schema: Option<&Path>,
        prompt: &str,
        meter: Option<&ModelMeter>,
        attempt: &mut AgentAttempt<'_>,
        cancellation: &Cancellation,
    ) -> Outcome<(String, Vec<Value>)> {
        let role = match attempt.role {
            "operator" => "operator",
            "implementation" => "implementation",
            _ => "reviewer",
        };
        if matches!(access, Access::Write) != (role == "implementation") {
            return Err("Project Pi attempt access does not match its role.".into());
        }
        let profile = self
            .profiles
            .as_ref()
            .ok_or("Missing project Pi profiles")?
            .role(role)?;
        let agent = if self.legacy_policy {
            &profile.legacy_agent
        } else {
            &profile.agent
        };
        let timeout = profile.timeout;
        let shell = cfg!(target_os = "linux")
            && role != "operator"
            && agent.as_ref().is_none_or(|agent| {
                agent["tools"]
                    .as_array()
                    .is_some_and(|tools| tools.iter().any(|tool| tool == "bash"))
            });
        let workspace = workspace.canonicalize()?;
        let scratch = output.with_extension("pi-scratch");
        fs::DirBuilder::new().mode(0o700).create(&scratch)?;
        let scratch = scratch.canonicalize()?;
        let prompt = if !shell && role == "reviewer" {
            let patch = super::git(
                &workspace,
                &[
                    "diff",
                    "--cached",
                    "--binary",
                    "--no-ext-diff",
                    "--no-textconv",
                ],
                b"",
            )?;
            fs::write(scratch.join("review.patch"), patch)?;
            let artifact = if cfg!(target_os = "linux") {
                "/scratch/review.patch".to_owned()
            } else {
                let directory = scratch
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or("Invalid Pi scratch path")?;
                format!("../{directory}/review.patch")
            };
            Cow::Owned(format!(
                "{prompt}\n\nRead the staged candidate with the read tool at {artifact}. This role has no shell."
            ))
        } else if !shell && role == "implementation" {
            Cow::Owned(format!(
                "{prompt}\n\nUse the available tools. This role has no shell. Report which proposed verification commands could not run."
            ))
        } else {
            Cow::Borrowed(prompt)
        };
        let prompt = if profile.toolchains.is_empty() {
            prompt
        } else {
            Cow::Owned(format!(
                "{prompt}\n\nNix toolchains available to this role: {}.",
                serde_json::to_string(&profile.toolchains)?
            ))
        };
        let egress = (!profile.web_origins.is_empty())
            .then(EgressDirectory::new)
            .transpose()?;
        let socket = egress.as_ref().map(|directory| directory.0.join("socket"));
        let paths = self
            .role_paths
            .get(role)
            .ok_or("Missing project Pi role runtime")?;
        let argv = project_sandbox::argv(
            project_sandbox::Sandbox {
                workspace: &workspace,
                scratch: &scratch,
                executable: &self.runtime,
                runtime_paths: paths,
                write: profile.write,
                limited: profile.resources.is_some(),
                egress: socket.as_deref(),
            },
            self.linux_runner.as_deref(),
        )?;
        let schema: Value = serde_json::from_slice(&fs::read(
            schema.ok_or("Missing project Pi result schema")?,
        )?)?;
        let gateway = match meter {
            Some(meter) if meter.config.model() == self.config.model() => {
                meter.start(&attempt.session_id)?
            }
            Some(_) => {
                return Err("The saved Pi model differs from the metered provider model.".into());
            }
            None => Gateway::start_local(&self.config)?,
        };
        let mut request = json!({"gateway":gateway.project_pi_access(),"liveToolActivity":true,"request":{
            "version":1,"sessionId":attempt.session_id,"revision":self.revision,"role":role,"prompt":prompt,"schema":schema,
        }});
        if let Some(session) = &attempt.project_session {
            request["projectSession"] = json!({"sessionId":session.id,"checkpoint":session.prior});
        }
        if let Some(agent) = agent {
            request["request"]["profile"] = agent.clone();
        }
        if let Some(resources) = &profile.resources {
            request["resources"] = resources.clone();
        }
        if let Some(directory) = &egress {
            request["request"]["webOrigins"] = json!(profile.web_origins);
            request["egress"] = json!({
                "directory": directory.0,
                "origins": profile.web_origins,
                "timeoutMs": timeout.as_millis().min(30_000),
            });
        }
        let mut input = serde_json::to_vec(&request)?;
        input.push(b'\n');
        let mut process = Command::new(&self.broker);
        process.env_clear().args(argv);
        if profile.resources.is_some() {
            for name in ["PIKA_CGROUP_ROOT", "PIKA_CGROUP_JOIN"] {
                process.env(
                    name,
                    env::var_os(name).ok_or("Missing project Pi cgroup configuration")?,
                );
            }
        }
        let result = cancellation.command_with_limits(
            process,
            &input,
            super::AGENT_OUTPUT_LIMIT,
            timeout,
            Some(&mut |line| {
                if line.len() <= 1024
                    && let Ok(event) = serde_json::from_slice::<Value>(line)
                    && event["kind"] == "project_tool"
                {
                    attempt.observe_tool(|spans| spans.observe_pi_tool(&event["tool"]));
                }
            }),
        );
        cancellation.check()?;
        if let Some(required) = gateway.hold() {
            return Err(super::BudgetHold(required.parse()?).into());
        }
        let response = result.map_err(|error| {
            let error = super::agent_command_error(error, timeout);
            if error.is::<super::AgentLimitError>() {
                error
            } else {
                "Project Pi sandbox could not finish its turn.".into()
            }
        })?;
        let receipt: ProjectReceipt = response
            .lines()
            .last()
            .and_then(|line| serde_json::from_str(line).ok())
            .ok_or("Invalid project Pi receipt.")?;
        let output = receipt.result;
        if output["version"] != 1
            || output["sessionId"] != attempt.session_id
            || output["revision"] != self.revision
            || output["role"] != role
            || !output["result"].is_object()
        {
            return Err("Project Pi response does not match its assignment.".into());
        }
        match (&mut attempt.project_session, receipt.project_checkpoint) {
            (Some(session), Some(checkpoint)) => {
                if checkpoint.session_id != session.id {
                    return Err("Project Pi checkpoint does not match its assignment.".into());
                }
                session.staged = Some(checkpoint);
            }
            (None, None) => {}
            _ => return Err("Invalid project Pi checkpoint receipt.".into()),
        }
        attempt.spans.replace_pi_tool_summary(&output["tools"]);
        let messages = output["messages"]
            .as_array()
            .ok_or("Invalid project Pi messages")?
            .iter()
            .take(100)
            .filter_map(|message| {
                let role = string(message, "role").ok()?;
                let text = string(message, "text").ok()?;
                matches!(role.as_str(), "assistant" | "tool").then(
                    || json!({"role":role,"text":text.chars().take(2000).collect::<String>()}),
                )
            })
            .collect();
        Ok((output["result"].to_string(), messages))
    }
}

fn resolve_policy(
    saved: Option<&str>,
    roles: &[Value],
    legacy: &[Value],
    sandbox: &ProjectSandbox,
) -> Outcome<(String, bool)> {
    let fingerprint = |roles: &[Value]| {
        let mut policy = json!({"version":1,"platform":env::consts::OS,"roles":roles});
        if !sandbox.is_empty() {
            policy["sandbox"] = json!(sandbox);
        }
        super::digest(&policy.to_string())
    };
    let current = fingerprint(roles);
    match saved {
        None => Ok((current, false)),
        Some(saved) if saved == current => Ok((current, false)),
        Some(saved) if sandbox.is_empty() && saved == fingerprint(legacy) => {
            Ok((saved.to_owned(), true))
        }
        Some(_) => Err("Project Pi role policy changed after this task started.".into()),
    }
}

fn closure_paths(variable: &str) -> Outcome<Vec<PathBuf>> {
    let closure = env::var_os(variable)
        .ok_or_else(|| format!("Configure {variable} with the trusted runtime closure file."))?;
    read_closure(Path::new(&closure))
}

fn read_closure(closure: &Path) -> Outcome<Vec<PathBuf>> {
    let contents = fs::read_to_string(closure)?;
    let paths: Vec<_> = contents
        .lines()
        .filter(|line| !line.is_empty())
        .map(PathBuf::from)
        .collect();
    if paths.is_empty() || paths.len() > 500 {
        return Err("Invalid project Pi runtime closure.".into());
    }
    Ok(paths)
}

fn toolchain_paths(names: BTreeSet<&str>) -> Outcome<BTreeMap<&str, Vec<PathBuf>>> {
    if names.is_empty() {
        return Ok(BTreeMap::new());
    }
    let catalog = PathBuf::from(
        env::var_os("PIKA_PROJECT_PI_TOOLCHAINS_FILE")
            .ok_or("Configure PIKA_PROJECT_PI_TOOLCHAINS_FILE for the selected Pi toolchains.")?,
    );
    if !catalog.is_absolute()
        || catalog.canonicalize()? != catalog
        || !catalog.starts_with("/nix/store")
    {
        return Err("Pi toolchain catalog must be a canonical Nix store file.".into());
    }
    let bundles: BTreeMap<String, PathBuf> = serde_json::from_slice(&fs::read(catalog)?)?;
    if !bundles.keys().all(|name| valid_toolchain_name(name)) {
        return Err("Invalid Pi toolchain catalog name.".into());
    }
    names
        .into_iter()
        .map(|name| {
            let closure = bundles
                .get(name)
                .ok_or("Selected Pi toolchain is absent from the configured catalog.")?;
            if !closure.is_absolute()
                || closure.canonicalize()? != *closure
                || !closure.starts_with("/nix/store")
            {
                return Err("Pi toolchain closure must be a canonical Nix store file.".into());
            }
            let paths = read_closure(closure)?;
            for root in &paths {
                if !super::verification_sandbox::store_root(root) {
                    return Err("Expected a Nix store root for a Pi toolchain.".into());
                }
                super::verification_sandbox::directory(root)?;
            }
            Ok((name, paths))
        })
        .collect()
}

fn executable(variable: &str) -> Outcome<PathBuf> {
    let path = PathBuf::from(
        env::var_os(variable)
            .ok_or_else(|| format!("Configure {variable} with an executable path."))?,
    );
    if !path.is_absolute()
        || !fs::metadata(&path)
            .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
    {
        return Err(format!("{variable} must name an absolute executable path.").into());
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_default_preserves_saved_runs_without_accepting_a_policy_change() {
        let sandbox = ProjectSandbox::default();
        let legacy = [json!({"role":"operator","agent":null,"timeoutMs":1000})];
        let current = [json!({
            "role":"operator","timeoutMs":1000,
            "agent":{"tools":["read"],"skills":[{"name":"operate-project","body":"Packaged workflow"}],"instructions":[]}
        })];
        let (old, _) = resolve_policy(None, &legacy, &legacy, &sandbox).unwrap();
        let (new, used_legacy) = resolve_policy(None, &current, &legacy, &sandbox).unwrap();
        assert_ne!(new, old);
        assert!(!used_legacy);
        assert_eq!(
            resolve_policy(Some(&new), &current, &legacy, &sandbox).unwrap(),
            (new, false)
        );
        assert_eq!(
            resolve_policy(Some(&old), &current, &legacy, &sandbox).unwrap(),
            (old.clone(), true)
        );

        let mut changed_current = current;
        let mut changed_legacy = legacy;
        changed_current[0]["timeoutMs"] = json!(2000);
        changed_legacy[0]["timeoutMs"] = json!(2000);
        assert!(resolve_policy(Some(&old), &changed_current, &changed_legacy, &sandbox).is_err());
    }

    #[test]
    fn saved_task_policy_restores_the_explicit_sandbox_and_rejects_its_removal() {
        let roles = [json!({"role":"operator", "timeoutMs":1000})];
        let selected: ProjectSandbox =
            serde_json::from_value(json!({"operator":{"timeoutMs":1000}})).unwrap();
        let (saved, _) = resolve_policy(None, &roles, &roles, &selected).unwrap();
        let restored = serde_json::from_str(&serde_json::to_string(&selected).unwrap()).unwrap();
        assert_eq!(
            resolve_policy(Some(&saved), &roles, &roles, &restored).unwrap(),
            (saved.clone(), false)
        );
        assert!(resolve_policy(Some(&saved), &roles, &roles, &ProjectSandbox::default()).is_err());
        let changed = [json!({"role":"operator", "timeoutMs":2000})];
        assert!(resolve_policy(Some(&saved), &changed, &changed, &restored).is_err());
    }
}
