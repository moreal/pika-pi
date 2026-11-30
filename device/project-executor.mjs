import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const states = new Map([
  ["queued", "queued"],
  ["delegated", "running"],
  ["reviewed", "running"],
  ["waiting", "waiting"],
  ["completed", "succeeded"],
  ["failed", "failed"],
  ["error", "failed"],
  ["cancelled", "cancelled"],
]);
const terminal = new Set(["succeeded", "failed", "cancelled"]);
const requestIdPattern = /^central-[0-9a-f]{32}$/;
const instancePattern = /^[0-9a-f]{32}$/;
const maxNanoUsd = 9_223_372_036_854_775_807n;
const taskIdPattern = /^implementation-[A-Za-z0-9._-]{1,113}$/;
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const digestPattern = /^[0-9a-f]{64}$/;
const reviewerAssignmentPattern = /^[a-z0-9][a-z0-9-]{0,39}$/;
const traceIdPattern = /^(?!0{32}$)[0-9a-f]{32}$/;
const traceParentPattern = /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}$/;
const implementationRoles = new Set(["operator", "implementation", "correctness", "tests"]);
const projectRoles = ["operator", "implementation", "reviewer"];
const skillNamePattern = /^[a-z0-9_-]{1,64}$/;
const sandboxTools = new Set(["read", "bash", "write", "edit", "webfetch"]);
const toolchainNamePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const webOriginPattern = /^https:\/\/([^:/]+)(?::([0-9]+))?\/?$/i;
const dnsLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const artifactNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const maxArtifactBytes = 64 * 1024;
const maxPollResponseBytes = 5 * 1024 * 1024;
const maxReviewSnapshotBytes = 32 * 1024 * 1024;
const maxVerificationArtifactBytes = 320 * 1024;
const maxRemoteReviewBytes = 1024 * 1024;
const snapshotTimeoutMs = 120_000;
const remoteReviewActive = new Set(["planning", "reviewing", "synthesizing", "cancelling", "awaiting-resume"]);
const remoteReviewTerminal = new Set(["completed", "partial", "failed", "cancelled"]);
const remoteReviewIdPattern = /^implementation-review-[a-f0-9]{32}$/;
const remoteReviewDenied = [400, 403, 413];
const maxImplementationSpans = 64;
const implementationToolNames = ["command", "edit", "read", "webfetch", "write"];
const pageSize = 100;

function origin(value, label, loopbackOnly, allowHttp) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid ${label} origin.`);
  }
  const loopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?$/.test(value);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (loopbackOnly ? !loopback : url.protocol !== "https:" && !(allowHttp && loopback))) {
    throw new Error(`Invalid ${label} origin.`);
  }
  return url.origin;
}

export async function projectExecutorConfig(env) {
  const project = env.PIKA_PROJECT_EXECUTOR_PROJECT;
  const executorId = env.PIKA_PROJECT_EXECUTOR_ID;
  if (typeof project !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(project) || project === "." || project === ".." ||
      typeof executorId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(executorId) ||
      executorId === "." || executorId === "..") {
    throw new Error("Invalid project or project executor identifier.");
  }
  const central = origin(env.PIKA_CENTRAL_URL, "Central", false,
    env.PIKA_PROJECT_EXECUTOR_ALLOW_LOOPBACK_HTTP === "1");
  const local = origin(env.PIKA_PROJECT_EXECUTOR_LOCAL_URL, "local service", true, false);
  if (central === local) throw new Error("Central and the local service need distinct origins.");
  let token;
  try {
    token = (await readFile(env.PIKA_PROJECT_EXECUTOR_TOKEN_FILE, "utf8")).trim();
  } catch {
    throw new Error("Could not read the project executor credential.");
  }
  if (!/^(?:pxe_)?[0-9a-fA-F]{64}$/.test(token)) throw new Error("Invalid project executor credential.");
  return { project, executorId, central, local, token };
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value, maxBytes) {
  return typeof value === "string" && Buffer.byteLength(value) <= maxBytes;
}

function natural(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function inputArtifacts(value, format) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) {
    throw new Error("Invalid project task input artifacts.");
  }
  const names = new Set();
  let bytes = 0;
  return value.map(artifact => {
    if (!object(artifact) || Object.keys(artifact).length !== 4) {
      throw new Error("Invalid project task input artifact.");
    }
    const { kind, name, sha256, content, bytes: declaredBytes } = artifact;
    if (kind !== "text" || typeof name !== "string" || !artifactNamePattern.test(name) ||
        names.has(name) || typeof sha256 !== "string" || !digestPattern.test(sha256)) {
      throw new Error("Invalid project task input artifact.");
    }
    names.add(name);
    if (format === "manifest") {
      if (!natural(declaredBytes) || declaredBytes === 0 || bytes + declaredBytes > maxArtifactBytes) {
        throw new Error("Invalid local task input artifact length.");
      }
      bytes += declaredBytes;
      return { kind, name, sha256, bytes: declaredBytes };
    }
    if (typeof content !== "string" || !content || content.includes("\0") || !content.isWellFormed()) {
      throw new Error("Invalid project task input artifact.");
    }
    bytes += Buffer.byteLength(content);
    if (bytes > maxArtifactBytes || createHash("sha256").update(content).digest("hex") !== sha256) {
      throw new Error("Project task input artifact exceeds its size limit or does not match its digest.");
    }
    return { kind, name, sha256, content };
  });
}

function taskRequest(value, project, artifactFormat = "content") {
  if (!object(value) || value.project !== project || typeof value.requestId !== "string" ||
      !requestIdPattern.test(value.requestId) || !Array.isArray(value.constraints) ||
      !Array.isArray(value.criteria)) {
    throw new Error("Invalid project task request.");
  }
  const { requestId, outcome, constraints, criteria } = value;
  const instructions = [outcome, ...constraints, ...criteria];
  if (instructions.some(entry => typeof entry !== "string" || !entry.trim()) ||
      instructions.reduce((bytes, entry) => bytes + Buffer.byteLength(entry), 0) > 16_384) {
    throw new Error("Invalid project task instructions.");
  }
  const artifacts = inputArtifacts(value.inputArtifacts, artifactFormat);
  const skills = projectSkills(value.skills);
  const sandbox = projectSandbox(value.sandbox);
  const followUp = value.followUp;
  if (followUp !== undefined && !object(followUp)) {
    throw new Error("Invalid previous implementation context.");
  }
  return { requestId, project, outcome, constraints, criteria,
    ...(artifacts.length ? { inputArtifacts: artifacts } : {}), ...(skills ? { skills } : {}),
    ...(sandbox ? { sandbox } : {}), ...(followUp ? { followUp } : {}) };
}

function projectSkills(value) {
  if (value === undefined) return;
  if (!object(value) || Object.keys(value).some(role => !projectRoles.includes(role))) {
    throw new Error("Invalid project task skill selection.");
  }
  const selected = {};
  for (const role of projectRoles) {
    if (!Object.hasOwn(value, role)) continue;
    const names = value[role];
    if (!Array.isArray(names) || names.length > 16 || new Set(names).size !== names.length ||
        names.some(name => typeof name !== "string" || !skillNamePattern.test(name))) {
      throw new Error("Invalid project task skill selection.");
    }
    selected[role] = names;
  }
  if (Object.keys(selected).length) return selected;
}

function sandboxOrigin(value) {
  if (!text(value, 270)) return;
  const authority = webOriginPattern.exec(value);
  if (!authority) return;
  const [, host, port] = authority;
  if (host.length > 253 || !host.includes(".") || host.split(".").some(label => !dnsLabelPattern.test(label)) ||
      (port !== undefined && (+port === 0 || +port > 65_535))) return;
  const url = URL.parse(value);
  if (url && !isIP(url.hostname)) return url.origin;
}

function sandboxList(value, maxEntries, canonical) {
  if (!Array.isArray(value) || value.length > maxEntries) return false;
  const keys = value.map(canonical);
  return keys.every(Boolean) && new Set(keys).size === keys.length;
}

function projectSandbox(value) {
  if (value === undefined) return;
  const invalid = () => new Error("Invalid project task sandbox policy.");
  const positiveLimit = (limit, maximum) => natural(limit) && limit > 0 && limit <= maximum;
  const resourceLimits = { cpuPercent: 100_000, memoryBytes: Number.MAX_SAFE_INTEGER, maxProcesses: 65_535 };
  const validators = {
    tools: list => sandboxList(list, sandboxTools.size, tool => sandboxTools.has(tool) && tool),
    workspace: mode => mode === "read-only" || mode === "write",
    network: mode => mode === "none" || mode === "allowlisted",
    webOrigins: list => sandboxList(list, 32, sandboxOrigin),
    toolchains: list => sandboxList(list, 16, name => typeof name === "string" && toolchainNamePattern.test(name) && name),
    timeoutMs: limit => positiveLimit(limit, 86_400_000),
  };
  if (!object(value) || Object.keys(value).some(role => !projectRoles.includes(role))) throw invalid();
  const sandbox = {};
  for (const role of projectRoles) {
    if (!Object.hasOwn(value, role)) continue;
    const input = value[role];
    if (!object(input) || Object.keys(input).some(key => key !== "resources" && !Object.hasOwn(validators, key))) {
      throw invalid();
    }
    const projected = {};
    for (const [key, valid] of Object.entries(validators)) {
      if (!Object.hasOwn(input, key)) continue;
      if (!valid(input[key])) throw invalid();
      projected[key] = input[key];
    }
    if (projected.network === "none" && projected.webOrigins?.length) throw invalid();
    if (Object.hasOwn(input, "resources")) {
      const limits = input.resources;
      if (!object(limits) || Object.keys(limits).some(key => !Object.hasOwn(resourceLimits, key))) throw invalid();
      const resources = {};
      for (const [key, maximum] of Object.entries(resourceLimits)) {
        if (!Object.hasOwn(limits, key)) continue;
        if (!positiveLimit(limits[key], maximum)) throw invalid();
        resources[key] = limits[key];
      }
      if (Object.keys(resources).length) projected.resources = resources;
    }
    if (Object.keys(projected).length) sandbox[role] = projected;
  }
  if (Object.keys(sandbox).length) return sandbox;
}

function taskManifest({ inputArtifacts, ...request }) {
  if (inputArtifacts) {
    request.inputArtifacts = inputArtifacts.map(({ kind, name, sha256, content }) => ({
      kind, name, sha256, bytes: Buffer.byteLength(content),
    }));
  }
  return request;
}

function taskAction(value) {
  if (value == null) return undefined;
  if (!object(value) || typeof value.id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(value.id)) {
    throw new Error("Invalid project task action.");
  }
  const { id, kind, questionId, answer } = value;
  if (kind === "cancel") return { id, kind };
  if (kind === "answer" && typeof questionId === "string" &&
      /^[A-Za-z0-9-]{1,100}$/.test(questionId) && text(answer, 16_384) && answer.trim()) {
    return { id, kind, questionId, answer };
  }
  throw new Error("Invalid project task action.");
}

async function readDocument(response, maxBytes, scope, format) {
  const invalid = `Invalid ${scope} ${format === "json" ? "JSON" : format} response.`;
  if (!response.body) throw new Error(invalid);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error("Body exceeds its limit.");
      chunks.push(value);
    }
    const content = Buffer.concat(chunks, bytes);
    return format === "json" ? JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content)) : content;
  } catch {
    await reader.cancel().catch(() => {});
    throw new Error(invalid);
  } finally {
    reader.releaseLock();
  }
}

function client(base, scope, signal, fetcher, trustedHeaders = {}) {
  return async (path, body, statuses = [200], maxBytes = 4 * 1024 * 1024, requestHeaders, format = "json") => {
    const raw = format !== "json";
    const headers = { accept: "application/json", ...trustedHeaders, ...requestHeaders };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response;
    try {
      response = await fetcher(base + path, {
        method: body === undefined ? "GET" : raw ? "PUT" : "POST",
        headers,
        body: body === undefined || raw ? body : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(format === "snapshot" ? snapshotTimeoutMs : 5_000)]),
      });
    } catch {
      throw new Error(`${scope} request did not complete.`);
    }
    if (!statuses.includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${scope} returned HTTP ${response.status}.`);
    }
    if (!response.ok || response.status === 204 || maxBytes === 0) {
      await response.body?.cancel().catch(() => {});
      return { status: response.status };
    }
    return { status: response.status, document: await readDocument(response, maxBytes, scope, format) };
  };
}

function phaseAndState(value) {
  if (!object(value) || !states.has(value.phase) || states.get(value.phase) !== value.state) {
    throw new Error("Invalid local task state.");
  }
  return { phase: value.phase, state: value.state };
}

function budgetHoldId(value) {
  return typeof value === "string" && value.length === 32 && instancePattern.test(value);
}

function localBudgetHold(detail) {
  const value = detail.budgetHold;
  if (value == null) return undefined;
  if (detail.state !== "waiting" || detail.question != null || !object(value) || !budgetHoldId(value.id)) {
    throw new Error("Invalid local model budget hold.");
  }
  const { id, requiredNanoUsd } = value;
  if (typeof requiredNanoUsd !== "string" || !/^(?:0|[1-9][0-9]{0,18})$/.test(requiredNanoUsd)) {
    throw new Error("Invalid local model budget hold.");
  }
  const amount = BigInt(requiredNanoUsd);
  if (amount.toString() !== requiredNanoUsd || amount > maxNanoUsd) {
    throw new Error("Invalid local model budget hold.");
  }
  return { id, requiredNanoUsd };
}

function localDetail(document, localId, manifest) {
  if (!object(document) || document.id !== localId || document.project !== manifest.project) {
    throw new Error("Local task identity does not match the Central request.");
  }
  const saved = taskRequest(document.taskRequest, manifest.project, "manifest");
  if (Object.keys(document.taskRequest).length !== Object.keys(saved).length ||
      JSON.stringify(saved) !== JSON.stringify(manifest)) {
    throw new Error("Local task identity does not match the Central request.");
  }
  phaseAndState(document);
  return { ...document, budgetHold: localBudgetHold(document) };
}

function verificationCheck(value, includeArtifact = false) {
  if (!object(value) || !text(value.id, 100) ||
      !["running", "interrupted", "passed", "failed", "timed_out"].includes(value.status) ||
      !natural(value.attempt) || value.attempt === 0 || !natural(value.startedAtMs) ||
      ![value.revision, value.resultTree].every(hash => typeof hash === "string" && shaPattern.test(hash)) ||
      typeof value.patchSha256 !== "string" || !digestPattern.test(value.patchSha256)) {
    throw new Error("Invalid local verification check.");
  }
  const { id, status, attempt, startedAtMs, revision, resultTree, patchSha256, durationMs, artifact } = value;
  const check = {
    id, status, attempt, startedAtMs, revision, resultTree, patchSha256,
    ...(natural(durationMs) ? { durationMs } : {}),
  };
  if (includeArtifact && artifact !== undefined) {
    if (!["passed", "failed", "timed_out"].includes(status) || !natural(durationMs) ||
        !object(artifact) || typeof artifact.sha256 !== "string" || !digestPattern.test(artifact.sha256) ||
        !natural(artifact.sizeBytes) || artifact.sizeBytes === 0 || artifact.sizeBytes > maxVerificationArtifactBytes) {
      throw new Error("Invalid local verification artifact reference.");
    }
    check.artifact = { sha256: artifact.sha256, sizeBytes: artifact.sizeBytes };
  }
  return check;
}

function implementationSpan(value) {
  if (!object(value)) return undefined;
  const { role, sessionId, startedAtMs, finishedAtMs, state } = value;
  if (!implementationRoles.has(role) || !terminal.has(state) ||
      typeof sessionId !== "string" || !/^[A-Za-z0-9-]{1,160}$/.test(sessionId) ||
      !natural(startedAtMs) || startedAtMs === 0 ||
      !natural(finishedAtMs) || finishedAtMs < startedAtMs) {
    return undefined;
  }
  const span = { role, sessionId, startedAtMs, finishedAtMs, state };
  for (const [field, maximum, names] of [
    ["toolSpans", 16, implementationToolNames],
    ["preparationSpans", 2, ["checkout", "apply_review_patch"]],
  ]) {
    if (!Array.isArray(value[field]) || value[field].length > maximum) continue;
    span[field] = value[field].flatMap(operation => {
      if (!object(operation)) return [];
      const { name, startedAtMs: start, finishedAtMs: end, state } = operation;
      if (!names.includes(name) || (state !== "succeeded" && state !== "failed") ||
          !natural(start) || !natural(end) || start < startedAtMs || end < start || end > finishedAtMs) return [];
      return [{ name, startedAtMs: start, finishedAtMs: end, state }];
    });
  }
  return span;
}

function implementationSessionId(value, runId, role) {
  const prefix = `${runId}-${role}-`;
  return typeof value === "string" && value.startsWith(prefix) && instancePattern.test(value.slice(prefix.length));
}

function implementationTimestamp(time) {
  return Number.isSafeInteger(time) && time > 0 && time < 10_000_000_000_000;
}

function implementationAttempt(value, runId) {
  const invalid = "Invalid local implementation attempt.";
  if (!object(value)) throw new Error(invalid);
  const { sessionId, role, slotId, startedAtMs, state, finishedAtMs, retryOf } = value;
  if (!implementationRoles.has(role) || !implementationSessionId(sessionId, runId, role) ||
      (slotId !== null && (typeof slotId !== "string" || !reviewerAssignmentPattern.test(slotId))) ||
      !implementationTimestamp(startedAtMs) || (state !== "running" && state !== "interrupted" && !terminal.has(state)) ||
      (state === "running" ? finishedAtMs !== null : !implementationTimestamp(finishedAtMs) || finishedAtMs < startedAtMs) ||
      (retryOf !== null && (retryOf === sessionId || !implementationSessionId(retryOf, runId, role)))) {
    throw new Error(invalid);
  }
  return { sessionId, role, slotId, startedAtMs, state, finishedAtMs, retryOf };
}

function implementationToolEvent(value, runId) {
  const invalid = "Invalid local implementation tool event.";
  const { sessionId, tool } = value;
  if (value.phase !== "delegated" || !object(tool) ||
      ![...implementationRoles].some(role => implementationSessionId(sessionId, runId, role))) {
    throw new Error(invalid);
  }
  const { name, state, startedAtMs, finishedAtMs } = tool;
  if (!implementationToolNames.includes(name) || (state !== "succeeded" && state !== "failed") ||
      !implementationTimestamp(startedAtMs) || !implementationTimestamp(finishedAtMs) || finishedAtMs < startedAtMs) {
    throw new Error(invalid);
  }
  return { sessionId, tool: { name, state, startedAtMs, finishedAtMs } };
}

function implementationReview(review, runId) {
  if (!object(review) || !["correctness", "tests"].includes(review.focus) ||
      typeof review.approved !== "boolean" || !text(review.reason, 16_384) ||
      typeof review.patchSha256 !== "string" || !digestPattern.test(review.patchSha256)) {
    throw new Error("Invalid local implementation review.");
  }
  const { focus, approved, reason, patchSha256, workflow, slot, sessionId } = review;
  const evidence = { focus, approved, reason, patchSha256 };
  if (workflow === undefined && slot === undefined && sessionId === undefined) return evidence;

  if (typeof workflow !== "string" || !reviewerAssignmentPattern.test(workflow) ||
      typeof slot !== "string" || !reviewerAssignmentPattern.test(slot) ||
      !implementationSessionId(sessionId, runId, focus)) {
    throw new Error("Invalid local implementation review assignment.");
  }
  return { ...evidence, workflow, slot, sessionId };
}

function implementationReviewPlan(value) {
  if (value === null) return null;
  const error = "Invalid local implementation review plan.";
  if (!object(value)) throw new Error(error);
  const { name, concurrency, slots } = value;
  if (typeof name !== "string" || !reviewerAssignmentPattern.test(name) ||
      !Array.isArray(slots) || slots.length < 2 || slots.length > 8 ||
      !natural(concurrency) || concurrency < 1 || concurrency > slots.length) {
    throw new Error(error);
  }
  const ids = new Set();
  const roles = new Set();
  const roster = slots.map(slot => {
    if (!object(slot) || typeof slot.id !== "string" || !reviewerAssignmentPattern.test(slot.id) ||
        ids.has(slot.id) || !["correctness", "tests"].includes(slot.role)) {
      throw new Error(error);
    }
    ids.add(slot.id);
    roles.add(slot.role);
    return { id: slot.id, role: slot.role };
  });
  if (roles.size !== 2) throw new Error(error);
  return { name, concurrency, slots: roster };
}

function observation(detail, includeVerificationArtifacts) {
  const result = phaseAndState(detail);
  if (detail.remoteReview?.state === "pending") result.remoteReviewRequested = true;
  if (detail.resumeProtected === true) result.resumeProtected = true;
  for (const key of ["commitSha", "revision", "resultTree", "patchSha256"]) {
    const value = detail[key];
    if (typeof value === "string" && (key === "patchSha256" ? digestPattern : shaPattern).test(value)) {
      result[key] = value;
    }
  }
  for (const key of ["startedAtMs", "finishedAtMs"]) {
    if (natural(detail[key])) result[key] = detail[key];
  }
  const application = detail.applicationStartedAtMs;
  if (terminal.has(result.state) && natural(application) &&
      result.startedAtMs <= application && application <= result.finishedAtMs) {
    result.applicationStartedAtMs = application;
  }
  if (typeof detail.traceId === "string" && traceIdPattern.test(detail.traceId)) {
    result.traceId = detail.traceId;
    const spans = detail.implementationSpans;
    if (Array.isArray(spans) && spans.length <= maxImplementationSpans) {
      const projected = spans.map(implementationSpan).filter(Boolean);
      if (projected.length) result.implementationSpans = projected;
    }
  }
  if (typeof detail.operatorSessionId === "string" && /^operator-[a-f0-9]{64}$/.test(detail.operatorSessionId)) {
    result.operatorSessionId = detail.operatorSessionId;
  }
  if (text(detail.resultDiff, 512 * 1024)) result.resultDiff = detail.resultDiff;
  const summary = typeof detail.implementationSummary === "string" ? detail.implementationSummary.trim() : "";
  if (result.patchSha256 && summary && text(summary, 16_384) && !summary.includes("\0")) {
    result.resultSummary = { patchSha256: result.patchSha256, markdown: summary };
  }
  if (text(detail.error, 16_384)) result.error = detail.error;
  if (detail.budgetHold) {
    result.budgetHold = detail.budgetHold;
  } else if (detail.state === "waiting") {
    const question = detail.question;
    if (!object(question) || typeof question.id !== "string" || !/^[A-Za-z0-9-]{1,100}$/.test(question.id) ||
        !text(question.question, 4_096) || !text(question.reason, 4_096)) {
      throw new Error("Invalid local clarification question.");
    }
    result.question = { id: question.id, question: question.question, reason: question.reason };
  }
  const plan = detail.implementationReviewPlan === undefined
    ? undefined : implementationReviewPlan(detail.implementationReviewPlan);
  if (plan !== undefined) result.implementationReviewPlan = plan;
  if (Array.isArray(detail.implementationReviews)) {
    const reviews = detail.implementationReviews.map(review => implementationReview(review, detail.id));
    if (plan === null && reviews.some(review => review.workflow !== undefined)) {
      throw new Error("Local implementation review evidence does not match the review plan.");
    }
    if (plan) {
      const remaining = new Map(plan.slots.map(slot => [slot.id, slot.role]));
      const sessions = new Set();
      for (const review of reviews) {
        if (review.workflow !== plan.name || remaining.get(review.slot) !== review.focus || sessions.has(review.sessionId)) {
          throw new Error("Local implementation review evidence does not match the review plan.");
        }
        remaining.delete(review.slot);
        sessions.add(review.sessionId);
      }
    }
    result.implementationReviews = reviews;
  }
  if (detail.implementationVerification != null) {
    const value = detail.implementationVerification;
    if (!object(value) || typeof value.policySha256 !== "string" || !digestPattern.test(value.policySha256) ||
        !Array.isArray(value.requiredChecks) || !value.requiredChecks.every(id => text(id, 100)) ||
        !Array.isArray(value.checks)) {
      throw new Error("Invalid local verification evidence.");
    }
    result.implementationVerification = {
      policySha256: value.policySha256,
      requiredChecks: value.requiredChecks,
      checks: value.checks.map(check => verificationCheck(check, includeVerificationArtifacts)),
    };
  }
  return result;
}

function remoteReviewReceipt(value) {
  const invalid = "Invalid Central remote review receipt.";
  if (!object(value) || typeof value.id !== "string" || !remoteReviewIdPattern.test(value.id)) {
    throw new Error(invalid);
  }
  const { id, phase, error, findingsOmitted } = value;
  if (remoteReviewActive.has(phase)) return;
  const findings = value.findings ?? [];
  if (!remoteReviewTerminal.has(phase) || !Array.isArray(findings) ||
      (error != null && !text(error, 16_384)) ||
      (findingsOmitted !== undefined && (!natural(findingsOmitted) || findingsOmitted === 0 || findingsOmitted > 0xffff_ffff))) {
    throw new Error(invalid);
  }
  const receipt = findings.map(finding => {
    if (!object(finding) || typeof finding.file !== "string" || !finding.file ||
        !natural(finding.line) || finding.line === 0 || finding.line > 0xffff_ffff ||
        typeof finding.evidence !== "string" || typeof finding.message !== "string" || !finding.message ||
        !["info", "warning", "error"].includes(finding.severity)) {
      throw new Error(invalid);
    }
    const { file, line, evidence, message, severity } = finding;
    return { file, line, evidence, message, severity };
  });
  return {
    id, phase, findings: receipt,
    ...(findingsOmitted === undefined ? {} : { findingsOmitted }),
    ...(error == null ? {} : { error }),
  };
}

async function syncRemoteReview(config, central, local, remotePath, privatePath, resume) {
  const headers = {
    "x-pika-executor-id": config.executorId,
    "x-pika-project-instance": config.localInstance,
  };
  const sendReceipt = receipt => local(`${privatePath}/remote-review`, receipt, [204, 409], 0, resume);
  const remote = await central(remotePath, undefined, [200, 404, 409], maxRemoteReviewBytes, headers);
  if (remote.status === 409) return;
  if (remote.status === 404) {
    const snapshot = await local(`${privatePath}/review-snapshot`, undefined,
      [200, 404, 409, ...remoteReviewDenied], maxReviewSnapshotBytes, resume, "snapshot");
    let status = snapshot.status;
    if (snapshot.status === 200) {
      const upload = await central(remotePath, snapshot.document, [200, 201, 409, ...remoteReviewDenied], 0, headers, "snapshot");
      status = upload.status;
    }
    if (remoteReviewDenied.includes(status)) {
      await sendReceipt({ phase: "failed", findings: [], error: "The prepared snapshot was rejected for remote review." });
    }
    return;
  }
  const receipt = remoteReviewReceipt(remote.document);
  if (receipt) await sendReceipt(receipt);
}

async function uploadVerificationArtifacts(config, checks, central, local, remotePath, privatePath, resume) {
  const references = new Map();
  for (const { artifact } of checks) {
    if (!artifact) continue;
    const { sha256, sizeBytes } = artifact;
    if (references.has(sha256) && references.get(sha256) !== sizeBytes) {
      throw new Error("Conflicting local verification artifact references.");
    }
    references.set(sha256, sizeBytes);
  }
  if (references.size && !resume) {
    throw new Error("Central project task verification evidence is missing its resume token.");
  }
  const headers = {
    "x-pika-executor-id": config.executorId,
    "x-pika-project-instance": config.localInstance,
  };
  for (const [sha256, sizeBytes] of references) {
    const suffix = `/verification-artifacts/${sha256}`;
    const { document: bytes } = await local(privatePath + suffix, undefined,
      [200], maxVerificationArtifactBytes, resume, "verification artifact");
    if (bytes.length !== sizeBytes || createHash("sha256").update(bytes).digest("hex") !== sha256) {
      throw new Error("Local verification artifact does not match its reference.");
    }
    await central(remotePath + suffix, bytes, [201, 204], 0, headers, "verification artifact");
  }
}

function eventPage(document, after, runId) {
  const latest = phaseAndState(document);
  if (!Array.isArray(document.events) || document.events.length > pageSize) {
    throw new Error("Invalid local task event page.");
  }
  const events = document.events.map(value => {
    const event = phaseAndState(value);
    if (!natural(value.cursor) || value.cursor <= after) {
      throw new Error("Invalid local task event cursor.");
    }
    after = event.cursor = value.cursor;
    if (value.kind === "implementation_attempt") {
      return { ...event, commitSha: null, error: null, kind: value.kind, attempt: implementationAttempt(value.attempt, runId) };
    }
    if (value.kind === "implementation_tool") {
      return { ...event, kind: value.kind, ...implementationToolEvent(value, runId) };
    }
    event.commitSha = typeof value.commitSha === "string" && shaPattern.test(value.commitSha) ? value.commitSha : null;
    event.error = text(value.error, 16_384) ? value.error : null;
    if (value.kind === "verification_progress") {
      event.kind = value.kind;
      event.verification = verificationCheck(value.verification);
    }
    if (value.kind === "review_progress") {
      if (!natural(value.resultsCompleted) || !natural(value.resultsFailed)) {
        throw new Error("Invalid local review progress.");
      }
      event.kind = value.kind;
      event.resultsCompleted = value.resultsCompleted;
      event.resultsFailed = value.resultsFailed;
    }
    return event;
  });
  return { latest, events };
}

async function syncTask(raw, config, central, local, prefix) {
  if (!object(raw) || typeof raw.id !== "string" || !taskIdPattern.test(raw.id) || !natural(raw.after)) {
    throw new Error("Invalid Central project task assignment.");
  }
  const { id, after, traceparent, resumeToken, resumeBudget } = raw;
  if (traceparent !== undefined && (typeof traceparent !== "string" || !traceParentPattern.test(traceparent))) {
    throw new Error("Invalid Central project task trace context.");
  }
  if (resumeToken !== undefined && (typeof resumeToken !== "string" || !digestPattern.test(resumeToken))) {
    throw new Error("Invalid Central project task resume token.");
  }
  if (resumeBudget !== undefined && !budgetHoldId(resumeBudget)) {
    throw new Error("Invalid Central project task budget resume.");
  }
  const tracing = traceparent === undefined ? undefined : { traceparent };
  const resume = resumeToken === undefined ? undefined : { "x-pika-project-resume-token": resumeToken };
  const request = taskRequest(raw.localRequest, config.project);
  if (request.skills !== undefined && !config.projectTaskSkills) {
    throw new Error("Local project service does not support Central task skill selection.");
  }
  if (request.sandbox !== undefined && !config.projectTaskSandbox) {
    throw new Error("Local project service does not support Central task sandbox policies.");
  }
  if (request.followUp !== undefined && !config.projectTaskFollowUp) {
    throw new Error("Local project service does not support implementation follow-ups.");
  }
  const manifest = taskManifest(request);
  const action = taskAction(raw.action);
  const localId = `task-${request.requestId}`;
  const path = `/v1/tasks/${localId}`;
  const privatePath = `/internal/project-tasks/${localId}`;
  const readDetail = statuses => local(privatePath, undefined, statuses, undefined, resume);
  const publish = fields => central(`${prefix}/${id}/sync`, {
    executorId: config.executorId, localInstance: config.localInstance, after, ...fields,
  }, [200, 204], 0);

  let current = await readDetail([200, 404]);
  if (current.status === 404) {
    if (after !== 0) throw new Error("Previously observed local task is missing.");
    if (action?.kind === "cancel") {
      current = await local(`${privatePath}/cancel-before-start`, request, [200, 202], undefined, { ...tracing, ...resume });
    } else {
      const admission = await local("/v1/tasks", request, [200, 202, 400, 404], 0, { ...tracing, ...resume });
      if (admission.status === 400 || admission.status === 404) {
        await publish({
          events: [],
          observation: {
            state: "failed",
            phase: "failed",
            error: "The configured project service rejected this task before admission.",
          },
          rejected: true,
        });
        return;
      }
      current = await readDetail();
    }
  }
  const detail = localDetail(current.document, localId, manifest);

  let actionId;
  if (action) {
    if (action.kind === "cancel" && detail.state === "cancelled") {
      actionId = action.id;
    } else {
      const body = action.kind === "cancel" ? {} : { questionId: action.questionId, answer: action.answer };
      const response = await local(`${path}/${action.kind}`, body, [200, 202, 409], 0, action.kind === "answer" ? resume : undefined);
      if (response.status !== 409) {
        const confirmed = localDetail((await readDetail()).document, localId, manifest);
        const applied = action.kind === "cancel"
          ? confirmed.state === "cancelled"
          : Array.isArray(confirmed.answers) && confirmed.answers.some(entry =>
            entry?.id === action.questionId && entry.answer === action.answer);
        if (!applied) throw new Error("Local action response did not confirm the action.");
        actionId = action.id;
      }
    }
  } else if (resumeBudget !== undefined && detail.budgetHold?.id === resumeBudget) {
    if (!resume) throw new Error("Central project task budget resume is missing its token.");
    await local(`${privatePath}/resume-budget`, { holdId: resumeBudget }, [200, 202, 409], 0, resume);
  }

  const response = await local(`${path}/events?after=${after}`);
  const { latest, events } = eventPage(response.document, after, localId);
  if (events.length === pageSize) {
    const firstTerminal = events.findIndex(event => terminal.has(event.state));
    const delivered = firstTerminal === -1 ? events : events.slice(0, firstTerminal);
    const last = delivered.at(-1);
    if (!last) throw new Error("Local terminal events exceed one page.");
    await publish({ events: delivered, observation: phaseAndState(last) });
    return;
  }

  const fresh = localDetail((await readDetail()).document, localId, manifest);
  if (fresh.phase !== latest.phase || fresh.state !== latest.state) return;
  if (fresh.state === "cancelled" && fresh.cleanupPending === true) return;
  const verificationArtifacts = config.verificationArtifacts && fresh.resumeProtected === true;
  const synchronized = observation(fresh, verificationArtifacts);
  if (verificationArtifacts && synchronized.implementationVerification) {
    await uploadVerificationArtifacts(config, synchronized.implementationVerification.checks,
      central, local, `${prefix}/${id}`, privatePath, resume);
  }
  await publish({
    events,
    observation: synchronized,
    ...(actionId ? { actionId } : {}),
  });
  if (action?.kind !== "cancel" && fresh.state === "running" && fresh.remoteReview?.state === "pending") {
    await syncRemoteReview(config, central, local, `${prefix}/${id}/remote-review`, privatePath, resume);
  }
}

export async function pollProjectExecutor(config, signal, { fetcher = fetch, report = console.error } = {}) {
  const central = client(config.central, "Central", signal, fetcher, { authorization: `Bearer ${config.token}` });
  const localClient = headers => client(config.local, "Local project service", signal, fetcher, headers);
  const { document: identity } = await localClient()("/internal/project-executor/identity", undefined, [200], 512);
  if (!object(identity) || identity.project !== config.project ||
      typeof identity.instanceId !== "string" || !instancePattern.test(identity.instanceId)) {
    throw new Error("Local project executor identity does not match the configured project.");
  }
  const localInstance = identity.instanceId;
  const projectTaskSkills = identity.projectTaskSkills === true;
  const projectTaskSandbox = identity.projectTaskSandbox === true;
  const projectTaskFollowUp = identity.projectTaskFollowUp === true;
  const local = localClient({ "x-pika-project-instance": localInstance });
  const prefix = `/v1/project-executor/${config.project}`;
  const capabilities = new URLSearchParams();
  if (projectTaskSkills) capabilities.set("projectTaskSkills", "true");
  if (projectTaskSandbox) capabilities.set("projectTaskSandbox", "true");
  if (projectTaskFollowUp) capabilities.set("projectTaskFollowUp", "true");
  const poll = capabilities.size ? `${prefix}/poll?${capabilities}` : `${prefix}/poll`;
  const { document } = await central(poll, {
    executorId: config.executorId, localInstance,
  }, [200], maxPollResponseBytes);
  if (!object(document) || !Array.isArray(document.tasks) || document.tasks.length > 100) {
    throw new Error("Invalid Central project task poll response.");
  }
  const syncConfig = {
    ...config, localInstance, projectTaskSkills, projectTaskSandbox, projectTaskFollowUp,
    verificationArtifacts: document.verificationArtifacts === true,
  };
  for (const task of document.tasks) {
    if (signal.aborted) break;
    try {
      await syncTask(task, syncConfig, central, local, prefix);
    } catch (error) {
      if (!signal.aborted) report(error.message);
    }
  }
}

async function main() {
  const config = await projectExecutorConfig(process.env);
  const controller = new AbortController();
  const { signal } = controller;
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  while (!signal.aborted) {
    try {
      await pollProjectExecutor(config, signal);
    } catch (error) {
      if (!signal.aborted) console.error(error.message);
    }
    await delay(750, undefined, { signal }).catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
