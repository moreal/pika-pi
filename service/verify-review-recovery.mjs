import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const script = fileURLToPath(import.meta.url);
const root = resolve(dirname(script), "..");
const scopes = { correctness: "Verify behavior.", tests: "Verify coverage." };
const partialPrompt = "Review with one unavailable worker.";
const hatchetBridge = process.env.PIKA_TEST_HATCHET_BRIDGE;
const execute = promisify(execFile);

function writeResult(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

async function inspectPatch(args) {
  const artifact = args.indexOf("--artifact");
  const patch = await readFile(args[artifact + 1]);
  assert.equal(createHash("sha256").update(patch).digest("hex"), args[artifact + 2]);
}

async function optionalFile(path) {
  return readFile(path, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

async function review(input, identity = {}) {
  const { profile, prompt, traceId } = input;
  const { PIKA_REVIEW_FIXTURE_LOG: log, PIKA_REVIEW_FIXTURE_STOPPED: stopped } = process.env;
  assert.ok(prompt.endsWith(scopes[profile]));
  await appendFile(log, JSON.stringify({ phase: "worker", profile, traceId, pid: process.pid, ...identity }) + "\n");
  if (profile === "tests") {
    if (prompt.startsWith(partialPrompt)) {
      await waitFor("permission to fail after correctness checkpoint", () => optionalFile(stopped + ".partial"));
      return undefined;
    }
    const interrupted = await writeFile(stopped, String(process.pid), { flag: "wx" }).then(() => true, (error) => {
      if (error.code !== "EEXIST") throw error;
      return false;
    });
    if (interrupted) {
      process.on("SIGTERM", () => {});
      await delay(90_000);
      throw new Error("The interrupted reviewer was left running");
    }
    await waitFor("permission to publish the resumed review", () => optionalFile(stopped + ".resume"));
  }
  return { sessionId: `review-session-${process.pid}-${profile}`, report: {
    profile, findings: [{ file: "example.txt", line: 1, message: scopes[profile] }], evidence: [],
  } };
}

async function runFixture(mode, args) {
  const request = JSON.parse(await text(process.stdin));
  if (mode === "orchestrator") {
    await inspectPatch(args);
    await appendFile(process.env.PIKA_REVIEW_FIXTURE_LOG, JSON.stringify({ phase: request.phase, traceId: request.traceId }) + "\n");
    if (request.phase === "plan") {
      writeResult({
        span: { traceId: request.traceId, spanId: "1".repeat(16) },
        actions: [
          ...Object.entries(scopes).map(([profile, scope]) => ({ type: "delegate", profile, scope })),
          { type: "wait" },
        ],
      });
    } else {
      assert.equal(request.phase, "synthesize");
      const partial = request.prompt === partialPrompt;
      assert.deepEqual(request.reports.map(({ profile }) => profile), partial ? ["correctness"] : Object.keys(scopes));
      assert.deepEqual(request.failedProfiles ?? [], partial ? ["tests"] : []);
      writeResult({ actions: [{ type: "finalize", findings: request.reports.flatMap(({ findings }) => findings) }] });
    }
    return;
  }
  if (mode === "worker") {
    await inspectPatch(args);
    const result = await review(request);
    if (!result) throw new Error("Untrusted failure detail.");
    writeResult(result);
    return;
  }
  assert.equal(mode, "bridge");
  assert.deepEqual(request.jobs.map(({ input, slot }) => [input.profile, slot]),
    request.jobs.length === 2 ? [["correctness", 1], ["tests", 2]] : [["tests", 2]]);
  const results = await Promise.all(request.jobs.map(async (job) => {
    const { profile } = job.input;
    const attemptId = `attempt-${process.pid}-${profile}`;
    const result = await review(job.input, { jobId: job.jobId, attemptId });
    const accepted = {
      jobId: job.jobId,
      deviceId: "fixture-device",
      workerId: `fixture-worker-${profile}`,
      runId: `hatchet-run-${process.pid}-${profile}`,
      taskId: `hatchet-task-${process.pid}-${profile}`,
      attemptId,
      ...(result ? { result } : { error: { code: "fixture-failure", message: "Untrusted failure detail." } }),
    };
    const checkpoint = join(request.completionDirectory, `${job.jobId}.json`);
    const temporary = checkpoint + ".tmp";
    await writeFile(temporary, JSON.stringify(accepted), { flag: "wx", flush: true });
    await rename(temporary, checkpoint);
    return accepted;
  }));
  writeResult({ results });
}

async function waitFor(label, operation) {
  const deadline = Date.now() + (hatchetBridge ? 60_000 : 20_000);
  do {
    const result = await operation();
    if (result) return result;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function freeAddress() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return `127.0.0.1:${port}`;
}

function processExited(pid) {
  try { process.kill(pid, 0); }
  catch (error) { if (error.code === "ESRCH") return true; throw error; }
  return false;
}

async function verify() {
  const temporary = await mkdtemp(join(tmpdir(), "pika-review-recovery-"));
  const assets = join(temporary, "assets");
  const state = join(temporary, "state");
  const log = join(temporary, "fixture.jsonl");
  const stopped = join(temporary, "interrupted.pid");
  const profiles = join(temporary, "profiles.json");
  const service = process.env.PIKA_SERVICE_BINARY ?? join(root, "service/target/debug/pika-pi-service");
  const address = await freeAddress();
  const origin = `http://${address}`;
  const packageCli = process.env.PIKA_TEST_TASK_CLI;
  const cli = (args) => execute(packageCli ?? process.execPath,
    packageCli ? args : [join(root, "cli/pika-pi.mjs"), ...args], {
      env: { ...process.env, PIKA_SERVICE_URL: origin }, timeout: 20_000,
    });
  let server;
  let stderr = "";
  let spawnError;

  async function start(project = "local") {
    stderr = "";
    spawnError = undefined;
    server = spawn(service, ["serve", address, state, assets, profiles], {
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PIKA_CENTRAL_"))),
        PIKA_PROJECT_ID: project, PIKA_REVIEW_FIXTURE_LOG: log, PIKA_REVIEW_FIXTURE_STOPPED: stopped,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    server.once("error", (error) => { spawnError = error; });
    server.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    await waitFor("review service", () => {
      if (spawnError) throw spawnError;
      assert.equal(server.exitCode, null, stderr);
      return fetch(origin).then((response) => response.ok).catch(() => false);
    });
  }

  async function stop(signal) {
    if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return;
    const exit = once(server, "exit");
    server.kill(signal);
    return exit;
  }

  async function request(path, expected, body) {
    const response = await fetch(origin + path, body === undefined ? undefined : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }

  try {
    await mkdir(assets);
    await writeFile(join(assets, "index.html"), "<title>review recovery fixture</title>");
    await writeFile(profiles, JSON.stringify({
      profiles: {
        orchestrator: [process.execPath, script, "--fixture", "orchestrator", "--"],
        correctness: [process.execPath, script, "--fixture", "worker", "--"],
        tests: [process.execPath, script, "--fixture", "worker", "--"],
      },
      hatchet: hatchetBridge ? [process.execPath, resolve(hatchetBridge)] : [process.execPath, script, "--fixture", "bridge"],
    }));
    const patch = "diff --git a/example.txt b/example.txt\n--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-before\n+after\n";
    await start();
    const { id } = await request("/api/runs", 202, { revision: "recovery-fixture", patch, prompt: "Review the patch." });
    const path = `/api/runs/${id}`;
    const checkpoint = await waitFor("one durable review result", async () => {
      const run = await request(path, 200);
      assert.notEqual(run.phase, "failed", stderr);
      return run.phase === "delegated" && run.results?.length === 1 && run;
    });
    const accepted = checkpoint.results[0];
    assert.equal(accepted.jobId, `${id}-correctness`);
    assert.equal(accepted.result.report.profile, "correctness");
    const interrupted = await waitFor("the second reviewer to be interrupted", async () => Number(await optionalFile(stopped)));
    assert.ok(!processExited(interrupted));
    const before = (await request(`/api/run-events/${id}`, 200)).events;
    assert.equal(before.at(-1).phase, "delegated");
    assert.equal(before.at(-1).kind, "review_progress");
    assert.equal(before.at(-1).resultsCompleted, 1);
    assert.equal(before.at(-1).resultsFailed, 0);
    assert.deepEqual(await stop("SIGKILL"), [null, "SIGKILL"]);
    await start(hatchetBridge ? "local" : "foreign");
    await waitFor("the previous reviewer process to stop", () => processExited(interrupted));
    assert.equal(await optionalFile(join(state, `${id}.review-completions`, `${id}-tests.json`)), undefined);
    if (!hatchetBridge) {
      await request(path, 404);
      await request(`/v1/tasks/${id}`, 404);
      await stop("SIGTERM");
      await start();
    }
    await writeFile(stopped + ".resume", "resume");
    const completed = await waitFor("recovered patch review", async () => {
      const run = await request(path, 200);
      assert.notEqual(run.phase, "failed", stderr);
      return run.phase === "completed" && run;
    });
    assert.equal(completed.id, id);
    assert.equal(completed.project, "local");
    assert.equal(completed.traceId, checkpoint.traceId);
    assert.equal(completed.revision, checkpoint.revision);
    assert.equal(completed.patchSha256, checkpoint.patchSha256);
    assert.deepEqual(completed.results.map(({ jobId }) => jobId), [`${id}-correctness`, `${id}-tests`]);
    assert.deepEqual(completed.results[0], accepted);
    assert.deepEqual(completed.review.findings, completed.results.flatMap(({ result }) => result.report.findings));
    const calls = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(calls.every(({ traceId }) => traceId === completed.traceId));
    assert.deepEqual(calls.filter(({ phase }) => phase !== "worker").map(({ phase }) => phase), ["plan", "synthesize"]);
    const correctness = calls.filter(({ profile }) => profile === "correctness");
    const tests = calls.filter(({ profile }) => profile === "tests");
    assert.equal(correctness.length, 1);
    assert.equal(tests.length, 2);
    assert.equal(tests[0].pid, interrupted);
    assert.notEqual(tests[1].pid, interrupted);
    assert.equal(accepted.result.sessionId, `review-session-${correctness[0].pid}-correctness`);
    assert.equal(completed.results[1].result.sessionId, `review-session-${tests[1].pid}-tests`);
    if (hatchetBridge) {
      assert.deepEqual(completed.results.map(({ workerId }) => workerId), ["review-worker-1", "review-worker-2"]);
      assert.ok(completed.results.every(({ attemptId }) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(attemptId)));
    } else {
      assert.deepEqual(correctness.map(({ attemptId }) => attemptId), [accepted.attemptId]);
      assert.deepEqual(tests.map(({ jobId }) => jobId), [`${id}-tests`, `${id}-tests`]);
      assert.notEqual(tests[0].attemptId, tests[1].attemptId);
      assert.equal(completed.results[1].attemptId, tests[1].attemptId);
    }
    assert.deepEqual(JSON.parse((await cli(["status", id])).stdout), completed);
    const after = String(before.at(-1).cursor);
    const replay = (await cli(["watch", id, after])).stdout;
    const resumed = replay.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(resumed.map(({ phase }) => phase), ["delegated", "reviewed", "completed"]);
    assert.equal(resumed[0].kind, "review_progress");
    assert.equal(resumed[0].resultsCompleted, 2);
    assert.equal(resumed[0].resultsFailed, 0);
    assert.ok(resumed.every(({ cursor }) => cursor > before.at(-1).cursor));
    assert.equal(JSON.parse((await cli(["task", "status", id])).stdout).state, "succeeded");
    const taskReplay = (await cli(["task", "watch", id, after])).stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(taskReplay, resumed.map((event) => ({ ...event, state: event.phase === "completed" ? "succeeded" : "running" })));
    console.log("PASS abrupt patch review recovery preserves the accepted result and reruns only the interrupted reviewer");

    const { id: partialId } = await request("/api/runs", 202, {
      revision: "partial-review-fixture", patch, prompt: partialPrompt,
    });
    await waitFor("the successful report in the partial review", async () => {
      const run = await request(`/api/runs/${partialId}`, 200);
      assert.notEqual(run.phase, "failed", stderr);
      return run.phase === "delegated" && run.results?.[0]?.result.report.profile === "correctness";
    });
    await writeFile(stopped + ".partial", "fail");
    const partial = await waitFor("review synthesis with one failed worker", async () => {
      const run = await request(`/api/runs/${partialId}`, 200);
      assert.notEqual(run.phase, "failed", stderr);
      return run.phase === "completed" && run;
    });
    assert.deepEqual(partial.results.map(({ jobId }) => jobId), [`${partialId}-correctness`]);
    assert.deepEqual(partial.review.findings, partial.results[0].result.report.findings);
    assert.equal(partial.reviewFailures.length, 1);
    assert.equal(partial.reviewFailures[0].jobId, `${partialId}-tests`);
    assert.equal(partial.reviewFailures[0].profile, "tests");
    assert.equal(partial.reviewFailures[0].error.code, "review_failed");
    assert.doesNotMatch(JSON.stringify(partial), /Untrusted failure detail/);
    const { events } = await request(`/api/run-events/${partialId}`, 200);
    const progress = events.findLast(({ kind }) => kind === "review_progress");
    assert.equal(progress.resultsCompleted, 1);
    assert.equal(progress.resultsFailed, 1);
    console.log("PASS a structured worker failure retains its sibling result and reaches synthesis");
  } finally {
    await stop("SIGTERM");
    await rm(temporary, { recursive: true, force: true });
  }
}

const [operation, mode, ...args] = process.argv.slice(2);
if (operation === "--fixture") await runFixture(mode, args);
else await verify();
