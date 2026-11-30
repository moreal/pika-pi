import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const [central, adminFile, instance, deviceId] = process.argv.slice(2);
const usage = "LIMA_HOME=<absolute directory> node device/verify-lima.mjs <origin> <admin-token-file> <instance> <device-id>";
assert.equal(process.argv.length, 6, usage);
assert.ok(isAbsolute(process.env.LIMA_HOME ?? ""), usage);
assert.match(instance, /^[a-z][a-z0-9-]*$/, usage);
assert.match(deviceId, /^(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,128}$/, usage);
const origin = new URL(central);
assert.ok(!origin.username && !origin.password && origin.pathname === "/" && !origin.search && !origin.hash, usage);
assert.ok(origin.protocol === "https:" || (origin.protocol === "http:" &&
  ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)), usage);
const admin = (await readFile(adminFile, "utf8")).trim();
assert.ok(/^[a-f0-9]{64}$/i.test(admin), "Invalid Central administrator token");

const run = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), "pika-lima-verify-"));
const fileCanary = join(directory, "host-only");
const agentCanary = join(directory, "agent.sock");
const host = createServer((socket) => socket.end("pika-pi host loopback canary\n"));
const agent = createServer((socket) => socket.destroy());
const probe = String.raw`
import os, pathlib, socket, sys

assert not os.environ.get("SSH_AUTH_SOCK"), "Host SSH agent was forwarded"
assert not pathlib.Path(sys.argv[2]).exists(), "Guest can see files created on host"
for line in pathlib.Path("/proc/self/mountinfo").read_text().splitlines():
    filesystem = line.split(" - ", 1)[1].split()[0]
    assert filesystem not in {"virtiofs", "9p", "fuse.sshfs"}, filesystem
try:
    connection = socket.create_connection(("192.168.5.2", int(sys.argv[1])), timeout=2)
except OSError:
    pass
else:
    connection.close()
    raise AssertionError("Guest reached the host loopback canary")

`.trim();

function guest(...command) {
  return run("limactl", ["shell", "--workdir=/", "--", instance, ...command], {
    env: { ...process.env, SSH_AUTH_SOCK: agentCanary },
    timeout: 25_000,
  });
}

async function request(method, path, status, body) {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  const text = await response.text();
  assert.ok([status].flat().includes(response.status), `${method} ${path} returned ${response.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

async function finish(id) {
  const deadline = performance.now() + 60_000;
  let result;
  while (performance.now() < deadline) {
    result = await request("GET", `/v1/reviews/${id}`, 200);
    if (["completed", "partial", "failed", "cancelled"].includes(result.phase)) return result;
    await sleep(100);
  }
  throw new Error(`Review ${id} timed out in phase ${result?.phase}`);
}

let watcher;
const submitted = new Set();
try {
  host.listen(0, "127.0.0.1");
  agent.listen(agentCanary);
  await Promise.all([once(host, "listening"), once(agent, "listening"), writeFile(fileCanary, "host file\n")]);
  const projectPath = `/v1/projects/${deviceId}`;
  const project = await request("GET", projectPath, [200, 404]);
  if (project?.id !== deviceId) await request("PUT", projectPath, 201, { name: "Lima Device verification" });

  const canaries = guest("/usr/bin/python3", "-", String(host.address().port), fileCanary);
  canaries.child.stdin.on("error", () => {});
  canaries.child.stdin.end(probe);
  await canaries;
  const audit = ["/usr/bin/sudo", "-n", "/usr/local/libexec/pika-pi-device-verify-cgroups"];
  watcher = guest(...audit, "watch");
  const output = createInterface({ input: watcher.child.stdout });
  const parent = await Promise.race([
    once(output, "line").then(([line]) => JSON.parse(line)),
    watcher.then(() => { throw new Error("Guest did not report its systemd cgroup limits"); }),
  ]);
  assert.deepEqual(parent, ["200000 100000", "2147483648", "0", "256"]);

  const revision = randomBytes(20).toString("hex");
  const patch = ["diff --git a/src/settings.rs b/src/settings.rs", "--- a/src/settings.rs", "+++ b/src/settings.rs",
    "@@ -1 +1,2 @@", " pub fn settings() {}", "+// TODO check failed saves", ""].join("\n");
  const ids = Array.from({ length: 2 }, () => `lima-verify-${randomBytes(12).toString("hex")}`);
  for (const id of ids) submitted.add(id);
  const submissions = await Promise.allSettled(ids.map((id) => request("POST", "/v1/reviews", 201,
    { id, project: deviceId, revision, patch, prompt: "Review settings behavior and tests." })));
  const rejected = submissions.find(({ status }) => status === "rejected");
  if (rejected) throw rejected.reason;
  const workers = new Set();
  for (const review of await Promise.all(ids.map(finish))) {
    assert.equal(review.phase, "completed", JSON.stringify({ phase: review.phase, error: review.error }));
    submitted.delete(review.id);
    assert.equal(review.findings.length, 2);
    assert.ok(review.findings.every(({ file, line }) => file === "src/settings.rs" && line === 2));
    assert.deepEqual(Object.keys(review.stages).sort(), ["correctness", "plan", "synthesis", "tests"]);
    const sessions = new Set();
    for (const stage of Object.values(review.stages)) {
      assert.equal(stage.attempts.length, 1);
      const [attempt] = stage.attempts;
      assert.equal(attempt.state, "succeeded");
      assert.equal(attempt.key.device, deviceId);
      assert.equal(attempt.output.usage.source, "fixture");
      assert.equal(attempt.output.revision, revision);
      assert.ok(attempt.output.sessionId);
      sessions.add(attempt.output.sessionId);
      workers.add(attempt.key.worker);
    }
    assert.equal(sessions.size, 4);
  }
  assert.deepEqual([...workers].sort(), ["worker-1", "worker-2"]);

  const { stdout } = await watcher;
  const observed = stdout.trim().split("\n").slice(1).map((line) => JSON.parse(line));
  assert.equal(observed.pop(), 2, "Expected two simultaneously populated attempt cgroups");
  assert.ok(observed.length > 0, "No live attempt cgroup was observed");
  for (const attempt of observed) assert.deepEqual(attempt, ["100000 100000", "536870912", "0", "64"]);
  await guest(...audit, "clean");
  console.log("PASS: Lima Device completed two reviews on both workers with live resource limits and isolated host access");
} finally {
  await Promise.allSettled([...submitted].map((id) => request("POST", `/v1/reviews/${id}/cancel`, [202, 404])));
  await watcher?.catch(() => {});
  await Promise.all([host, agent].filter((server) => server.listening)
    .map((server) => new Promise((resolve) => server.close(resolve))));
  await rm(directory, { recursive: true, force: true });
}
