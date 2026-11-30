use super::{Cancellation, Outcome, git_process};
use pika_pi_domain::project_sandbox::{
    ProjectSandbox, SandboxNetwork as Network, SandboxRole, SandboxTool as Tool,
    SandboxWorkspace as Workspace, canonical_web_origin, valid_toolchain_name,
};
use pika_pi_domain::project_skills::{ProjectSkills, valid_selection, valid_skill_name};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs::File;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

const PROJECT_FILE: &str = ".pika-pi/config.toml";
const CONFIG_BYTES: usize = 64 * 1024;
const SKILL_BYTES: usize = 16 * 1024;
const ALL_SKILL_BYTES: usize = 64 * 1024;
const MAX_TOOLCHAINS: usize = 16;
const ROLES: [&str; 3] = ["operator", "implementation", "reviewer"];
const OPERATOR_SKILL: &str = include_str!("skills/operate-project/SKILL.md");
type ReadGit<'a> = dyn Fn(&[&str], usize) -> Outcome<String> + 'a;

pub(super) struct ProjectProfiles(BTreeMap<&'static str, RoleProfile>);

pub(super) struct RoleProfile {
    pub(super) agent: Option<Value>,
    pub(super) legacy_agent: Option<Value>,
    pub(super) timeout: Duration,
    pub(super) write: bool,
    pub(super) resources: Option<Value>,
    pub(super) web_origins: Vec<String>,
    pub(super) toolchains: Vec<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Config {
    skills: BTreeMap<String, String>,
    roles: BTreeMap<String, RoleConfig>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ProjectConfig {
    skills: BTreeMap<String, String>,
    project_service: ProjectRoles,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ProjectRoles {
    roles: BTreeMap<String, RoleConfig>,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct RoleConfig {
    tools: Option<Vec<Tool>>,
    skills: Option<Vec<String>>,
    toolchains: Option<Vec<String>>,
    instructions: Option<String>,
    timeout_ms: Option<u64>,
    workspace: Option<Workspace>,
    network: Option<Network>,
    web_origins: Option<Vec<String>>,
    resources: Resources,
}

impl From<&SandboxRole> for RoleConfig {
    fn from(role: &SandboxRole) -> Self {
        Self {
            tools: role.tools.clone(),
            workspace: role.workspace,
            network: role.network,
            web_origins: role.web_origins.clone(),
            toolchains: role.toolchains.clone(),
            timeout_ms: role.timeout_ms,
            resources: Resources {
                cpu_percent: role.resources.cpu_percent,
                memory_bytes: role.resources.memory_bytes,
                max_processes: role.resources.max_processes,
            },
            ..Self::default()
        }
    }
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Resources {
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu_percent: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_processes: Option<u64>,
}

impl Resources {
    fn narrow(self, policy: Self) -> Outcome<Self> {
        fn limit(next: Option<u64>, base: Option<u64>, hard: u64) -> Outcome<Option<u64>> {
            if next.is_some_and(|value| !(1..=base.unwrap_or(hard)).contains(&value)) {
                return Err("Pi role resource limit exceeds its allowed range".into());
            }
            Ok(next.or(base))
        }
        Ok(Self {
            cpu_percent: limit(policy.cpu_percent, self.cpu_percent, 100_000)?,
            memory_bytes: limit(policy.memory_bytes, self.memory_bytes, (1 << 53) - 1)?,
            max_processes: limit(policy.max_processes, self.max_processes, 65_535)?,
        })
    }

    fn value(self) -> Outcome<Option<Value>> {
        (self.cpu_percent.is_some() || self.memory_bytes.is_some() || self.max_processes.is_some())
            .then(|| serde_json::to_value(self).map_err(Into::into))
            .transpose()
    }
}

struct Policy {
    tools: Vec<Tool>,
    instructions: Vec<String>,
    timeout: Duration,
    workspace: Workspace,
    resources: Resources,
    web_origins: BTreeSet<String>,
    toolchains: BTreeSet<String>,
}

impl Policy {
    fn for_role(name: &str, timeout: Duration) -> Self {
        let mut tools = vec![Tool::Read];
        if name != "operator" && cfg!(target_os = "linux") {
            tools.push(Tool::Bash);
        }
        let workspace = if name == "implementation" {
            tools.extend([Tool::Write, Tool::Edit]);
            Workspace::Write
        } else {
            Workspace::ReadOnly
        };
        Self {
            tools,
            instructions: Vec::new(),
            timeout,
            workspace,
            resources: Resources::default(),
            web_origins: BTreeSet::new(),
            toolchains: BTreeSet::new(),
        }
    }

    fn set_toolchains(&mut self, selected: &[String]) -> Outcome<()> {
        if !selected.is_empty() && !self.has_toolchain_shell() {
            return Err("Pi role toolchains require Linux Bash".into());
        }
        self.toolchains = selected.iter().cloned().collect();
        Ok(())
    }

    fn narrow_toolchains(&mut self, selected: Option<&[String]>) -> Outcome<()> {
        if let Some(selected) = selected {
            if selected.iter().any(|name| !self.toolchains.contains(name)) {
                return Err("A Pi role cannot broaden its allowed toolchains".into());
            }
            self.set_toolchains(selected)?;
        } else if !self.has_toolchain_shell() {
            self.toolchains.clear();
        }
        Ok(())
    }

    fn has_toolchain_shell(&self) -> bool {
        cfg!(target_os = "linux") && self.tools.contains(&Tool::Bash)
    }

    fn grant_network(&mut self, profile: &RoleConfig) -> Outcome<()> {
        let origins = web_origins(profile.web_origins.as_deref().unwrap_or(&[]))?;
        if profile.network == Some(Network::Allowlisted) {
            if origins.is_empty() {
                return Err("Trusted Pi role allowlisted network requires HTTPS webOrigins".into());
            }
        } else if !origins.is_empty() {
            return Err("Trusted Pi role webOrigins require allowlisted network".into());
        }
        if profile
            .tools
            .as_ref()
            .is_some_and(|tools| tools.contains(&Tool::WebFetch))
        {
            if origins.is_empty() {
                return Err(
                    "A trusted Pi role can grant WebFetch only with allowlisted network".into(),
                );
            }
            self.tools.push(Tool::WebFetch);
        }
        self.web_origins = origins;
        Ok(())
    }

    fn narrow_network(&mut self, profile: &RoleConfig) -> Outcome<()> {
        let origins = profile
            .web_origins
            .as_deref()
            .map(web_origins)
            .transpose()?;
        if profile.network == Some(Network::None) {
            if origins.is_some_and(|origins| !origins.is_empty()) {
                return Err("Pi role webOrigins require allowlisted network".into());
            }
            self.web_origins.clear();
        } else {
            if profile.network == Some(Network::Allowlisted) && self.web_origins.is_empty() {
                return Err("A Pi role cannot broaden its network access".into());
            }
            if let Some(origins) = origins {
                if !origins.is_subset(&self.web_origins) {
                    return Err("A Pi role cannot broaden its allowed HTTPS origins".into());
                }
                self.web_origins = origins;
            }
        }
        Ok(())
    }

    fn narrow(&mut self, policy: &RoleConfig) -> Outcome<()> {
        if let Some(tools) = &policy.tools {
            let mut unique = BTreeSet::new();
            if tools
                .iter()
                .any(|tool| !unique.insert(*tool) || !self.tools.contains(tool))
            {
                return Err("A Pi role tool is duplicated or exceeds its allowed scope".into());
            }
            self.tools.clone_from(tools);
        }
        if let Some(workspace) = policy.workspace {
            if self.workspace == Workspace::ReadOnly && workspace == Workspace::Write {
                return Err("A Pi role cannot broaden its workspace access".into());
            }
            self.workspace = workspace;
        }
        if self.workspace == Workspace::ReadOnly {
            self.tools
                .retain(|tool| !matches!(tool, Tool::Write | Tool::Edit));
        }
        if self.web_origins.is_empty() {
            self.tools.retain(|tool| *tool != Tool::WebFetch);
        }
        if let Some(ms) = policy.timeout_ms {
            let timeout = Duration::from_millis(ms);
            if timeout.is_zero() || timeout > self.timeout {
                return Err("A Pi role timeout exceeds its allowed range".into());
            }
            self.timeout = timeout;
        }
        if let Some(instructions) = &policy.instructions {
            if instructions.len() > 8 * 1024 || instructions.contains('\0') {
                return Err("Pi role instructions must be text within 8 KiB".into());
            }
            if !instructions.trim().is_empty() {
                self.instructions.push(instructions.clone());
            }
        }
        self.resources = self.resources.narrow(policy.resources)?;
        Ok(())
    }

    fn narrow_project_scope(&mut self, role: &RoleConfig) -> Outcome<()> {
        self.narrow_network(role)?;
        self.narrow(role)?;
        self.narrow_toolchains(role.toolchains.as_deref())
    }
}

impl ProjectProfiles {
    pub(super) fn load(
        root: &Path,
        revision: &str,
        cancellation: &Cancellation,
        max_timeout: Duration,
        selections: &ProjectSkills,
        sandbox: &ProjectSandbox,
    ) -> Outcome<Self> {
        let trusted_file = env::var_os("PIKA_PROJECT_PI_PROFILES_FILE").map(PathBuf::from);
        let read_git = |args: &[&str], limit| {
            let mut process = git_process(root, args);
            process.env("GIT_NO_LAZY_FETCH", "1");
            cancellation.command_with_limits(process, b"", limit, Duration::from_secs(10), None)
        };
        Self::load_with(
            root,
            revision,
            max_timeout,
            trusted_file.as_deref(),
            &read_git,
            selections,
            sandbox,
        )
    }

    fn load_with(
        root: &Path,
        revision: &str,
        max_timeout: Duration,
        trusted_file: Option<&Path>,
        read_git: &ReadGit<'_>,
        selections: &ProjectSkills,
        sandbox: &ProjectSandbox,
    ) -> Outcome<Self> {
        if !object_id(revision) {
            return Err("Pi profiles require a full pinned Git revision".into());
        }
        let trusted_base = trusted_file
            .map(|file| -> Outcome<&Path> {
                if !file.is_absolute() || file.canonicalize()? != file || file.starts_with(root) {
                    return Err(
                        "The trusted Pi profile file must be an absolute file outside the checkout"
                            .into(),
                    );
                }
                file.parent()
                    .ok_or_else(|| "Missing trusted Pi profile directory".into())
            })
            .transpose()?;
        let trusted = trusted_file
            .map(|file| text_file(file, CONFIG_BYTES))
            .transpose()?;
        let project = pinned_blob(revision, PROJECT_FILE, CONFIG_BYTES, read_git)?;
        let trusted = parse_config(trusted.as_deref())?;
        let project = parse_project_config(project.as_deref())?;
        let mut profiles = BTreeMap::new();
        for name in ROLES {
            let mut policy = Policy::for_role(name, max_timeout);
            let trusted_role = trusted.roles.get(name);
            let project_role = project.roles.get(name);
            if let Some(role) = trusted_role {
                policy.grant_network(role)?;
                policy.narrow(role)?;
                policy.set_toolchains(role.toolchains.as_deref().unwrap_or(&[]))?;
            }
            if let Some(role) = project_role {
                policy.narrow_project_scope(role)?;
            }
            let task_role = sandbox.for_role(name);
            if let Some(role) = task_role {
                policy.narrow_project_scope(&RoleConfig::from(role))?;
            }
            if name == "reviewer"
                && !policy.tools.contains(&Tool::Read)
                && !policy.tools.contains(&Tool::Bash)
            {
                return Err("A Pi reviewer must be able to inspect the staged patch".into());
            }
            let override_skills = selections.for_role(name);
            let legacy_agent = if trusted_role.is_some()
                || project_role.is_some()
                || override_skills.is_some()
                || task_role.is_some()
            {
                let skills = selected_skills(
                    root,
                    revision,
                    trusted_base,
                    &trusted,
                    &project,
                    name,
                    read_git,
                    override_skills,
                )?;
                if !skills.is_empty() && !policy.tools.contains(&Tool::Read) {
                    return Err("A Pi role must have the read tool to select skills".into());
                }
                Some(
                    json!({"tools": policy.tools, "instructions": policy.instructions, "skills": skills}),
                )
            } else {
                None
            };
            let default_skill = name == "operator"
                && override_skills.is_none()
                && policy.tools.contains(&Tool::Read)
                && [trusted_role, project_role]
                    .into_iter()
                    .flatten()
                    .all(|role| role.skills.is_none());
            let mut agent = legacy_agent.clone();
            if default_skill {
                let profile = agent.get_or_insert_with(
                    || json!({"tools": policy.tools, "instructions": policy.instructions}),
                );
                profile["skills"] = json!([{"name": "operate-project", "body": OPERATOR_SKILL}]);
            }
            profiles.insert(
                name,
                RoleProfile {
                    legacy_agent,
                    agent,
                    timeout: policy.timeout,
                    write: policy.workspace == Workspace::Write,
                    resources: policy.resources.value()?,
                    web_origins: policy.web_origins.into_iter().collect(),
                    toolchains: policy.toolchains.into_iter().collect(),
                },
            );
        }
        Ok(Self(profiles))
    }

    pub(super) fn role(&self, name: &str) -> Outcome<&RoleProfile> {
        self.0
            .get(name)
            .ok_or_else(|| "Unknown Pi project role".into())
    }
}

fn web_origins(values: &[String]) -> Outcome<BTreeSet<String>> {
    let mut origins = BTreeSet::new();
    for value in values {
        let canonical = canonical_web_origin(value)
            .ok_or("Expected exact Pi role HTTPS origins with DNS hostnames")?;
        if !origins.insert(canonical) {
            return Err("Duplicate Pi role HTTPS origin".into());
        }
    }
    Ok(origins)
}

fn parse_config(source: Option<&str>) -> Outcome<Config> {
    let Some(source) = source else {
        return Ok(Config::default());
    };
    let config: Config = toml::from_str(source).map_err(|_| "Invalid trusted Pi profile TOML")?;
    if config.skills.keys().any(|name| !valid_skill_name(name)) {
        return Err("Invalid trusted Pi skill name".into());
    }
    validate_config(config)
}

fn parse_project_config(source: Option<&str>) -> Outcome<Config> {
    let Some(source) = source else {
        return Ok(Config::default());
    };
    let project: ProjectConfig =
        toml::from_str(source).map_err(|_| "Invalid pinned Pi project config TOML")?;
    validate_config(Config {
        skills: project.skills,
        roles: project.project_service.roles,
    })
}

fn validate_config(config: Config) -> Outcome<Config> {
    if config
        .roles
        .keys()
        .any(|role| !ROLES.contains(&role.as_str()))
    {
        return Err("Invalid Pi project role name".into());
    }
    for role in config.roles.values() {
        if role
            .skills
            .as_ref()
            .is_some_and(|skills| !valid_selection(skills))
        {
            return Err("Invalid Pi role skill selection".into());
        }
        if let Some(toolchains) = &role.toolchains {
            let unique: BTreeSet<_> = toolchains.iter().collect();
            if toolchains.len() > MAX_TOOLCHAINS
                || unique.len() != toolchains.len()
                || toolchains.iter().any(|name| !valid_toolchain_name(name))
            {
                return Err("Invalid Pi role toolchain selection".into());
            }
        }
    }
    Ok(config)
}

fn relative_skill_path(path: &str, base: &Path) -> Outcome<PathBuf> {
    if path.trim().is_empty() || path.len() > 1024 || path.contains(['\0', '\r', '\n', '\t']) {
        return Err("Invalid Pi skill path".into());
    }
    let mut result = base.to_owned();
    for component in Path::new(path).components() {
        match component {
            Component::Normal(name) => result.push(name),
            Component::CurDir => {}
            Component::ParentDir if result.pop() => {}
            _ => return Err("Pi skill path must be relative to its profile source".into()),
        }
    }
    if result.file_name().and_then(|name| name.to_str()) != Some("SKILL.md") {
        return Err("Pi skill path must name a SKILL.md file".into());
    }
    Ok(result)
}

fn selected_skills(
    root: &Path,
    revision: &str,
    trusted_base: Option<&Path>,
    trusted: &Config,
    project: &Config,
    role: &str,
    read_git: &ReadGit<'_>,
    override_skills: Option<&[String]>,
) -> Outcome<Vec<Value>> {
    let allowed = trusted
        .roles
        .get(role)
        .and_then(|profile| profile.skills.as_ref());
    if allowed
        .into_iter()
        .flatten()
        .any(|name| !trusted.skills.contains_key(name))
    {
        return Err("An operator role selects an undeclared trusted Pi skill".into());
    }
    let selected = override_skills.or_else(|| {
        project
            .roles
            .get(role)
            .and_then(|profile| profile.skills.as_deref())
            .or(allowed.map(Vec::as_slice))
    });
    let mut result = Vec::new();
    let mut bytes = 0;
    for name in selected.into_iter().flatten() {
        let body = if let Some(path) = project.skills.get(name) {
            let path = relative_skill_path(path, Path::new(".pika-pi"))?;
            let path = path.to_str().ok_or("Invalid project Pi skill path")?;
            pinned_blob(revision, path, SKILL_BYTES, read_git)?
                .ok_or("A selected project Pi skill was not found in the pinned revision")?
        } else if allowed.is_some_and(|names| names.contains(name)) {
            let path = trusted
                .skills
                .get(name)
                .ok_or("Invalid trusted Pi skill selection")?;
            let base = trusted_base.ok_or("Missing trusted Pi profile directory")?;
            let path = relative_skill_path(path, base)?;
            if path.canonicalize()? != path || path.starts_with(root) {
                return Err(
                    "A trusted Pi skill must be a regular file outside the checkout".into(),
                );
            }
            text_file(&path, SKILL_BYTES)?
        } else if role == "operator" && name == "operate-project" && override_skills.is_some() {
            OPERATOR_SKILL.to_owned()
        } else {
            return Err(
                "A Pi role selects an undeclared skill or an ungranted trusted skill".into(),
            );
        };
        bytes += body.len();
        if bytes > ALL_SKILL_BYTES || body.trim().is_empty() || body.contains('\0') {
            return Err("Selected Pi skills must be nonempty text within 64 KiB total".into());
        }
        result.push(json!({"name": name, "body": body}));
    }
    Ok(result)
}

fn object_id(value: &str) -> bool {
    matches!(value.len(), 40 | 64)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn pinned_blob(
    revision: &str,
    path: &str,
    bytes: usize,
    read_git: &ReadGit<'_>,
) -> Outcome<Option<String>> {
    let literal_path = format!(":(literal){path}");
    let listing = read_git(
        &[
            "ls-tree",
            "-z",
            "--full-tree",
            revision,
            "--",
            &literal_path,
        ],
        2048,
    )?;
    if listing.is_empty() {
        return Ok(None);
    }
    let invalid = || "Pinned Pi profile inputs must be regular tracked files";
    let (metadata, tracked) = listing
        .strip_suffix('\0')
        .and_then(|line| line.split_once('\t'))
        .ok_or_else(invalid)?;
    let mut fields = metadata.split(' ');
    let valid_file =
        matches!(fields.next(), Some("100644" | "100755")) && fields.next() == Some("blob");
    let id = fields
        .next()
        .filter(|id| object_id(id))
        .ok_or_else(invalid)?;
    if !valid_file || fields.next().is_some() || path != tracked {
        return Err(invalid().into());
    }
    read_git(&["cat-file", "blob", id], bytes).map(Some)
}

fn text_file(path: &Path, limit: usize) -> Outcome<String> {
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err("Trusted Pi profile inputs must be regular files".into());
    }
    let mut text = String::new();
    file.take(limit as u64 + 1).read_to_string(&mut text)?;
    if text.len() > limit {
        return Err("Trusted Pi profile input exceeds its size limit".into());
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Repo(PathBuf);

    impl Repo {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let base = env::temp_dir().join(format!(
                "pika-project-policy-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&base).unwrap();
            let repo = Self(base.canonicalize().unwrap());
            fs::create_dir(repo.root()).unwrap();
            repo.git(&["init", "--quiet"]);
            repo
        }

        fn root(&self) -> PathBuf {
            self.0.join("repo")
        }

        fn trusted(&self) -> PathBuf {
            self.0.join("profiles.toml")
        }

        fn write(&self, path: &str, content: &str) {
            let path = self.root().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }

        fn git(&self, args: &[&str]) -> String {
            let out = git_process(&self.root(), args).output().unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        }

        fn pin(&self) -> String {
            self.git(&["add", "--all"]);
            self.git(&["write-tree"])
        }

        fn load(&self, revision: &str, trusted: bool) -> Outcome<ProjectProfiles> {
            self.load_with_skills(revision, trusted, &ProjectSkills::default())
        }

        fn load_with_skills(
            &self,
            revision: &str,
            trusted: bool,
            selections: &ProjectSkills,
        ) -> Outcome<ProjectProfiles> {
            self.load_with_options(revision, trusted, selections, &ProjectSandbox::default())
        }

        fn load_with_options(
            &self,
            revision: &str,
            trusted: bool,
            selections: &ProjectSkills,
            sandbox: &ProjectSandbox,
        ) -> Outcome<ProjectProfiles> {
            let read_git = |args: &[&str], limit| {
                let out = git_process(&self.root(), args).output()?;
                if !out.status.success() || out.stdout.len() > limit {
                    return Err("Pinned Pi profile Git read failed".into());
                }
                Ok(String::from_utf8(out.stdout)?)
            };
            ProjectProfiles::load_with(
                &self.root(),
                revision,
                Duration::from_secs(30),
                trusted.then(|| self.trusted()).as_deref(),
                &read_git,
                selections,
                sandbox,
            )
        }
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn task_sandbox_narrows_pinned_roles_and_preserves_unselected_roles() {
        let repo = Repo::new();
        fs::write(
            repo.trusted(),
            r#"[roles.implementation]
tools = ["read", "write", "webfetch"]
network = "allowlisted"
webOrigins = ["https://pinned.example", "https://operator.example"]
timeoutMs = 20000
resources = { cpuPercent = 200, memoryBytes = 200000, maxProcesses = 40 }
"#,
        )
        .unwrap();
        repo.write(
            PROJECT_FILE,
            r#"[projectService.roles.implementation]
webOrigins = ["https://pinned.example"]
timeoutMs = 15000
resources = { cpuPercent = 100, maxProcesses = 30 }
"#,
        );
        let revision = repo.pin();
        repo.write(
            PROJECT_FILE,
            "[projectService.roles.implementation]\ntools = []",
        );
        let sandbox = serde_json::from_value(json!({
            "operator":{"tools":[]},
            "implementation": {
                "workspace":"read-only", "network":"none", "webOrigins":[],
                "timeoutMs":5000, "resources":{"memoryBytes":100000, "maxProcesses":20},
            },
        }))
        .unwrap();
        let profiles = repo
            .load_with_options(&revision, true, &ProjectSkills::default(), &sandbox)
            .unwrap();
        let role = profiles.role("implementation").unwrap();
        assert_eq!(role.agent.as_ref().unwrap()["tools"], json!(["read"]));
        assert_eq!(role.timeout, Duration::from_secs(5));
        assert!(!role.write);
        assert!(role.web_origins.is_empty());
        assert_eq!(
            role.resources,
            Some(json!({"cpuPercent":100, "memoryBytes":100000, "maxProcesses":20}))
        );
        let operator = profiles.role("operator").unwrap().agent.as_ref().unwrap();
        assert_eq!(operator["tools"], json!([]));
        assert_eq!(operator["skills"], json!([]));
        assert!(profiles.role("reviewer").unwrap().agent.is_none());

        for (value, message) in [
            (json!({"implementation":{"timeoutMs":16000}}), "timeout"),
            (
                json!({"implementation":{"resources":{"cpuPercent":101}}}),
                "resource",
            ),
            (
                json!({"implementation":{"webOrigins":["https://operator.example"]}}),
                "origins",
            ),
            (json!({"implementation":{"tools":["edit"]}}), "scope"),
            (json!({"operator":{"workspace":"write"}}), "workspace"),
            (json!({"reviewer":{"tools":[]}}), "inspect the staged patch"),
        ] {
            let sandbox = serde_json::from_value(value).unwrap();
            let error = repo
                .load_with_options(&revision, true, &ProjectSkills::default(), &sandbox)
                .err()
                .unwrap();
            assert!(error.to_string().contains(message), "{error}");
        }
    }

    #[test]
    fn operator_uses_the_builtin_skill_only_without_an_explicit_selection() {
        let repo = Repo::new();
        let profiles = repo.load(&repo.pin(), false).unwrap();
        let operator = profiles.role("operator").unwrap();
        assert!(operator.legacy_agent.is_none());
        assert_eq!(
            operator.agent.as_ref().unwrap()["skills"][0]["name"],
            "operate-project"
        );
        assert!(profiles.role("implementation").unwrap().agent.is_none());
        assert!(profiles.role("reviewer").unwrap().agent.is_none());

        fs::write(
            repo.trusted(),
            "[roles.operator]\ninstructions = \"Check the boundary.\"",
        )
        .unwrap();
        let profiles = repo.load(&repo.pin(), true).unwrap();
        let operator = profiles.role("operator").unwrap();
        let agent = operator.agent.as_ref().unwrap();
        assert_eq!(agent["instructions"], json!(["Check the boundary."]));
        assert_eq!(agent["skills"][0]["name"], "operate-project");
        assert_eq!(
            operator.legacy_agent,
            Some(json!({
                "tools":["read"],"instructions":["Check the boundary."],"skills":[],
            }))
        );

        repo.write(PROJECT_FILE, "[projectService.roles.operator]\nskills = []");
        let profiles = repo.load(&repo.pin(), true).unwrap();
        assert_eq!(
            profiles.role("operator").unwrap().agent.as_ref().unwrap()["skills"],
            json!([])
        );
        repo.write(PROJECT_FILE, "[projectService.roles.operator]\ntools = []");
        let profiles = repo.load(&repo.pin(), true).unwrap();
        assert_eq!(
            profiles.role("operator").unwrap().agent.as_ref().unwrap()["skills"],
            json!([])
        );

        repo.write(
            PROJECT_FILE,
            "[projectService.roles.operator]\ntools = [\"read\"]",
        );
        fs::write(repo.trusted(), "[roles.operator]\nskills = []").unwrap();
        let profiles = repo.load(&repo.pin(), true).unwrap();
        let operator = profiles.role("operator").unwrap();
        assert_eq!(operator.agent, operator.legacy_agent);
        assert_eq!(operator.agent.as_ref().unwrap()["skills"], json!([]));

        repo.write(".pika-pi/operator/SKILL.md", "Use this pinned skill.");
        repo.write(
            PROJECT_FILE,
            r#"
            [skills]
            operate-project = "operator/SKILL.md"
            [projectService.roles.operator]
            skills = ["operate-project"]
        "#,
        );
        let profiles = repo.load(&repo.pin(), true).unwrap();
        let operator = profiles.role("operator").unwrap();
        assert_eq!(operator.agent, operator.legacy_agent);
        assert_eq!(
            operator.agent.as_ref().unwrap()["skills"],
            json!([{"name":"operate-project","body":"Use this pinned skill."}])
        );
    }

    #[test]
    fn project_profiles_use_pinned_skills_and_inherit_or_replace_explicit_selections() {
        let repo = Repo::new();
        let default = repo.load(&repo.pin(), false).unwrap();
        let implementation = default.role("implementation").unwrap();
        assert!(implementation.write && implementation.agent.is_none());
        let operator = default.role("operator").unwrap();
        assert!(!operator.write && operator.legacy_agent.is_none());

        fs::create_dir(repo.0.join("proof")).unwrap();
        fs::write(repo.0.join("proof/SKILL.md"), "Trusted steps").unwrap();
        fs::write(
            repo.trusted(),
            r#"
            [skills]
            proof = "proof/SKILL.md"
            [roles.operator]
            instructions = "Trusted instruction"
            skills = ["proof"]
            timeoutMs = 5000
            [roles.operator.resources]
            cpuPercent = 100
            memoryBytes = 1024
            [roles.reviewer]
            skills = ["proof"]
        "#,
        )
        .unwrap();
        repo.write("skills/local/SKILL.md", "Pinned local instructions");
        repo.write(
            PROJECT_FILE,
            r#"
            [skills]
            local = "../skills/local/SKILL.md"
            "review.evidence" = "../skills/foreground-only/SKILL.md"
            [agents.foreground]
            role = "orchestrator"
            skills = ["review.evidence"]
            [projectService.roles.operator]
            instructions = "Project instruction"
            timeoutMs = 3000
            [projectService.roles.operator.resources]
            cpuPercent = 80
            maxProcesses = 20
            [projectService.roles.implementation]
            tools = ["read", "write", "edit"]
            workspace = "read-only"
            skills = ["local"]
            [projectService.roles.reviewer]
            tools = ["read"]
            skills = []
        "#,
        );
        let pin = repo.pin();
        repo.write(
            "skills/local/SKILL.md",
            "Dirty working-tree edit is not an input",
        );
        repo.write(PROJECT_FILE, "This worktree file is not an input");
        let loaded = repo.load(&pin, true).unwrap();
        let operator = loaded.role("operator").unwrap();
        assert_eq!(operator.timeout, Duration::from_secs(3));
        assert_eq!(
            operator.agent,
            Some(
                json!({"tools":["read"],"skills":[{"name":"proof","body":"Trusted steps"}],
            "instructions":["Trusted instruction","Project instruction"]})
            )
        );
        assert_eq!(
            operator.resources,
            Some(json!({"cpuPercent":80,"memoryBytes":1024,"maxProcesses":20}))
        );
        let implementation = loaded.role("implementation").unwrap();
        assert!(!implementation.write);
        assert_eq!(
            implementation.agent,
            Some(
                json!({"tools":["read"],"skills":[{"name":"local","body":"Pinned local instructions"}],"instructions":[]})
            )
        );
        assert_eq!(
            loaded.role("reviewer").unwrap().agent,
            Some(json!({"tools":["read"],"skills":[],"instructions":[]}))
        );
    }

    #[test]
    fn task_selections_replace_role_defaults_without_gaining_trusted_skills() {
        let repo = Repo::new();
        fs::create_dir(repo.0.join("trusted-skills")).unwrap();
        fs::write(
            repo.0.join("trusted-skills/SKILL.md"),
            "Trusted reviewer only",
        )
        .unwrap();
        fs::write(
            repo.trusted(),
            r#"
            [skills]
            proof = "trusted-skills/SKILL.md"
            [roles.reviewer]
            skills = ["proof"]
        "#,
        )
        .unwrap();
        repo.write(
            PROJECT_FILE,
            r#"
            [skills]
            first = "../skills/first/SKILL.md"
            second = "../skills/second/SKILL.md"
            [projectService.roles.implementation]
            skills = ["first"]
            [projectService.roles.reviewer]
            tools = ["read"]
        "#,
        );
        repo.write("skills/first/SKILL.md", "First pinned instructions");
        repo.write("skills/second/SKILL.md", "Second pinned instructions");
        let pin = repo.pin();
        repo.write("skills/second/SKILL.md", "Unused worktree instructions");

        let first = repo.load(&pin, true).unwrap();
        let skills = |profile: &ProjectProfiles, role| {
            profile.role(role).unwrap().agent.as_ref().unwrap()["skills"].clone()
        };
        assert_eq!(skills(&first, "implementation")[0]["name"], "first");
        assert_eq!(skills(&first, "operator")[0]["name"], "operate-project");

        let choices =
            serde_json::from_value(json!({"operator":[],"implementation":["second"]})).unwrap();
        let second = repo.load_with_skills(&pin, true, &choices).unwrap();
        assert_eq!(skills(&second, "operator"), json!([]));
        assert_eq!(
            skills(&second, "implementation"),
            json!([{"name":"second","body":"Second pinned instructions"}])
        );
        assert_eq!(skills(&second, "reviewer"), skills(&first, "reviewer"));

        let hidden = serde_json::from_value(json!({"implementation":["proof"]})).unwrap();
        let Err(error) = repo.load_with_skills(&pin, true, &hidden) else {
            panic!("Implementation gained access to an ungranted trusted reviewer skill");
        };
        assert!(error.to_string().contains("ungranted trusted skill"));
        let missing = serde_json::from_value(json!({"operator":["absent"]})).unwrap();
        assert!(repo.load_with_skills(&pin, true, &missing).is_err());
    }

    #[test]
    fn project_profiles_cannot_gain_tools_resources_or_trusted_skill_data() {
        let repo = Repo::new();
        fs::create_dir(repo.0.join("ungranted")).unwrap();
        fs::write(
            repo.0.join("ungranted/SKILL.md"),
            "Never select for this role",
        )
        .unwrap();
        fs::write(
            repo.trusted(),
            r#"
            [skills]
            ungranted = "ungranted/SKILL.md"
            [roles.implementation]
            tools = ["read"]
            workspace = "read-only"
            timeoutMs = 5000
            [roles.implementation.resources]
            cpuPercent = 100
        "#,
        )
        .unwrap();
        for (policy, error) in [
            ("tools = [\"read\", \"write\"]", "exceeds its allowed scope"),
            ("workspace = \"write\"", "cannot broaden its workspace"),
            ("timeoutMs = 5001", "timeout exceeds"),
            ("resources = { cpuPercent = 101 }", "resource limit exceeds"),
            ("skills = [\"ungranted\"]", "ungranted trusted skill"),
        ] {
            repo.write(
                PROJECT_FILE,
                &format!("[projectService.roles.implementation]\n{policy}"),
            );
            assert!(
                repo.load(&repo.pin(), true)
                    .err()
                    .unwrap()
                    .to_string()
                    .contains(error)
            );
        }
        repo.write(
            PROJECT_FILE,
            "[projectService.roles.operator]\ntools = [\"bash\"]",
        );
        assert!(repo.load(&repo.pin(), false).is_err());
        repo.write(PROJECT_FILE, "[projectService.roles.operator]\ntools = []");
        let profiles = repo.load(&repo.pin(), false).unwrap();
        assert_eq!(
            profiles.role("operator").unwrap().agent,
            Some(json!({"tools":[],"skills":[],"instructions":[]}))
        );
        repo.write(PROJECT_FILE, "[projectService.roles.reviewer]\ntools = []");
        assert!(
            repo.load(&repo.pin(), false)
                .err()
                .unwrap()
                .to_string()
                .contains("inspect the staged patch")
        );
        repo.write(
            PROJECT_FILE,
            r#"
            [skills]
            local = "local/SKILL.md"
            [projectService.roles.operator]
            tools = []
            skills = ["local"]
        "#,
        );
        repo.write(".pika-pi/local/SKILL.md", "No read tool for these skills");
        assert!(
            repo.load(&repo.pin(), false)
                .err()
                .unwrap()
                .to_string()
                .contains("must have the read tool")
        );
    }

    #[test]
    fn project_egress_follows_the_trusted_ceiling_and_pinned_revision() {
        let repo = Repo::new();
        let default = repo.load(&repo.pin(), false).unwrap();
        assert!(
            default
                .role("implementation")
                .unwrap()
                .web_origins
                .is_empty()
        );
        fs::write(
            repo.trusted(),
            r#"
            [roles.implementation]
            network = "allowlisted"
            webOrigins = ["https://DOCS.example.com:443/", "https://packages.example.com:8443"]
            tools = ["read", "webfetch"]
        "#,
        )
        .unwrap();
        let inherited = repo.load(&repo.pin(), true).unwrap();
        assert_eq!(
            inherited.role("implementation").unwrap().web_origins,
            [
                "https://docs.example.com",
                "https://packages.example.com:8443"
            ]
        );
        assert!(inherited.role("reviewer").unwrap().web_origins.is_empty());

        repo.write(
            PROJECT_FILE,
            r#"
            [projectService.roles.implementation]
            webOrigins = ["HTTPS://Docs.example.com/"]
        "#,
        );
        let pin = repo.pin();
        repo.write(
            PROJECT_FILE,
            r#"
            [projectService.roles.implementation]
            webOrigins = ["https://dirty.example.com"]
        "#,
        );
        let profiles = repo.load(&pin, true).unwrap();
        let implementation = profiles.role("implementation").unwrap();
        assert_eq!(implementation.web_origins, ["https://docs.example.com"]);
        assert_eq!(
            implementation.agent,
            Some(json!({
                "tools":["read","webfetch"],"skills":[],"instructions":[],
            }))
        );
        for settings in ["network = \"none\"", "webOrigins = []"] {
            repo.write(
                PROJECT_FILE,
                &format!("[projectService.roles.implementation]\n{settings}"),
            );
            let narrowed = repo.load(&repo.pin(), true).unwrap();
            let implementation = narrowed.role("implementation").unwrap();
            assert!(implementation.web_origins.is_empty());
            assert_eq!(
                implementation.agent,
                Some(json!({
                    "tools":["read"],"skills":[],"instructions":[],
                }))
            );
        }
        for (settings, error) in [
            (
                "webOrigins = [\"https://packages.example.com\"]",
                "cannot broaden its allowed HTTPS origins",
            ),
            (
                "network = \"none\"\nwebOrigins = [\"https://docs.example.com\"]",
                "require allowlisted network",
            ),
        ] {
            repo.write(
                PROJECT_FILE,
                &format!("[projectService.roles.implementation]\n{settings}"),
            );
            assert!(
                repo.load(&repo.pin(), true)
                    .err()
                    .unwrap()
                    .to_string()
                    .contains(error)
            );
        }
        for (settings, error) in [
            (
                "network = \"allowlisted\"",
                "cannot broaden its network access",
            ),
            (
                "tools = [\"webfetch\"]",
                "tool is duplicated or exceeds its allowed scope",
            ),
        ] {
            repo.write(
                PROJECT_FILE,
                &format!("[projectService.roles.reviewer]\n{settings}"),
            );
            assert!(
                repo.load(&repo.pin(), true)
                    .err()
                    .unwrap()
                    .to_string()
                    .contains(error)
            );
        }
    }

    #[test]
    fn trusted_project_egress_requires_distinct_https_dns_origins() {
        for invalid in [
            "HTTP://docs.example.com",
            "https://localhost",
            "https://[::1]",
            "https://127.0.0.1",
            "https://0x7f.0.0.1",
            "https://foo_bar.example.com",
            "https://docs.example.com.",
            "https://docs.example.com:0",
            "https://docs.example.com:65536",
            "https://name@docs.example.com",
            "https://docs.example.com/path",
            "https://docs.example.com/?",
            "https://docs.example.com/#",
            "https://*.example.com",
            " https://docs.example.com",
            "https://docs.example.com ",
        ] {
            assert!(web_origins(&[invalid.into()]).is_err(), "{invalid}");
        }
        assert!(
            web_origins(&[
                "https://DOCS.example.com:443/".into(),
                "https://docs.example.com".into()
            ])
            .is_err()
        );
        let repo = Repo::new();
        let pin = repo.pin();
        for settings in [
            "network = \"allowlisted\"",
            "webOrigins = [\"https://docs.example.com\"]",
            "tools = [\"webfetch\"]",
        ] {
            fs::write(repo.trusted(), format!("[roles.operator]\n{settings}")).unwrap();
            assert!(repo.load(&pin, true).is_err(), "{settings}");
        }
    }

    #[test]
    fn toolchain_selection_rejects_invalid_names_duplicates_and_excess() {
        let oversized = (0..=MAX_TOOLCHAINS)
            .map(|index| format!("bundle-{index}"))
            .collect();
        for selection in [
            vec![String::new()],
            vec!["-rust".into()],
            vec!["A".into()],
            vec!["a/path".into()],
            vec!["a".repeat(65)],
            vec!["rust".into(), "rust".into()],
            oversized,
        ] {
            let list = serde_json::to_string(&selection).unwrap();
            let project = format!("[projectService.roles.implementation]\ntoolchains = {list}");
            let trusted = format!("[roles.implementation]\ntoolchains = {list}");
            for result in [
                parse_project_config(Some(&project)),
                parse_config(Some(&trusted)),
            ] {
                assert!(
                    result
                        .err()
                        .unwrap()
                        .to_string()
                        .contains("Invalid Pi role toolchain selection")
                );
            }
        }
    }

    #[test]
    fn toolchains_default_to_no_grants_and_require_the_effective_shell() {
        let repo = Repo::new();
        let plain = repo.load(&repo.pin(), false).unwrap();
        for role in ROLES {
            assert!(plain.role(role).unwrap().toolchains.is_empty());
        }
        repo.write(
            PROJECT_FILE,
            "[projectService.roles.implementation]\ntoolchains = []",
        );
        let pin = repo.pin();
        assert!(
            repo.load(&pin, false)
                .unwrap()
                .role("implementation")
                .unwrap()
                .toolchains
                .is_empty()
        );
        for trusted in [
            "[roles.operator]\ntoolchains = [\"rust\"]",
            "[roles.implementation]\ntools = [\"read\"]\ntoolchains = [\"rust\"]",
        ] {
            fs::write(repo.trusted(), trusted).unwrap();
            assert!(
                repo.load(&pin, true)
                    .err()
                    .unwrap()
                    .to_string()
                    .contains("require Linux Bash")
            );
        }
        if !cfg!(target_os = "linux") {
            fs::write(
                repo.trusted(),
                "[roles.implementation]\ntoolchains = [\"rust\"]",
            )
            .unwrap();
            assert!(
                repo.load(&pin, true)
                    .err()
                    .unwrap()
                    .to_string()
                    .contains("require Linux Bash")
            );
        }
        repo.write(
            PROJECT_FILE,
            "[projectService.roles.implementation]\ntoolchains = [\"rust\"]",
        );
        assert!(
            repo.load(&repo.pin(), false)
                .err()
                .unwrap()
                .to_string()
                .contains("cannot broaden its allowed toolchains")
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_toolchain_selection_follows_pinned_role_and_can_remove_shell() {
        let repo = Repo::new();
        fs::write(
            repo.trusted(),
            "[roles.implementation]\ntoolchains = [\"rust\",\"node-22\"]",
        )
        .unwrap();
        let inherited = repo.load(&repo.pin(), true).unwrap();
        assert_eq!(
            inherited.role("implementation").unwrap().toolchains,
            ["node-22", "rust"]
        );
        assert!(inherited.role("reviewer").unwrap().toolchains.is_empty());

        repo.write(
            PROJECT_FILE,
            "[projectService.roles.implementation]\ntoolchains = [\"rust\"]",
        );
        let pin = repo.pin();
        repo.write(
            PROJECT_FILE,
            "[projectService.roles.implementation]\ntoolchains = [\"new\"]",
        );
        assert_eq!(
            repo.load(&pin, true)
                .unwrap()
                .role("implementation")
                .unwrap()
                .toolchains,
            ["rust"]
        );
        assert!(
            repo.load(&repo.pin(), true)
                .err()
                .unwrap()
                .to_string()
                .contains("cannot broaden its allowed toolchains")
        );

        for settings in ["tools = [\"read\"]", "toolchains = []"] {
            repo.write(
                PROJECT_FILE,
                &format!("[projectService.roles.implementation]\n{settings}"),
            );
            assert!(
                repo.load(&repo.pin(), true)
                    .unwrap()
                    .role("implementation")
                    .unwrap()
                    .toolchains
                    .is_empty()
            );
        }
        repo.write(
            PROJECT_FILE,
            "[projectService.roles.implementation]\ntools = [\"read\"]\ntoolchains = [\"rust\"]",
        );
        assert!(
            repo.load(&repo.pin(), true)
                .err()
                .unwrap()
                .to_string()
                .contains("require Linux Bash")
        );
    }

    #[test]
    fn project_profiles_reject_symlink_config_skills_and_unpinned_revisions() {
        let repo = Repo::new();
        repo.write(".pika-pi/base.toml", "[projectService.roles.operator]\n");
        std::os::unix::fs::symlink("base.toml", repo.root().join(PROJECT_FILE)).unwrap();
        assert!(
            repo.load(&repo.pin(), false)
                .err()
                .unwrap()
                .to_string()
                .contains("regular tracked files")
        );
        fs::remove_file(repo.root().join(PROJECT_FILE)).unwrap();
        repo.write(
            PROJECT_FILE,
            r#"
            [skills]
            local = "local/SKILL.md"
            [projectService.roles.reviewer]
            skills = ["local"]
        "#,
        );
        fs::create_dir(repo.root().join(".pika-pi/local")).unwrap();
        std::os::unix::fs::symlink("../base.toml", repo.root().join(".pika-pi/local/SKILL.md"))
            .unwrap();
        assert!(
            repo.load(&repo.pin(), false)
                .err()
                .unwrap()
                .to_string()
                .contains("regular tracked files")
        );
        assert!(
            repo.load("HEAD", false)
                .err()
                .unwrap()
                .to_string()
                .contains("full pinned Git revision")
        );
    }
}
