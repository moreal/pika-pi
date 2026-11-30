import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { exchangeModelFrames } from "../pi-runtime/model-pipe.mjs";
import { InputVerificationError, sourceSnapshotLimit, stageInput } from "../sandbox/inputs.mjs";
import { LeaseInterrupted } from "./lease.mjs";
import { exchangeCheckpointFrames, reviewSessionCapability, reviewWaitCapability, reviewTranscriptCapability } from "./runtime-checkpoints.mjs";

const macLauncher = fileURLToPath(new URL("../sandbox/launch.mjs", import.meta.url));
const artifactPath = "/input/artifact";
const snapshotPath = "/input/source-snapshot";
const maxOutput = 256 * 1024;
const storePath = /^\/nix\/store\/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+$/;
const resourceMaximums = { cpuPercent: 6_400, memoryBytes: Number.MAX_SAFE_INTEGER, maxProcesses: 65_535 };
const resourceCapabilities = { cpuPercent: "limit.cpu", memoryBytes: "limit.memory", maxProcesses: "limit.processes" };
const capabilityName = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)*$/;
const maxCapabilities = 32;
const maxTimeoutMs = 3_600_000;
export const attemptTimeoutCapability = "sandbox.attempt-timeout";
export const attemptResourcesCapability = "sandbox.attempt-resources";

export function validSandboxTimeout(timeoutMs) {
  return Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= maxTimeoutMs;
}

export function validCapabilities(value) {
  return Array.isArray(value) && value.length <= maxCapabilities && new Set(value).size === value.length &&
    value.every(name => typeof name === "string" && name.length <= 64 && capabilityName.test(name));
}

export function profileCapabilities(profile, platform = process.platform, { attemptTimeout = false, attemptResources = false } = {}) {
  const names = [platform === "linux" ? "sandbox.bubblewrap" : "sandbox.seatbelt"];
  if (profile.modelBroker) names.push("model.broker");
  if (profile.implementationGroupPlan) names.push("implementation.group.plan");
  if (profile.runtimeCheckpoint) names.push("runtime.checkpoint");
  if (profile.reviewSession) names.push(reviewSessionCapability);
  if (profile.reviewWait) names.push(reviewWaitCapability);
  if (profile.reviewTranscript) names.push(reviewTranscriptCapability);
  if (profile.reviewSnapshotOnly) names.push("review.snapshot-only");
  if (profile.reviewGroundedSynthesis) names.push("review.grounded-synthesis");
  for (const [limit, name] of Object.entries(resourceCapabilities)) {
    if (profile.resources?.[limit] !== undefined) names.push(name);
  }
  names.push(...profile.capabilities ?? []);
  if (attemptTimeout && names.length < maxCapabilities) names.push(attemptTimeoutCapability);
  if (attemptResources && platform === "linux" && profile.resources && names.length < maxCapabilities) {
    names.push(attemptResourcesCapability);
  }
  return names;
}

function stringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && !item.includes("\0"));
}

function validResources(resources) {
  if (resources === null || typeof resources !== "object" || Array.isArray(resources)) return false;
  const fields = Object.entries(resources);
  return fields.length > 0 && fields.every(([key, value]) => Object.hasOwn(resourceMaximums, key) &&
    Number.isSafeInteger(value) && value >= 1 && value <= resourceMaximums[key]);
}

function validateResources(resources, name, platform) {
  if (resources === undefined) return;
  if (platform !== "linux") throw new Error(`Device profile resources require Linux cgroup v2: ${name}`);
  if (!validResources(resources)) {
    throw new Error(`Invalid Device profile resources: ${name}`);
  }
}

export function attemptResourceLimits(base, requested, required) {
  if (!required?.includes(attemptResourcesCapability)) {
    if (requested !== undefined) throw new Error("Central returned unnegotiated sandbox attempt resources");
    return;
  }
  if (!validResources(requested)) throw new Error("Central returned invalid sandbox attempt resources");
  const limits = Object.entries(requested);
  if (!base || limits.some(([key]) => !Object.hasOwn(base, key) || !required.includes(resourceCapabilities[key]))) {
    throw new Error("Central returned sandbox attempt resources without the required controllers");
  }
  return Object.fromEntries(limits.map(([key, value]) => [key, Math.min(base[key], value)]));
}

export async function loadProfiles(path, platform = process.platform) {
  const document = JSON.parse(await readFile(path, "utf8"));
  if (document === null || typeof document !== "object" || Array.isArray(document) || !Object.keys(document).length) {
    throw new Error("Device profiles must be a nonempty object");
  }
  const profiles = new Map();
  const supported = new Set(["argv", "timeoutMs", "runtimePathsFile", "runtimeDirs", "runtimeFiles", "modelBroker",
    "runtimeCheckpoint", "implementationGroupPlan", "reviewSession", "reviewWait", "reviewTranscript",
    "reviewSnapshotOnly", "reviewGroundedSynthesis", "deviceTimings", "resources", "capabilities"]);
  for (const [name, value] of Object.entries(document)) {
    const { argv, timeoutMs = 120_000, runtimePathsFile, runtimeDirs = [], runtimeFiles = [],
      modelBroker = false, runtimeCheckpoint = false, implementationGroupPlan = false,
      reviewSession = false, reviewWait = false, reviewTranscript = false, reviewSnapshotOnly = false,
      reviewGroundedSynthesis = false, deviceTimings = false,
      resources, capabilities = [] } = value ?? {};
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(name) ||
        !stringArray(argv) || !argv.length || !isAbsolute(argv[0]) ||
        !validSandboxTimeout(timeoutMs) ||
        typeof modelBroker !== "boolean" || typeof runtimeCheckpoint !== "boolean" ||
        typeof implementationGroupPlan !== "boolean" || (implementationGroupPlan && !modelBroker) ||
        typeof reviewSession !== "boolean" || (reviewSession && !modelBroker) ||
        typeof reviewWait !== "boolean" || (reviewWait && !reviewSession) ||
        typeof reviewTranscript !== "boolean" || (reviewTranscript && (!modelBroker || reviewSession)) ||
        typeof reviewSnapshotOnly !== "boolean" ||
        typeof reviewGroundedSynthesis !== "boolean" ||
        typeof deviceTimings !== "boolean" || (modelBroker && runtimeCheckpoint)) {
      throw new Error(`Invalid Device profile: ${name}`);
    }
    if (Object.keys(value).some((key) => !supported.has(key))) throw new Error(`Unsupported sandbox setting: ${name}`);
    validateResources(resources, name, platform);
    const profile = {
      modelBroker, runtimeCheckpoint, implementationGroupPlan, reviewSession, reviewWait,
      reviewTranscript, reviewSnapshotOnly, reviewGroundedSynthesis, resources, capabilities,
    };
    if (!validCapabilities(capabilities) || !capabilities.every(label => label.startsWith("toolchain.")) ||
        profileCapabilities(profile, platform).length > maxCapabilities) {
      throw new Error(`Invalid Device profile capabilities: ${name}`);
    }
    const manual = capabilities.length ? { capabilities } : {};
    const planning = implementationGroupPlan ? { implementationGroupPlan } : {};
    const persistence = { ...(runtimeCheckpoint && { runtimeCheckpoint }), ...(reviewSession && { reviewSession }),
      ...(reviewWait && { reviewWait }), ...(reviewTranscript && { reviewTranscript }),
      ...(reviewSnapshotOnly && { reviewSnapshotOnly }), ...(reviewGroundedSynthesis && { reviewGroundedSynthesis }) };
    if (!(await stat(argv[0])).isFile()) throw new Error(`Device profile executable must be a file: ${name}`);
    await access(argv[0], constants.X_OK);
    if (platform === "linux") {
      if (!stringArray(runtimeDirs) || !stringArray(runtimeFiles) || runtimeDirs.length || runtimeFiles.length ||
          typeof runtimePathsFile !== "string" || !isAbsolute(runtimePathsFile)) {
        throw new Error(`Linux profile requires a Nix runtime closure: ${name}`);
      }
      const paths = await readStoreClosure(runtimePathsFile);
      if (!paths.some((path) => argv[0] === path || argv[0].startsWith(path + "/"))) {
        throw new Error(`Profile executable is outside its Nix runtime closure: ${name}`);
      }
      profiles.set(name, { argv, timeoutMs, paths, modelBroker, deviceTimings, ...(resources && { resources }), ...manual, ...planning, ...persistence });
    } else {
      if (runtimePathsFile || !stringArray(runtimeDirs) || !runtimeDirs.every(isAbsolute) ||
          !stringArray(runtimeFiles) || !runtimeFiles.every(isAbsolute)) {
        throw new Error(`Invalid macOS runtime paths: ${name}`);
      }
      profiles.set(name, { argv, timeoutMs, runtimeDirs, runtimeFiles, modelBroker, deviceTimings, ...manual, ...planning, ...persistence });
    }
  }
  return profiles;
}

async function readStoreClosure(path) {
  const paths = (await readFile(path, "utf8")).trim().split("\n");
  if (paths.length > 500 || !paths.every((entry) => storePath.test(entry))) throw new Error("Invalid Nix runtime closure");
  return paths;
}

function linuxCommand(bwrap, profile, input, snapshot, resources) {
  const args = ["--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session",
    "--cap-drop", "ALL", "--clearenv", "--proc", "/proc", "--dev", "/dev",
    "--size", "67108864", "--tmpfs", "/work", "--chdir", "/work",
    "--setenv", "HOME", "/work", "--setenv", "TMPDIR", "/work", "--setenv", "LANG", "C",
    "--setenv", "PATH", profile.paths.map((path) => path + "/bin").join(":")];
  if (resources) args.push("--unshare-cgroup");
  for (const path of profile.paths) args.push("--ro-bind", path, path);
  if (input) args.push("--ro-bind", input.source, artifactPath, "--setenv", "PIKA_SANDBOX_INPUT", artifactPath);
  if (snapshot) args.push("--ro-bind", snapshot.source, snapshotPath, "--setenv", "PIKA_SANDBOX_SOURCE_SNAPSHOT", snapshotPath);
  return [bwrap, ...args, "--", ...profile.argv];
}

function macCommand(profile, input, snapshot) {
  const args = [macLauncher, "--cleanup-fd", "3", "--owner-fd", "4", "--timeout-ms", String(profile.timeoutMs)];
  for (const path of profile.runtimeDirs) args.push("--runtime-dir", path);
  for (const path of profile.runtimeFiles) args.push("--runtime-file", path);
  if (input) args.push("--artifact", input.source, input.digest);
  if (snapshot) args.push("--source-snapshot", snapshot.source, snapshot.digest);
  return [process.execPath, ...args, "--", ...profile.argv];
}

export async function createSandbox(state, env = process.env, signal = new AbortController().signal, resources) {
  signal.throwIfAborted();
  if (resources && process.platform !== "linux") throw new Error("Device sandbox resources require Linux cgroup v2");
  let command;
  let probe;
  if (process.platform === "linux") {
    const bwrap = env.PIKA_BWRAP ?? "";
    const executable = env.PIKA_SANDBOX_PROBE ?? "";
    if (!isAbsolute(bwrap) || !isAbsolute(executable) || !env.PIKA_SANDBOX_PROBE_CLOSURE) {
      throw new Error("Linux requires bubblewrap and a Nix sandbox probe");
    }
    const paths = await readStoreClosure(env.PIKA_SANDBOX_PROBE_CLOSURE);
    command = (profile, input, snapshot) => linuxCommand(bwrap, profile, input, snapshot, resources);
    probe = { argv: [executable], paths, timeoutMs: 5_000 };
  } else if (process.platform === "darwin") {
    command = macCommand;
    probe = { argv: ["/usr/bin/true"], runtimeDirs: [], runtimeFiles: [], timeoutMs: 5_000 };
  } else {
    throw new Error("No Device sandbox is available on this host");
  }
  signal.throwIfAborted();
  function launch(argv, timeout, lifetime, probeOnly, model, confirmScopeCleanup, checkpoint, attemptResources) {
    const execute = (scoped) => runProcess(scoped, timeout, lifetime, probeOnly, model, checkpoint);
    return resources ? resources.run(argv, execute, lifetime, confirmScopeCleanup, attemptResources) : execute(argv);
  }
  const result = await launch(command(probe), probe.timeoutMs, signal, true);
  signal.throwIfAborted();
  if (result.status !== 0 || result.reason) {
    const details = result.stderr.trim() || result.reason || `exit ${result.status}`;
    throw new Error(`Device sandbox startup check failed (${details})`);
  }

  const scratch = join(state, "attempts");
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  return async (profile, input, signal, model, confirmCleanup, fetchSource, checkpoint, attemptResources) => {
    if ((profile.resources || attemptResources !== undefined) && !resources) {
      throw new Error("Device profile requires a bounded sandbox");
    }
    const timings = {};
    let checkpointRecovery;
    let start = performance.timeOrigin + performance.now();
    function mark(phase) {
      const end = performance.timeOrigin + performance.now();
      timings[phase] = { startedAtMs: start, durationMs: end - start };
      start = end;
    }
    function resultWithTimings(result) {
      if (profile.deviceTimings) result.output.deviceTimings = timings;
      if (checkpointRecovery) result.output.checkpointRecovery = checkpointRecovery;
      return result;
    }
    const bytes = decodeArtifact(input);
    mark("verify");
    if (!bytes) {
      confirmCleanup?.();
      return resultWithTimings(failed("invalid_input_artifact"));
    }
    const snapshotDigest = input.sourceSnapshotSha256;
    if (snapshotDigest !== undefined && (typeof snapshotDigest !== "string" || !/^[a-f0-9]{64}$/.test(snapshotDigest))) {
      confirmCleanup?.();
      return resultWithTimings(failed("invalid_source_snapshot"));
    }
    const directory = await mkdtemp(join(scratch, "work-"));
    let terminated = true;
    mark("prepare");
    try {
      const source = join(directory, "artifact");
      await writeFile(source, bytes, { flag: "wx", mode: 0o400 });
      const snapshot = snapshotDigest && { source: join(directory, "source-snapshot"), digest: snapshotDigest };
      if (snapshot) {
        const error = await transferSource(snapshot, fetchSource, signal);
        if (error) return resultWithTimings(failed(error));
      }
      mark("transfer");
      const invocation = model ? { ...profile, argv: [...profile.argv, "--model-broker"] } : profile;
      const argv = command(invocation, { source, digest: input.artifact.sha256 }, snapshot);
      signal.throwIfAborted();
      terminated = false;
      const result = await launch(argv, profile.timeoutMs, signal, false, model, () => { terminated = true; }, checkpoint,
        attemptResources);
      if (!resources) terminated = result.terminated;
      checkpointRecovery = result.checkpointRecovery;
      signal.throwIfAborted();
      if (result.interrupted) throw result.interrupted;
      if (result.budgetDenial) {
        const { requiredNanoUsd } = result.budgetDenial;
        return resultWithTimings(requiredNanoUsd === null ? failed("model_budget_exceeded") : {
          state: "blocked", output: { reason: "model_budget_exceeded", requiredNanoUsd },
        });
      }
      if (result.reason || result.status !== 0 || result.commandFailed) {
        const failure = result.reason ? failed(result.reason) : failed("sandbox_command_failed", result.failureSessionId);
        const modelFailure = model?.setupFailure?.();
        if (modelFailure) failure.output.modelFailure = modelFailure;
        return resultWithTimings(failure);
      }
      let output;
      try { output = JSON.parse(result.stdout); }
      catch { return resultWithTimings(failed("invalid_output")); }
      if (output === null || typeof output !== "object" || Array.isArray(output)) return resultWithTimings(failed("invalid_output"));
      delete output.modelRecovery;
      delete output.checkpointRecovery;
      const recovery = model?.recovery?.();
      if (recovery) output.modelRecovery = recovery;
      return resultWithTimings({ state: "succeeded", output });
    } finally {
      await rm(directory, { force: true, recursive: true });
      if (terminated) confirmCleanup?.();
    }
  };
}

async function transferSource(snapshot, fetchSource, signal) {
  const transfer = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  try {
    const response = await fetchSource?.(snapshot.digest, transfer);
    if (!response?.ok || !response.body) {
      await response?.body?.cancel();
      return "source_snapshot_unavailable";
    }
    await stageInput(Readable.fromWeb(response.body), snapshot.source, snapshot.digest,
      { limit: sourceSnapshotLimit, signal: transfer });
  } catch (error) {
    signal.throwIfAborted();
    return error instanceof InputVerificationError ? "invalid_source_snapshot" : "source_snapshot_unavailable";
  }
}

function decodeArtifact(input) {
  const { content_base64: encoded, sha256 } = input?.artifact ?? {};
  if (typeof encoded !== "string" || encoded.length > 1_398_104 || typeof sha256 !== "string") return null;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > 1024 * 1024 || bytes.toString("base64") !== encoded ||
      createHash("sha256").update(bytes).digest("hex") !== sha256) return null;
  return bytes;
}

function failed(reason, sessionId) {
  return { state: "failed", output: { reason, ...(sessionId && { sessionId }) } };
}

async function runProcess([executable, ...args], timeoutMs, signal, probe = false, model, checkpoint) {
  const mac = process.platform === "darwin";
  const pipeLifetime = (model || checkpoint) && new AbortController();
  const child = spawn(executable, args, {
    cwd: dirname(executable), env: { LANG: "C" }, detached: true,
    stdio: [pipeLifetime ? "pipe" : "ignore", "pipe", probe ? "pipe" : "ignore", mac ? "pipe" : "ignore", mac ? "pipe" : "ignore"],
  });
  const chunks = [];
  let outputSize = 0;
  let stderr = "";
  let cleanupReceipt = "";
  let reason;
  let hardStop;
  let budgetDenial;
  let checkpointRecovery;
  let interrupted;
  function killGroup(signalName) {
    if (!child.pid) return;
    try { process.kill(-child.pid, signalName); }
    catch (error) { if (error.code !== "ESRCH") child.kill(signalName); }
  }
  function stop(cause) {
    if (reason) return;
    reason = cause;
    pipeLifetime?.abort();
    killGroup("SIGTERM");
    hardStop = setTimeout(() => killGroup("SIGKILL"), 500);
  }
  const abort = () => stop("cancelled");
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(() => stop("sandbox_timeout"), timeoutMs);
  child.stdin?.on("error", () => {});
  child.stdio[4]?.on("error", () => {});
  const exchange = model ? exchangeModelFrames(child, model, pipeLifetime.signal, maxOutput, (requiredNanoUsd) => {
    budgetDenial = { requiredNanoUsd };
  }) : checkpoint && exchangeCheckpointFrames(child, checkpoint, pipeLifetime.signal, maxOutput, (recovery) => {
    checkpointRecovery = recovery;
  });
  const pipeOutput = exchange?.then((output) => {
    if (budgetDenial) stop("model_budget_exceeded");
    return output;
  }, (error) => {
    if (error instanceof LeaseInterrupted) {
      interrupted = error;
      stop("checkpoint_transport_unavailable");
    } else {
      stop(budgetDenial ? "model_budget_exceeded" : checkpoint ? "invalid_checkpoint_protocol" : "invalid_model_protocol");
    }
    return { stdout: "" };
  });
  if (!pipeLifetime) child.stdout.on("data", (chunk) => {
    outputSize += chunk.length;
    if (outputSize > maxOutput) stop("output_limit");
    else chunks.push(chunk);
  });
  child.stderr?.on("data", (chunk) => { stderr = (stderr + chunk).slice(0, 2048); });
  child.stdio[3]?.on("data", (chunk) => { cleanupReceipt = (cleanupReceipt + chunk).slice(0, 2); });
  try {
    const { status, exitSignal } = await new Promise((resolve) => {
      child.once("error", () => { reason ??= "sandbox_unavailable"; });
      child.once("exit", (_status, exitSignal) => {
        child.stdio[4]?.destroy();
        if (mac && exitSignal) {
          for (const stream of child.stdio) stream?.destroy();
        }
      });
      child.once("close", (status, exitSignal) => {
        pipeLifetime?.abort();
        resolve({ status, exitSignal });
      });
    });
    const confirmedByLauncher = !exitSignal && cleanupReceipt === "1";
    const terminated = !child.pid || !mac || confirmedByLauncher;
    const output = pipeOutput && !signal.aborted ? await pipeOutput : { stdout: Buffer.concat(chunks).toString("utf8") };
    return { status, reason, stderr, budgetDenial, checkpointRecovery, interrupted, terminated, ...output };
  } finally {
    clearTimeout(timer);
    clearTimeout(hardStop);
    pipeLifetime?.abort();
    child.stdio[4]?.destroy();
    signal.removeEventListener("abort", abort);
  }
}
