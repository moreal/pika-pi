use super::{Cancellation, Outcome};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs::DirBuilder;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const NIX_STORE: &str = "/nix/store";
#[cfg(target_os = "macos")]
const SHARED_TEMP: &[&str] = &["/private/tmp", "/private/var/tmp", "/private/var/folders"];
#[cfg(target_os = "linux")]
const SHARED_TEMP: &[&str] = &[];

#[derive(Clone, Copy)]
pub(super) enum Access {
    Read,
    Write,
}

impl Access {
    fn profile(self) -> &'static str {
        match self {
            Self::Read => "pika_inspect",
            Self::Write => "pika_implement",
        }
    }

    fn checkout(self) -> &'static str {
        match self {
            Self::Read => r#""read""#,
            Self::Write => r#"{ "." = "write", ".git" = "read", ".codex" = "read" }"#,
        }
    }
}

pub(super) fn require_profile_support(runner: &Path, cancellation: &Cancellation) -> Outcome<()> {
    let mut command = Command::new(runner);
    command.arg("--version");
    let version =
        cancellation.command_with_limits(command, b"", 4096, Duration::from_secs(5), None)?;
    if !supported_version(&version) {
        return Err(
            "Implementation requires Codex CLI 0.172.0 or later with restricted filesystem permissions."
                .into(),
        );
    }
    Ok(())
}

fn supported_version(version: &str) -> bool {
    let Some(version) = version.trim().strip_prefix("codex-cli ") else {
        return false;
    };
    let mut parts = version.split('.');
    let [Some(major), Some(minor), Some(patch)] = [parts.next(), parts.next(), parts.next()]
        .map(|part| part.and_then(|part| part.parse::<u32>().ok()))
    else {
        return false;
    };
    parts.next().is_none() && (major, minor, patch) >= (0, 172, 0)
}

pub(super) fn configure(
    command: &mut Command,
    runner: &Path,
    checkout: &Path,
    scratch: &Path,
    access: Access,
) -> Outcome<()> {
    let checkout = checkout.canonicalize()?;
    let scratch_parent = scratch
        .parent()
        .ok_or("Missing agent scratch parent")?
        .canonicalize()?;
    let mut denied = BTreeSet::from_iter(SHARED_TEMP.iter().map(PathBuf::from));
    let ambient_directories: &[&str] = if cfg!(target_os = "macos") {
        &["HOME", "TMPDIR"]
    } else {
        &["HOME"]
    };
    for name in ambient_directories {
        if let Some(directory) = env::var_os(name)
            .map(PathBuf::from)
            .filter(|directory| directory.is_absolute() && directory != Path::new("/"))
        {
            denied.insert(directory.canonicalize().unwrap_or(directory));
        }
    }
    if let Some(project) = env::var_os("PIKA_PROJECT_ROOT").map(PathBuf::from) {
        let project = project.canonicalize()?;
        if checkout.starts_with(&project) || scratch_parent.starts_with(&project) {
            return Err("Agent work directories must be outside the host checkout.".into());
        }
        denied.insert(project);
    }
    if let Some(auth) = env::var_os("CODEX_HOME").map(PathBuf::from) {
        let auth = auth.canonicalize()?;
        if checkout.starts_with(&auth)
            || scratch_parent.starts_with(&auth)
            || auth.starts_with(&checkout)
            || auth.starts_with(NIX_STORE)
        {
            return Err(
                "Codex authentication must be outside the agent work directories and Nix store."
                    .into(),
            );
        }
        denied.insert(auth);
    }
    denied.insert(scratch_parent);
    DirBuilder::new().mode(0o700).create(scratch)?;
    let scratch = scratch.canonicalize()?;
    let mut filesystem = BTreeMap::new();
    for path in distinct_roots(&denied) {
        filesystem.insert(path_key(path)?.to_owned(), r#""deny""#);
    }
    filesystem.extend([
        (":minimal".to_owned(), r#""read""#),
        (NIX_STORE.to_owned(), r#""read""#),
        (path_key(runner)?.to_owned(), r#""read""#),
        (path_key(&checkout)?.to_owned(), access.checkout()),
        (path_key(&scratch)?.to_owned(), r#""write""#),
    ]);
    let entries = filesystem
        .into_iter()
        .map(|(key, value)| format!("{}={value}", quoted(&key)))
        .collect::<Vec<_>>()
        .join(",");
    let profile = access.profile();
    let scratch = quoted(path_key(&scratch)?);
    let path = quoted(&env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_owned()));
    let shell_env = format!(
        r#"shell_environment_policy.set={{ HOME={scratch}, TMPDIR={scratch}, PATH={path}, LANG="C", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null" }}"#
    );
    command.current_dir(checkout).args([
        "-c",
        &format!("default_permissions={profile}"),
        "-c",
        &format!("permissions.{profile}.filesystem={{{entries}}}"),
        "-c",
        &format!("permissions.{profile}.network.enabled=false"),
        "-c",
        r#"shell_environment_policy.inherit="none""#,
        "-c",
        &shell_env,
        "-c",
        "allow_login_shell=false",
        "-c",
        r#"web_search="disabled""#,
        "-c",
        "features.hooks=false",
        "-c",
        "features.apps=false",
        "--ask-for-approval",
        "never",
        "exec",
        "--strict-config",
        "--ignore-user-config",
        "--ignore-rules",
        "--ephemeral",
        "--json",
    ]);
    Ok(())
}

fn distinct_roots(paths: &BTreeSet<PathBuf>) -> impl Iterator<Item = &Path> {
    paths.iter().filter_map(|path| {
        (!path
            .ancestors()
            .skip(1)
            .any(|parent| paths.contains(parent)))
        .then_some(path.as_path())
    })
}

fn path_key(path: &Path) -> Outcome<&str> {
    path.to_str()
        .ok_or_else(|| "Agent permission paths must be UTF-8.".into())
}

fn quoted(value: &str) -> String {
    serde_json::to_string(value).expect("a string is always JSON-serializable")
}

#[cfg(test)]
mod tests {
    use super::{distinct_roots, supported_version};
    use std::collections::BTreeSet;
    use std::path::{Path, PathBuf};

    #[test]
    fn requires_minimum_codex_release() {
        assert!(!supported_version("codex-cli 0.146.0\n"));
        assert!(!supported_version("codex-cli 0.171.9"));
        assert!(supported_version("codex-cli 0.172.0\n"));
        assert!(supported_version("codex-cli 0.173.1"));
    }

    #[test]
    fn denial_roots_cover_descendants_without_adding_nested_sandbox_mounts() {
        let paths = BTreeSet::from_iter(
            ["/tmp", "/tmp/pika/auth", "/tmp/pika/state", "/tmp-other"].map(PathBuf::from),
        );
        assert_eq!(
            distinct_roots(&paths).collect::<Vec<_>>(),
            [Path::new("/tmp"), Path::new("/tmp-other")]
        );
    }
}
