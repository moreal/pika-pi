import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { committedProjectSnapshot, committedRevisionSnapshot } from "./review-snapshot.mjs";

test("pins the complete committed Git tree and validates the checkout with Git overrides present", async (context) => {
  const temporary = await mkdtemp(join(await realpath(tmpdir()), "pika-revision-snapshot-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const checkout = join(temporary, "checkout");
  const source = join(checkout, "src");
  const foreign = join(temporary, "foreign");
  await Promise.all([mkdir(source, { recursive: true }), mkdir(foreign)]);
  const git = (directory, ...args) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: directory, encoding: "utf8",
    env: { PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  const commit = (message) => git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.org",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", message, "-m", "Assisted-by: Codex:gpt-6.2-sol");
  git(checkout, "init", "-q");
  git(foreign, "init", "-q");
  commit("Create fixture root");
  const linkedCommit = git(checkout, "rev-parse", "HEAD");
  const binary = Buffer.from([0, 255, 1]);
  const executable = join(source, "tool");
  const outside = join(temporary, "outside");
  await Promise.all([
    writeFile(join(checkout, "README"), "Pinned text"),
    writeFile(join(source, "binary"), binary),
    writeFile(executable, "#!/bin/sh\n"),
    writeFile(join(source, "large"), "a".repeat(33)),
    writeFile(outside, "Undeclared file contents"),
    symlink(outside, join(source, "link")),
  ]);
  await chmod(executable, 0o755);
  git(checkout, "add", ".");
  git(checkout, "update-index", "--add", "--cacheinfo", `160000,${linkedCommit},src/dependency`);
  commit("Record pinned source tree");
  const pinned = git(checkout, "rev-parse", "HEAD");
  const expected = await committedRevisionSnapshot(checkout, pinned);
  assert.ok(expected);
  const file = (path, mode, content) => ({ path, mode, contentBase64: Buffer.from(content).toString("base64") });
  assert.deepEqual(JSON.parse(expected), {
    version: 1, revision: pinned,
    files: [
      file("README", "100644", "Pinned text"),
      file("src/binary", "100644", binary),
      { path: "src/dependency", mode: "160000", objectId: linkedCommit },
      file("src/large", "100644", "a".repeat(33)),
      file("src/link", "120000", outside),
      file("src/tool", "100755", "#!/bin/sh\n"),
    ],
  });

  await writeFile(join(checkout, "README"), "New commit");
  git(checkout, "add", "README");
  commit("Advance fixture HEAD");
  const head = git(checkout, "rev-parse", "HEAD");
  assert.notEqual(head, pinned);
  await Promise.all([
    writeFile(join(checkout, "README"), "Dirty worktree text"),
    writeFile(join(source, "untracked"), "Untracked text"),
  ]);
  const linked = join(temporary, "linked");
  git(checkout, "worktree", "add", "-q", "--detach", linked, head);
  const forged = join(temporary, "forged");
  await mkdir(forged);
  const worktreeControl = git(linked, "rev-parse", "--absolute-git-dir");
  await writeFile(join(forged, ".git"), `gitdir: ${worktreeControl}\n`);

  const foreignGit = join(foreign, ".git");
  const overrides = {
    GIT_DIR: foreignGit,
    GIT_COMMON_DIR: foreignGit,
    GIT_WORK_TREE: foreign,
    GIT_OBJECT_DIRECTORY: join(foreignGit, "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(foreignGit, "objects"),
    GIT_INDEX_FILE: join(foreignGit, "index"),
  };
  const original = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]));
  context.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, overrides);
  assert.deepEqual(await committedRevisionSnapshot(checkout, pinned), expected);
  assert.deepEqual(await committedRevisionSnapshot(source, pinned), expected);
  assert.deepEqual(await committedRevisionSnapshot(linked, pinned), expected);
  await assert.rejects(committedRevisionSnapshot(forged, pinned), /does not point back to the workspace/);
  for (const revision of ["HEAD", pinned.slice(0, 12), "0".repeat(pinned.length), git(checkout, "rev-parse", "HEAD:README")]) {
    assert.equal(await committedRevisionSnapshot(checkout, revision), undefined);
  }

  const foreground = await committedProjectSnapshot(source, 16);
  assert.ok(foreground);
  assert.deepEqual(JSON.parse(foreground), {
    version: 1, revision: head,
    files: [file("binary", "100644", binary), file("tool", "100755", "#!/bin/sh\n")],
  });

  const oversized = join(checkout, "oversized");
  await writeFile(oversized, "");
  await truncate(oversized, 25 * 1024 * 1024);
  git(checkout, "add", "oversized");
  commit("Record a tree beyond the transfer limit");
  await assert.rejects(committedRevisionSnapshot(checkout, git(checkout, "rev-parse", "HEAD")), /exceeds 32 MiB/);
});
