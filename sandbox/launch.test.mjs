import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("launch.mjs", import.meta.url));
const artifact = "declared patch\n";
const digest = createHash("sha256").update(artifact).digest("hex");

function fixture(t) {
  const directory = mkdtempSync("/private/tmp/pika-sandbox-test-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, "source");
  writeFileSync(source, artifact);
  return source;
}

test("rejects a digest mismatch before executing the command", (t) => {
  const source = fixture(t);
  const result = spawnSync(process.execPath, [
    launcher, "--artifact", source, "a".repeat(64), "--", "/bin/echo", "executed",
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SHA-256 mismatch/);
  assert.equal(result.stdout, "");
});

test("rejects a symlink as the artifact source", (t) => {
  const source = fixture(t);
  const alias = source + "-link";
  symlinkSync(source, alias);
  const result = spawnSync(process.execPath, [
    launcher, "--artifact", alias, digest, "--", "/bin/echo", "executed",
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /artifact source/);
  assert.equal(result.stdout, "");
});

test("requires a staged artifact when the command uses the artifact marker", () => {
  const result = spawnSync(process.execPath, [
    launcher, "--", "/bin/echo", "@PIKA_SANDBOX_INPUT@",
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /artifact marker requires --artifact/);
  assert.equal(result.stdout, "");
});

test("rejects the host project as a trusted runtime directory", () => {
  const project = fileURLToPath(new URL("../", import.meta.url));
  const result = spawnSync(process.execPath, [
    launcher, "--runtime-dir", project, "--", "/bin/echo", "executed",
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /overly broad runtime directory/);
  assert.equal(result.stdout, "");
});

test("refuses shell mode without the host lifetime channel", () => {
  const result = spawnSync(process.execPath, [launcher, "--shell", "--", "/bin/bash", "-c", "printf executed"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires owner file descriptor 4/);
  assert.equal(result.stdout, "");
});

test("terminates the detached Device worker when its owner pipe closes", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
  timeout: 6_000,
}, async (t) => {
  const child = spawn(process.execPath, [
    launcher, "--cleanup-fd", "3", "--owner-fd", "4", "--timeout-ms", "30000",
    "--runtime-executable", "/bin/sleep", "--", "/bin/bash", "-c", 'printf "%s\n" "$$"; exec /bin/sleep 30',
  ], { detached: true, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"] });
  let worker;
  t.after(() => {
    child.stdio[4].destroy();
    child.kill("SIGKILL");
    if (worker) {
      try { process.kill(worker, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  });
  let stderr = "";
  let stdout = "";
  const settled = once(child, "close");
  child.stderr.on("data", (data) => { stderr += data; });
  child.stdout.setEncoding("utf8");
  for await (const data of child.stdout) {
    stdout += data;
    if (stdout.includes("\n")) break;
  }
  assert.match(stdout, /^\d+\n$/, stderr);
  worker = Number(stdout.trim());
  assert.ok(worker > 1 && worker !== child.pid);
  process.kill(worker, 0);
  child.stdio[4].destroy();
  assert.deepEqual(await settled, [143, null], stderr);
  assert.throws(() => process.kill(worker, 0), { code: "ESRCH" });
  worker = undefined;
});

test("reports Device cleanup after a normal worker exit with the owner pipe open", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
  timeout: 6_000,
}, async (t) => {
  const child = spawn(process.execPath, [
    launcher, "--cleanup-fd", "3", "--owner-fd", "4", "--", "/bin/bash", "-c", "exit 27",
  ], { detached: true, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  t.after(() => {
    child.stdio[4].destroy();
    child.kill("SIGKILL");
  });
  let stderr = "";
  let receipt = "";
  child.stderr.on("data", (data) => { stderr += data; });
  child.stdio[3].on("data", (data) => { receipt += data; });
  assert.deepEqual(await once(child, "close"), [27, null], stderr);
  assert.equal(receipt, "1");
});

test("isolates the staged input, scratch, and environment", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
}, (t) => {
  const source = fixture(t);
  const result = spawnSync(process.execPath, [
    launcher, "--artifact", source, digest, "--", "/bin/bash", "-c", `
      read -r artifact < "$PIKA_SANDBOX_INPUT" || exit 10
      [ "$artifact" = 'declared patch' ] || exit 11
      [ "$2" = "$PIKA_SANDBOX_INPUT" ] || exit 18
      if { printf bad > "$PIKA_SANDBOX_INPUT"; } 2>/dev/null; then exit 12; fi
      if { read -r host < "$1"; } 2>/dev/null; then exit 13; fi
      if { read -r host < /private/etc/hosts; } 2>/dev/null; then exit 14; fi
      if { read -r host < "$3"; } 2>/dev/null; then exit 19; fi
      [ -z "\${PIKA_TEST_CREDENTIAL-}" ] || exit 15
      printf scratch > scratch || exit 16
      shopt -s execfail
      if exec /bin/echo unrestricted; then exit 17; fi
      printf qualified
    `, "probe", source, "@PIKA_SANDBOX_INPUT@", fileURLToPath(import.meta.url),
  ], { encoding: "utf8", env: { ...process.env, PIKA_TEST_CREDENTIAL: "secret" } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "qualified");
});

test("reads the declared workspace and executes only an explicitly named utility", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
}, (t) => {
  const source = fixture(t);
  const workspace = source + "-workspace";
  mkdirSync(workspace);
  writeFileSync(join(workspace, "input"), "workspace data\n");
  symlinkSync(source, join(workspace, "outside"));
  const result = spawnSync(process.execPath, [
    launcher, "--workspace", workspace, "--runtime-executable", "/bin/cat", "--", "/bin/bash", "-c", `
      [ "$PWD" = "$HOME" ] && [ "$HOME" != "$PIKA_SANDBOX_WORKSPACE" ] || exit 10
      printf scratch > scratch || exit 11
      if { printf changed > "$PIKA_SANDBOX_WORKSPACE/input"; } 2>/dev/null; then exit 12; fi
      if { read -r outside < "$PIKA_SANDBOX_WORKSPACE/outside"; } 2>/dev/null; then exit 13; fi
      shopt -s execfail
      if exec /bin/echo unrestricted; then exit 14; fi
      exec /bin/cat "$PIKA_SANDBOX_WORKSPACE/input"
    `,
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "workspace data\n");
});

test("ends a running sandbox when its deadline elapses", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
}, () => {
  const result = spawnSync(process.execPath, [
    launcher, "--timeout-ms", "750", "--", "/bin/bash", "-c", "printf started; while :; do :; done",
  ], { encoding: "utf8", timeout: 5_000 });
  assert.equal(result.status, 124, result.stderr);
  assert.equal(result.stdout, "started");
});

test("terminates the local sandbox when its launcher is killed", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1" || !process.env.PIKA_TEST_LOCAL_SERVICE,
  timeout: 10_000,
}, async (t) => {
  const fence = fixture(t) + "-fence";
  writeFileSync(fence, "");
  const child = spawn(process.execPath, [launcher, "--", "/bin/bash", "-c",
    'read -r input; printf "%s %s\\n" "$$" "$input"; while :; do :; done',
  ], {
    env: { ...process.env, PIKA_LOCAL_WORKER_SUPERVISOR: process.env.PIKA_TEST_LOCAL_SERVICE,
      PIKA_LOCAL_WORKER_FENCE: fence },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  child.stdin.end("started\n");
  const [output] = await once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
  let pid = Number(output.toString().match(/^(\d+) started\n$/)?.[1]);
  assert.ok(Number.isInteger(pid) && pid > 1, output.toString());
  t.after(() => {
    if (!pid) return;
    try { process.kill(pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  });
  const exited = once(child, "exit");
  assert.ok(child.kill("SIGKILL"));
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  const deadline = performance.now() + 3_000;
  while (true) {
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code === "ESRCH") {
        pid = undefined;
        break;
      }
      throw error;
    }
    assert.ok(performance.now() < deadline, "supervised sandbox process survived its launcher");
    await sleep(20);
  }
});

test("terminates foreground Bash descendants when its host dies after the terminal receipt", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1" || !process.env.PIKA_FOREGROUND_BASH ||
    !process.env.PIKA_FOREGROUND_SHELL_CLOSURE,
  timeout: 12_000,
}, async (t) => {
  const scratch = mkdtempSync("/private/tmp/pika-foreground-terminal-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const closure = readFileSync(process.env.PIKA_FOREGROUND_SHELL_CLOSURE, "utf8").trim().split("\n");
  const args = [launcher, "--shell", "--owner-fd", "4", "--cleanup-fd", "3", "--runtime-executable", "/bin/sleep",
    ...closure.flatMap((path) => ["--runtime-dir", path]), "--", process.env.PIKA_FOREGROUND_BASH,
    "--noprofile", "--norc", "-c",
    'set -m 2>/dev/null || :; /bin/sleep 30 </dev/null >/dev/null 2>&1 & printf "%s\\n" "$!"; exit 27',
  ];
  const owner = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const launcher = spawn(process.execPath, JSON.parse(process.argv[1]), {
      env: process.env, detached: true, stdio: ["ignore", "pipe", "inherit", "pipe", "pipe"],
    });
    let command = "", receipt = "", ended = false, sent = false;
    const ready = () => {
      if (sent || !command.endsWith("\\n") || (!receipt.endsWith("\\n") && !ended)) return;
      sent = true;
      console.log(JSON.stringify({ launcher: launcher.pid, worker: Number(command), receipt }));
    };
    launcher.stdout.on("data", (bytes) => { command += bytes; ready(); });
    launcher.stdio[3].on("data", (bytes) => { receipt += bytes; ready(); });
    launcher.stdio[3].on("end", () => { ended = true; ready(); });
  `, JSON.stringify(args)], {
    env: { ...process.env, TMPDIR: scratch }, stdio: ["ignore", "pipe", "inherit"],
  });
  let alive = [];
  t.after(() => {
    owner.kill("SIGKILL");
    for (const pid of alive) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  });
  const [data] = await once(owner.stdout, "data", { signal: AbortSignal.timeout(5_000) });
  const result = JSON.parse(data.toString());
  assert.ok([result.launcher, result.worker].every((pid) => Number.isInteger(pid) && pid > 1));
  alive = [result.launcher, result.worker];
  assert.equal(result.receipt, "1:27\n");
  for (const pid of alive) process.kill(pid, 0);
  const exited = once(owner, "exit");
  assert.ok(owner.kill("SIGKILL"));
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  const deadline = performance.now() + 3_000;
  while (alive.length) {
    alive = alive.filter((pid) => {
      try { process.kill(pid, 0); return true; }
      catch (error) { if (error.code === "ESRCH") return false; throw error; }
    });
    if (!alive.length) break;
    assert.ok(performance.now() < deadline, "foreground sandbox group survived its host");
    await sleep(20);
  }
});

test("denies loopback connections to a reachable listener", {
  skip: process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
}, async (t) => {
  const server = createServer((socket) => socket.end("available\n"));
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => server.close());
  const command = [
    "/bin/bash", "-c", 'exec 3<>"/dev/tcp/127.0.0.1/$1" && read -r line <&3 && printf "%s" "$line"',
    "probe", String(server.address().port),
  ];
  const run = (executable, args) => new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal((await run(command[0], command.slice(1))).stdout, "available");
  const result = await run(process.execPath, [launcher, "--", ...command]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Operation not permitted/);
  assert.equal(result.stdout, "");
});
