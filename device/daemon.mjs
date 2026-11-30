import { createHash, createHmac, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { link, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { parseLeaseKey, runLease } from "./lease.mjs";
import { openCleanupOutbox } from "./cleanup-outbox.mjs";
import { attemptResourceLimits, attemptTimeoutCapability, createSandbox, loadProfiles, profileCapabilities, validCapabilities, validSandboxTimeout } from "./sandbox.mjs";
import { ModelProbeError, checkDeviceModel, loadModelBroker } from "./model-broker.mjs";
import { reviewSessionCapability, reviewSessionClient, reviewTranscriptCapability, reviewTranscriptClient, runtimeCheckpointClient } from "./runtime-checkpoints.mjs";
import { createCgroups } from "../sandbox/cgroup.mjs";

const identifier = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/;
const tokenPattern = /^[0-9a-f]{64}$/i;

class DeviceAuthenticationRejected extends Error {
  constructor() {
    super("Central refused Device claims (HTTP 401)");
  }
}

function settings(env, enrollmentOnly) {
  const url = new URL(env.PIKA_CENTRAL_URL ?? "");
  const loopback = ["127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback && env.PIKA_DEVICE_ALLOW_LOOPBACK_HTTP === "1"))
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("PIKA_CENTRAL_URL must be an HTTPS origin");
  }
  const device = env.PIKA_DEVICE_ID ?? "";
  const capacity = Number(env.PIKA_DEVICE_CAPACITY ?? 1);
  const state = env.STATE_DIRECTORY ?? "";
  const profilesFile = env.PIKA_DEVICE_PROFILES_FILE ?? "";
  if (!identifier.test(device) || !Number.isInteger(capacity) || capacity < 1 || capacity > 256 || !isAbsolute(state)) {
    throw new Error("Device requires an ID, bounded capacity and an absolute state directory");
  }
  if (!enrollmentOnly && !isAbsolute(profilesFile)) {
    throw new Error("Device workers require an absolute profiles file");
  }
  const enrollmentFile = env.PIKA_ENROLLMENT_TOKEN_FILE ??
    (env.CREDENTIALS_DIRECTORY && join(env.CREDENTIALS_DIRECTORY, "enrollment-token"));
  return { url, device, capacity, state, profilesFile, enrollmentFile, enrollmentOnly };
}

async function storeFile(path, data, { replace = false } = {}) {
  const scratch = path + "." + randomBytes(12).toString("hex");
  const file = await open(scratch, "wx", 0o600);
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    if (replace) await rename(scratch, path);
    else {
      try { await link(scratch, path); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    const directory = await open(dirname(path), "r");
    try { await directory.sync(); }
    finally { await directory.close(); }
  } finally {
    await rm(scratch, { force: true });
  }
}

async function loadIdentity(config, create = true) {
  const path = join(config.state, "identity.json");
  const read = async () => JSON.parse(await readFile(path, "utf8"));
  let identity;
  try { identity = await read(); }
  catch (error) {
    if (error.code !== "ENOENT" || !create) throw error;
    await storeFile(path, JSON.stringify({ origin: config.url.origin, device: config.device, token: randomBytes(32).toString("hex") }));
    identity = await read();
  }
  if (identity.origin !== config.url.origin || identity.device !== config.device || !tokenPattern.test(identity.token) ||
      (identity.enrollmentDigest !== undefined && !tokenPattern.test(identity.enrollmentDigest))) {
    throw new Error("Saved Device identity does not match this Central and Device ID");
  }
  return identity;
}

async function request(base, endpoint, token, command, body, signal, readStatus, method = "POST") {
  const response = await fetch(new URL(endpoint + command, base), {
    method, redirect: "error", headers: {
      authorization: "Bearer " + token, "content-type": "application/json",
    }, body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
  });
  if (Array.isArray(readStatus) && readStatus.includes(response.status)) {
    return { status: response.status, body: await response.json().catch(() => undefined) };
  }
  if (response.status === readStatus) {
    return { status: response.status, body: await response.json() };
  }
  await response.body?.cancel();
  return { status: response.status };
}

async function reportSetup(config, identity, report, signal) {
  if (signal.aborted) return;
  try {
    const { status } = await request(config.url, `/v1/devices/${config.device}/`, identity.token, "setup-status", report, signal);
    if (![204, 404, 405].includes(status)) console.error(`Central did not accept the Device setup status (HTTP ${status}).`);
  } catch {
    if (!signal.aborted) console.error("Could not report Device setup status to Central.");
  }
}

async function checkAndReportModel(signal) {
  async function report(outcome, reason) {
    if (!process.env.PIKA_CENTRAL_URL || signal.aborted) return;
    try {
      const config = settings(process.env, true);
      const identity = await loadIdentity(config, false);
      await reportSetup(config, identity, { kind: "provider_check", outcome, reason }, signal);
    } catch {
      if (!signal.aborted) console.error("Could not read the enrolled Device identity for reporting the model check.");
    }
  }
  try {
    await checkDeviceModel(AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
  } catch (error) {
    await report("failed", error instanceof ModelProbeError ? error.reason : "unavailable");
    throw error;
  }
  await report("passed");
  console.log("Device model provider returned a response with usage.");
}

async function readEnrollment(config) {
  if (!config.enrollmentFile) return undefined;
  let enrollment;
  try { enrollment = (await readFile(config.enrollmentFile, "utf8")).trim(); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  if (!tokenPattern.test(enrollment)) throw new Error("Invalid enrollment token");
  return { token: enrollment, digest: createHash("sha256").update(Buffer.from(enrollment, "hex")).digest("hex") };
}

async function enroll(config, token, enrollment, signal) {
  const endpoint = `/v1/devices/${config.device}/`;
  const maxAttempts = 3;
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) await sleep(500 * (attempt - 1), undefined, { signal });
    let status;
    try {
      ({ status } = await request(config.url, endpoint, enrollment.token, "enroll", { credential: token }, signal));
    } catch (error) {
      if (signal.aborted || attempt === maxAttempts || !(error instanceof TypeError || error.name === "TimeoutError")) throw error;
      continue;
    }
    if (status === 204) return;
    if (attempt === maxAttempts || (status < 500 && status !== 408 && status !== 429)) {
      throw new Error(`Central refused Device enrollment (HTTP ${status})`);
    }
  }
}

async function replaceIdentity(config, identity) {
  await storeFile(join(config.state, "identity.json"), JSON.stringify(identity), { replace: true });
}

async function rotateIdentity(config, identity, enrollment, signal) {
  const keyPath = join(config.state, "rotation-key");
  await storeFile(keyPath, randomBytes(32));
  const key = await readFile(keyPath);
  if (key.length !== 32) throw new Error("Invalid Device rotation key");
  const token = createHmac("sha256", key)
    .update(JSON.stringify([config.url.origin, config.device, enrollment.digest])).digest("hex");
  const replacement = { ...identity, token, enrollmentDigest: enrollment.digest };
  await enroll(config, token, enrollment, signal);
  await replaceIdentity(config, replacement);
  return replacement;
}

async function enrollIfNeeded(config, identity, signal) {
  const marker = join(config.state, "enrolled");
  let enrolled = true;
  try { await readFile(marker); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    enrolled = false;
  }
  if (enrolled && !config.enrollmentOnly) return identity;
  const enrollment = await readEnrollment(config);
  if (enrolled && (!enrollment || identity.enrollmentDigest === enrollment.digest)) return identity;
  if (!enrollment) throw new Error("Device has no enrollment token file");
  if (enrolled || (identity.enrollmentDigest && identity.enrollmentDigest !== enrollment.digest)) {
    identity = await rotateIdentity(config, identity, enrollment, signal);
  } else {
    if (identity.enrollmentDigest === undefined) {
      identity = { ...identity, enrollmentDigest: enrollment.digest };
      await replaceIdentity(config, identity);
    }
    await enroll(config, identity.token, enrollment, signal);
  }
  await storeFile(marker, "");
  return identity;
}

function validateAssignment({ key, job, lease_for_ms: ttl }, sandboxes) {
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86_400_000 ||
      !key || !job || !identifier.test(job.id ?? "") || !identifier.test(job.project ?? "") ||
      key.job !== job.id || !sandboxes.has(job.profile)) {
    throw new Error("Central returned an invalid assignment");
  }
  const sandbox = sandboxes.get(job.profile);
  const required = job.required_capabilities;
  if (required !== undefined && (!validCapabilities(required) || !required.every(label => sandbox.capabilities.includes(label)))) {
    throw new Error("Central returned an assignment with unsupported profile capabilities");
  }
  const attemptResources = attemptResourceLimits(sandbox.profile.resources, job.input?.sandboxResources, required);
  const timeout = job.input?.sandboxTimeoutMs;
  if (required?.includes(attemptTimeoutCapability)) {
    if (!validSandboxTimeout(timeout)) throw new Error("Central returned an invalid sandbox attempt timeout");
    return { ...sandbox, attemptResources, profile: { ...sandbox.profile, timeoutMs: Math.min(sandbox.profile.timeoutMs, timeout) } };
  }
  if (timeout !== undefined) throw new Error("Central returned an unnegotiated sandbox attempt timeout");
  return attemptResources === undefined ? sandbox : { ...sandbox, attemptResources };
}

export async function work(config, worker, sandboxes, token, broker, recordCleanup, signal) {
  const endpoint = `/v1/devices/${config.device}/`;
  const claimRequest = { worker, profiles: [...sandboxes.keys()], capacity: config.capacity,
    profile_capabilities: Object.fromEntries([...sandboxes].map(([name, { capabilities }]) => [name, capabilities])),
  };
  const api = (command, body, lifetime, readStatus) =>
    request(config.url, endpoint, token, command, body, lifetime, readStatus);
  const put = async (command, body, lifetime, readModelRejection = false) => {
    const result = await request(config.url, endpoint, token, command, body, lifetime, readModelRejection ? [402, 404] : undefined, "PUT");
    return readModelRejection ? result : result.status;
  };
  while (!signal.aborted) {
    const sentAt = performance.now();
    let claim;
    try {
      claim = await api("claim", claimRequest, signal, 200);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof SyntaxError) throw new Error("Central returned invalid claim JSON");
    }

    if (claim?.status === 200) {
      const parsedKey = parseLeaseKey(claim.body?.key, config.device);
      const key = parsedKey?.worker === worker ? parsedKey : undefined;
      const assignment = { ...claim.body, key };
      let sandbox;
      let model;
      let checkpoint;
      try {
        sandbox = validateAssignment(assignment, sandboxes);
        model = sandbox.profile.modelBroker ? broker.forLease(assignment, put,
          (command, key, lifetime) => api(command, key, lifetime, 200)) : undefined;
        if (assignment.job.required_capabilities?.includes(reviewSessionCapability)) {
          if (!model || !sandbox.profile.reviewSession) throw new Error("Device profile cannot resume a review session");
          model = { ...model, reviewSession: reviewSessionClient(new URL(endpoint + "review-sessions", config.url), token, key) };
        }
        if (assignment.job.required_capabilities?.includes(reviewTranscriptCapability)) {
          if (!model || !sandbox.profile.reviewTranscript) throw new Error("Device profile cannot record a review transcript");
          const url = new URL(endpoint + "review-transcripts", config.url);
          model = { ...model, reviewTranscript: reviewTranscriptClient(url, token, key, model.containsProviderCredential) };
        }
        if (sandbox.profile.runtimeCheckpoint && assignment.job.required_capabilities?.includes("runtime.checkpoint")) {
          checkpoint = runtimeCheckpointClient(new URL(endpoint + "runtime-checkpoints", config.url), token, key);
        }
      } catch (error) {
        if (key) await recordCleanup(key);
        throw error;
      }
      await runLease({
        assignment, sentAt, shutdown: signal,
        execute: (job, lifetime, confirmCleanup) => sandbox.execute(sandbox.profile, job.input, lifetime, model, confirmCleanup,
          (digest, signal) => fetch(new URL(endpoint + "review-snapshots/" + digest, config.url), {
            method: "POST", redirect: "error", headers: {
              authorization: "Bearer " + token, "content-type": "application/json",
            }, body: JSON.stringify(assignment.key), signal,
          }), checkpoint, sandbox.attemptResources),
        renew: async (lifetime) => (await api("renew", assignment.key, lifetime)).status,
        complete: async (result, lifetime) => (await api("complete", { key: assignment.key, result }, lifetime)).status,
        recordCleanup,
      });
      continue;
    }
    const status = claim?.status;
    if (status === 401) throw new DeviceAuthenticationRejected();
    if (status && status < 500 && ![204, 408, 429].includes(status)) {
      throw new Error(`Central refused Device claims (HTTP ${status})`);
    }
    try { await sleep(status === 204 ? 350 : 1500, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }
}

async function openProfileSandboxes(profiles, state, env, signal) {
  const sandboxes = new Map();
  const byLimits = new Map();
  for (const [name, profile] of profiles) {
    const { resources } = profile;
    const key = resources && JSON.stringify([resources.cpuPercent, resources.memoryBytes, resources.maxProcesses]);
    if (!byLimits.has(key)) {
      const isolation = resources && await createCgroups(resources, env);
      byLimits.set(key, await createSandbox(state, env, signal, isolation));
    }
    const capabilities = profileCapabilities(profile, process.platform, { attemptTimeout: true, attemptResources: !!resources });
    sandboxes.set(name, { profile, execute: byLimits.get(key), capabilities });
  }
  return sandboxes;
}

async function notifyReady(env, signal) {
  const program = env.PIKA_DEVICE_SYSTEMD_NOTIFY;
  if (program === undefined) return;
  if (!isAbsolute(program) || !env.NOTIFY_SOCKET) throw new Error("Device systemd readiness requires an executable and notification socket");
  await new Promise((resolve, reject) => {
    execFile(program, ["--ready"], { env: { NOTIFY_SOCKET: env.NOTIFY_SOCKET }, signal, timeout: 5_000 }, (error) => {
      if (error) reject(new Error("Device could not notify systemd readiness", { cause: error }));
      else resolve();
    });
  });
}

const shutdown = new AbortController();
const stop = () => shutdown.abort();

async function main() {
  if (process.argv[2] === "--check-model") {
    await checkAndReportModel(shutdown.signal);
    return;
  }
  const config = settings(process.env, process.argv[2] === "--enroll-only");
  await mkdir(config.state, { recursive: true, mode: 0o700 });
  if (config.enrollmentOnly) {
    const identity = await enrollIfNeeded(config, await loadIdentity(config), shutdown.signal);
    await reportSetup(config, identity, { kind: "runtime", mode: "enrollment_only" }, shutdown.signal);
    return;
  }
  const profiles = await loadProfiles(config.profilesFile);
  const broker = await loadModelBroker(config.state);
  if (!broker && [...profiles.values()].some((profile) => profile.modelBroker)) {
    throw new Error("Metered Device profiles require PIKA_DEVICE_MODEL_CONFIG_FILE");
  }
  const sandboxes = await openProfileSandboxes(profiles, config.state, process.env, shutdown.signal);
  let identity = await enrollIfNeeded(config, await loadIdentity(config), shutdown.signal);
  const outbox = await openCleanupOutbox({ state: config.state, origin: config.url.origin, device: config.device });
  await notifyReady(process.env, shutdown.signal);
  await reportSetup(config, identity, { kind: "runtime", mode: "workers" }, shutdown.signal);
  try {
    await runWorkers(config, sandboxes, identity.token, broker, outbox, shutdown.signal);
  } catch (error) {
    if (!(error instanceof DeviceAuthenticationRejected) || shutdown.signal.aborted) throw error;
    const enrollment = await readEnrollment(config);
    if (!enrollment || identity.enrollmentDigest === enrollment.digest) throw error;
    identity = await rotateIdentity(config, identity, enrollment, shutdown.signal);
    await reportSetup(config, identity, { kind: "runtime", mode: "workers" }, shutdown.signal);
    await runWorkers(config, sandboxes, identity.token, broker, outbox, shutdown.signal);
  }
}

async function runWorkers(config, sandboxes, token, broker, outbox, shutdownSignal) {
  const workersLifetime = new AbortController();
  const signal = AbortSignal.any([shutdownSignal, workersLifetime.signal]);
  const endpoint = `/v1/devices/${config.device}/`;
  const delivery = outbox.deliver(async (key, signal) =>
    (await request(config.url, endpoint, token, "cleanup", key, signal)).status, signal);
  const workers = Array.from({ length: config.capacity }, (_, index) =>
    work(config, `worker-${index + 1}`, sandboxes, token, broker, outbox.record, signal));
  const tasks = [delivery, ...workers];
  try { await Promise.all(tasks); }
  finally {
    workersLifetime.abort();
    await Promise.allSettled(tasks);
  }
}

if (import.meta.main) {
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try { await main(); }
  catch (error) {
    if (error.name !== "AbortError") {
      console.error(`pika-pi-device: ${error.message}`);
      process.exitCode = 1;
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
