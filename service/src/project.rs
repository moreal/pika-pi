use std::env;
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};

use super::Outcome;

const PATCH_LIMIT: usize = 512 * 1024;
const DIFF_OPTIONS: &[&str] = &[
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--ignore-submodules=dirty",
];

pub(crate) fn snapshot() -> Outcome<(String, String)> {
    let captured = capture()?;
    Ok((captured.revision, captured.patch))
}

pub(crate) struct Capture {
    pub root: PathBuf,
    pub revision: String,
    pub patch: String,
}

pub(crate) fn capture() -> Outcome<Capture> {
    let root = configured_root()?;
    let bootstrap = env::var_os("PIKA_BOOTSTRAP_SOURCE").map(PathBuf::from);
    let (revision, patch) = snapshot_project(&root, bootstrap.as_deref())?;
    Ok(Capture {
        root,
        revision,
        patch,
    })
}

pub(crate) fn committed_checkout() -> Outcome<(PathBuf, String)> {
    let root = configured_root()?;
    let revision = committed_head(&root)?.ok_or("Git has no HEAD commit")?;
    Ok((root, revision))
}

fn configured_root() -> Outcome<PathBuf> {
    let root = env::var_os("PIKA_PROJECT_ROOT").ok_or("PIKA_PROJECT_ROOT is not configured")?;
    Ok(PathBuf::from(root).canonicalize()?)
}

fn snapshot_project(root: &Path, bootstrap: Option<&Path>) -> Outcome<(String, String)> {
    let root = root.canonicalize()?;
    let Some(head) = committed_head(&root)? else {
        let source =
            bootstrap.ok_or("Git has no HEAD and PIKA_BOOTSTRAP_SOURCE is not configured")?;
        return bootstrap_patch(&root, source);
    };
    let patch = git_patch(&root, &["diff"], &[&head])?;
    if !patch.is_empty() {
        return Ok((head, patch));
    }

    let ancestry = git_checked(&root, &["rev-list", "--parents", "-n", "1", &head])?;
    let patch = match ancestry.split_whitespace().nth(1) {
        Some(parent) => git_patch(&root, &["diff"], &[parent, &head])?,
        None => git_patch(
            &root,
            &["diff-tree", "--root", "-r", "-p", "--no-commit-id"],
            &[&head],
        )?,
    };
    if patch.is_empty() {
        return Err("the latest commit contains no changes to snapshot".into());
    }
    Ok((format!("commit:{head}"), patch))
}

fn committed_head(root: &Path) -> Outcome<Option<String>> {
    if git_checked(
        root,
        &["rev-parse", "--show-prefix", "--is-inside-work-tree"],
    )? != "\ntrue\n"
    {
        return Err("PIKA_PROJECT_ROOT must be the Git worktree root".into());
    }

    let (status, head) = git(root, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?;
    if status.code() == Some(1) {
        git_checked(root, &["symbolic-ref", "--quiet", "HEAD"])?;
        return Ok(None);
    }
    if !status.success() {
        return Err(format!("Git could not resolve HEAD ({status})").into());
    }
    Ok(Some(head.trim().to_owned()))
}

fn git_patch(root: &Path, command: &[&str], revisions: &[&str]) -> Outcome<String> {
    let mut args = command.to_vec();
    args.extend_from_slice(DIFF_OPTIONS);
    args.extend_from_slice(revisions);
    args.push("--");
    git_checked(root, &args)
}

fn git_checked(root: &Path, args: &[&str]) -> Outcome<String> {
    let (status, stdout) = git(root, args)?;
    if !status.success() {
        return Err(format!("Git {} failed ({status})", args[0]).into());
    }
    Ok(stdout)
}

fn git(root: &Path, args: &[&str]) -> Outcome<(ExitStatus, String)> {
    let path = env::var_os("PATH");
    let path = env::join_paths(
        path.iter()
            .flat_map(env::split_paths)
            .filter(|directory| directory.is_absolute())
            .chain([PathBuf::from("/usr/bin"), PathBuf::from("/bin")]),
    )?;
    let mut child = Command::new("git")
        .current_dir(root)
        .env_clear()
        .env("PATH", path)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .args([
            "--no-optional-locks",
            "--no-replace-objects",
            "-c",
            "core.fsmonitor=false",
        ])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = read_snapshot(child.stdout.take().ok_or("missing Git stdout")?);
    if stdout.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    Ok((status, stdout?))
}

fn read_snapshot(reader: impl Read) -> Outcome<String> {
    let mut bytes = Vec::new();
    reader
        .take((PATCH_LIMIT + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > PATCH_LIMIT {
        return Err("project snapshot exceeds 512 KiB".into());
    }
    Ok(String::from_utf8(bytes)?)
}

fn bootstrap_patch(root: &Path, source: &Path) -> Outcome<(String, String)> {
    if !source
        .components()
        .all(|part| matches!(part, Component::Normal(_)))
    {
        return Err("PIKA_BOOTSTRAP_SOURCE must be a path relative to PIKA_PROJECT_ROOT".into());
    }
    let path = root.join(source).canonicalize()?;
    if !path.starts_with(root) || !fs::metadata(&path)?.is_file() {
        return Err(
            "PIKA_BOOTSTRAP_SOURCE must resolve to a regular file inside PIKA_PROJECT_ROOT".into(),
        );
    }

    let name = source
        .to_str()
        .ok_or("PIKA_BOOTSTRAP_SOURCE path must be UTF-8")?;
    let revision = format!("bootstrap:{name}");
    if revision.len() > 200 || name.chars().any(char::is_control) {
        return Err("PIKA_BOOTSTRAP_SOURCE path is too long or contains control characters".into());
    }
    let text = read_snapshot(File::open(path)?)?;
    if text.is_empty() || text.contains('\0') {
        return Err("PIKA_BOOTSTRAP_SOURCE must contain nonempty UTF-8 text".into());
    }

    let old = quote_git_path(&format!("a/{name}"));
    let new = quote_git_path(&format!("b/{name}"));
    let lines = text.split_inclusive('\n').count();
    let mut patch = format!(
        "diff --git {old} {new}\nnew file mode 100644\n--- /dev/null\n+++ {new}\n@@ -0,0 +1,{lines} @@\n"
    );
    for line in text.split_inclusive('\n') {
        patch.push('+');
        patch.push_str(line);
    }
    if !text.ends_with('\n') {
        patch.push_str("\n\\ No newline at end of file\n");
    }
    if patch.len() > PATCH_LIMIT {
        return Err("project patch exceeds 512 KiB".into());
    }
    Ok((revision, patch))
}

fn quote_git_path(path: &str) -> String {
    if path
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"/._-".contains(&byte))
    {
        return path.to_owned();
    }
    let mut quoted = String::from("\"");
    for byte in path.bytes() {
        match byte {
            b'"' | b'\\' => {
                quoted.push('\\');
                quoted.push(char::from(byte));
            }
            b' '..=b'~' => quoted.push(char::from(byte)),
            _ => write!(quoted, "\\{byte:03o}").expect("writing to String cannot fail"),
        }
    }
    quoted.push('"');
    quoted
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Repo(PathBuf);

    impl Repo {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let root = std::env::temp_dir().join(format!(
                "pika-project-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&root).unwrap();
            let repo = Self(root);
            repo.git(&["init", "--quiet", "--template="]);
            repo
        }

        fn git(&self, args: &[&str]) -> String {
            let output = Command::new("git")
                .current_dir(&self.0)
                .args([
                    "-c",
                    "user.name=Pika Test",
                    "-c",
                    "user.email=pika@example.invalid",
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    "core.hooksPath=/dev/null",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout).unwrap().trim().to_owned()
        }
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn tracked_changes_use_head_and_ignore_untracked_files_and_diff_drivers() {
        let repo = Repo::new();
        fs::write(repo.0.join("tracked.txt"), "original\n").unwrap();
        fs::write(repo.0.join(".gitattributes"), "*.txt diff=test\n").unwrap();
        repo.git(&["add", "."]);
        repo.git(&["commit", "--quiet", "-m", "original"]);
        let head = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["config", "diff.test.command", "false"]);
        repo.git(&["config", "diff.test.textconv", "false"]);
        fs::write(repo.0.join("tracked.txt"), "updated\n").unwrap();
        fs::write(repo.0.join("untracked.txt"), "private\n").unwrap();

        let (revision, patch) = snapshot_project(&repo.0, None).unwrap();
        assert_eq!(revision, head);
        assert!(patch.starts_with("diff --git a/tracked.txt b/tracked.txt\n"));
        assert!(patch.contains("-original\n+updated\n"));
        assert!(!patch.contains("untracked"));
    }

    #[test]
    fn clean_repository_uses_the_latest_commit_patch_even_for_the_first_commit() {
        let repo = Repo::new();
        fs::write(repo.0.join("tracked.txt"), "original\n").unwrap();
        repo.git(&["add", "."]);
        repo.git(&["commit", "--quiet", "-m", "original"]);
        let head = repo.git(&["rev-parse", "HEAD"]);

        let (revision, patch) = snapshot_project(&repo.0, None).unwrap();
        assert_eq!(revision, format!("commit:{head}"));
        assert!(patch.starts_with("diff --git a/tracked.txt b/tracked.txt\n"));
        assert!(patch.contains("+original\n"));
    }

    #[test]
    fn unborn_repository_uses_only_the_configured_source() {
        let repo = Repo::new();
        fs::write(repo.0.join("source.txt"), "working\nsource").unwrap();
        fs::write(repo.0.join("other.txt"), "private\n").unwrap();
        assert!(snapshot_project(&repo.0, None).is_err());

        let (revision, patch) = snapshot_project(&repo.0, Some(Path::new("source.txt"))).unwrap();
        assert_eq!(revision, "bootstrap:source.txt");
        assert!(patch.starts_with("diff --git a/source.txt b/source.txt\n"));
        assert!(patch.contains("+working\n+source\n\\ No newline at end of file\n"));
        assert!(!patch.contains("private"));
    }

    #[test]
    fn bootstrap_patch_with_a_quoted_path_applies_without_a_final_newline() {
        let repo = Repo::new();
        let source = "한 글.txt";
        fs::write(repo.0.join(source), "first\nsecond").unwrap();
        let (_, patch) = snapshot_project(&repo.0, Some(Path::new(source))).unwrap();
        fs::remove_file(repo.0.join(source)).unwrap();
        fs::write(repo.0.join("snapshot.patch"), patch).unwrap();

        repo.git(&["apply", "snapshot.patch"]);
        assert_eq!(
            fs::read_to_string(repo.0.join(source)).unwrap(),
            "first\nsecond"
        );
    }

    #[test]
    fn tracked_patch_over_the_limit_is_rejected() {
        let repo = Repo::new();
        fs::write(repo.0.join("tracked.txt"), "original\n").unwrap();
        repo.git(&["add", "."]);
        repo.git(&["commit", "--quiet", "-m", "original"]);
        let head = repo.git(&["rev-parse", "HEAD"]);
        fs::write(repo.0.join("tracked.txt"), vec![b'a'; PATCH_LIMIT + 1]).unwrap();

        assert!(snapshot_project(&repo.0, None).is_err());
        assert_eq!(committed_head(&repo.0).unwrap(), Some(head));
    }

    #[test]
    fn fallback_rejects_outside_symlinks_binary_and_overlong_sources() {
        let repo = Repo::new();
        let outside = Repo::new();
        fs::write(outside.0.join("outside.txt"), "outside\n").unwrap();
        symlink(outside.0.join("outside.txt"), repo.0.join("escape.txt")).unwrap();
        fs::write(repo.0.join("invalid.txt"), [0xff]).unwrap();
        fs::write(repo.0.join("oversized.txt"), vec![b'a'; 512 * 1024 + 1]).unwrap();

        for name in [
            "escape.txt",
            "invalid.txt",
            "oversized.txt",
            "../outside.txt",
        ] {
            assert!(
                snapshot_project(&repo.0, Some(Path::new(name))).is_err(),
                "{name}"
            );
        }
    }
}
