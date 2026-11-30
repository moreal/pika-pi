import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { work } from "./daemon.mjs";
import { attemptTimeoutCapability, createSandbox, loadProfiles, profileCapabilities } from "./sandbox.mjs";

const exec = promisify(execFile);
const runtimePathsFile = process.env.PIKA_TEST_DEVICE_NODE_CLOSURE;
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const artifact = Buffer.from("review input\n");
const input = { artifact: { content_base64: artifact.toString("base64"), sha256: sha256(artifact) } };

async function sandbox(t, argv) {
  const state = await mkdtemp(join(tmpdir(), "pika-device-boundary-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const files = process.platform === "linux" ? { runtimePathsFile } : {};
  if (process.platform === "darwin") {
    files.runtimeDirs = [];
    files.runtimeFiles = [];
    for (const path of (await readFile(runtimePathsFile, "utf8")).trim().split("\n")) {
      files[(await stat(path)).isDirectory() ? "runtimeDirs" : "runtimeFiles"].push(path);
    }
  }
  const config = join(state, "profile.json");
  await writeFile(config, JSON.stringify({ review: { argv: [process.execPath, ...argv], timeoutMs: 8_000, ...files } }));
  const profile = (await loadProfiles(config)).get("review");
  return { state, profile, execute: await createSandbox(state) };
}

async function listener(t, options) {
  const server = createServer((socket) => socket.end());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options, resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address();
}

test("Device sandboxes grant only declared inputs and an isolated scratch directory", {
  skip: !runtimePathsFile, timeout: 15_000,
}, async (t) => {
  const host = await mkdtemp(join(tmpdir(), "pika-device-host-"));
  t.after(() => rm(host, { recursive: true, force: true }));
  const privateFile = join(host, "another-project");
  const privateToken = join(host, "credentials");
  const control = join(host, "s");
  await writeFile(privateFile, "unrelated project");
  await writeFile(privateToken, "fixture token");
  const originalToken = process.env.PIKA_TEST_BOUNDARY_TOKEN;
  process.env.PIKA_TEST_BOUNDARY_TOKEN = "fixture token";
  t.after(() => {
    if (originalToken === undefined) delete process.env.PIKA_TEST_BOUNDARY_TOKEN;
    else process.env.PIKA_TEST_BOUNDARY_TOKEN = originalToken;
  });
  await listener(t, { path: control });
  const tcp = { port: (await listener(t, { host: "127.0.0.1", port: 0 })).port, host: "127.0.0.1" };
  for (const target of [{ path: control }, tcp]) {
    const socket = createConnection(target);
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.destroy();
  }
  const probe = `
    const fs = require("node:fs");
    const net = require("node:net");
    const [project, token, control, port] = process.argv.slice(1);
    function permitted(operation) {
      try { operation(); return true; }
      catch (error) {
        if (!["ENOENT", "EACCES", "EPERM", "EROFS"].includes(error.code)) throw error;
        return false;
      }
    }
    async function connects(address) {
      const socket = net.createConnection(address);
      try {
        return await new Promise((resolve) => {
          socket.once("connect", () => resolve(true));
          socket.once("error", () => resolve(false));
          socket.setTimeout(500, () => resolve(false));
        });
      } finally { socket.destroy(); }
    }
    (async () => {
      const artifact = process.env.PIKA_SANDBOX_INPUT;
      const snapshot = process.env.PIKA_SANDBOX_SOURCE_SNAPSHOT;
      if (fs.readFileSync(artifact, "utf8") === "bad output") {
        console.log("invalid-json");
        return;
      }
      const fresh = !fs.existsSync("private-marker");
      fs.writeFileSync("private-marker", "attempt private data");
      console.log(JSON.stringify({
        fresh,
        artifact: fs.readFileSync(artifact, "utf8"),
        snapshot: fs.readFileSync(snapshot, "utf8"),
        inputWritable: permitted(() => fs.writeFileSync(artifact, "changed")),
        sourceWritable: permitted(() => fs.writeFileSync(snapshot, "changed")),
        projectVisible: permitted(() => fs.readFileSync(project)),
        tokenVisible: permitted(() => fs.readFileSync(token)),
        tokenEnvironmentVisible: process.env.PIKA_TEST_BOUNDARY_TOKEN !== undefined,
        controlReachable: await connects({ path: control }),
        networkReachable: await connects({ host: "127.0.0.1", port: Number(port) }),
      }));
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `;
  const { execute, profile, state } = await sandbox(t, ["-e", probe, privateFile, privateToken, control, String(tcp.port)]);
  const snapshot = "declared snapshot";
  const expected = { state: "succeeded", output: {
    fresh: true, artifact: "review input\n", snapshot, inputWritable: false, sourceWritable: false,
    projectVisible: false, tokenVisible: false, tokenEnvironmentVisible: false,
    controlReachable: false, networkReachable: false,
  } };
  const signal = new AbortController().signal;
  const sourceInput = { ...input, sourceSnapshotSha256: sha256(snapshot) };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await execute(profile, sourceInput, signal, undefined, undefined, async () => new Response(snapshot)), expected);
  }
  const refused = (reason) => ({ state: "failed", output: { reason } });
  assert.deepEqual(await execute(profile, sourceInput, signal, undefined, undefined, async () => new Response("altered")),
    refused("invalid_source_snapshot"));
  assert.deepEqual(await execute(profile, { artifact: { ...input.artifact, sha256: "0".repeat(64) } }, signal),
    refused("invalid_input_artifact"));
  assert.deepEqual(await execute(profile, { artifact: { content_base64: Buffer.from("bad output").toString("base64"),
    sha256: sha256("bad output") } }, signal), refused("invalid_output"));
  assert.deepEqual(await readdir(join(state, "attempts")), []);
});

test("Device cancellation waits for the worker and permitted descendants to stop", {
  skip: !runtimePathsFile, timeout: 15_000,
}, async (t) => {
  const nonce = randomUUID();
  const worker = nonce + "-worker";
  const descendant = nonce + "-descendant";
  const processes = async (marker) => (await exec("ps", ["-axo", "pid=,command="])).stdout.split("\n")
    .filter((line) => line.includes(marker) && !line.includes("/sandbox/launch.mjs"));
  const probe = `
    const { spawn } = require("node:child_process");
    const marker = process.argv[1].replace(/worker$/, "descendant");
    if (process.platform === "linux") {
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], { stdio: "ignore" });
    }
    setInterval(() => {}, 1000);
  `;
  const { execute, profile, state } = await sandbox(t, ["-e", probe, worker]);
  const control = new AbortController();
  let cleanup = false;
  const attempt = execute(profile, input, control.signal, undefined, () => { cleanup = true; });
  void attempt.catch(() => {});
  try {
    const deadline = performance.now() + 4_000;
    const visible = process.platform === "linux" ? descendant : worker;
    while (!(await processes(visible)).length) {
      assert.ok(performance.now() < deadline, "expected sandbox process never started");
      await sleep(30);
    }
  } finally {
    control.abort();
    await attempt.catch(() => {});
  }
  await assert.rejects(attempt, { name: "AbortError" });
  assert.deepEqual(await processes(worker), []);
  assert.deepEqual(await processes(descendant), []);
  assert.equal(cleanup, true);
  assert.deepEqual(await readdir(join(state, "attempts")), []);
});

test("a dispatched timeout stops the sandbox and confirms cleanup before publishing failure", {
  skip: !runtimePathsFile, timeout: 15_000,
}, async (t) => {
  const { execute, profile, state } = await sandbox(t, [
    "-e", "setTimeout(() => console.log(JSON.stringify({ finished: true })), 2000)",
  ]);
  const capabilities = profileCapabilities(profile, process.platform, { attemptTimeout: true });
  const sandboxes = new Map([["tests", { execute, profile, capabilities }]]);
  const config = { device: "fixture", capacity: 1, url: new URL("https://fixture.invalid") };
  const key = { job: "review-tests", generation: 1, device: config.device, worker: "reviewer" };
  let timeout;
  let shutdown;
  let cleaned;
  let result;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const route = url.pathname.split("/").at(-1);
    const body = JSON.parse(init.body);
    if (route === "claim") {
      assert.ok(body.profile_capabilities.tests.includes(attemptTimeoutCapability));
      return Response.json({ key, lease_for_ms: 30_000, job: {
        id: key.job, project: "pika", profile: "tests",
        ...(timeout && { required_capabilities: [attemptTimeoutCapability] }),
        input: { ...input, sandboxTimeoutMs: timeout },
      } });
    }
    assert.equal(route, "complete");
    result = body.result;
    shutdown.abort();
    return new Response(null, { status: 204 });
  });
  for (timeout of [500, undefined]) {
    shutdown = new AbortController();
    cleaned = [];
    await work(config, key.worker, sandboxes, "fixture-token", undefined, async (lease) => {
      assert.deepEqual(await readdir(join(state, "attempts")), []);
      cleaned.push(lease);
    }, AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]));
    assert.deepEqual(cleaned, [key]);
    assert.deepEqual(result, timeout
      ? { state: "failed", output: { reason: "sandbox_timeout" } }
      : { state: "succeeded", output: { finished: true } });
  }
});
