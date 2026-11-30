import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pollProjectExecutor, projectExecutorConfig } from "./project-executor.mjs";

const config = {
  project: "pika",
  executorId: "fixture-executor",
  central: "https://central.example",
  local: "http://127.0.0.1:3000",
  token: "c".repeat(64),
};
const localRequest = {
  requestId: `central-${"a".repeat(32)}`,
  project: config.project,
  outcome: "Fix an issue.",
  constraints: ["Keep the existing layout."],
  criteria: ["The issue is resolved."],
};
const id = "implementation-123";
const prefix = `/v1/project-executor/${config.project}`;
const localId = `task-${localRequest.requestId}`;
const taskPath = `/v1/tasks/${localId}`;
const privatePath = `/internal/project-tasks/${localId}`;
const instanceId = "f".repeat(32);
const revision = "a".repeat(40);
const resultTree = "b".repeat(40);
const patchSha256 = "c".repeat(64);
const commitSha = "d".repeat(40);
const namedReview = {
  focus: "correctness", approved: false, reason: "Handle empty results.", patchSha256,
  workflow: "release-check", slot: "verify-correctness", sessionId: `${localId}-correctness-${"e".repeat(32)}`,
};
const legacyReview = {
  focus: "tests", approved: true, reason: "A relevant regression test passed.", patchSha256,
};
const reviewPlan = {
  name: namedReview.workflow,
  concurrency: 1,
  slots: [{ id: "verify-tests", role: "tests" }, { id: namedReview.slot, role: namedReview.focus }],
};
const traceId = "a".repeat(32);
const traceparent = `00-${traceId}-${"b".repeat(16)}-01`;
const resumeToken = "e".repeat(64);
const hold = { id: "d".repeat(32), requiredNanoUsd: "9223372036854775807" };
const span = {
  role: "implementation",
  sessionId: `${localId}-implementation-${"c".repeat(32)}`,
  startedAtMs: 10,
  finishedAtMs: 15,
  state: "succeeded",
};
const event = (cursor, phase, state) => ({ cursor, phase, state, commitSha: null, error: null });
const inputArtifact = (name, content) => ({
  kind: "text",
  name,
  sha256: createHash("sha256").update(content).digest("hex"),
  content,
});
const artifactReference = ({ content, ...reference }) => ({ bytes: Buffer.byteLength(content), ...reference });
const detail = (phase, state, data = {}) => ({
  id: localId,
  project: config.project,
  kind: "implementation",
  taskRequest: localRequest,
  phase,
  state,
  internal: "never sent upstream",
  implementationSessions: [{ token: "private" }],
  ...data,
});

function fixture(handle, expectedResumeToken, localCapabilities = {}) {
  const calls = [];
  const errors = [];
  const fetcher = async (input, init) => {
    const url = new URL(input);
    const request = {
      path: url.pathname + url.search,
      method: init.method,
      body: Buffer.isBuffer(init.body) ? init.body : init.body ? JSON.parse(init.body) : undefined,
      authorization: init.headers.authorization,
      instance: init.headers["x-pika-project-instance"],
      executor: init.headers["x-pika-executor-id"],
      contentType: init.headers["content-type"],
      traceparent: init.headers.traceparent,
      resumeToken: init.headers["x-pika-project-resume-token"],
    };
    calls.push(request);
    assert.equal(init.redirect, "error");
    assert.equal(url.origin, request.path.startsWith(prefix) ? config.central : config.local);
    assert.equal(request.authorization, request.path.startsWith(prefix) ? `Bearer ${config.token}` : undefined);
    if (request.path !== "/v1/tasks" && !request.path.endsWith("/cancel-before-start")) {
      assert.equal(request.traceparent, undefined);
    }
    if (request.path === "/v1/tasks" || request.path === privatePath || request.path === `${taskPath}/answer` ||
        request.path === `${privatePath}/cancel-before-start` || request.path === `${privatePath}/review-snapshot` ||
        request.path === `${privatePath}/remote-review` || request.path === `${privatePath}/resume-budget` ||
        request.path.startsWith(`${privatePath}/verification-artifacts/`)) {
      assert.equal(request.resumeToken, expectedResumeToken);
    } else {
      assert.equal(request.resumeToken, undefined);
    }
    if (request.path === "/internal/project-executor/identity") {
      assert.equal(request.instance, undefined);
      return Response.json({ project: config.project, instanceId, ...localCapabilities });
    }
    if (request.path.startsWith(prefix) &&
        (request.path.endsWith("/remote-review") || request.path.startsWith(`${prefix}/${id}/verification-artifacts/`))) {
      assert.equal(request.instance, instanceId);
      assert.equal(request.executor, config.executorId);
    } else if (request.path.startsWith(prefix)) {
      assert.equal(request.instance, undefined);
      assert.equal(request.body.localInstance, instanceId);
    } else {
      assert.equal(request.instance, instanceId);
    }
    const reply = await handle(request);
    if (reply instanceof Response) return reply;
    if (typeof reply === "number") return new Response(null, { status: reply });
    return Response.json(reply);
  };
  return { calls, errors, run: () => pollProjectExecutor(config, new AbortController().signal, {
    fetcher, report: error => errors.push(error),
  }) };
}

const remotePath = `${prefix}/${id}/remote-review`;
const remoteId = `implementation-review-${"b".repeat(32)}`;
const snapshotPath = `${privatePath}/review-snapshot`;
const receiptPath = `${privatePath}/remote-review`;
const remoteSnapshot = Buffer.from('{"patch":"+Example\u000A"}\n');
const remoteFinding = {
  file: "example", line: 1, severity: "warning", message: "Check the boundary.", evidence: "+Example",
};

const proofBytes = Buffer.from('{"execution":{"stdout":"fixture only — not task metadata"},"version":1}\n');
const proofReference = {
  sha256: createHash("sha256").update(proofBytes).digest("hex"),
  sizeBytes: proofBytes.length,
};
const localProof = `${privatePath}/verification-artifacts/${proofReference.sha256}`;
const centralProof = `${prefix}/${id}/verification-artifacts/${proofReference.sha256}`;
const verificationCheck = {
  id: "test", status: "passed", attempt: 1, startedAtMs: 10, durationMs: 2,
  revision, resultTree, patchSha256,
};

function verificationFixture({
  supported = true, resumeProtected = true, artifact = proofReference, body = proofBytes, upload, token = resumeToken,
} = {}) {
  const check = { ...verificationCheck, artifact };
  return fixture(request => {
    if (request.path === `${prefix}/poll`) {
      return {
        tasks: [{ id, after: 0, localRequest, ...(token === null ? {} : { resumeToken: token }) }],
        ...(supported ? { verificationArtifacts: true } : {}),
      };
    }
    if (request.path === privatePath) {
      return detail("completed", "succeeded", {
        commitSha, resumeProtected,
        implementationVerification: { policySha256: patchSha256, requiredChecks: ["test"], checks: [check] },
      });
    }
    if (request.path === `${taskPath}/events?after=0`) {
      return { phase: "completed", state: "succeeded", events: [
        { ...event(1, "delegated", "running"), kind: "verification_progress", verification: check },
        event(2, "completed", "succeeded"),
      ] };
    }
    if (request.path === localProof) return new Response(body);
    if (request.path === centralProof) return upload?.(request) ?? 201;
    assert.equal(request.path, `${prefix}/${id}/sync`);
    return 204;
  }, token ?? undefined);
}

test("uploads verified artifact bytes before synchronizing task evidence and retries a refused upload", async () => {
  let uploads = 0;
  const bridge = verificationFixture({ upload(request) {
    assert.equal(request.method, "PUT");
    assert.equal(request.contentType, "application/json");
    assert.deepEqual(request.body, proofBytes);
    return ++uploads === 1 ? 503 : 204;
  } });
  await bridge.run();
  assert.deepEqual(bridge.errors, ["Central returned HTTP 503."]);
  assert.equal(bridge.calls.some(request => request.path.endsWith("/sync")), false);
  await bridge.run();
  assert.equal(bridge.errors.length, 1);
  assert.deepEqual(bridge.calls.slice(-3).map(({ path, method }) => [path, method]), [
    [localProof, "GET"], [centralProof, "PUT"], [`${prefix}/${id}/sync`, "POST"],
  ]);
  const { body } = bridge.calls.at(-1);
  assert.deepEqual(body.observation.implementationVerification.checks, [{ ...verificationCheck, artifact: proofReference }]);
  assert.deepEqual(body.events[0].verification, verificationCheck);
  assert.equal(JSON.stringify(body).includes("fixture only"), false);
});

test("omits artifact transfers for older Central versions and unprotected legacy local tasks", async () => {
  for (const options of [{ supported: false }, { resumeProtected: false }]) {
    const bridge = verificationFixture({ ...options, artifact: { malformed: true } });
    await bridge.run();
    assert.deepEqual(bridge.errors, []);
    assert.equal(bridge.calls.some(request => request.path.includes("/verification-artifacts/")), false);
    const { body } = bridge.calls.at(-1);
    assert.deepEqual(body.observation.implementationVerification.checks, [verificationCheck]);
    assert.deepEqual(body.events[0].verification, verificationCheck);
  }
});

test("does not synchronize an unverifiable artifact or fetch it without its resume token", async () => {
  for (const [options, error] of [
    [{ body: Buffer.alloc(proofBytes.length, 65) }, "Local verification artifact does not match its reference."],
    [{ body: Buffer.alloc(320 * 1024 + 1) }, "Invalid Local project service verification artifact response."],
    [{ artifact: { ...proofReference, sizeBytes: proofBytes.length + 1 } }, "Local verification artifact does not match its reference."],
    [{ token: null }, "Central project task verification evidence is missing its resume token."],
  ]) {
    const bridge = verificationFixture(options);
    await bridge.run();
    assert.deepEqual(bridge.errors, [error]);
    assert.equal(bridge.calls.some(request => request.path === centralProof || request.path.endsWith("/sync")), false);
  }
});

test("starts remote review only after local synchronization and sends bounded opaque bytes and a terminal receipt", async () => {
  let remotePhase;
  let state = "pending";
  let synced = false;
  let receipts = 0;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      synced = false;
      return { tasks: [{ id, after: 1, localRequest, resumeToken }] };
    }
    if (request.path === privatePath) {
      return detail("delegated", "running", { remoteReview: { state, privateNotes: "local only" } });
    }
    if (request.path === `${taskPath}/events?after=1`) {
      return { phase: "delegated", state: "running", events: [] };
    }
    if (request.path === `${prefix}/${id}/sync`) {
      const expected = { phase: "delegated", state: "running" };
      if (state === "pending") expected.remoteReviewRequested = true;
      assert.deepEqual(request.body.observation, expected);
      synced = true;
      return 204;
    }
    assert.equal(synced, true);
    if (request.path === remotePath && request.method === "GET") {
      if (!remotePhase) return 404;
      if (remotePhase === "awaiting-resume") return { id: remoteId, phase: remotePhase };
      return {
        id: remoteId, phase: remotePhase, findings: [{ ...remoteFinding, trace: "private" }],
        findingsOmitted: 2, extra: "private",
      };
    }
    if (request.path === snapshotPath) {
      assert.equal(request.method, "GET");
      return new Response(remoteSnapshot, { headers: { "content-type": "application/json" } });
    }
    if (request.path === remotePath) {
      assert.equal(request.method, "PUT");
      assert.equal(request.contentType, "application/json");
      assert.deepEqual(request.body, remoteSnapshot);
      remotePhase = "planning";
      return { id: remoteId, phase: "awaiting-resume" };
    }
    assert.equal(request.path, receiptPath);
    assert.equal(request.method, "POST");
    assert.deepEqual(request.body, { id: remoteId, phase: "partial", findings: [remoteFinding], findingsOmitted: 2 });
    if (++receipts === 1) return 409;
    state = "received";
    return 204;
  }, resumeToken);
  await bridge.run();
  await bridge.run();
  remotePhase = "awaiting-resume";
  await bridge.run();
  assert.equal(receipts, 0);
  remotePhase = "partial";
  await bridge.run();
  assert.equal(receipts, 1);
  await bridge.run();
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.deepEqual(bridge.calls.filter(request => request.path === remotePath).map(request => request.method),
    ["GET", "PUT", "GET", "GET", "GET", "GET"]);
  assert.equal(bridge.calls.filter(request => request.path === snapshotPath).length, 1);
  assert.equal(receipts, 2);
});

test("does not start remote review after failed synchronization, partial event pages or concurrent cancellation", async () => {
  let mode;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      const action = mode === "cancel" ? { id: "cancel-1", kind: "cancel" } : undefined;
      return { tasks: [{ id, after: 0, localRequest, action }] };
    }
    if (request.path === privatePath) return detail("delegated", "running", { remoteReview: { state: "pending" } });
    if (request.path === `${taskPath}/cancel`) return 409;
    if (request.path === `${taskPath}/events?after=0`) {
      const events = mode === "partial" ? Array.from({ length: 100 }, (_, index) =>
        event(index + 1, "delegated", "running")) : [];
      return { phase: "delegated", state: "running", events };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    assert.equal(request.body.observation.remoteReviewRequested, mode === "partial" ? undefined : true);
    return mode === "sync-failure" ? 409 : 204;
  });
  for (mode of ["sync-failure", "partial", "cancel"]) await bridge.run();
  assert.deepEqual(bridge.errors, ["Central returned HTTP 409."]);
  assert.equal(bridge.calls.some(request => [remotePath, snapshotPath, receiptPath].includes(request.path)), false);
});

test("rejects oversized manifests and malformed receipts without dispatching them", async () => {
  let remote;
  let cancelled = false;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest }] };
    if (request.path === privatePath) return detail("delegated", "running", { remoteReview: { state: "pending" } });
    if (request.path === `${taskPath}/events?after=0`) return { phase: "delegated", state: "running", events: [] };
    if (request.path === `${prefix}/${id}/sync`) return 204;
    if (request.path === remotePath && request.method === "GET") return remote;
    assert.equal(request.path, snapshotPath);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(32 * 1024 * 1024 + 1)); },
      cancel() { cancelled = true; },
    }));
  });
  for (remote of [
    404,
    { id: "unrelated-review", phase: "completed" },
    { id: remoteId, phase: "completed", findings: [{ ...remoteFinding, line: 0 }] },
    ...[0, -1, 1.5, "3", null, 0x1_0000_0000].map(findingsOmitted => ({ id: remoteId, phase: "completed", findingsOmitted })),
  ]) await bridge.run();
  assert.equal(cancelled, true);
  assert.deepEqual(bridge.errors, [
    "Invalid Local project service snapshot response.",
    ...Array(8).fill("Invalid Central remote review receipt."),
  ]);
  assert.equal(bridge.calls.some(request => request.method === "PUT" || request.path === receiptPath), false);
});

test("forwards only a fixed failure for permanent snapshot denials and retries conflicts or errors", async () => {
  let snapshot;
  let upload;
  const receipts = [];
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest, resumeToken }] };
    if (request.path === privatePath) return detail("delegated", "running", { remoteReview: { state: "pending" } });
    if (request.path === `${taskPath}/events?after=0`) return { phase: "delegated", state: "running", events: [] };
    if (request.path === `${prefix}/${id}/sync`) return 204;
    if (request.path === remotePath && request.method === "GET") return 404;
    if (request.path === snapshotPath) {
      return snapshot === 200 ? new Response(remoteSnapshot) : new Response("private snapshot error", { status: snapshot });
    }
    if (request.path === remotePath) {
      assert.equal(request.method, "PUT");
      assert.deepEqual(request.body, remoteSnapshot);
      return new Response("private upload error", { status: upload });
    }
    assert.equal(request.path, receiptPath);
    receipts.push(request.body);
    return 204;
  }, resumeToken);
  for ([snapshot, upload] of [
    [400], [403], [413], [200, 400], [200, 403], [200, 413],
    [404], [409], [200, 409], [500], [200, 503],
  ]) await bridge.run();
  assert.deepEqual(receipts, Array.from({ length: 6 }, () => ({
    phase: "failed", findings: [], error: "The prepared snapshot was rejected for remote review.",
  })));
  assert.deepEqual(bridge.errors, ["Local project service returned HTTP 500.", "Central returned HTTP 503."]);
});

test("applies only the exact local request and reconciles an admission whose response was lost", async () => {
  const operatorSpan = { ...span, role: "operator", sessionId: "task-central-operator-attempt" };
  const tool = { name: "command", startedAtMs: 11, finishedAtMs: 14, state: "succeeded" };
  const piTools = ["read", "webfetch", "write"].map(name => ({
    ...tool, name, state: name === "webfetch" ? "failed" : "succeeded",
  }));
  const preparation = { name: "checkout", startedAtMs: 10, finishedAtMs: 11, state: "succeeded" };
  let admitted = false;
  let published;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      assert.deepEqual(request.body, { executorId: config.executorId, localInstance: instanceId });
      return { tasks: [{ id, after: 0, traceparent, resumeToken, localRequest: { ...localRequest, command: ["ignored"] } }] };
    }
    if (request.path === "/v1/tasks") {
      assert.deepEqual(request.body, localRequest);
      assert.equal(request.traceparent, traceparent);
      assert.equal(request.resumeToken, resumeToken);
      admitted = true;
      throw new Error(`private local transport error ${resumeToken}`);
    }
    if (request.path === privatePath) {
      return admitted ? detail("completed", "succeeded", {
        resultDiff: "diff --git a/test b/test\n",
        implementationSummary: "  Updated the fixture.  ",
        commitSha, revision, resultTree, patchSha256,
        startedAtMs: 10,
        finishedAtMs: 20,
        applicationStartedAtMs: 18,
        traceId,
        resumeProtected: true,
        resumeToken,
        operatorSessionId: `operator-${"d".repeat(64)}`,
        operatorTurns: [{ answer: "never sent upstream" }],
        implementationSpans: [operatorSpan, {
          ...span, prompt: "never sent upstream", toolSpans: [
            { ...tool, command: "never sent upstream", output: "never sent upstream" },
            ...piTools.map(operation => ({ ...operation, input: "never sent upstream", output: "never sent upstream" })),
            { ...tool, finishedAtMs: 16 },
            { ...tool, name: "private tool" },
          ],
          preparationSpans: [
            { ...preparation, path: "never sent upstream" },
            { ...preparation, name: "private command" },
          ],
        }, { ...span, role: "admin" }],
        implementationReviews: [{ ...namedReview, sessionMessages: "never sent upstream" }],
        implementationReviewPlan: {
          ...reviewPlan,
          instructions: "never sent upstream",
          slots: reviewPlan.slots.map(slot => ({ ...slot, instructions: "never sent upstream" })),
        },
        implementationVerification: {
          policySha256: patchSha256,
          requiredChecks: ["check"],
          checks: [{
            id: "check", status: "passed", attempt: 1, startedAtMs: 10, durationMs: 3,
            revision, resultTree, patchSha256, output: "never sent upstream",
          }],
        },
      }) : 404;
    }
    if (request.path === `${taskPath}/events?after=0`) {
      return { phase: "completed", state: "succeeded", events: [
        event(1, "queued", "queued"),
        {
          ...event(2, "delegated", "running"), kind: "implementation_tool", sessionId: span.sessionId,
          tool: { ...piTools[0], path: "never sent upstream", output: "never sent upstream" },
        },
        { ...event(10, "completed", "succeeded"), commitSha },
      ] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    published = request.body;
    return 204;
  }, resumeToken);
  await bridge.run();
  assert.deepEqual(bridge.errors, ["Local project service request did not complete."]);
  assert.equal(published, undefined);
  await bridge.run();
  assert.equal(bridge.calls.filter(request => request.path === "/v1/tasks").length, 1);
  assert.equal(bridge.errors.length, 1);
  assert.equal(published.observation.state, "succeeded");
  assert.equal(published.observation.commitSha, commitSha);
  assert.deepEqual(published.observation.resultSummary, { patchSha256, markdown: "Updated the fixture." });
  assert.equal(published.observation.traceId, traceId);
  assert.equal(published.observation.resumeProtected, true);
  assert.equal(published.observation.operatorSessionId, `operator-${"d".repeat(64)}`);
  assert.deepEqual(published.observation.implementationSpans, [
    operatorSpan, { ...span, toolSpans: [tool, ...piTools], preparationSpans: [preparation] },
  ]);
  assert.equal(published.observation.applicationStartedAtMs, 18);
  assert.deepEqual(published.observation.implementationReviews, [namedReview]);
  assert.deepEqual(published.observation.implementationReviewPlan, reviewPlan);
  assert.equal(published.observation.implementationVerification.checks[0].status, "passed");
  assert.doesNotMatch(JSON.stringify(published), /never sent upstream|private|implementationSessions|operatorTurns/);
  assert.ok(!JSON.stringify(published).includes(resumeToken));
  assert.deepEqual(published.events.map(event => event.cursor), [1, 2, 10]);
  assert.deepEqual(published.events[1], {
    cursor: 2, phase: "delegated", state: "running", kind: "implementation_tool",
    sessionId: span.sessionId, tool: piTools[0],
  });
});

test("preserves review plan order before decisions and distinguishes a cleared plan from older detail", async () => {
  let plan;
  const plans = [];
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest }] };
    if (request.path === privatePath) {
      return detail("failed", "failed", {
        implementationReviewPlan: plan,
        ...(plan === undefined ? { implementationReviews: [{ ...legacyReview, private: "ignored" }, namedReview] } : {}),
        ...(plan === null ? { implementationReviews: [legacyReview] } : {}),
      });
    }
    if (request.path === `${taskPath}/events?after=0`) {
      return { phase: "failed", state: "failed", events: [event(1, "failed", "failed")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    plans.push(request.body.observation);
    return 204;
  });
  for (plan of [reviewPlan, null, undefined]) await bridge.run();
  const failed = { phase: "failed", state: "failed" };
  assert.deepEqual(plans, [
    { ...failed, implementationReviewPlan: reviewPlan },
    { ...failed, implementationReviewPlan: null, implementationReviews: [legacyReview] },
    { ...failed, implementationReviews: [legacyReview, namedReview] },
  ]);
  assert.deepEqual(bridge.errors, []);
});

test("rejects invalid plans and named decisions outside the supplied roster", async () => {
  let plan;
  let reviews;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest }] };
    if (request.path === privatePath) {
      return detail("reviewed", "running", { implementationReviewPlan: plan, implementationReviews: reviews });
    }
    assert.equal(request.path, `${taskPath}/events?after=0`);
    return { phase: "reviewed", state: "running", events: [event(1, "reviewed", "running")] };
  });
  for (plan of [
    { ...reviewPlan, concurrency: 0 },
    { ...reviewPlan, concurrency: 3 },
    { ...reviewPlan, concurrency: 1.5 },
    { ...reviewPlan, name: "Release" },
    { ...reviewPlan, slots: [reviewPlan.slots[0]] },
    { ...reviewPlan, slots: reviewPlan.slots.map(slot => ({ ...slot, id: "duplicate" })) },
    { ...reviewPlan, slots: reviewPlan.slots.map(slot => ({ ...slot, role: "tests" })) },
    { ...reviewPlan, slots: reviewPlan.slots.map(slot => ({ ...slot, id: "-invalid" })) },
  ]) await bridge.run();
  assert.equal(bridge.errors.length, 8);
  assert.ok(bridge.errors.every(error => /invalid local implementation review plan/i.test(error)));
  plan = reviewPlan;
  for (const change of [{ workflow: "another" }, { slot: reviewPlan.slots[0].id }, { slot: "missing" }]) {
    reviews = [{ ...namedReview, ...change }];
    await bridge.run();
  }
  for (reviews of [[namedReview, namedReview], [namedReview, legacyReview]]) await bridge.run();
  plan = { ...reviewPlan, slots: [...reviewPlan.slots, { id: "another-slot", role: namedReview.focus }] };
  reviews = [namedReview, { ...namedReview, slot: "another-slot" }];
  await bridge.run();
  plan = null;
  reviews = [namedReview];
  await bridge.run();
  assert.equal(bridge.errors.length, 15);
  assert.ok(bridge.errors.slice(8).every(error => /does not match the review plan/i.test(error)));
  assert.ok(bridge.calls.every(call => !call.path.endsWith("/sync")));
});

test("rejects incomplete or mismatched review assignment evidence before publishing", async () => {
  let review;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest }] };
    if (request.path === privatePath) {
      return detail("reviewed", "running", { implementationReviews: [review] });
    }
    assert.equal(request.path, `${taskPath}/events?after=0`);
    return { phase: "reviewed", state: "running", events: [event(1, "reviewed", "running")] };
  });
  for (const change of [
    { workflow: undefined }, { workflow: "Release" }, { slot: "-invalid" },
    { slot: "a".repeat(41) }, { sessionId: namedReview.sessionId.replace("-correctness-", "-tests-") },
    { sessionId: namedReview.sessionId.replace(localId, "task-other") },
  ]) {
    review = { ...namedReview, ...change };
    await bridge.run();
  }
  assert.equal(bridge.errors.length, 6);
  assert.ok(bridge.errors.every(error => /review assignment/i.test(error)));
  assert.ok(bridge.calls.every(call => !call.path.endsWith("/sync")));
});

test("authenticates detail reads before and after admitting a protected task", async () => {
  let admitted = false;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest, resumeToken }] };
    if (request.path === privatePath) return admitted ? detail("queued", "queued", { resumeProtected: true }) : 404;
    if (request.path === "/v1/tasks") {
      admitted = true;
      return 202;
    }
    if (request.path === `${taskPath}/events?after=0`) {
      return { phase: "queued", state: "queued", events: [event(1, "queued", "queued")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    assert.equal(request.body.observation.resumeProtected, true);
    return 204;
  }, resumeToken);
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(bridge.calls.filter(request => request.path === privatePath).length, 3);
  assert.equal(bridge.calls.at(-1).path, `${prefix}/${id}/sync`);
});

test("rejects noncanonical task trace contexts before dispatching", async () => {
  const invalid = [
    null,
    `00-${"0".repeat(32)}-${"b".repeat(16)}-01`,
    `00-${traceId}-${"0".repeat(16)}-01`,
    traceparent.toUpperCase(),
    traceparent.replace(/^00/, "01"),
    `${traceparent}\n`,
  ];
  const bridge = fixture(request => {
    assert.equal(request.path, `${prefix}/poll`);
    return { tasks: invalid.map(traceparent => ({ id, after: 0, traceparent, localRequest })) };
  });
  await bridge.run();
  assert.equal(bridge.calls.length, 2);
  assert.deepEqual(bridge.errors, invalid.map(() => "Invalid Central project task trace context."));
});

test("rejects present malformed resume tokens before dispatching", async () => {
  const invalid = [null, 12, "", resumeToken.slice(1), resumeToken.toUpperCase(), `${resumeToken}\n`];
  const bridge = fixture(request => {
    assert.equal(request.path, `${prefix}/poll`);
    return { tasks: invalid.map(resumeToken => ({ id, after: 0, localRequest, resumeToken })) };
  });
  await bridge.run();
  assert.equal(bridge.calls.length, 2);
  assert.deepEqual(bridge.errors, invalid.map(() => "Invalid Central project task resume token."));
});

test("synchronizes persisted tasks with absent or differing local traces and omits invalid span metadata", async () => {
  const legacyTraceId = "d".repeat(32);
  const observations = [];
  let telemetry;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 1, traceparent, localRequest }] };
    if (request.path === privatePath) return detail("reviewed", "running", telemetry);
    if (request.path === `${taskPath}/events?after=1`) {
      return { phase: "reviewed", state: "running", events: [event(2, "reviewed", "running")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    observations.push(request.body.observation);
    return 204;
  });
  for (telemetry of [
    {},
    { traceId: legacyTraceId, implementationSpans: [span] },
    { traceId, implementationSpans: [
      { ...span, sessionId: "private data" },
      { ...span, startedAtMs: 0 },
      { ...span, finishedAtMs: 9 },
      { ...span, finishedAtMs: Number.MAX_SAFE_INTEGER + 1 },
      { ...span, state: "running" },
    ] },
    { traceId, implementationSpans: Array(65).fill(span) },
    { traceId: "0".repeat(32), implementationSpans: [span] },
  ]) await bridge.run();
  assert.deepEqual(bridge.errors, []);
  const status = { phase: "reviewed", state: "running" };
  assert.deepEqual(observations, [
    status,
    { ...status, traceId: legacyTraceId, implementationSpans: [span] },
    { ...status, traceId },
    { ...status, traceId },
    status,
  ]);
});

test("preserves dispatched input and reconciles a metadata-only reply after reconnecting", async () => {
  const content = "assigned evidence 한글\r\n";
  const artifact = inputArtifact("evidence.txt", content);
  const assigned = { ...localRequest, inputArtifacts: [artifact] };
  const reference = artifactReference(artifact);
  let stored;
  let published;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest: assigned }] };
    if (request.path === privatePath) {
      return stored ? detail("queued", "queued", {
        taskRequest: { ...assigned, inputArtifacts: [stored] },
      }) : 404;
    }
    if (request.path === "/v1/tasks") {
      assert.deepEqual(request.body, assigned);
      stored = reference;
      throw new Error("Lost admission response.");
    }
    if (request.path === `${taskPath}/events?after=0`) {
      return { phase: "queued", state: "queued", events: [event(1, "queued", "queued")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    assert.equal(published, undefined);
    published = request.body;
    return 204;
  });

  await bridge.run();
  assert.deepEqual(bridge.errors, ["Local project service request did not complete."]);
  await bridge.run();
  assert.deepEqual(published.observation, { phase: "queued", state: "queued" });
  assert.doesNotMatch(JSON.stringify(published), /assigned evidence|inputArtifacts/);

  for (const change of [{ sha256: "0".repeat(64) }, { bytes: reference.bytes - 1 }]) {
    stored = { ...reference, ...change };
    const calls = bridge.calls.length;
    await bridge.run();
    assert.equal(bridge.errors.at(-1), "Local task identity does not match the Central request.");
    assert.deepEqual(bridge.calls.slice(calls).map(call => call.path), [
      "/internal/project-executor/identity", `${prefix}/poll`, privatePath,
    ]);
  }
});

test("rejects invalid artifacts before dispatching to the project", async () => {
  const valid = inputArtifact("evidence.txt", "source");
  const cases = [
    null,
    [{ ...valid, content: "tampered" }],
    [{ ...valid, content: "\uD800" }],
    [inputArtifact(valid.name, "source\0")],
    [{ ...valid, name: "../evidence.txt" }],
    [{ ...valid, format: "binary" }],
    [valid, valid],
    [valid, inputArtifact("multibyte.txt", "한".repeat(21_845))],
    Array.from({ length: 9 }, (_, index) => inputArtifact(`input-${index}.txt`, "text")),
  ];
  const bridge = fixture(request => {
    assert.equal(request.path, `${prefix}/poll`);
    return { tasks: cases.map(inputArtifacts => ({
      id, after: 0, localRequest: { ...localRequest, inputArtifacts },
    })) };
  });
  await bridge.run();
  assert.equal(bridge.calls.length, 2);
  assert.equal(bridge.errors.length, cases.length);
  assert.ok(bridge.errors.every(error => /input artifact/i.test(error)));
});

test("forwards independent role skill selections and normalizes the local receipt", async () => {
  const skills = { reviewer: [], implementation: ["verification", "small-patch"] };
  let stored;
  let assigned = { ...localRequest, skills };
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll?projectTaskSkills=true`) {
      assert.deepEqual(request.body, { executorId: config.executorId, localInstance: instanceId });
      return { tasks: [{ id, after: 0, localRequest: assigned }] };
    }
    if (request.path === privatePath) {
      return stored ? detail("queued", "queued", { taskRequest: stored }) : 404;
    }
    if (request.path === "/v1/tasks") {
      assert.deepEqual(request.body, assigned);
      stored = { ...localRequest, skills: { reviewer: [], implementation: skills.implementation } };
      return 202;
    }
    if (request.path === `${taskPath}/events?after=0`) {
      return { phase: "queued", state: "queued", events: [event(1, "queued", "queued")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    assert.deepEqual(request.body.observation, { phase: "queued", state: "queued" });
    return 204;
  }, undefined, { projectTaskSkills: true });

  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  stored.skills = { implementation: skills.implementation };
  await bridge.run();
  assert.deepEqual(bridge.errors, ["Local task identity does not match the Central request."]);

  assigned = { ...localRequest, skills: {} };
  stored = { ...localRequest };
  await bridge.run();
  assert.equal(bridge.errors.length, 1);
  assert.equal(bridge.calls.at(-1).path, `${prefix}/${id}/sync`);
});

test("rejects malformed role skill selections before contacting the project task endpoint", async () => {
  const selections = [null, { operator: null }, { tests: [] }, { reviewer: ["duplicate", "duplicate"] },
    { implementation: ["uppercase-Proof"] }, { operator: Array.from({ length: 17 }, (_, i) => `skill-${i}`) }];
  const bridge = fixture(request => {
    assert.equal(request.path, `${prefix}/poll?projectTaskSkills=true`);
    return { tasks: selections.map(skills => ({ id, after: 0, localRequest: { ...localRequest, skills } })) };
  }, undefined, { projectTaskSkills: true });
  await bridge.run();
  assert.equal(bridge.calls.length, 2);
  assert.deepEqual(bridge.errors, selections.map(() => "Invalid project task skill selection."));
});

test("does not request or dispatch skill overrides when the local identity lacks support", async () => {
  const bridge = fixture(request => {
    assert.equal(request.path, `${prefix}/poll`);
    assert.deepEqual(request.body, { executorId: config.executorId, localInstance: instanceId });
    return { tasks: [{ id, after: 0, localRequest: { ...localRequest, skills: { reviewer: [] } } }] };
  }, undefined, { projectTaskSkills: false });
  await bridge.run();
  assert.equal(bridge.calls.length, 2);
  assert.deepEqual(bridge.errors, ["Local project service does not support Central task skill selection."]);
});

test("forwards negotiated sandbox policies and reconciles their persisted request", async () => {
  const operator = { tools: [], workspace: "read-only" };
  const sandbox = {
    implementation: {
      resources: { maxProcesses: 25, cpuPercent: 50, memoryBytes: 16_777_216 },
      timeoutMs: 10_000,
      toolchains: ["ci-tools"],
      webOrigins: ["HTTPS://Docs.Example.test:443/"],
      network: "allowlisted",
      workspace: "write",
      tools: ["read", "edit", "bash"],
    },
    operator: { ...operator, resources: {} },
    reviewer: {},
  };
  const { implementation } = sandbox;
  const expected = { ...localRequest, sandbox: { operator, implementation } };
  let assigned = { ...localRequest, sandbox };
  let stored;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll?projectTaskSkills=true&projectTaskSandbox=true`) {
      assert.deepEqual(request.body, { executorId: config.executorId, localInstance: instanceId });
      return { tasks: [{ id, after: 0, localRequest: assigned }] };
    }
    if (request.path === privatePath) return stored ? detail("queued", "queued", { taskRequest: stored }) : 404;
    if (request.path === "/v1/tasks") {
      assert.deepEqual(request.body, expected);
      stored = { ...localRequest, sandbox: { implementation, operator } };
      return 202;
    }
    if (request.path === `${taskPath}/events?after=0`) {
      return { phase: "queued", state: "queued", events: [event(1, "queued", "queued")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    assert.deepEqual(request.body.observation, { phase: "queued", state: "queued" });
    return 204;
  }, undefined, { projectTaskSkills: true, projectTaskSandbox: true });

  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(bridge.calls.at(-1).path, `${prefix}/${id}/sync`);

  stored = { ...localRequest };
  await bridge.run();
  assert.deepEqual(bridge.errors, ["Local task identity does not match the Central request."]);
  assert.equal(bridge.calls.at(-1).path, privatePath);

  assigned = { ...localRequest, sandbox: { reviewer: { resources: {} } } };
  await bridge.run();
  assert.equal(bridge.errors.length, 1);
  assert.equal(bridge.calls.at(-1).path, `${prefix}/${id}/sync`);
});

test("rejects an assignment with sandbox restrictions without a negotiated sandbox capability", async () => {
  const bridge = fixture(request => {
    assert.equal(request.path, `${prefix}/poll?projectTaskSkills=true`);
    return { tasks: [{ id, after: 0, localRequest: { ...localRequest, sandbox: { operator: { network: "none" } } } }] };
  }, undefined, { projectTaskSkills: true, projectTaskSandbox: "true" });
  await bridge.run();
  assert.equal(bridge.calls.length, 2);
  assert.deepEqual(bridge.errors, ["Local project service does not support Central task sandbox policies."]);
});

test("rejects malformed sandbox fields before contacting the project task endpoint", async () => {
  const invalidRoles = [
    null, { skills: [] }, { tools: null }, { tools: ["read", "read"] }, { tools: ["exec"] },
    { workspace: "none" }, { network: "all" }, { toolchains: ["_internal"] },
    { toolchains: Array.from({ length: 17 }, (_, index) => `tool-${index}`) },
    { webOrigins: ["https://docs.example.test/a"] }, { webOrigins: ["https://127.0.0.1"] },
    { webOrigins: ["https://docs.example.test", "HTTPS://DOCS.EXAMPLE.TEST:443/"] },
    { network: "none", webOrigins: ["https://docs.example.test"] },
    { timeoutMs: 0 }, { timeoutMs: 86_400_001 }, { resources: null }, { resources: { diskBytes: 10 } },
    { resources: { cpuPercent: 100_001 } }, { resources: { memoryBytes: Number.MAX_SAFE_INTEGER + 1 } },
    { resources: { maxProcesses: 65_536 } },
  ];
  const policies = [null, [], { tests: {} }, ...invalidRoles.map(reviewer => ({ reviewer }))];
  const bridge = fixture(request => {
    assert.equal(request.path, `${prefix}/poll?projectTaskSandbox=true`);
    return { tasks: policies.map(sandbox => ({ id, after: 0, localRequest: { ...localRequest, sandbox } })) };
  }, undefined, { projectTaskSandbox: true });
  await bridge.run();
  assert.equal(bridge.calls.length, 2);
  assert.deepEqual(bridge.errors, policies.map(() => "Invalid project task sandbox policy."));
});

test("dispatches all eight tasks in a poll response expanded by JSON escaping", async () => {
  const control = "\u0001";
  const artifact = inputArtifact("evidence.txt", control.repeat(64 * 1024));
  const constraints = Array(16 * 1024 - 1).fill(control);
  const tasks = Array.from({ length: 8 }, (_, index) => ({
    id: `implementation-dense-${index}`,
    after: 0,
    localRequest: {
      ...localRequest,
      requestId: `central-${index.toString(16).padStart(32, "0")}`,
      outcome: control,
      constraints,
      criteria: [],
      inputArtifacts: [artifact],
    },
  }));
  assert.ok(Buffer.byteLength(JSON.stringify({ tasks })) > 4 * 1024 * 1024);

  const expected = new Map(tasks.map(task => [task.localRequest.requestId, task.localRequest]));
  const admitted = new Map();
  const published = [];
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks };
    if (request.path === "/v1/tasks") {
      assert.deepEqual(request.body, expected.get(request.body.requestId));
      admitted.set(`task-${request.body.requestId}`, {
        ...request.body, inputArtifacts: [artifactReference(artifact)],
      });
      return 202;
    }
    if (request.path.startsWith("/internal/project-tasks/")) {
      const id = request.path.split("/").at(-1);
      const taskRequest = admitted.get(id);
      return taskRequest ? detail("queued", "queued", { id, taskRequest }) : 404;
    }
    if (request.path.endsWith("/events?after=0")) {
      return { phase: "queued", state: "queued", events: [event(1, "queued", "queued")] };
    }
    assert.equal(request.path, `${prefix}/${tasks[published.length].id}/sync`);
    published.push(request.body.observation.state);
    return 204;
  });
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(admitted.size, 8);
  assert.deepEqual(published, Array(8).fill("queued"));
});

test("drains a full event page before publishing terminal state", async () => {
  const synced = [];
  const ownEvents = Array.from({ length: 102 }, (_, index) =>
    index === 101 ? event(index + 10, "completed", "succeeded") : event(index + 10, "reviewed", "running"),
  );
  const bridge = fixture(request => {
    const after = synced.at(-1)?.events.at(-1).cursor ?? 0;
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after, localRequest }] };
    if (request.path === privatePath) return detail("completed", "succeeded", { commitSha, implementationReviewPlan: reviewPlan });
    if (request.path === `${taskPath}/events?after=${after}`) {
      return {
        phase: "completed", state: "succeeded",
        events: ownEvents.filter(event => event.cursor > after).slice(0, 100),
      };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    assert.equal(request.body.after, after);
    synced.push(request.body);
    return 204;
  });
  await bridge.run();
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced[0].observation.state, "running");
  assert.equal(synced[0].observation.commitSha, undefined);
  assert.equal(synced[0].observation.implementationReviewPlan, undefined);
  assert.equal(synced[1].observation.state, "succeeded");
  assert.equal(synced[1].observation.commitSha, commitSha);
  assert.deepEqual(synced[1].observation.implementationReviewPlan, reviewPlan);
  assert.equal(synced.reduce((count, update) => count + update.events.length, 0), 102);
});

test("projects durable implementation attempts without advancing past a malformed event", async () => {
  const previous = `${localId}-tests-${"c".repeat(32)}`;
  const current = `${localId}-tests-${"d".repeat(32)}`;
  const began = { sessionId: previous, role: "tests", slotId: "regression", startedAtMs: 10,
    state: "running", finishedAtMs: null, retryOf: null };
  const interrupted = { ...began, state: "interrupted", finishedAtMs: 20 };
  const retried = { ...began, sessionId: current, startedAtMs: 21, retryOf: previous };
  const approved = { ...retried, state: "succeeded", finishedAtMs: 25 };
  const earlierOperator = { ...began, sessionId: `${localId}-operator-${"e".repeat(32)}`, role: "operator", slotId: null };
  const attempt = (cursor, value) => ({ ...event(cursor, "delegated", "running"), kind: "implementation_attempt", attempt: value });
  const ordinary = event(4, "queued", "queued");
  let localAttempt;
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 2, localRequest }] };
    if (request.path === privatePath) return detail("delegated", "running");
    if (request.path === `${taskPath}/events?after=2`) {
      return { phase: "delegated", state: "running", events: [ordinary, attempt(7, earlierOperator),
        attempt(9, began), attempt(11, interrupted), attempt(14, retried),
        { ...attempt(15, localAttempt), error: "private provider data", payload: "private details" }] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  });
  const invalid = [null, { ...approved, slotId: undefined }, { ...approved, slotId: "invalid/slot" },
    { ...approved, role: "reviewer" }, { ...approved, role: "correctness" }, { ...approved, sessionId: "private id" },
    { ...approved, startedAtMs: 0 }, { ...approved, startedAtMs: 0.5 }, { ...approved, finishedAtMs: 20 },
    { ...approved, finishedAtMs: 10_000_000_000_000 },
    { ...approved, finishedAtMs: Number.MAX_SAFE_INTEGER + 1 }, { ...approved, finishedAtMs: null },
    { ...approved, state: "running" }, { ...approved, state: "pending" }, { ...approved, retryOf: current },
    { ...approved, retryOf: `${localId}-operator-${"a".repeat(32)}` }, { ...approved, retryOf: undefined }];
  for (localAttempt of invalid) {
    await bridge.run();
    assert.equal(synced, undefined);
    assert.equal(bridge.errors.at(-1), "Invalid local implementation attempt.");
  }
  assert.equal(bridge.errors.length, invalid.length);

  localAttempt = { ...approved, prompt: "private prompt" };
  await bridge.run();
  assert.equal(bridge.errors.length, invalid.length);
  assert.equal(synced.after, 2);
  assert.deepEqual(synced.events, [ordinary, attempt(7, earlierOperator), attempt(9, began),
    attempt(11, interrupted), attempt(14, retried), attempt(15, approved)]);
});

test("reserves an unadmitted cancellation with the assignment's resume token", async () => {
  const artifact = inputArtifact("evidence.txt", "fixture input");
  const assigned = { ...localRequest, inputArtifacts: [artifact] };
  const manifest = { ...localRequest, inputArtifacts: [artifactReference(artifact)] };
  let tombstoned = false;
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      return { tasks: [{ id, after: 0, traceparent, resumeToken, localRequest: assigned, action: { id: "cancel-1", kind: "cancel" } }] };
    }
    if (request.path === privatePath) {
      return tombstoned ? detail("cancelled", "cancelled", { taskRequest: manifest, finishedAtMs: 20 }) : 404;
    }
    if (request.path === `/internal/project-tasks/${localId}/cancel-before-start`) {
      assert.deepEqual(request.body, assigned);
      assert.equal(request.traceparent, traceparent);
      tombstoned = true;
      return detail("cancelled", "cancelled", { taskRequest: manifest, finishedAtMs: 20 });
    }
    if (request.path === `${taskPath}/events?after=0`) {
      assert.equal(tombstoned, true);
      return { phase: "cancelled", state: "cancelled", events: [event(2, "cancelled", "cancelled")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  }, resumeToken);
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced.actionId, "cancel-1");
  assert.equal(synced.observation.state, "cancelled");
  assert.ok(!JSON.stringify(synced).includes(resumeToken));
  assert.equal(bridge.calls.some(request => request.path === "/v1/tasks"), false);
});

test("reports a cancellation only after the local worker finishes cleanup", async () => {
  let cleanupPending = true;
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      return { tasks: [{ id, after: 0, localRequest, action: { id: "cancel-1", kind: "cancel" } }] };
    }
    if (request.path === privatePath) {
      return detail("cancelled", "cancelled", {
        startedAtMs: 10, finishedAtMs: 20, applicationStartedAtMs: 15, cleanupPending,
      });
    }
    if (request.path === `${taskPath}/events?after=0`) {
      return { phase: "cancelled", state: "cancelled", events: [event(2, "cancelled", "cancelled")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  });
  await bridge.run();
  assert.equal(synced, undefined);
  cleanupPending = false;
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced.actionId, "cancel-1");
  assert.equal(synced.observation.state, "cancelled");
  assert.equal(synced.observation.applicationStartedAtMs, 15);
  assert.equal(synced.observation.cleanupPending, undefined);
});

test("acknowledges an answer only after the project service confirms it", async () => {
  let answered = false;
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      return { tasks: [{ id, after: 1, localRequest, resumeToken, action: {
        id: "answer-1", kind: "answer", questionId: "question-1", answer: "Use the current layout.",
      } }] };
    }
    if (request.path === privatePath) {
      return answered ? detail("queued", "queued", { resumeProtected: true, answers: [{ id: "question-1", answer: "Use the current layout." }] }) : detail("waiting", "waiting", {
        question: { id: "question-1", question: "Which layout?", reason: "Both are available." },
      });
    }
    if (request.path === `${taskPath}/answer`) {
      assert.deepEqual(request.body, { questionId: "question-1", answer: "Use the current layout." });
      assert.equal(request.resumeToken, resumeToken);
      answered = true;
      return detail("queued", "queued", { answers: [{ id: "question-1", answer: "Use the current layout." }] });
    }
    if (request.path === `${taskPath}/events?after=1`) {
      return { phase: "queued", state: "queued", events: [event(2, "queued", "queued")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  }, resumeToken);
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced.actionId, "answer-1");
  assert.equal(synced.observation.state, "queued");
  assert.equal(synced.observation.answers, undefined);
  assert.equal(synced.observation.resumeProtected, true);
  assert.ok(!JSON.stringify(synced).includes(resumeToken));
});

test("reports a budget hold without local cost or prompt details and ignores stale resume assignments", async () => {
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      return { tasks: [{ id, after: 1, localRequest, resumeToken, resumeBudget: "a".repeat(32) }] };
    }
    if (request.path === privatePath) {
      return detail("waiting", "waiting", {
        resumeProtected: true,
        budgetHold: { ...hold, prompt: "local prompt", providerCost: "private cost" },
      });
    }
    if (request.path === `${taskPath}/events?after=1`) {
      return { phase: "waiting", state: "waiting", events: [event(2, "waiting", "waiting")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  }, resumeToken);
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.deepEqual(synced.observation, { phase: "waiting", state: "waiting", resumeProtected: true, budgetHold: hold });
  assert.equal(bridge.calls.some(request => request.path.endsWith("/resume-budget")), false);
});

test("rejects invalid hold amounts or incompatible states before attempting a resume", async () => {
  const invalidHolds = [
    ...[-1, "01", "+1", "1\n", "9223372036854775808"].map(requiredNanoUsd =>
      detail("waiting", "waiting", { budgetHold: { ...hold, requiredNanoUsd } })),
    detail("waiting", "waiting", { budgetHold: { ...hold, id: hold.id.toUpperCase() } }),
    detail("queued", "queued", { budgetHold: hold }),
    detail("waiting", "waiting", { budgetHold: hold, question: { id: "question-1" } }),
  ];
  for (const invalid of invalidHolds) {
    const bridge = fixture(request => {
      if (request.path === `${prefix}/poll`) {
        return { tasks: [{ id, after: 1, localRequest, resumeToken, resumeBudget: hold.id }] };
      }
      assert.equal(request.path, privatePath);
      return invalid;
    }, resumeToken);
    await bridge.run();
    assert.deepEqual(bridge.errors, ["Invalid local model budget hold."]);
    assert.deepEqual(bridge.calls.map(request => request.path), [
      "/internal/project-executor/identity", `${prefix}/poll`, privatePath,
    ]);
  }
});

test("resumes only the matching budget hold and synchronizes current state after a benign replay", async () => {
  for (const status of [200, 202, 409]) {
    let queued = false;
    let synced;
    const bridge = fixture(request => {
      if (request.path === `${prefix}/poll`) {
        return { tasks: [{ id, after: 1, localRequest, resumeToken, resumeBudget: hold.id }] };
      }
      if (request.path === privatePath) {
        return queued ? detail("queued", "queued") : detail("waiting", "waiting", { budgetHold: hold });
      }
      if (request.path === `${privatePath}/resume-budget`) {
        assert.equal(request.method, "POST");
        assert.deepEqual(request.body, { holdId: hold.id });
        queued = true;
        return status;
      }
      if (request.path === `${taskPath}/events?after=1`) {
        assert.equal(queued, true);
        return { phase: "queued", state: "queued", events: [event(2, "queued", "queued")] };
      }
      assert.equal(request.path, `${prefix}/${id}/sync`);
      synced = request.body;
      return 204;
    }, resumeToken);
    await bridge.run();
    assert.deepEqual(bridge.errors, []);
    assert.deepEqual(synced.observation, { phase: "queued", state: "queued" });
    assert.equal(synced.actionId, undefined);
    assert.equal(bridge.calls.filter(request => request.path.endsWith("/resume-budget")).length, 1);
  }
});

test("cancels a held task even when the assignment also contains a budget resume", async () => {
  let cancelled = false;
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) {
      return { tasks: [{ id, after: 1, localRequest, resumeToken, resumeBudget: hold.id, action: { id: "cancel-1", kind: "cancel" } }] };
    }
    if (request.path === privatePath) {
      return cancelled ? detail("cancelled", "cancelled") : detail("waiting", "waiting", { budgetHold: hold });
    }
    if (request.path === `${taskPath}/cancel`) {
      cancelled = true;
      return 202;
    }
    if (request.path === `${taskPath}/events?after=1`) {
      return { phase: "cancelled", state: "cancelled", events: [event(2, "cancelled", "cancelled")] };
    }
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  }, resumeToken);
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced.actionId, "cancel-1");
  assert.deepEqual(synced.observation, { phase: "cancelled", state: "cancelled" });
  assert.equal(bridge.calls.some(request => request.path.endsWith("/resume-budget")), false);
});

test("rejects only an explicit local admission error and never reports its response data", async () => {
  let synced;
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest }] };
    if (request.path === privatePath) return 404;
    if (request.path === "/v1/tasks") return 400;
    assert.equal(request.path, `${prefix}/${id}/sync`);
    synced = request.body;
    return 204;
  });
  await bridge.run();
  assert.deepEqual(bridge.errors, []);
  assert.equal(synced.rejected, true);
  assert.deepEqual(synced.events, []);
  assert.equal(synced.observation.state, "failed");
});

test("does not recreate a previously observed task on an empty local database", async () => {
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 1, localRequest }] };
    assert.equal(request.path, privatePath);
    return 404;
  });
  await bridge.run();
  assert.deepEqual(bridge.errors, ["Previously observed local task is missing."]);
  assert.equal(bridge.calls.length, 3);
});

test("does not treat a run with extra stored request authority as the Central task", async () => {
  const bridge = fixture(request => {
    if (request.path === `${prefix}/poll`) return { tasks: [{ id, after: 0, localRequest }] };
    assert.equal(request.path, privatePath);
    return detail("queued", "queued", { taskRequest: { ...localRequest, issueId: "local-issue" } });
  });
  await bridge.run();
  assert.deepEqual(bridge.errors, ["Local task identity does not match the Central request."]);
  assert.equal(bridge.calls.length, 3);
});

test("does not poll Central when the local project identity differs", async () => {
  let calls = 0;
  await assert.rejects(pollProjectExecutor(config, new AbortController().signal, {
    fetcher: async (input, init) => {
      calls++;
      assert.equal(input, config.local + "/internal/project-executor/identity");
      assert.equal(init.headers.authorization, undefined);
      return Response.json({ project: "different-project", instanceId });
    },
  }), /identity does not match/);
  assert.equal(calls, 1);
});

test("validates configured trust origins before loading the executor credential", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pika-project-executor-"));
  try {
    const tokenFile = join(directory, "token");
    await writeFile(tokenFile, `${config.token}\n`);
    const env = {
      PIKA_CENTRAL_URL: config.central,
      PIKA_PROJECT_EXECUTOR_PROJECT: config.project,
      PIKA_PROJECT_EXECUTOR_ID: config.executorId,
      PIKA_PROJECT_EXECUTOR_TOKEN_FILE: tokenFile,
      PIKA_PROJECT_EXECUTOR_LOCAL_URL: config.local,
    };
    assert.deepEqual(await projectExecutorConfig(env), config);
    await writeFile(tokenFile, `pxe_${config.token}\n`);
    assert.equal((await projectExecutorConfig(env)).token, `pxe_${config.token}`);
    await writeFile(tokenFile, `device_${config.token}\n`);
    await assert.rejects(projectExecutorConfig(env), /Invalid project executor credential/);
    await writeFile(tokenFile, `${config.token}\n`);
    await assert.rejects(projectExecutorConfig({ ...env, PIKA_CENTRAL_URL: "http://127.0.0.1:3001" }), /Central origin/);
    await assert.rejects(projectExecutorConfig({ ...env, PIKA_PROJECT_EXECUTOR_LOCAL_URL: "http://localhost:3000" }), /local service origin/);
    await assert.rejects(projectExecutorConfig({ ...env, PIKA_PROJECT_EXECUTOR_LOCAL_URL: "http://127.1:3000" }), /local service origin/);
    await assert.rejects(projectExecutorConfig({ ...env, PIKA_PROJECT_EXECUTOR_LOCAL_URL: "http://127.0.0.1:3000/path" }), /local service origin/);
    const loopback = await projectExecutorConfig({
      ...env, PIKA_CENTRAL_URL: "http://127.0.0.1:3001", PIKA_PROJECT_EXECUTOR_ALLOW_LOOPBACK_HTTP: "1",
    });
    assert.equal(loopback.central, "http://127.0.0.1:3001");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
