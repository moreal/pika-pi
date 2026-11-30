import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [origin, adminFile, dependencies, databaseFile] = process.argv.slice(2);
assert.ok(origin && adminFile && dependencies && databaseFile,
  "Usage: node device/verify-runtime-checkpoint.mjs TEST_ORIGIN ADMIN_TOKEN_FILE PI_DURABLE_NODE_MODULES DATABASE_URL_FILE");
assert.equal(process.platform, "darwin", "This fixture provisions a macOS Seatbelt profile.");
const admin = (await readFile(adminFile, "utf8")).trim();
const database = (await readFile(databaseFile, "utf8")).trim();
const modules = await realpath(dependencies);
const { version } = JSON.parse(await readFile(join(modules, "@earendil-works/pi-durable/package.json"), "utf8"));
assert.equal(version, "1.7.0");
const temporary = await mkdtemp("/private/tmp/pika-device-checkpoint-");
const runtime = join(temporary, "runtime");
const files = join(temporary, "profiles.json");
const deviceId = `durable-verify-${randomBytes(8).toString("hex")}`;
const jobId = `${deviceId}-job`;
const profile = "pi-durable-checkpoint-fixture";
const format = "pi-durable-sqlite-v1";
const privateMarker = "checkpoint-private-fixture-evidence";
const children = [];

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function exists(path) {
  return stat(path).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

async function nodeLibraries(executable) {
  const directories = new Set();
  const visited = new Set();
  const pending = [executable];
  while (pending.length) {
    const file = pending.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const listed = execFileSync("/usr/bin/otool", ["-L", file], { encoding: "utf8" });
    for (const linked of listed.trimEnd().split("\n").slice(1)) {
      const path = linked.trim().split(" (compatibility version ")[0];
      if (path.startsWith("/usr/lib/") || path.startsWith("/System/Library/")) continue;
      const library = path.startsWith("@rpath/")
        ? resolve(dirname(executable), "../lib", path.slice(7))
        : path.startsWith("@loader_path/")
          ? resolve(dirname(file), path.slice(13))
          : path.startsWith("@executable_path/")
            ? resolve(dirname(executable), path.slice(17))
            : path;
      if (!library.startsWith("/") || !(await exists(library))) continue;
      const canonical = await realpath(library);
      directories.add(dirname(canonical));
      pending.push(canonical);
    }
  }
  return [...directories];
}

async function request(method, path, status, body, token = admin) {
  const response = await fetch(new URL(path, origin), {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, status, `${method} ${path}`);
  if (status === 200) return response.json();
  await response.body?.cancel();
}

function storedCheckpoint() {
  const row = execFileSync(process.env.PIKA_TEST_PSQL ?? "psql", [
    "--dbname", database, "--no-psqlrc", "--quiet", "--tuples-only", "--no-align", "--set", "ON_ERROR_STOP=1",
  ], { input: `SELECT json_build_object('generation', generation, 'sequence', sequence,
        'sha256', sha256, 'bodyBase64', replace(encode(content, 'base64'), chr(10), ''))
      FROM pika_runtime_checkpoints WHERE job_id = '${jobId}';`, encoding: "utf8" }).trim();
  return row ? JSON.parse(row) : undefined;
}

async function waitFor(label, predicate, child, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    assert.ok(!child || child.exitCode === null && child.signalCode === null, `${label}: Device exited`);
    const value = await predicate();
    if (value) return value;
    await delay(75);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function stopped(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
}

async function prepareDevice(suffix) {
  const id = `${deviceId}-${suffix}`;
  const state = join(temporary, suffix);
  const enrollment = join(temporary, `${suffix}.token`);
  const secret = randomBytes(32).toString("hex");
  await writeFile(enrollment, secret, { mode: 0o600 });
  await request("PUT", `/v1/admin/devices/${id}`, 201, {
    enrollment_token: secret, projects: [deviceId], profiles: [profile], capacity: 1,
  });
  return { id, state, enrollment };
}

function launch(device) {
  const executable = process.env.PIKA_TEST_DEVICE ?? process.execPath;
  const args = process.env.PIKA_TEST_DEVICE ? [] : [fileURLToPath(new URL("./daemon.mjs", import.meta.url))];
  const child = spawn(executable, args, {
    env: { ...process.env, PIKA_CENTRAL_URL: origin, PIKA_DEVICE_ALLOW_LOOPBACK_HTTP: "1",
      PIKA_DEVICE_ID: device.id, PIKA_DEVICE_CAPACITY: "1", STATE_DIRECTORY: device.state,
      PIKA_DEVICE_PROFILES_FILE: files, PIKA_ENROLLMENT_TOKEN_FILE: device.enrollment },
    stdio: ["ignore", "ignore", "inherit"],
  });
  children.push(child);
  return child;
}

async function stop(child, signal = "SIGTERM") {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill(signal);
  return exit;
}

const status = () => request("GET", `/v1/jobs/${jobId}`, 200);
const checkpoints = device => `/v1/devices/${device.id}/runtime-checkpoints`;

async function recoveryTrace(path) {
  const spans = await waitFor("runtime recovery trace", async () => {
    if (!(await exists(path))) return;
    const text = await readFile(path, "utf8");
    const lines = text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean);
    const spans = lines.flatMap(line => JSON.parse(line).resourceSpans ?? [])
      .flatMap(resource => resource.scopeSpans).flatMap(scope => scope.spans)
      .filter(span => span.attributes?.some(({ key, value }) => key === "pika.run.id" && value.stringValue === jobId));
    return spans.some(span => span.name === "pika.runtime.recovery") && spans;
  });
  const root = spans.find(span => span.name === "pika.runtime");
  const attempts = spans.filter(span => span.name === "pika.device.attempt");
  const restored = spans.filter(span => span.name === "pika.runtime.recovery");
  assert.ok(root);
  assert.equal(attempts.length, 2);
  assert.equal(restored.length, 1);
  const [first, second] = attempts;
  const [recovery] = restored;
  assert.equal(first.parentSpanId, root.spanId);
  assert.equal(second.parentSpanId, root.spanId);
  assert.equal(recovery.parentSpanId, second.spanId);
  assert.deepEqual(recovery.links, [{ traceId: root.traceId, spanId: first.spanId }]);
  assert.ok(spans.every(span => span.traceId === root.traceId));
  console.log("PASS recovery trace linked the restored attempt to its source attempt");
  return spans;
}

try {
  await mkdir(runtime);
  await cp(modules, join(runtime, "node_modules"), { recursive: true, dereference: true });
  const fixture = join(runtime, "worker.mjs");
  await cp(fileURLToPath(new URL("../pi-runtime/durable-device-fixture.mjs", import.meta.url)), fixture);
  await cp(fileURLToPath(new URL("../pi-runtime/model-pipe.mjs", import.meta.url)), join(runtime, "model-pipe.mjs"));
  const node = await realpath(process.env.PIKA_TEST_CHECKPOINT_NODE ?? process.execPath);
  await writeFile(files, JSON.stringify({ [profile]: {
    argv: [node, fixture], runtimeCheckpoint: true, timeoutMs: 25_000,
    runtimeDirs: [runtime, ...await nodeLibraries(node)],
  } }));
  const [a, b] = await Promise.all([prepareDevice("a"), prepareDevice("b")]);
  const first = launch(a);
  await waitFor("first enrolled Device", () => exists(join(a.state, "enrolled")), first);
  const credential = JSON.parse(await readFile(join(a.state, "identity.json"), "utf8")).token;
  const content = Buffer.from("fixture\n");
  await request("POST", "/v1/jobs", 201, {
    id: jobId, project: deviceId, profile, max_attempts: 2, required_capabilities: ["runtime.checkpoint"],
    input: { artifact: { sha256: sha256(content), content_base64: content.toString("base64") } },
  });
  const lease = await waitFor("first lease", async () => {
    const job = await status();
    assert.notEqual(job.state, "failed", JSON.stringify(job.attempts));
    return job.state === "leased" && job.attempts[0].key;
  }, first);
  assert.equal(lease.device, a.id);
  assert.equal(lease.generation, 1);
  const saved = await waitFor("published checkpoint", async () => {
    const job = await status();
    assert.equal(job.state, "leased", JSON.stringify(job.attempts));
    return storedCheckpoint();
  }, first);
  assert.equal(saved.generation, 1);
  assert.equal(saved.sequence, 1);
  const savedBytes = Buffer.from(saved.bodyBase64, "base64");
  assert.equal(sha256(savedBytes), saved.sha256);
  assert.ok(savedBytes.includes(Buffer.from(privateMarker)));
  const captured = join(temporary, "captured.sqlite");
  await writeFile(captured, savedBytes, { mode: 0o600 });
  const backing = new DatabaseSync(captured, { readOnly: true });
  let donorPid;
  try {
    donorPid = JSON.parse(backing.prepare("SELECT proof FROM fixture_expectation").get().proof).donorPid;
  } finally {
    backing.close();
  }
  assert.ok(Number.isSafeInteger(donorPid) && donorPid > 1 && donorPid !== first.pid && !stopped(donorPid));
  const [, signal] = await stop(first, "SIGKILL");
  assert.equal(signal, "SIGKILL");
  await waitFor("donor sandbox process to stop", () => stopped(donorPid), undefined, 4_000);
  console.log("PASS Device A published committed Pi Durable SQLite state and its sandbox stopped on SIGKILL");

  const second = launch(b);
  const takeover = await waitFor("second Device lease", async () => {
    const job = await status();
    return job.attempts[1]?.key;
  }, second);
  assert.equal(takeover.device, b.id);
  assert.equal(takeover.generation, 2);
  await request("PUT", checkpoints(a), 409, {
    key: lease, format, sequence: saved.sequence + 1, sha256: saved.sha256, bodyBase64: saved.bodyBase64,
  }, credential);
  const finished = await waitFor("recovered fixture result", async () => {
    const job = await status();
    return ["succeeded", "failed"].includes(job.state) && job;
  }, second);
  assert.equal(finished.state, "succeeded", JSON.stringify(finished.attempts));
  const { output } = finished.attempts[1];
  const { checkpointRecovery, ...proof } = output;
  assert.deepEqual(proof, { stableIds: true, completedWorkerReused: true, resumedWorkers: ["pending_worker"] });
  assert.deepEqual(Object.keys(checkpointRecovery).sort(), ["durationMs", "generation", "startedAtMs"]);
  assert.equal(checkpointRecovery.generation, 1);
  assert.ok(Number.isSafeInteger(checkpointRecovery.startedAtMs) && checkpointRecovery.startedAtMs > 0);
  assert.ok(Number.isFinite(checkpointRecovery.durationMs) && checkpointRecovery.durationMs >= 0);
  const events = await request("GET", `/v1/jobs/${jobId}/events`, 200);
  const trace = process.env.PIKA_TEST_CHECKPOINT_TRACE_FILE;
  for (const value of [finished, events, ...(trace ? [await recoveryTrace(trace)] : [])]) {
    const publicJson = JSON.stringify(value);
    for (const secret of [saved.bodyBase64, saved.sha256, privateMarker, "bodyBase64", "donorPid"]) assert.ok(!publicJson.includes(secret));
  }
  console.log("PASS Device B claimed generation 2, resumed only the pending tool with stable IDs, and Central rejected the stale write and kept checkpoint contents private");
} finally {
  await Promise.all(children.map(child => stop(child)));
  await rm(temporary, { recursive: true, force: true });
}
