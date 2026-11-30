import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const [central, adminFile, packagesFile, workflowName, ...slots] = process.argv.slice(2);
const usage = "Usage: node device/verify-review.mjs <origin> <admin-token-file> <packages.json> [<workflow> <slot=agent>...]";
assert.ok(central && adminFile && packagesFile, usage);
const reviewProfiles = ["correctness", "tests"];
const workers = workflowName === undefined
  ? reviewProfiles.map((agent) => [agent, agent])
  : slots.map((slot) => slot.split("="));
assert.ok(workflowName === undefined || /^(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,128}$/.test(workflowName), usage);
assert.ok(workers.length >= 1 && workers.length <= 16 &&
  workers.every(([slot, agent, ...rest]) => /^[a-z][a-z0-9-]{0,39}$/.test(slot) &&
    slot !== "plan" && slot !== "synthesis" && reviewProfiles.includes(agent) && rest.length === 0) &&
  new Set(workers.map(([slot]) => slot)).size === workers.length, usage);
const stageNames = workers.map(([slot]) => slot);
const expectedConcurrency = process.env.PIKA_TEST_SWARM_CONCURRENCY;
const concurrency = expectedConcurrency === undefined ? undefined : Number(expectedConcurrency);
assert.ok(concurrency === undefined || Number.isInteger(concurrency) &&
  concurrency >= 1 && concurrency <= workers.length, "Expected a reviewer concurrency within the slot count");
const capacity = Math.max(2, workers.length);
const packages = JSON.parse(await readFile(packagesFile, "utf8"));
const admin = (await readFile(adminFile, "utf8")).trim();
const mode = process.platform;
const project = "review-verification-" + randomBytes(8).toString("hex");
const enrollment = randomBytes(32).toString("hex");
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const location = await mkdtemp(join(tmpdir(), "pika-device-pi-"));
const profilesFile = join(location, "profiles.json");
const enrollmentFile = join(location, "enrollment-token");
const patchFile = join(location, "review.patch");
const run = promisify(execFile);

async function profile(name) {
  const root = packages[name];
  const manifest = JSON.parse(await readFile(join(root, "share/pika-pi/runtime.json"), "utf8"));
  const closure = (await run("nix", ["--extra-experimental-features", "nix-command", "path-info", "--recursive", root])).stdout.trim();
  const argv = [manifest.executable, ...manifest.args, "--device-review"];
  if (mode === "linux") {
    const runtimePathsFile = join(location, name + "-closure");
    await writeFile(runtimePathsFile, closure + "\n");
    return { argv, runtimePathsFile, deviceTimings: true };
  }
  const runtimeDirs = [];
  const runtimeFiles = [];
  for (const path of closure.split("\n")) {
    const info = await stat(path);
    (info.isDirectory() ? runtimeDirs : runtimeFiles).push(path);
  }
  return { argv, runtimeDirs, runtimeFiles, deviceTimings: true };
}

async function cli(group, ...args) {
  const receiver = process.env.PIKA_TEST_SUBMISSION_TRACES_ENDPOINT;
  const output = await run(join(packages["pika-pi"], "bin/pika-pi"), [group, ...args], {
    env: { ...process.env, PIKA_CENTRAL_URL: central, PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP: "1", PIKA_ADMIN_TOKEN_FILE: adminFile,
      ...(receiver && group === "review" && args[0] === "submit"
        ? { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: receiver, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          OTEL_EXPORTER_OTLP_HEADERS: process.env.PIKA_TEST_SUBMISSION_TRACES_HEADERS } : {}),
    },
  });
  return JSON.parse(output.stdout);
}

async function api(path, body) {
  return fetch(new URL(path, central), {
    method: body === undefined ? "GET" : "PUT",
    headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
}

const jobCli = (...args) => cli("device-review", ...args);
const workflowCli = (...args) => cli("review", ...args);

let child;
try {
  const profiles = ["orchestrator", ...reviewProfiles];
  const entries = await Promise.all(profiles.map(async (name) => [name, await profile(name)]));
  await writeFile(profilesFile, JSON.stringify(Object.fromEntries(entries)));
  await writeFile(enrollmentFile, enrollment, { mode: 0o600 });
  await writeFile(patchFile, [
    "diff --git a/src/settings.rs b/src/settings.rs",
    "--- a/src/settings.rs",
    "+++ b/src/settings.rs",
    "@@ -1 +1,2 @@",
    " pub fn settings() {}",
    "+// TODO check failed saves",
    "",
  ].join("\n"));

  if (workflowName !== undefined) {
    const projectPath = "/v1/projects/" + project;
    const created = await api(projectPath, { name: "Named review verification" });
    assert.equal(created.status, 201, await created.text());
    const advertised = await api(projectPath + "/review-workflows");
    assert.equal(advertised.status, 200);
    const { workflows } = await advertised.json();
    assert.ok(workflows.includes(workflowName), "Selected workflow is not available to the project");
  }
  const registered = await api("/v1/admin/devices/" + project, {
    enrollment_token: enrollment, projects: [project], profiles, capacity,
  });
  assert.equal(registered.status, 201, await registered.text());

  const jobs = await Promise.all(reviewProfiles.map(async (name) => {
    const id = project + "-" + name;
    const arguments_ = ["submit", project, name, revision, patchFile, id];
    assert.deepEqual(await jobCli(...arguments_), { id });
    assert.deepEqual(await jobCli(...arguments_), { id });
    return [name, id];
  }));

  child = spawn(join(packages.device, "bin/pika-pi-device"), [], {
    env: { ...process.env, PIKA_CENTRAL_URL: central, PIKA_DEVICE_ALLOW_LOOPBACK_HTTP: "1",
      PIKA_DEVICE_ID: project, PIKA_DEVICE_CAPACITY: String(capacity), STATE_DIRECTORY: join(location, "device"),
      PIKA_DEVICE_PROFILES_FILE: profilesFile, PIKA_ENROLLMENT_TOKEN_FILE: enrollmentFile },
    stdio: "inherit",
  });

  for (const [name, id] of jobs) {
    let job;
    for (let attempt = 0; attempt < 80; attempt++) {
      assert.equal(child.exitCode, null, "Device stopped before completing its review");
      job = await jobCli("status", id);
      if (job.state === "succeeded" || job.state === "failed") break;
      await sleep(100);
    }
    assert.equal(job.state, "succeeded", JSON.stringify(job.attempts));
    assert.equal(job.attempts.length, 1);
    const output = job.attempts[0].output;
    assert.equal(output.revision, revision);
    assert.equal(output.artifactSha256, job.job.input.artifact.sha256);
    assert.equal(output.piVersion, "1.7.0");
    assert.equal(output.usage.source, "fixture");
    assert.equal(output.report.profile, name);
    assert.equal(output.report.evidence[0].file, "src/settings.rs");
    assert.equal(output.report.evidence[0].line, 2);
    assert.deepEqual(output.toolCalls, [{ name: "review_patch", ok: true }]);
    assert.equal(output.toolEvents[0].span.parentSpanId, output.span.spanId);
    const events = await jobCli("events", id);
    assert.deepEqual(events.map(({ kind }) => kind), ["queued", "leased", "succeeded"]);
    assert.deepEqual(await jobCli("events", id, String(events[1].cursor)), events.slice(2));
  }

  const workflow = project + "-swarm";
  const submission = ["submit", project, revision, patchFile, "Check settings behavior and coverage.", workflow];
  if (workflowName !== undefined) submission.push(`--workflow=${workflowName}`);
  const traceFile = process.env.PIKA_TEST_TRACE_FILE;
  if (traceFile) assert.ok(child.kill("SIGSTOP"), "Could not pause the test Device");
  try {
    assert.deepEqual(await workflowCli(...submission), { id: workflow });
    assert.deepEqual(await workflowCli(...submission), { id: workflow });
    if (traceFile) {
      let state;
      for (let attempt = 0; attempt < 50 && state !== "queued"; attempt++) {
        state = (await workflowCli("status", workflow)).stages?.plan?.state;
        if (state !== "queued") await sleep(100);
      }
      assert.equal(state, "queued");
      await sleep(250);
    }
  } finally {
    if (traceFile) child.kill("SIGCONT");
  }
  let status;
  for (let attempt = 0; attempt < 80; attempt++) {
    assert.equal(child.exitCode, null, "Device stopped before completing the workflow");
    status = await workflowCli("status", workflow);
    if (["completed", "partial", "failed"].includes(status.phase)) break;
    await sleep(150);
  }
  assert.equal(status.phase, "completed", JSON.stringify({ phase: status.phase, error: status.error }));
  if (workflowName !== undefined) assert.equal(status.workflow, workflowName);
  assert.equal(status.findings.length, new Set(workers.map(([, agent]) => agent)).size);
  assert.ok(status.findings.every(({ file, line, severity }) => file === "src/settings.rs" && line === 2 && severity === "warning"));
  assert.deepEqual(Object.keys(status.stages).sort(), ["plan", "synthesis", ...stageNames].sort());
  assert.equal(new Set(Object.values(status.stages).map((stage) => stage.attempts[0].output.sessionId)).size, workers.length + 2);
  const plan = status.stages.plan.attempts[0].output;
  const synthesis = status.stages.synthesis.attempts[0].output;
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].type, "swarm");
  assert.equal(plan.actions[0].workflow, workflowName ?? "review");
  assert.deepEqual(plan.actions[0].workers.map(({ slot }) => slot).sort(), [...stageNames].sort());
  const swarm = plan.toolEvents.find((event) => event.name === "swarm" && event.ok);
  assert.ok(swarm);
  const scheduled = [];
  const snapshots = new Set();
  for (const [slot, agent] of workers) {
    const stage = status.stages[slot];
    assert.equal(stage.reportVerdict, "accepted", slot);
    assert.equal(stage.attempts.length, 1);
    const queued = await jobCli("status", stage.id);
    assert.equal(queued.job.profile, agent);
    const brief = plan.actions[0].workers.find((worker) => worker.slot === slot);
    assert.ok(brief?.scope && brief.evidence && brief.verification);
    const payload = JSON.parse(Buffer.from(queued.job.input.artifact.content_base64, "base64").toString("utf8"));
    assert.ok(payload.prompt.endsWith(
      `${brief.scope}\n\nEvidence to return: ${brief.evidence}\nVerification procedure: ${brief.verification}`,
    ));
    scheduled.push({ start: queued.submitted_at_ms, end: stage.attempts[0].finished_at_ms });
    const turn = stage.attempts[0].output;
    assert.equal(turn.report.profile, agent);
    assert.match(queued.job.input.sourceSnapshotSha256, /^[0-9a-f]{64}$/);
    assert.equal(turn.sourceSnapshotSha256, queued.job.input.sourceSnapshotSha256);
    snapshots.add(turn.sourceSnapshotSha256);
    assert.equal(turn.span.traceId, status.traceId);
    assert.equal(turn.span.parentSpanId, swarm.span.spanId);
  }
  assert.equal(snapshots.size, 1, "All reviewer slots received the same pinned source snapshot");
  if (concurrency !== undefined) {
    const maximum = Math.max(...scheduled.map(({ start }) =>
      scheduled.filter((job) => job.start <= start && job.end > start).length));
    assert.equal(maximum, concurrency, "Number of simultaneously scheduled reviewer jobs");
  }
  assert.equal(synthesis.span.parentSpanId, plan.span.spanId);
  if (traceFile) {
    let spans;
    for (let attempt = 0; attempt < 50 && !spans; attempt++) {
      const file = await readFile(traceFile, "utf8");
      const traces = file.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      spans = traces.flatMap((entry) => entry.resourceSpans)
        .flatMap((resource) => resource.scopeSpans)
        .flatMap((scope) => scope.spans)
        .filter((span) => span.traceId === status.traceId);
      if (!spans.some(({ name }) => name === "pika.review")) {
        spans = undefined;
        await sleep(100);
      }
    }
    assert.ok(spans, "Central did not send the completed review to OTLP");
    assert.doesNotMatch(JSON.stringify(spans), /TODO check failed saves|Check settings behavior|src\/settings\.rs|artifactSha256/);
    const root = spans.find(({ name }) => name === "pika.review");
    assert.ok(root);
    assert.match(root.parentSpanId, /^[a-f0-9]{16}$/);
    if (process.env.PIKA_TEST_SUBMISSION_TRACES_ENDPOINT) {
      const submitted = spans.find(({ name }) => name === "pika.review.submit");
      assert.ok(submitted);
      assert.equal(submitted.parentSpanId, undefined);
      assert.equal(root.parentSpanId, submitted.spanId);
    }
    assert.equal(new Set(spans.map(({ spanId }) => spanId)).size, spans.length);
    const tag = (span, name) => span.attributes.find(({ key }) => key === name)?.value.stringValue;
    const spanFor = (name, stage) => spans.find((s) => s.name === name && tag(s, "pika.stage") === stage);
    for (const [stage, job] of Object.entries(status.stages)) {
      const wait = spanFor("pika.queue.wait", stage);
      const attempt = spanFor("pika.device.attempt", stage);
      const agent = spanFor("pika.agent", stage);
      assert.ok(wait && attempt && agent, stage);
      const profile = workers.find(([slot]) => slot === stage)?.[1] ?? "orchestrator";
      assert.equal(tag(wait, "pika.agent.role"), profile);
      assert.equal(tag(attempt, "pika.agent.role"), profile);
      assert.equal(wait.endTimeUnixNano, attempt.startTimeUnixNano);
      assert.equal(attempt.startTimeUnixNano, String(BigInt(job.attempts[0].started_at_ms) * 1_000_000n));
      assert.equal(agent.parentSpanId, attempt.spanId);
      assert.equal(agent.spanId, job.attempts[0].output.span.spanId);
      assert.equal(wait.parentSpanId, attempt.parentSpanId);
      const startup = ["pika.input.verify", "pika.sandbox.prepare", "pika.input.transfer"]
        .map((name) => spanFor(name, stage));
      let previousEnd = 0n;
      for (const span of startup) {
        assert.ok(span, `Missing sandbox startup span for ${stage}`);
        assert.equal(span.parentSpanId, attempt.spanId);
        assert.ok(BigInt(span.startTimeUnixNano) >= previousEnd,
          `${stage} ${span.name} starts at ${span.startTimeUnixNano} before the previous span ends at ${previousEnd}; measured timings ${JSON.stringify(job.attempts[0].output.deviceTimings)}`);
        previousEnd = BigInt(span.endTimeUnixNano);
        assert.ok(previousEnd >= BigInt(span.startTimeUnixNano));
      }
      assert.ok(BigInt(agent.startTimeUnixNano) >= previousEnd);
      if (stageNames.includes(stage)) {
        assert.equal(attempt.parentSpanId, job.attempts[0].output.span.parentSpanId);
        assert.equal(spans.find(({ spanId }) => spanId === attempt.parentSpanId)?.name, "pika.swarm");
      }
    }
    assert.equal(spanFor("pika.device.attempt", "plan").parentSpanId, root.spanId);
    assert.equal(plan.span.parentSpanId, root.spanId);
    const planWait = spanFor("pika.queue.wait", "plan");
    assert.ok(BigInt(planWait.endTimeUnixNano) - BigInt(planWait.startTimeUnixNano) >= 200_000_000n);
  }
  console.log("PASS: packaged CLI and Device handled named swarm scheduling, synthesis and stored review evidence");
} finally {
  try {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  } finally {
    await rm(location, { force: true, recursive: true });
  }
}
