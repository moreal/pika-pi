import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [central, adminFile] = process.argv.slice(2);
const admin = (await readFile(adminFile, "utf8")).trim();
const cwd = await mkdtemp(join(tmpdir(), "pika-device-verify-"));
const state = join(cwd, "state");
const profiles = join(cwd, "profiles.json");
const enrollmentFile = join(cwd, "enrollment");
const device = "verification-" + randomBytes(8).toString("hex");
const enrollment = randomBytes(32).toString("hex");
const listener = createServer((socket) => socket.end("host listener\n"));
const resources = process.env.PIKA_TEST_DEVICE_RESOURCES === "1";
let child;

async function call(method, path, status, body) {
  const response = await fetch(new URL(path, central), {
    method, headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5_000),
  });
  const content = await response.text();
  assert.equal(response.status, status, content);
  return content ? JSON.parse(content) : null;
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const result = await predicate();
    if (result) return result;
    if (child?.exitCode != null) throw new Error(`Device exited with status ${child.exitCode}`);
    await sleep(100);
  }
  throw new Error("Timed out waiting for Device state");
}

function launch(overrides = {}) {
  const executable = process.env.PIKA_TEST_DEVICE ?? process.execPath;
  const args = process.env.PIKA_TEST_DEVICE ? [] : [fileURLToPath(new URL("./daemon.mjs", import.meta.url))];
  child = spawn(executable, args, {
    env: { ...process.env, PIKA_CENTRAL_URL: central, PIKA_DEVICE_ALLOW_LOOPBACK_HTTP: "1",
      PIKA_DEVICE_ID: device, PIKA_DEVICE_CAPACITY: "2", STATE_DIRECTORY: state,
      PIKA_DEVICE_PROFILES_FILE: profiles, PIKA_ENROLLMENT_TOKEN_FILE: enrollmentFile, ...overrides },
    stdio: ["ignore", "ignore", "inherit"],
  });
  return child;
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const [code] = await exited;
  assert.equal(code, 0);
}

async function submit(name, content, valid = true, sourceSnapshotSha256) {
  const id = device + "-" + name;
  const digest = createHash("sha256").update(content).digest("hex");
  const input = { artifact: { sha256: valid ? digest : "0".repeat(64),
    content_base64: Buffer.from(content).toString("base64") }, sourceSnapshotSha256 };
  await call("POST", "/v1/jobs", 201, { id, project: device, profile: "verify", max_attempts: 2, input });
  return id;
}

const exists = async (path) => stat(path).then(() => true, (error) => {
  if (error.code === "ENOENT") return false;
  throw error;
});
const inspect = (job) => call("GET", "/v1/jobs/" + job, 200);

try {
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  await writeFile(enrollmentFile, enrollment, { mode: 0o600 });
  const checkCgroup = resources ? [
    "IFS= read -r membership < /proc/self/cgroup || exit 18",
    '[ "$membership" = "0::/" ] || exit 19',
    "[ ! -e /sys/fs/cgroup/cgroup.procs ] || exit 20",
    '[ -z "${PIKA_CGROUP_ROOT-}${PIKA_CGROUP_JOIN-}" ] || exit 21',
  ].join("\n") : "";
  const command = `
    if { IFS= read -r secret < "$1"; } 2>/dev/null; then exit 10; fi
    if { exec 3<>"/dev/tcp/127.0.0.1/$2"; } 2>/dev/null; then exit 11; fi
    if [ -n "$PIKA_ENROLLMENT_TOKEN_FILE" ]; then exit 12; fi
    IFS= read -r input < "$PIKA_SANDBOX_INPUT" || exit 13
    if { printf altered > "$PIKA_SANDBOX_INPUT"; } 2>/dev/null; then exit 14; fi
    printf scratch > scratch || exit 15
    ${checkCgroup}
    if [ "$input" = long ]; then while :; do :; done; fi
    if [ "$input" = snapshot ]; then
      IFS= read -r -d '' snapshot < "$PIKA_SANDBOX_SOURCE_SNAPSHOT"
      case "$snapshot" in *Y29tbWl0dGVkCg==*) ;; *) exit 16;; esac
      if { printf altered > "$PIKA_SANDBOX_SOURCE_SNAPSHOT"; } 2>/dev/null; then exit 17; fi
    fi
    printf '{"verified":"%s"}' "$input"
  `;
  const runner = process.env.PIKA_TEST_WORKER ?? "/bin/bash";
  const profile = { argv: [runner, "-c", command, "verify", adminFile, String(listener.address().port)], timeoutMs: 30_000 };
  if (process.platform === "linux") profile.runtimePathsFile = process.env.PIKA_TEST_WORKER_CLOSURE;
  if (resources) {
    assert.equal(process.platform, "linux");
    assert.ok(process.env.PIKA_CGROUP_ROOT);
    profile.resources = { cpuPercent: 60, memoryBytes: 128 * 1024 * 1024, maxProcesses: 32 };
  }
  await writeFile(profiles, JSON.stringify({ verify: profile }));
  const registry = "/v1/admin/devices/" + device;
  await call("PUT", registry, 201, { enrollment_token: enrollment, projects: [device], profiles: ["verify"], capacity: 2 });
  if (resources) {
    const rejected = launch({ PIKA_CGROUP_ROOT: "/no-delegated-cgroup" });
    const [status] = await once(rejected, "exit");
    assert.equal(status, 1);
    assert.equal(await exists(join(state, "identity.json")), false);
  }
  launch();
  await waitFor(() => exists(join(state, "enrolled")));
  const long = await submit("long", "long\n");
  const leased = await waitFor(async () => {
    const snapshot = await inspect(long);
    return snapshot.state === "leased" && snapshot;
  });
  await waitFor(async () => (await readdir(join(state, "attempts"))).length);
  if (resources) {
    const root = process.env.PIKA_CGROUP_ROOT;
    const limits = await waitFor(async () => {
      for (const name of await readdir(root)) {
        if (!name.startsWith("pika-tool-")) continue;
        const group = join(root, name);
        try {
          if (!(await readFile(join(group, "cgroup.events"), "utf8")).includes("populated 1")) continue;
          return await Promise.all(["cpu.max", "memory.max", "memory.swap.max", "pids.max"]
            .map(async (field) => (await readFile(join(group, field), "utf8")).trim()));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    });
    assert.deepEqual(limits, ["60000 100000", "134217728", "0", "32"]);
  }
  const short = await submit("short", "short\n");
  const done = await waitFor(async () => {
    const snapshot = await inspect(short);
    return ["failed", "succeeded"].includes(snapshot.state) && snapshot;
  });
  assert.equal(done.state, "succeeded", JSON.stringify(done.attempts));
  assert.equal(done.attempts[0].output.verified, "short");
  assert.notEqual(done.attempts[0].key.worker, leased.attempts[0].key.worker);
  await call("POST", "/v1/jobs/" + long + "/cancel", 204);
  await waitFor(async () => (await readdir(join(state, "attempts"))).length === 0);
  const cancelled = await waitFor(async () => {
    const snapshot = await inspect(long);
    return Number.isSafeInteger(snapshot.attempts[0]?.cleanup_confirmed_at_ms) && snapshot;
  });
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.attempts[0].state, "cancelled");
  const snapshot = { version: 1, revision: "a".repeat(40), files: [
    { path: "src/main.txt", mode: "100644", contentBase64: Buffer.from("committed\n").toString("base64") },
  ] };
  const snapshotDigest = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  await call("PUT", `/v1/projects/${device}/review-snapshots/${snapshotDigest}`, 201, snapshot);
  const withSource = await submit("snapshot", "snapshot\n", true, snapshotDigest);
  const sourceResult = await waitFor(async () => {
    const snapshot = await inspect(withSource);
    return ["failed", "succeeded"].includes(snapshot.state) && snapshot;
  });
  assert.equal(sourceResult.state, "succeeded", JSON.stringify(sourceResult.attempts));
  assert.equal(sourceResult.attempts[0].output.verified, "snapshot");
  await stop();
  await rm(enrollmentFile);
  launch();
  const invalid = await submit("invalid", "invalid\n", false);
  const rejected = await waitFor(async () => {
    const snapshot = await inspect(invalid);
    return ["failed", "succeeded"].includes(snapshot.state) && snapshot;
  });
  assert.equal(rejected.state, "failed");
  assert.equal(rejected.attempts[0].output.reason, "invalid_input_artifact");
  if (resources) {
    await waitFor(async () => (await readdir(process.env.PIKA_CGROUP_ROOT)).every((name) => !name.startsWith("pika-tool-")));
  }
  console.log("PASS: durable enrollment, parallel isolated execution, cancellation, and verified read-only inputs");
} finally {
  try { await stop(); }
  finally {
    listener.close();
    await rm(cwd, { recursive: true, force: true });
  }
}
