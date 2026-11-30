use crate::Outcome;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

pub(super) fn command(
    worktree: &Path,
    scratch: &Path,
    argv: &[String],
    runtime_paths: &[PathBuf],
    linux_runner: Option<&Path>,
) -> Outcome<Command> {
    let worktree_metadata = directory(worktree)?;
    let scratch_metadata = directory(scratch)?;
    let uid = unsafe { libc::geteuid() };
    if worktree.starts_with(scratch)
        || scratch.starts_with(worktree)
        || worktree_metadata.uid() != uid
        || scratch_metadata.uid() != uid
        || scratch_metadata.mode() & 0o077 != 0
    {
        return Err(
            "Verification requires separate owned worktree and private scratch directories".into(),
        );
    }
    let (program, args) = argv.split_first().ok_or("Verification command is empty")?;
    let program = Path::new(program);
    let resolved = executable(program, cfg!(target_os = "linux"))?;
    if resolved.starts_with(worktree) || resolved.starts_with(scratch) {
        return Err(
            "Verification requires a checker outside the candidate and scratch directories".into(),
        );
    }
    #[cfg(target_os = "linux")]
    for path in [program, resolved.as_path()] {
        if !runtime_paths.iter().any(|root| path.starts_with(root)) {
            return Err(
                "The verification command must belong to a declared Nix runtime path on Linux"
                    .into(),
            );
        }
    }
    for path in runtime_paths {
        directory(path)?;
        if !store_root(path) || worktree.starts_with(path) || scratch.starts_with(path) {
            return Err("Expected a Nix store root for the verification runtime".into());
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = linux_runner;
        darwin(worktree, scratch, program, args, runtime_paths)
    }
    #[cfg(target_os = "linux")]
    linux(
        worktree,
        scratch,
        program,
        args,
        runtime_paths,
        linux_runner,
    )
}

pub(super) fn directory(path: &Path) -> Outcome<fs::Metadata> {
    if !path.is_absolute() || path.canonicalize()? != path {
        return Err("Verification requires canonical absolute directories".into());
    }
    let metadata = fs::metadata(path)?;
    if !metadata.is_dir() {
        return Err("Expected a verification directory".into());
    }
    Ok(metadata)
}

pub(super) fn executable(path: &Path, allow_alias: bool) -> Outcome<PathBuf> {
    if !path.is_absolute()
        || path
            .as_os_str()
            .as_bytes()
            .split(|byte| *byte == b'/')
            .any(|part| part == b"." || part == b"..")
    {
        return Err("Verification requires an absolute executable path without traversal".into());
    }
    let resolved = path.canonicalize()?;
    if !allow_alias && resolved != path {
        return Err("Verification requires a canonical absolute executable".into());
    }
    let metadata = fs::metadata(&resolved)?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o111 == 0 {
        return Err("Expected a verification executable".into());
    }
    Ok(resolved)
}

pub(super) fn store_root(path: &Path) -> bool {
    let Ok(name) = path.strip_prefix("/nix/store") else {
        return false;
    };
    let Some((hash, package)) = name.to_str().and_then(|name| name.split_once('-')) else {
        return false;
    };
    hash.len() == 32
        && hash
            .bytes()
            .all(|byte| b"0123456789abcdfghijklmnpqrsvwxyz".contains(&byte))
        && !package.is_empty()
        && package
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+._?=-".contains(&byte))
}

#[cfg(target_os = "macos")]
fn darwin(
    worktree: &Path,
    scratch: &Path,
    program: &Path,
    args: &[String],
    runtime_paths: &[PathBuf],
) -> Outcome<Command> {
    fn path_filter(kind: &str, path: &Path) -> Outcome<String> {
        let path = path
            .to_str()
            .ok_or("Verification sandbox requires UTF-8 paths")?;
        Ok(format!("({kind} {})", serde_json::to_string(path)?))
    }

    let program_filter = path_filter("literal", program)?;
    let worktree_filter = path_filter("subpath", worktree)?;
    let scratch_filter = path_filter("subpath", scratch)?;
    let runtime_filters = runtime_paths
        .iter()
        .map(|path| path_filter("subpath", path))
        .collect::<Outcome<Vec<_>>>()?
        .join(" ");
    let ancestors = [worktree, scratch, program]
        .into_iter()
        .chain(runtime_paths.iter().map(PathBuf::as_path))
        .map(|path| path_filter("path-ancestors", path))
        .collect::<Outcome<Vec<_>>>()?
        .join(" ");
    let profile = format!(
        r#"(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-exec {program_filter})
(allow file-read* file-map-executable (subpath "/System/Library") (subpath "/usr/lib") {program_filter} {runtime_filters})
(allow file-read* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-write-data (literal "/dev/null"))
(allow file-read-metadata file-test-existence {ancestors})
(allow file-read* file-write* {worktree_filter} {scratch_filter})"#
    );
    let mut command = Command::new("/usr/bin/env");
    command
        .current_dir(worktree)
        .args(["-i", "LANG=C", "PATH=/usr/bin:/bin"])
        .arg(format!("HOME={}", scratch.display()))
        .arg(format!("TMPDIR={}", scratch.display()))
        .args(["/usr/bin/sandbox-exec", "-p"])
        .arg(profile)
        .arg(program)
        .args(args);
    Ok(command)
}

#[cfg(target_os = "linux")]
fn linux(
    worktree: &Path,
    scratch: &Path,
    program: &Path,
    args: &[String],
    runtime_paths: &[PathBuf],
    runner: Option<&Path>,
) -> Outcome<Command> {
    let runner =
        runner.ok_or("Verification requires a configured Bubblewrap executable on Linux")?;
    executable(runner, false)?;
    if runner.starts_with(worktree) || runner.starts_with(scratch) {
        return Err("Verification requires a Bubblewrap executable outside the candidate and scratch directories".into());
    }
    let path = std::env::join_paths(runtime_paths.iter().map(|path| path.join("bin")))?;
    let mut command = Command::new(runner);
    command
        .args([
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
            "PATH",
        ])
        .arg(path);
    for runtime in runtime_paths {
        command.arg("--ro-bind").arg(runtime).arg(runtime);
    }
    command
        .arg("--bind")
        .arg(worktree)
        .arg("/work")
        .arg("--bind")
        .arg(scratch)
        .arg("/scratch")
        .args(["--symlink", "/scratch", "/tmp", "--chdir", "/work", "--"])
        .arg(program)
        .args(args);
    Ok(command)
}
