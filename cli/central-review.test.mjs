import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer, text } from "node:stream/consumers";
import { test } from "node:test";

test("Central review CLI supports snapshot-only, diff-assisted, and explicit patch-only review", async (context) => {
  const workspace = await mkdtemp(join(tmpdir(), "pika-review-cli-"));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  const checkout = join(workspace, "repo");
  const source = join(checkout, "src");
  const link = join(workspace, "checkout-link");
  await mkdir(source, { recursive: true });
  await symlink(checkout, link);
  const tracked = join(source, "review.txt");
  const patchPath = join(workspace, "review.patch");
  const patch = "diff --git a/src/review.txt b/src/review.txt\n--- a/src/review.txt\n+++ b/src/review.txt\n@@ -1 +1 @@\n-before\n+committed\n";
  const tokenFile = join(workspace, "token");
  const token = "a".repeat(64);
  await Promise.all([
    writeFile(tracked, "committed\n"),
    writeFile(patchPath, patch),
    writeFile(tokenFile, token, { mode: 0o600 }),
  ]);
  const git = (...args) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: checkout,
    encoding: "utf8",
    env: { PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  git("init", "-q");
  git("add", "src");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "--no-gpg-sign",
    "-qm", "Record the review revision");
  const revision = git("rev-parse", "HEAD");
  await Promise.all([writeFile(tracked, "dirty\n"), writeFile(join(source, "untracked"), "local\n")]);

  const calls = [];
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    const bytes = await buffer(request);
    calls.push({ method: request.method, url: request.url, bytes, traceparent: request.headers.traceparent });
    response.writeHead(201, { "Content-Type": "application/json" });
    response.end(request.method === "POST" ? bytes : "{}");
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_")));
  Object.assign(env, {
    GIT_DIR: join(checkout, ".git"),
    GIT_WORK_TREE: checkout,
    GIT_OBJECT_DIRECTORY: join(workspace, "missing-objects"),
    PIKA_CENTRAL_URL: `http://127.0.0.1:${server.address().port}`,
    PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP: "1",
    PIKA_ADMIN_TOKEN_FILE: tokenFile,
  });
  async function invoke(cwd, args) {
    const child = spawn(process.execPath, [join(import.meta.dirname, "pika-pi.mjs"), ...args], {
      cwd, env, timeout: 8_000, stdio: ["ignore", "pipe", "pipe"],
    });
    const [stdout, stderr, [status]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
    return { stdout, stderr, status };
  }
  const run = (cwd, inputRevision, id, ...options) => invoke(cwd, [
    "review", "submit", "project", inputRevision, patchPath, "Review the committed changes.", id, ...options,
  ]);

  const outside = await run(workspace, revision, "outside");
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /must be a local Git commit/);
  const missing = await run(checkout, "0".repeat(revision.length), "missing");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /must be a local Git commit/);
  const mixed = await run(workspace, revision, "mixed", `--checkout=${checkout}`, "--patch-only=true");
  assert.equal(mixed.status, 1);
  assert.match(mixed.stderr, /Choose --checkout/);
  assert.deepEqual(calls, []);

  for (const [cwd, id, options] of [[source, "local", []], [workspace, "explicit", ["issue", "--workflow=review", `--checkout=${link}`]]]) {
    const result = await run(cwd, revision, id, ...options);
    assert.equal(result.status, 0, result.stderr);
    const [uploaded, submitted] = calls.splice(0);
    assert.equal(uploaded.method, "PUT");
    const digest = createHash("sha256").update(uploaded.bytes).digest("hex");
    assert.equal(uploaded.url, `/v1/projects/project/review-snapshots/${digest}`);
    assert.deepEqual(JSON.parse(uploaded.bytes), {
      version: 1, revision,
      files: [{ path: "src/review.txt", mode: "100644", contentBase64: Buffer.from("committed\n").toString("base64") }],
    });
    assert.equal(submitted.method, "POST");
    assert.equal(submitted.url, "/v1/reviews");
    assert.match(submitted.traceparent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-00$/);
    const request = {
      id, project: "project", revision, patch, sourceSnapshotSha256: digest, prompt: "Review the committed changes.",
      ...(id === "explicit" && { issueId: "issue", workflow: "review" }),
    };
    assert.deepEqual(JSON.parse(submitted.bytes), request);
    assert.deepEqual(JSON.parse(result.stdout), request);
    assert.deepEqual(calls, []);
  }

  const compatibility = await run(workspace, revision, "patch-only", "--patch-only=true");
  assert.equal(compatibility.status, 0, compatibility.stderr);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/v1/reviews");
  assert.deepEqual(JSON.parse(calls[0].bytes), {
    id: "patch-only", project: "project", revision, patch, prompt: "Review the committed changes.",
  });
  calls.length = 0;

  const markdown = join(workspace, "review.md");
  await writeFile(markdown, "Review this task.");
  const task = await invoke(workspace, [
    "task", "--central", "submit", "project", markdown, "review-task",
    `--revision=${revision}`, `--patch=${patchPath}`, `--checkout=${link}`,
  ]);
  assert.equal(task.status, 0, task.stderr);
  const [uploaded, submitted] = calls.splice(0);
  assert.equal(submitted.url, "/v1/tasks");
  assert.deepEqual(JSON.parse(submitted.bytes), {
    requestId: "review-task", project: "project", outcome: "Review this task.",
    review: { revision, patch, sourceSnapshotSha256: createHash("sha256").update(uploaded.bytes).digest("hex") },
  });

  const taskSnapshot = await invoke(workspace, [
    "task", "--central", "submit", "project", markdown, "snapshot-task",
    `--revision=${revision}`, `--checkout=${link}`,
  ]);
  assert.equal(taskSnapshot.status, 0, taskSnapshot.stderr);
  const [uploadedTask, submittedTask] = calls.splice(0);
  assert.deepEqual(uploadedTask.bytes, uploaded.bytes);
  assert.equal(submittedTask.url, "/v1/tasks");
  assert.deepEqual(JSON.parse(submittedTask.bytes), {
    requestId: "snapshot-task", project: "project", outcome: "Review this task.",
    review: { revision, sourceSnapshotSha256: createHash("sha256").update(uploaded.bytes).digest("hex") },
  });

  const snapshot = await invoke(workspace, [
    "review", "submit-snapshot", "project", revision, "Review committed source.", "snapshot-review",
    "issue", "--workflow=review", `--checkout=${link}`,
  ]);
  assert.equal(snapshot.status, 0, snapshot.stderr);
  const [uploadedReview, submittedReview] = calls.splice(0);
  assert.deepEqual(uploadedReview.bytes, uploaded.bytes);
  assert.equal(submittedReview.url, "/v1/reviews");
  assert.deepEqual(JSON.parse(submittedReview.bytes), {
    id: "snapshot-review", project: "project", revision, prompt: "Review committed source.",
    issueId: "issue", workflow: "review",
    sourceSnapshotSha256: createHash("sha256").update(uploaded.bytes).digest("hex"),
  });

  for (const flags of [[`--revision=${revision}`, "--patch-only=true"], [`--patch=${patchPath}`]]) {
    const invalid = await invoke(workspace, [
      "task", "--central", "submit", "project", markdown, "invalid", ...flags,
    ]);
    assert.equal(invalid.status, 1);
  }
  assert.deepEqual(calls, []);
});
