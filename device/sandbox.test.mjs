import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { work } from "./daemon.mjs";
import { attemptResourcesCapability, attemptTimeoutCapability, createSandbox, loadProfiles, profileCapabilities } from "./sandbox.mjs";

const runFile = promisify(execFile);
const defaultExecutable = process.execPath;
const candidate = process.env.PIKA_SANDBOX_PROBE ?? process.execPath;
const nixClosure = /^\/nix\/store\/[a-z0-9]{32}-[^/]+/.exec(candidate)?.[0];
const declaredClosure = "/nix/store/0123456789abcdefghijklmnopqrstuv-test-runtime";

async function temporary(context) {
  const path = await mkdtemp(join(tmpdir(), "pika-device-resources-"));
  context.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("Device rejects malformed resource profiles before opening a runtime", async (context) => {
  const path = join(await temporary(context), "profiles.json");
  for (const resources of [
    null, {}, [], "cpu", { cpuPercent: 0 }, { cpuPercent: 6_401 }, { cpuPercent: 1.5 },
    { memoryBytes: 0 }, { memoryBytes: Number.MAX_SAFE_INTEGER + 1 }, { memoryBytes: "1024" },
    { maxProcesses: 0 }, { maxProcesses: 65_536 }, { maxProcesses: null }, { unsupported: 1 },
  ]) {
    await writeFile(path, JSON.stringify({ review: { argv: ["/not/an/executable"], resources } }));
    await assert.rejects(loadProfiles(path, "linux"), /Invalid Device profile resources: review/);
  }
  const valid = { cpuPercent: 100, memoryBytes: 268_435_456, maxProcesses: 8 };
  await writeFile(path, JSON.stringify({ review: { argv: ["/not/an/executable"], resources: valid } }));
  await assert.rejects(loadProfiles(path, "darwin"), /resources require Linux cgroup v2: review/);
});

test("profiles without resource limits retain their existing configuration shape", async (context) => {
  const path = join(await temporary(context), "profiles.json");
  await writeFile(path, JSON.stringify({ review: { argv: [defaultExecutable] } }));
  const profile = (await loadProfiles(path, "darwin")).get("review");
  assert.deepEqual(profile, {
    argv: [defaultExecutable], timeoutMs: 120_000, runtimeDirs: [], runtimeFiles: [], modelBroker: false, deviceTimings: false,
  });
  await writeFile(path, JSON.stringify({ review: { argv: [defaultExecutable], capabilities: [] } }));
  assert.deepEqual((await loadProfiles(path, "darwin")).get("review"), profile);
});

test("Device profiles accept unique bounded toolchain labels and reserve room for built-ins", async (context) => {
  const path = join(await temporary(context), "profiles.json");
  for (const capabilities of [null, "toolchain.rust", ["toolchain"], ["model.broker"], ["toolchain.Rust"],
    ["toolchain.rust..nightly"], ["toolchain.-rust"], ["toolchain.rust\n"], ["toolchain." + "a".repeat(55)],
    ["toolchain.rust", "toolchain.rust"], Array.from({ length: 31 }, (_, i) => `toolchain.${i}`),
  ]) {
    await writeFile(path, JSON.stringify({ review: { argv: [defaultExecutable], modelBroker: true, capabilities } }));
    await assert.rejects(loadProfiles(path, "darwin"), /Invalid Device profile capabilities: review/);
  }
  const capabilities = ["toolchain.rust-nightly.2026_12", "toolchain." + "a".repeat(54),
    ...Array.from({ length: 28 }, (_, i) => `toolchain.${i}`)];
  await writeFile(path, JSON.stringify({ review: { argv: [defaultExecutable], modelBroker: true, capabilities } }));
  const profile = (await loadProfiles(path, "darwin")).get("review");
  assert.deepEqual(profile.capabilities, capabilities);
  assert.deepEqual(profileCapabilities(profile, "darwin"), ["sandbox.seatbelt", "model.broker", ...capabilities]);
  assert.deepEqual(profileCapabilities(profile, "darwin", { attemptTimeout: true }),
    ["sandbox.seatbelt", "model.broker", ...capabilities]);
  assert.deepEqual(profileCapabilities({ resources: { cpuPercent: 100, memoryBytes: 1024, maxProcesses: 32 } }, "linux"),
    ["sandbox.bubblewrap", "limit.cpu", "limit.memory", "limit.processes"]);
});

test("runtime checkpoint profiles opt in without sharing the model broker pipe", async (context) => {
  const path = join(await temporary(context), "profiles.json");
  const argv = [defaultExecutable];
  for (const overrides of [{ runtimeCheckpoint: 1 }, { runtimeCheckpoint: true, modelBroker: true }]) {
    await writeFile(path, JSON.stringify({ review: { argv, ...overrides } }));
    await assert.rejects(loadProfiles(path, "darwin"), /Invalid Device profile: review/);
  }
  await writeFile(path, JSON.stringify({ review: { argv, runtimeCheckpoint: true } }));
  const profile = (await loadProfiles(path, "darwin")).get("review");
  assert.deepEqual(profileCapabilities(profile, "darwin"), ["sandbox.seatbelt", "runtime.checkpoint"]);
});

test("implementation group planning is advertised only by a metered profile", async (context) => {
  const path = join(await temporary(context), "profiles.json");
  const argv = [defaultExecutable];
  await writeFile(path, JSON.stringify({ orchestrator: { argv, implementationGroupPlan: true } }));
  await assert.rejects(loadProfiles(path, "darwin"), /Invalid Device profile: orchestrator/);
  await writeFile(path, JSON.stringify({ orchestrator: { argv, implementationGroupPlan: true, modelBroker: true } }));
  const profile = (await loadProfiles(path, "darwin")).get("orchestrator");
  assert.deepEqual(profileCapabilities(profile, "darwin"), ["sandbox.seatbelt", "model.broker", "implementation.group.plan"]);
});

test("review session and wait capabilities require the model broker and count toward the capability budget", async (context) => {
  const path = join(await temporary(context), "profiles.json");
  const argv = [defaultExecutable];
  for (const overrides of [
    { reviewSession: 1, modelBroker: true },
    { reviewSession: true },
    { reviewSession: true, modelBroker: true, runtimeCheckpoint: true },
    { modelBroker: true, reviewWait: true },
    { modelBroker: true, reviewSession: true, reviewWait: 1 },
  ]) {
    await writeFile(path, JSON.stringify({ orchestrator: { argv, ...overrides } }));
    await assert.rejects(loadProfiles(path, "darwin"), /Invalid Device profile: orchestrator/);
  }
  const capabilities = Array.from({ length: 29 }, (_, index) => `toolchain.${index}`);
  const legacy = { argv, modelBroker: true, reviewSession: true, capabilities };
  await writeFile(path, JSON.stringify({ orchestrator: legacy }));
  const legacyProfile = (await loadProfiles(path, "darwin")).get("orchestrator");
  assert.deepEqual(profileCapabilities(legacyProfile, "darwin"),
    ["sandbox.seatbelt", "model.broker", "review.session", ...capabilities]);
  const current = { ...legacy, reviewWait: true };
  await writeFile(path, JSON.stringify({ orchestrator: current }));
  await assert.rejects(loadProfiles(path, "darwin"), /Invalid Device profile capabilities: orchestrator/);
  capabilities.pop();
  await writeFile(path, JSON.stringify({ orchestrator: current }));
  const profile = (await loadProfiles(path, "darwin")).get("orchestrator");
  assert.deepEqual(profileCapabilities(profile, "darwin"),
    ["sandbox.seatbelt", "model.broker", "review.session", "review.wait", ...capabilities]);
});

test("review transcript profiles require a metered reviewer and reserve room for their capability", async (context) => {
  const path = join(await temporary(context), "profiles.json");
  const argv = [defaultExecutable];
  for (const overrides of [
    { reviewTranscript: true },
    { modelBroker: true, reviewTranscript: 1 },
    { modelBroker: true, reviewTranscript: true, reviewSession: true },
  ]) {
    await writeFile(path, JSON.stringify({ correctness: { argv, ...overrides } }));
    await assert.rejects(loadProfiles(path, "darwin"), /Invalid Device profile: correctness/);
  }
  const capabilities = Array.from({ length: 30 }, (_, index) => `toolchain.${index}`);
  const profile = { argv, modelBroker: true, reviewTranscript: true, capabilities };
  await writeFile(path, JSON.stringify({ correctness: profile }));
  await assert.rejects(loadProfiles(path, "darwin"), /Invalid Device profile capabilities: correctness/);
  capabilities.pop();
  await writeFile(path, JSON.stringify({ correctness: profile }));
  assert.deepEqual(profileCapabilities((await loadProfiles(path, "darwin")).get("correctness"), "darwin"),
    ["sandbox.seatbelt", "model.broker", "review.transcript", ...capabilities]);
});

test("snapshot-only review profiles advertise their capability only when enabled", async (context) => {
  const path = join(await temporary(context), "profiles.json");
  const argv = [defaultExecutable];
  await writeFile(path, JSON.stringify({
    correctness: { argv, reviewSnapshotOnly: true },
    orchestrator: { argv, reviewSnapshotOnly: true, reviewGroundedSynthesis: true },
    tests: { argv },
  }));
  const profiles = await loadProfiles(path, "darwin");
  assert.deepEqual(profileCapabilities(profiles.get("correctness"), "darwin"), ["sandbox.seatbelt", "review.snapshot-only"]);
  assert.deepEqual(profileCapabilities(profiles.get("orchestrator"), "darwin"),
    ["sandbox.seatbelt", "review.snapshot-only", "review.grounded-synthesis"]);
  assert.deepEqual(profileCapabilities(profiles.get("tests"), "darwin"), ["sandbox.seatbelt"]);
  await writeFile(path, JSON.stringify({ correctness: { argv, reviewSnapshotOnly: "true" } }));
  await assert.rejects(loadProfiles(path, "darwin"), /Invalid Device profile: correctness/);
});

test("Device rejects profile commands that cannot be executed", async (context) => {
  const root = await temporary(context);
  const config = join(root, "profiles.json");
  const program = join(root, "program");
  await writeFile(program, "fixture", { mode: 0o600 });
  await writeFile(config, JSON.stringify({ review: { argv: [program], capabilities: ["toolchain.rust"] } }));
  await assert.rejects(loadProfiles(config, "darwin"), { code: "EACCES" });
  await writeFile(config, JSON.stringify({ review: { argv: [root] } }));
  await assert.rejects(loadProfiles(config, "darwin"), /profile executable must be a file/);
});

test("Device claims advertise per-profile capabilities and reject an assignment mismatched to its profile", async (context) => {
  const device = "device-fixture";
  const worker = "worker-1";
  const key = { job: "job-fixture", generation: 1, device, worker };
  const config = { device, capacity: 1, url: new URL("https://fixture.invalid") };
  const review = { modelBroker: false, capabilities: ["toolchain.rust"] };
  const basic = { modelBroker: false };
  const resumable = { modelBroker: false, runtimeCheckpoint: true };
  const session = { modelBroker: true, reviewSession: true };
  let profileName;
  let required;
  let shutdown;
  let calls;
  let cleanups;
  let executed;
  const result = { state: "succeeded", output: {} };
  const execute = async (profile, _input, _signal, _model, confirmCleanup, _fetchSource, checkpoint) => {
    executed.push([profile, checkpoint?.generation]);
    confirmCleanup();
    return result;
  };
  const profiles = { basic, review, resumable, session };
  const sandboxes = new Map(Object.entries(profiles).map(([name, profile]) =>
    [name, { profile, capabilities: profileCapabilities(profile, "linux"), execute }]));
  context.mock.method(globalThis, "fetch", (url, init) => {
    const route = url.pathname.split("/").at(-1);
    calls.push({ route, body: JSON.parse(init.body) });
    if (route === "claim") return Response.json({ key, lease_for_ms: 30_000,
      job: { id: key.job, project: "pika", profile: profileName, required_capabilities: required } });
    shutdown.abort();
    return new Response(null, { status: 204 });
  });

  for (const [name, capabilities, eligible, generation] of [
    ["basic", undefined, true], ["basic", [], true], ["basic", ["sandbox.bubblewrap"], true],
    ["basic", ["toolchain.rust"], false], ["basic", ["sandbox.bubblewrap", "sandbox.bubblewrap"], false],
    ["basic", null, false], ["basic", ["runtime.checkpoint"], false],
    ["resumable", undefined, true], ["resumable", ["runtime.checkpoint"], true, 1],
    ["session", ["review.session", "review.wait"], false],
  ]) {
    profileName = name;
    required = capabilities;
    shutdown = new AbortController();
    calls = [];
    cleanups = [];
    executed = [];
    const run = work(config, worker, sandboxes, "fixture-token", undefined, async (key) => { cleanups.push(key); },
      AbortSignal.any([shutdown.signal, AbortSignal.timeout(1_000)]));
    if (eligible) {
      await run;
      assert.deepEqual(executed, [[profiles[name], generation]]);
      assert.deepEqual(calls.slice(1), [{ route: "complete", body: { key, result } }]);
    } else {
      await assert.rejects(run, /unsupported profile capabilities/);
      assert.deepEqual(executed, []);
      assert.equal(calls.length, 1);
    }
    assert.deepEqual(cleanups, [key]);
    assert.deepEqual(calls[0], { route: "claim", body: {
      worker, profiles: ["basic", "review", "resumable", "session"], capacity: 1,
      profile_capabilities: {
        basic: ["sandbox.bubblewrap"], review: ["sandbox.bubblewrap", "toolchain.rust"],
        resumable: ["sandbox.bubblewrap", "runtime.checkpoint"],
        session: ["sandbox.bubblewrap", "model.broker", "review.session"],
      },
    } });
  }
});

test("a Device applies a negotiated timeout without widening or modifying the configured profile", async (context) => {
  const config = { device: "fixture", capacity: 1, url: new URL("https://fixture.invalid") };
  const key = { job: "review-tests", generation: 1, device: config.device, worker: "reviewer" };
  const profile = { modelBroker: false, timeoutMs: 5000 };
  const capabilities = profileCapabilities(profile, "darwin", { attemptTimeout: true });
  assert.ok(capabilities.includes(attemptTimeoutCapability));
  const execute = async ({ timeoutMs }, _input, _signal, _model, confirmCleanup) => {
    confirmCleanup();
    return { state: "succeeded", output: { timeoutMs } };
  };
  let shutdown;
  let timeout;
  let required;
  let calls;
  context.mock.method(globalThis, "fetch", (url, init) => {
    const route = url.pathname.split("/").at(-1);
    calls.push([route, JSON.parse(init.body)]);
    if (route === "claim") return Response.json({ key, lease_for_ms: 30_000, job: {
      id: key.job, project: "pika", profile: "tests", required_capabilities: required,
      input: { sandboxTimeoutMs: timeout },
    } });
    shutdown.abort();
    return new Response(null, { status: 204 });
  });
  for (const [requested, labels, expected] of [
    [250, [attemptTimeoutCapability], 250],
    [10_000, [attemptTimeoutCapability], 5000],
    [undefined, [], 5000],
    ...[undefined, null, 0, -1, 3_600_001, 1.5, "250"].map(value => [value, [attemptTimeoutCapability], /invalid sandbox attempt timeout/]),
    [250, [], /unnegotiated sandbox attempt timeout/],
  ]) {
    timeout = requested;
    required = labels;
    shutdown = new AbortController();
    calls = [];
    const cleaned = [];
    const sandboxes = new Map([["tests", { profile, capabilities, execute }]]);
    const run = work(config, key.worker, sandboxes, "fixture-token", undefined, async (value) => cleaned.push(value),
      AbortSignal.any([shutdown.signal, AbortSignal.timeout(1000)]));
    if (typeof expected === "number") {
      await run;
      assert.deepEqual(calls.slice(1), [["complete", { key, result: { state: "succeeded", output: { timeoutMs: expected } } }]]);
    } else {
      await assert.rejects(run, expected);
      assert.equal(calls.length, 1);
    }
    assert.deepEqual(cleaned, [key]);
    assert.equal(profile.timeoutMs, 5000);
  }
});

test("a Device negotiates and narrows each requested resource independently of its timeout", async (context) => {
  const config = { device: "fixture", capacity: 1, url: new URL("https://fixture.invalid") };
  const key = { job: "review-correctness", generation: 1, device: config.device, worker: "reviewer" };
  const base = { cpuPercent: 60, memoryBytes: 67_108_864, maxProcesses: 50 };
  const profiles = {
    full: { timeoutMs: 5000, resources: base }, memory: { timeoutMs: 5000, resources: { memoryBytes: base.memoryBytes } },
    plain: { timeoutMs: 5000 },
  };
  let executions;
  const execute = async ({ resources, timeoutMs }, _input, _signal, _model, confirmCleanup, _source, _checkpoint, override) => {
    executions++;
    confirmCleanup();
    return { state: "succeeded", output: { resources, timeoutMs, override } };
  };
  const sandboxes = new Map(Object.entries(profiles).map(([name, profile]) => [name, {
    profile, execute, capabilities: profileCapabilities(profile, "linux", { attemptTimeout: true, attemptResources: !!profile.resources }),
  }]));
  assert.ok(!profileCapabilities(profiles.full, "darwin", { attemptResources: true }).includes(attemptResourcesCapability));
  const expectedCapabilities = {
    full: ["sandbox.bubblewrap", "limit.cpu", "limit.memory", "limit.processes", attemptTimeoutCapability, attemptResourcesCapability],
    memory: ["sandbox.bubblewrap", "limit.memory", attemptTimeoutCapability, attemptResourcesCapability],
    plain: ["sandbox.bubblewrap", attemptTimeoutCapability],
  };
  const allLimits = [attemptResourcesCapability, "limit.cpu", "limit.memory", "limit.processes"];
  let assignment;
  let shutdown;
  let calls;
  context.mock.method(globalThis, "fetch", (url, init) => {
    const route = url.pathname.split("/").at(-1);
    calls.push([route, JSON.parse(init.body)]);
    if (route === "claim") return Response.json({ key, lease_for_ms: 30_000,
      job: { id: key.job, project: "pika", ...assignment } });
    shutdown.abort();
    return new Response(null, { status: 204 });
  });

  for (const [profile, required, requested, timeout, expected] of [
    ["full", [...allLimits, attemptTimeoutCapability], { cpuPercent: 30, memoryBytes: 134_217_728, maxProcesses: 9 }, 250,
      { resources: base, timeoutMs: 250, override: { cpuPercent: 30, memoryBytes: 67_108_864, maxProcesses: 9 } }],
    ["full", [], undefined, undefined, { resources: base, timeoutMs: 5000 }],
    ["memory", [attemptResourcesCapability, "limit.memory"], { memoryBytes: 33_554_432 }, undefined,
      { resources: profiles.memory.resources, timeoutMs: 5000, override: { memoryBytes: 33_554_432 } }],
    ["plain", allLimits, { cpuPercent: 30 }, undefined, /unsupported profile capabilities/],
    ["memory", [attemptResourcesCapability, "limit.cpu"], { cpuPercent: 30 }, undefined, /unsupported profile capabilities/],
    ["full", [attemptResourcesCapability], { cpuPercent: 30 }, undefined, /without the required controllers/],
    ["full", ["limit.cpu"], { cpuPercent: 30 }, undefined, /unnegotiated sandbox attempt resources/],
    ...[undefined, null, [], {}, { cpuPercent: 0 }, { cpuPercent: 6_401 }, { memoryBytes: Number.MAX_SAFE_INTEGER + 1 },
      { maxProcesses: 65_536 }, { maxProcesses: "25" }, { maxProcesses: null }, { diskBytes: 10 }]
      .map(value => ["full", allLimits, value, undefined, /invalid sandbox attempt resources/]),
  ]) {
    assignment = { profile, required_capabilities: required, input: { sandboxResources: requested, sandboxTimeoutMs: timeout } };
    shutdown = new AbortController();
    calls = [];
    executions = 0;
    const cleaned = [];
    const run = work(config, key.worker, sandboxes, "fixture-token", undefined, async (value) => cleaned.push(value),
      AbortSignal.any([shutdown.signal, AbortSignal.timeout(1000)]));
    if (expected instanceof RegExp) {
      await assert.rejects(run, expected);
      assert.equal(calls.length, 1);
      assert.equal(executions, 0);
    } else {
      await run;
      assert.deepEqual(calls.slice(1), [["complete", { key, result: { state: "succeeded", output: expected } }]]);
    }
    assert.deepEqual(calls[0][1].profile_capabilities, expectedCapabilities);
    assert.deepEqual(cleaned, [key]);
  }
});

test("valid Linux resource profiles are parsed and keep the exact limits", { skip: !nixClosure }, async (context) => {
  const directory = await temporary(context);
  const path = join(directory, "profiles.json");
  const runtimePathsFile = join(directory, "store-paths");
  const resources = { cpuPercent: 6400, memoryBytes: Number.MAX_SAFE_INTEGER, maxProcesses: 65535 };
  await writeFile(runtimePathsFile, nixClosure + "\n");
  await writeFile(path, JSON.stringify({ review: { argv: [candidate], runtimePathsFile, resources } }));
  const profile = (await loadProfiles(path, "linux")).get("review");
  assert.deepEqual(profile.resources, resources);
  assert.deepEqual(profile.paths, [nixClosure]);
});

test("invalid bounded profiles stop the Device before it saves an identity or enrolls", async (context) => {
  const directory = await temporary(context);
  const state = join(directory, "state");
  const profiles = join(directory, "profiles.json");
  await writeFile(profiles, JSON.stringify({ review: { argv: [defaultExecutable], resources: {} } }));
  const daemon = fileURLToPath(new URL("./daemon.mjs", import.meta.url));
  const alias = join(directory, "device-daemon.mjs");
  await symlink(daemon, alias);
  const env = {
    ...process.env,
    PIKA_CENTRAL_URL: "https://device-startup.invalid",
    PIKA_DEVICE_ID: "device-resource-fixture",
    PIKA_DEVICE_CAPACITY: "1",
    STATE_DIRECTORY: state,
    PIKA_DEVICE_PROFILES_FILE: profiles,
  };
  for (const executable of [daemon, alias]) {
    await assert.rejects(runFile(process.execPath, [executable], { env, timeout: 5_000 }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Device profile resources(?:: review| require Linux cgroup v2: review)/);
      return true;
    });
  }
  await assert.rejects(readFile(join(state, "identity.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(state, "enrolled")), { code: "ENOENT" });
});

test("bounded attempts acknowledge canceled lease cleanup only after scoped termination", {
  skip: process.platform !== "linux",
}, async (context) => {
  const directory = await temporary(context);
  const probePaths = join(directory, "store-paths");
  const probe = declaredClosure + "/bin/true";
  await writeFile(probePaths, declaredClosure + "\n");
  const env = { PIKA_BWRAP: "/bin/bwrap", PIKA_SANDBOX_PROBE: probe, PIKA_SANDBOX_PROBE_CLOSURE: probePaths };
  const profile = { argv: [probe], paths: [declaredClosure], timeoutMs: 5_000, resources: { maxProcesses: 8 } };
  const payload = Buffer.from("test");
  const input = { artifact: {
    content_base64: payload.toString("base64"), sha256: createHash("sha256").update(payload).digest("hex"),
  } };
  for (const proved of [true, false]) {
    const lease = new AbortController();
    let started;
    const executing = new Promise((resolve) => { started = resolve; });
    let confirmed = false;
    let acknowledged = 0;
    const isolation = {
      async run(argv, _execute, signal, confirmCleanup, override) {
        assert.equal(argv[0], env.PIKA_BWRAP);
        assert.ok(argv.includes("--unshare-cgroup"));
        if (!confirmCleanup) {
          assert.equal(override, undefined);
          return { status: 0, stderr: "" };
        }
        assert.deepEqual(override, { maxProcesses: 4 });
        started();
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        if (proved) {
          confirmed = true;
          confirmCleanup();
        }
        throw signal.reason;
      },
    };
    const sandbox = await createSandbox(directory, env, new AbortController().signal, isolation);
    const outcome = assert.rejects(sandbox(profile, input, lease.signal, undefined, () => {
      assert.ok(confirmed);
      acknowledged++;
    }, undefined, undefined, { maxProcesses: 4 }), { name: "AbortError" });
    await executing;
    lease.abort();
    await outcome;
    assert.equal(acknowledged, Number(proved));
    assert.deepEqual(await readdir(join(directory, "attempts")), []);
  }
});
