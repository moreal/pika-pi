import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [sdk] = process.argv.slice(2);
if (!sdk?.startsWith("/")) {
  throw new Error("usage: node service/verify.mjs ABSOLUTE_PI_SDK");
}

const temporary = await mkdtemp(join(tmpdir(), "pika-integrated-"));
try {
  const patchPath = join(temporary, "review.patch");
  const source = "domain/src/lib.rs";
  const diff = spawnSync("git", ["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", source], {
    cwd: root, encoding: "utf8",
  });
  assert.equal(diff.status, 1, diff.stderr);
  assert.match(diff.stdout, /^diff --git/m);
  await writeFile(patchPath, diff.stdout);
  await chmod(patchPath, 0o400);
  const digest = createHash("sha256").update(diff.stdout).digest("hex");

  const runtime = join(root, "pi-runtime");
  const sandbox = [
    process.execPath, join(root, "sandbox/launch.mjs"),
    "--runtime-dir", runtime,
    "--runtime-dir", resolve(sdk, "../.."),
    "--sdk-dir", sdk,
  ];
  const pi = ["--", process.execPath, "--experimental-import-meta-resolve", join(runtime, "cli.ts"), "--sdk-dir", sdk];
  const review = [...sandbox, "--artifact", patchPath, digest, ...pi, "--artifact", "@PIKA_SANDBOX_INPUT@"];
  const commands = {
    PIKA_ORCHESTRATOR: JSON.stringify(review),
    PIKA_WORKER: JSON.stringify(review),
    PIKA_HATCHET: JSON.stringify([process.execPath, join(root, "hatchet/review-bridge.cjs")]),
  };
  const service = process.env.PIKA_SERVICE_BINARY ?? join(root, "service/target/debug/pika-pi-service");
  const database = join(temporary, "jobs.sqlite");
  const id = "fixture-review";
  function invoke(operation, args = [], overrides = {}) {
    const proc = spawnSync(service, [operation, database, id, ...args], {
      env: { ...process.env, ...commands, ...overrides },
      encoding: "utf8", timeout: 220000, maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(proc.error, undefined);
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout);
  }

  const submission = ["initial-tree", digest, "Review the Rust domain model patch for correctness and test coverage."];
  assert.equal(invoke("submit", submission).phase, "queued");
  assert.deepEqual(invoke("submit", submission), invoke("status"));
  const plan = invoke("advance");
  assert.equal(plan.phase, "delegated");
  assert.deepEqual(plan.plan.toolCalls.map(call => call.name), ["delegate", "delegate", "wait"]);
  assert.deepEqual(invoke("status"), plan);

  const execution = invoke("advance");
  assert.equal(execution.phase, "reviewed");
  assert.equal(new Set(execution.results.map(result => result.workerId)).size, 2);
  assert.equal(new Set(execution.results.map(result => result.deviceId)).size, 1);
  assert.equal(new Set(execution.results.map(result => result.result.sessionId)).size, 2);
  assert.ok(execution.results.every(result =>
    result.result.toolCalls.some(call => call.name === "review_patch" && call.ok)));
  assert.ok(execution.results.every(result =>
    result.result.report.evidence.some(item => item.file === source && item.line > 0)));
  assert.deepEqual(invoke("status"), execution);

  const completed = invoke("advance");
  assert.equal(completed.phase, "completed");
  assert.equal(completed.review.type, "finalize");
  assert.deepEqual(completed.review.findings,
    execution.results.flatMap(result => result.result.report.findings));
  assert.deepEqual(invoke("advance"), completed);
  console.log(JSON.stringify({
    status: completed.phase, revision: completed.revision, patchSha256: digest,
    workers: completed.results.map(({deviceId, workerId, attemptId}) => ({deviceId, workerId, attemptId})),
    findings: completed.review.findings,
  }, null, 2));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
