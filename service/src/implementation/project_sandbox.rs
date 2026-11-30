use super::{Outcome, verification_sandbox};
use std::ffi::OsString;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

pub(super) struct Sandbox<'a> {
    pub(super) workspace: &'a Path,
    pub(super) scratch: &'a Path,
    pub(super) executable: &'a Path,
    pub(super) runtime_paths: &'a [PathBuf],
    pub(super) write: bool,
    pub(super) limited: bool,
    pub(super) egress: Option<&'a Path>,
}

pub(super) fn argv(sandbox: Sandbox<'_>, linux_runner: Option<&Path>) -> Outcome<Vec<OsString>> {
    let Sandbox {
        workspace,
        scratch,
        executable,
        runtime_paths,
        ..
    } = sandbox;
    let workspace_metadata = verification_sandbox::directory(workspace)?;
    let scratch_metadata = verification_sandbox::directory(scratch)?;
    let git = workspace.join(".git");
    let git_metadata = verification_sandbox::directory(&git)?;
    let uid = unsafe { libc::geteuid() };
    if workspace.starts_with(scratch)
        || scratch.starts_with(workspace)
        || workspace_metadata.uid() != uid
        || git_metadata.uid() != uid
        || scratch_metadata.uid() != uid
        || scratch_metadata.mode() & 0o077 != 0
    {
        return Err("Pi requires an owned clone and a separate private scratch directory".into());
    }
    let resolved = verification_sandbox::executable(executable, cfg!(target_os = "linux"))?;
    if [executable, &resolved]
        .into_iter()
        .any(|path| path.starts_with(workspace) || path.starts_with(scratch))
    {
        return Err("The Pi executable must be outside the clone and scratch directories".into());
    }
    for path in runtime_paths {
        verification_sandbox::directory(path)?;
        if !verification_sandbox::store_root(path)
            || workspace.starts_with(path)
            || scratch.starts_with(path)
        {
            return Err("Expected a Nix store root for the Pi runtime".into());
        }
    }
    let path = std::env::join_paths(runtime_paths.iter().map(|root| root.join("bin")))?;
    #[cfg(target_os = "macos")]
    {
        let _ = linux_runner;
        if sandbox.limited {
            return Err("Project Pi resource limits require Linux cgroup v2".into());
        }
        darwin(sandbox, &git, &resolved, path)
    }
    #[cfg(target_os = "linux")]
    {
        let runner =
            linux_runner.ok_or("Pi requires a configured Bubblewrap executable on Linux")?;
        let runner = verification_sandbox::executable(runner, false)?;
        if runner.starts_with(workspace) || runner.starts_with(scratch) {
            return Err(
                "The Bubblewrap executable must be outside the clone and scratch directories"
                    .into(),
            );
        }
        if [executable, &resolved]
            .into_iter()
            .any(|program| !runtime_paths.iter().any(|root| program.starts_with(root)))
        {
            return Err(
                "The Pi executable must belong to a declared Nix runtime path on Linux".into(),
            );
        }
        Ok(linux(sandbox, runner, path))
    }
}

#[cfg(target_os = "macos")]
fn darwin(
    sandbox: Sandbox<'_>,
    git: &Path,
    executable: &Path,
    path: OsString,
) -> Outcome<Vec<OsString>> {
    let Sandbox {
        workspace,
        scratch,
        runtime_paths,
        write,
        egress,
        ..
    } = sandbox;
    fn filter(kind: &str, path: &Path) -> Outcome<String> {
        let path = path.to_str().ok_or("The Pi sandbox requires UTF-8 paths")?;
        Ok(format!("({kind} {})", serde_json::to_string(path)?))
    }
    let mut commands = vec![filter("literal", executable)?];
    for root in runtime_paths {
        for command in [root.join("bin/bash"), root.join("bin/node")] {
            if command.is_file() {
                commands.push(filter("literal", &command)?);
                let resolved = command.canonicalize()?;
                if resolved != command
                    && runtime_paths.iter().any(|root| resolved.starts_with(root))
                {
                    commands.push(filter("literal", &resolved)?);
                }
            }
        }
    }
    let executable_filters = commands.join(" ");
    let workspace_filter = filter("subpath", workspace)?;
    let scratch_filter = filter("subpath", scratch)?;
    let review_patch_filter = filter("literal", &scratch.join("review.patch"))?;
    let runtime_filters = runtime_paths
        .iter()
        .map(|path| filter("subpath", path))
        .collect::<Outcome<Vec<_>>>()?
        .join(" ");
    let ancestors = [workspace, scratch, executable]
        .into_iter()
        .chain(runtime_paths.iter().map(PathBuf::as_path))
        .map(|path| filter("path-ancestors", path))
        .collect::<Outcome<Vec<_>>>()?
        .join(" ");
    let writable_workspace = if write {
        let git_filter = filter("subpath", git)?;
        format!("(allow file-write* {workspace_filter})\n(deny file-write* {git_filter})")
    } else {
        String::new()
    };
    let network = if let Some(socket) = egress {
        let endpoint = filter("literal", socket)?;
        format!(
            "(allow file-read-metadata file-test-existence {endpoint})\n\
             (allow system-socket (socket-domain AF_UNIX))\n\
             (allow network-outbound (remote unix-socket {endpoint}))"
        )
    } else {
        String::new()
    };
    let profile = format!(
        r#"(version 1)
(deny default)
(import "dyld-support.sb")
(allow sysctl-read)
(allow process-exec {executable_filters})
(allow file-read* file-map-executable (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share/icu") (subpath "/usr/share/zoneinfo") {executable_filters} {runtime_filters})
(allow file-read* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-write-data (literal "/dev/null"))
(allow file-read-metadata file-test-existence {ancestors})
(allow file-read* {workspace_filter})
(allow file-read* file-write* {scratch_filter})
(deny file-write* {review_patch_filter})
{writable_workspace}
{network}"#
    );
    let assignment = |key: &str, value: &std::ffi::OsStr| {
        let mut result = OsString::from(key);
        result.push("=");
        result.push(value);
        result
    };
    let mut argv = vec![
        "/usr/bin/env".into(),
        "-i".into(),
        "-C".into(),
        workspace.into(),
        "LANG=C".into(),
        "GIT_CONFIG_NOSYSTEM=1".into(),
        "GIT_CONFIG_GLOBAL=/dev/null".into(),
        "PIKA_PROJECT_SHELL=0".into(),
        assignment("PATH", &path),
        assignment("HOME", scratch.as_os_str()),
        assignment("TMPDIR", scratch.as_os_str()),
        assignment("PIKA_PROJECT_WORKSPACE", workspace.as_os_str()),
    ];
    if let Some(socket) = egress {
        argv.push(assignment("PIKA_EGRESS_SOCKET", socket.as_os_str()));
    }
    argv.extend([
        "/usr/bin/sandbox-exec".into(),
        "-p".into(),
        profile.into(),
        executable.into(),
    ]);
    Ok(argv)
}

#[cfg(target_os = "linux")]
fn linux(sandbox: Sandbox<'_>, runner: PathBuf, path: OsString) -> Vec<OsString> {
    let Sandbox {
        workspace,
        scratch,
        executable,
        runtime_paths,
        write,
        limited,
        egress,
    } = sandbox;
    let mut argv = vec![runner.into_os_string()];
    argv.extend(
        [
            "--unshare-all",
            "--unshare-user",
            "--disable-userns",
            "--die-with-parent",
            "--new-session",
            "--cap-drop",
            "ALL",
            "--clearenv",
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            "--setenv",
            "LANG",
            "C",
            "--setenv",
            "HOME",
            "/scratch",
            "--setenv",
            "TMPDIR",
            "/scratch",
            "--setenv",
            "GIT_CONFIG_NOSYSTEM",
            "1",
            "--setenv",
            "GIT_CONFIG_GLOBAL",
            "/dev/null",
            "--setenv",
            "PIKA_PROJECT_WORKSPACE",
            "/work",
            "--setenv",
            "PIKA_PROJECT_SHELL",
            "1",
            "--setenv",
            "PATH",
        ]
        .map(OsString::from),
    );
    argv.push(path);
    if limited {
        argv.push("--unshare-cgroup".into());
    }
    for runtime in runtime_paths {
        argv.extend(["--ro-bind".into(), runtime.into(), runtime.into()]);
    }
    argv.extend([
        if write { "--bind" } else { "--ro-bind" }.into(),
        workspace.into(),
        "/work".into(),
    ]);
    if write {
        argv.extend([
            "--ro-bind".into(),
            workspace.join(".git").into_os_string(),
            "/work/.git".into(),
        ]);
    }
    argv.extend(["--bind".into(), scratch.into(), "/scratch".into()]);
    let patch = scratch.join("review.patch");
    if patch.is_file() {
        argv.extend([
            "--ro-bind".into(),
            patch.into(),
            "/scratch/review.patch".into(),
        ]);
    }
    if let Some(socket) = egress {
        let endpoint = "/input/pika-egress.sock";
        argv.extend([
            "--ro-bind".into(),
            socket.into(),
            endpoint.into(),
            "--setenv".into(),
            "PIKA_EGRESS_SOCKET".into(),
            endpoint.into(),
        ]);
    }
    argv.extend([
        "--symlink".into(),
        "/scratch".into(),
        "/tmp".into(),
        "--chdir".into(),
        "/work".into(),
        "--".into(),
        executable.into(),
    ]);
    argv
}
