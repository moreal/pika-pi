import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { exchangeModelFrames, openModelPipe, readFrames, writeFrame } from "../pi-runtime/model-pipe.mjs";
import { work } from "./daemon.mjs";
import { LeaseInterrupted } from "./lease.mjs";
import { reviewSessionClient, reviewTranscriptClient } from "./runtime-checkpoints.mjs";
import { createSandbox, profileCapabilities } from "./sandbox.mjs";

const sessionId = "12345678-1234-4234-abcd-123456789abc";
const descriptor = { id: "review-model", contextWindow: 4096, maxTokens: 128 };
const key = { job: "review-lead", generation: 2, device: "second", worker: "worker-1" };
const config = { device: key.device, capacity: 1, url: new URL("https://central.invalid") };
const endpoint = new URL("/v1/devices/second/review-sessions", config.url);

function checkpoint(content = "private conversation", id = sessionId) {
  const bytes = Buffer.from(content);
  return { sessionId: id, bodyBase64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
}

test("the model pipe sends a private review session before inference and saves it before the result", async (context) => {
  const previous = checkpoint();
  const next = checkpoint("extended private conversation");
  const saved = [];
  const child = { stdin: new PassThrough(), stdout: new PassThrough() };
  context.after(() => { child.stdin.destroy(); child.stdout.destroy(); });
  const signal = AbortSignal.timeout(5_000);
  const model = {
    descriptor,
    reviewSession: {
      async load(lifetime) { assert.equal(lifetime, signal); return previous; },
      async save(snapshot, lifetime) { assert.equal(lifetime, signal); saved.push(snapshot); },
    },
    async request(body, lifetime) {
      assert.equal(lifetime, signal);
      assert.deepEqual(body, { messages: [] });
      return new Response("review response");
    },
  };
  const exchange = exchangeModelFrames(child, model, signal, 1024, () => assert.fail("budget was expected to be available"));
  const pipe = await openModelPipe(child.stdin, child.stdout);
  assert.deepEqual(pipe.reviewSession, previous);
  const response = await pipe.fetch("https://provider.invalid/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ messages: [] }),
  });
  assert.equal(await response.text(), "review response");
  await pipe.saveReviewSession(next);
  await assert.rejects(pipe.saveReviewSession(next), /Unsupported review session save/);
  await writeFrame(child.stdout, { sessionId, actions: [] });
  child.stdout.end();
  assert.deepEqual(await exchange, { stdout: JSON.stringify({ sessionId, actions: [] }) });
  assert.deepEqual(saved, [next]);
});

test("the model pipe fails closed on absent, tampered, duplicate, or mis-scoped review session saves", async () => {
  const saved = { kind: "review_session_save", ...checkpoint() };
  const result = { sessionId, actions: [] };
  for (const [frames, enabled, writes] of [
    [[result], true, 0],
    [[saved], false, 0],
    [[{ ...saved, sha256: "a".repeat(64) }], true, 0],
    [[{ ...saved, bodyBase64: saved.bodyBase64 + " " }], true, 0],
    [[{ ...saved, ...checkpoint(Buffer.alloc(512 * 1024 + 1)) }], true, 0],
    [[{ ...saved, sessionId: "abcdef12-1234-4234-abcd-123456789abc" }], true, 0],
    [[saved, saved], true, 1],
    [[saved, { ...result, sessionId: "different" }], true, 1],
    [[saved, { ...result, reviewSession: saved }], true, 1],
    [[saved, { ...result, bodyBase64: saved.bodyBase64 }], true, 1],
    [[{ kind: "review_session_saved" }], false, 0],
  ]) {
    const stdin = new PassThrough().resume();
    const stdout = Readable.from(frames.map((frame) => Buffer.from(JSON.stringify(frame) + "\n")));
    let actual = 0;
    const reviewSession = enabled ? { async load() { return checkpoint(); }, async save() { actual++; } } : undefined;
    await assert.rejects(exchangeModelFrames({ stdin, stdout }, { descriptor, reviewSession }, AbortSignal.timeout(5_000), 1024, () => {}),
      /[Rr]eview session/);
    stdin.destroy();
    assert.equal(actual, writes);
  }
});

test("a budget denial stops a resumed review without saving or requiring a lead result", async () => {
  const stdin = new PassThrough();
  const frames = readFrames(stdin)[Symbol.asyncIterator]();
  const stdout = Readable.from([Buffer.from('{"kind":"model","body":{"messages":[]}}\n')]);
  const reviewSession = {
    async load() { return checkpoint(); },
    async save() { assert.fail("budget-denied attempt saved a checkpoint"); },
  };
  const model = {
    descriptor, reviewSession,
    async request() { return new Response(null, { status: 402, headers: { "x-pika-required-nano-usd": "200" } }); },
  };
  const denied = [];
  const output = exchangeModelFrames({ stdin, stdout }, model, AbortSignal.timeout(5_000), 1024,
    (requiredNanoUsd) => denied.push(requiredNanoUsd));
  assert.equal((await frames.next()).value.kind, "hello");
  assert.deepEqual((await frames.next()).value, { kind: "response", status: 402, contentType: null });
  assert.deepEqual((await frames.next()).value, { kind: "end" });
  assert.deepEqual(await output, { stdout: "" });
  assert.deepEqual(denied, ["200"]);
  stdin.destroy();
});

test("Device review session transport scopes private reads and retries a lost write exactly", async (context) => {
  const snapshot = checkpoint();
  const calls = [];
  const fetch = context.mock.method(globalThis, "fetch", (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, redirect: init.redirect, body: JSON.parse(init.body) });
    if (calls.length === 2) return Response.json({ ...snapshot, private: "host strips unrelated fields" });
    if (calls.length === 3) throw new TypeError("Lost save acknowledgement");
    return new Response(null, { status: 204 });
  });
  const transport = reviewSessionClient(endpoint, "fixture-token", key);
  const signal = AbortSignal.timeout(5_000);
  assert.equal(await transport.load(signal), null);
  assert.deepEqual(await transport.load(signal), snapshot);
  await transport.save(snapshot, signal);
  const request = (method, body) => ({
    url: endpoint, method, headers: { authorization: "Bearer fixture-token", "content-type": "application/json" },
    redirect: "error", body: { key, ...body },
  });
  assert.deepEqual(calls, [request("POST", {}), request("POST", {}), request("PUT", snapshot), request("PUT", snapshot)]);
  assert.equal(fetch.mock.callCount(), 4);
});

test("Device rejects interrupted, invalid, or unauthorized checkpoint responses without loading a fresh session", async (context) => {
  const snapshot = checkpoint();
  const responses = [
    new Response("n".repeat(725_000)),
    Response.json({ ...snapshot, sha256: "0".repeat(64) }),
    new Response(null, { status: 404 }),
    new Response(null, { status: 503 }),
    new Response(null, { status: 503 }),
    new Response(null, { status: 409 }),
  ];
  const fetch = context.mock.method(globalThis, "fetch", () => responses.shift());
  const transport = reviewSessionClient(endpoint, "fixture-token", key);
  const signal = AbortSignal.timeout(5_000);
  await assert.rejects(transport.load(signal), /response is too large/);
  await assert.rejects(transport.load(signal), /Invalid review session payload/);
  await assert.rejects(transport.load(signal), /did not accept/);
  await assert.rejects(transport.load(signal), LeaseInterrupted);
  await assert.rejects(transport.save(snapshot, signal), /did not accept/);
  assert.equal(fetch.mock.callCount(), 6);
  const cancelled = AbortSignal.abort();
  await assert.rejects(transport.load(cancelled), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 6);
});

test("a reviewer model pipe accepts one private transcript and releases only its ordinary result", async (context) => {
  const child = { stdin: new PassThrough(), stdout: new PassThrough() };
  context.after(() => { child.stdin.destroy(); child.stdout.destroy(); });
  const archive = {
    sessionId, transcript: { version: 1, messages: [{ role: "assistant", text: "Private response" }] },
  };
  const saved = [];
  const exchange = exchangeModelFrames(child, {
    descriptor, reviewTranscript: { async save(value) { saved.push(value); } },
  }, AbortSignal.timeout(5_000), 1024, () => {});
  const pipe = await openModelPipe(child.stdin, child.stdout);
  assert.equal(pipe.reviewSession, undefined);
  assert.equal(pipe.saveReviewSession, undefined);
  await pipe.saveReviewTranscript(archive);
  await assert.rejects(pipe.saveReviewTranscript(archive), /Unsupported review transcript save/);
  const result = { sessionId, report: {} };
  await writeFrame(child.stdout, result);
  child.stdout.end();
  assert.deepEqual(await exchange, { stdout: JSON.stringify(result) });
  assert.deepEqual(saved, [archive]);
});

test("a reviewer model pipe rejects unauthorized, malformed, missing, or public transcript frames", async () => {
  const transcript = { version: 1, messages: [{ role: "assistant", text: "Private response" }] };
  const saved = { kind: "review_transcript_save", sessionId, transcript };
  const result = { sessionId, report: {} };
  for (const [frames, enabled, writes] of [
    [[saved], false, 0],
    [[result], true, 0],
    [[{ ...result, transcript }], false, 0],
    [[{ ...saved, transcript: { ...transcript, messages: [{ role: "system", text: "hidden" }] } }], true, 0],
    [[{ ...saved, transcript: { ...transcript, messages: [{ role: "assistant", text: "a".repeat(24 * 1024 + 1) }] } }], true, 0],
    [[saved, saved], true, 1],
    [[saved, { ...result, sessionId: "unrelated" }], true, 1],
    [[saved, { ...result, transcript }], true, 1],
  ]) {
    const stdin = new PassThrough().resume();
    const stdout = Readable.from(frames.map((frame) => Buffer.from(JSON.stringify(frame) + "\n")));
    let actual = 0;
    const reviewTranscript = enabled ? { async save() { actual++; } } : undefined;
    await assert.rejects(exchangeModelFrames({ stdin, stdout }, { descriptor, reviewTranscript },
      AbortSignal.timeout(5_000), 1024, () => {}), /review transcript/);
    stdin.destroy();
    assert.equal(actual, writes);
  }
});

test("an unsuccessful reviewer publishes neither a transcript nor private error text", async () => {
  const stdin = new PassThrough().resume();
  const stdout = Readable.from([Buffer.from(JSON.stringify({
    version: 1, ok: false, error: { code: "RUNTIME_ERROR", message: "Private tool or model error" },
  }) + "\n")]);
  const output = await exchangeModelFrames({ stdin, stdout }, {
    descriptor, reviewTranscript: { async save() { assert.fail("Unsuccessful reviewer saved a conversation"); } },
  }, AbortSignal.timeout(5_000), 1024, () => {});
  stdin.destroy();
  assert.deepEqual(output, { stdout: "", commandFailed: true });
});

test("a reviewer failure publishes only the acknowledged archive ID, with ordinary failure on archive refusal", async (context) => {
  const archive = { sessionId, transcript: { version: 1, messages: [{ role: "user", text: "Review." }] } };
  for (const accepted of [true, false]) {
    const child = { stdin: new PassThrough(), stdout: new PassThrough() };
    context.after(() => { child.stdin.destroy(); child.stdout.destroy(); });
    const exchange = exchangeModelFrames(child, {
      descriptor, reviewTranscript: { async save(value) {
        assert.deepEqual(value, archive);
        if (!accepted) throw new Error("private transport refusal");
      } },
    }, AbortSignal.timeout(5_000), 1024, () => {});
    const pipe = await openModelPipe(child.stdin, child.stdout);
    await pipe.saveFailedReviewTranscript(archive);
    await assert.rejects(pipe.saveFailedReviewTranscript(archive), /Unsupported failed review transcript save/);
    await writeFrame(child.stdout, { version: 1, ok: false, sessionId: "forged", error: { message: "private runtime error" } });
    child.stdout.end();
    assert.deepEqual(await exchange, { stdout: "", commandFailed: true, ...(accepted && { failureSessionId: sessionId }) });
  }
});

test("an invalid failed archive leaves the reviewer failure reportable and cannot be replaced", async () => {
  const transcript = { version: 1, messages: [{ role: "system", text: "private report" }] };
  const save = { kind: "review_transcript_failure_save", sessionId, transcript };
  for (const frames of [
    [save, { version: 1, ok: false }],
    [save, save],
    [save, { kind: "model", body: {} }],
  ]) {
    const stdin = new PassThrough().resume();
    const stdout = Readable.from(frames.map((frame) => Buffer.from(JSON.stringify(frame) + "\n")));
    const exchange = exchangeModelFrames({ stdin, stdout }, {
      descriptor, reviewTranscript: { async save() { assert.fail("invalid archive crossed the pipe"); } },
      async request() { assert.fail("new model request after terminal archive intent"); },
    }, AbortSignal.timeout(5_000), 1024, () => {});
    if (frames[1].ok === false) assert.deepEqual(await exchange, { stdout: "", commandFailed: true });
    else await assert.rejects(exchange, /Invalid (failed review transcript save|model request frame)/);
    stdin.destroy();
  }
});

test("a failed archive cannot publish while the attempt has no terminal command result", async () => {
  const save = { kind: "review_transcript_failure_save", sessionId,
    transcript: { version: 1, messages: [{ role: "user", text: "Review." }] } };
  const stdin = new PassThrough().resume();
  const stdout = Readable.from([Buffer.from(JSON.stringify(save) + "\n")]);
  const seen = [];
  const output = await exchangeModelFrames({ stdin, stdout }, {
    descriptor, reviewTranscript: { async save(value) { seen.push(value); } },
  }, AbortSignal.timeout(5_000), 1024, () => {});
  stdin.destroy();
  assert.deepEqual(seen, [{ sessionId, transcript: save.transcript }]);
  assert.deepEqual(output, { stdout: "" });
});

test("the Device writes a private transcript for its lease and retries the same payload after lost acknowledgement", async (context) => {
  const endpoint = new URL("/v1/devices/second/review-transcripts", config.url);
  const archive = { sessionId, transcript: { version: 1, messages: [{ role: "user", text: "Review." }] } };
  const calls = [];
  context.mock.method(globalThis, "fetch", (url, init) => {
    assert.equal(url.href, endpoint.href);
    assert.equal(init.method, "PUT");
    assert.equal(init.headers.authorization, "Bearer fixture-token");
    calls.push(JSON.parse(init.body));
    if (calls.length === 1) throw new TypeError("Lost receipt");
    return new Response(null, { status: 204 });
  });
  await reviewTranscriptClient(endpoint, "fixture-token", key).save(archive, AbortSignal.timeout(5_000));
  assert.deepEqual(calls, [{ key, ...archive }, { key, ...archive }]);
});

test("managed credentials echoed into a transcript never reach the upload", async (context) => {
  const endpoint = new URL("/v1/devices/second/review-transcripts", config.url);
  context.mock.method(globalThis, "fetch", () => assert.fail("archive reached Central with a managed credential"));
  const client = reviewTranscriptClient(endpoint, "device-token-fixture", key, (text) => text.includes("provider-token-fixture"));
  for (const text of ["Echo device-token-fixture.", "Echo provider-token-fixture."]) {
    await assert.rejects(client.save({
      sessionId, transcript: { version: 1, messages: [{ role: "assistant", text }] },
    }, AbortSignal.timeout(5_000)), /contains a managed credential/);
  }
});

test("the Device enables transcript writes only for reviewer assignments requiring its capability", async (context) => {
  const key = { job: "review-correctness", generation: 1, device: config.device, worker: "reviewer" };
  const archive = { sessionId, transcript: { version: 1, messages: [{ role: "user", text: "Review." }] } };
  const profile = { modelBroker: true, reviewTranscript: true };
  const capabilities = profileCapabilities(profile, "linux");
  const result = { state: "succeeded", output: { sessionId } };
  let record;
  let shutdown;
  let requests;
  const execute = async (_profile, _input, signal, model, confirmCleanup) => {
    assert.equal(model.reviewSession, undefined);
    if (record) await model.reviewTranscript.save(archive, signal);
    else assert.equal(model.reviewTranscript, undefined);
    confirmCleanup();
    return result;
  };
  context.mock.method(globalThis, "fetch", (url, init) => {
    const route = url.pathname.split("/").at(-1);
    requests.push([route, init.method, JSON.parse(init.body)]);
    if (route === "claim") return Response.json({ key, lease_for_ms: 30_000, job: {
      id: key.job, project: "pika", profile: "correctness", required_capabilities: record ? ["review.transcript"] : [],
    } });
    if (route === "complete") shutdown.abort();
    return new Response(null, { status: 204 });
  });
  for (record of [false, true]) {
    shutdown = new AbortController();
    requests = [];
    await work(config, key.worker, new Map([["correctness", { profile, capabilities, execute }]]), "fixture-token",
      { forLease: () => ({ descriptor }) }, async () => {}, AbortSignal.any([shutdown.signal, AbortSignal.timeout(1_000)]));
    assert.deepEqual(requests, [
      ["claim", "POST", { worker: key.worker, profiles: ["correctness"], capacity: 1,
        profile_capabilities: { correctness: ["sandbox.bubblewrap", "model.broker", "review.transcript"] } }],
      ...(record ? [["review-transcripts", "PUT", { key, ...archive }]] : []),
      ["complete", "POST", { key, result }],
    ]);
  }
});

test("Device attaches the private review session transport only to leases requiring the capability", async (context) => {
  const profile = { modelBroker: true, reviewSession: true, reviewWait: true };
  const capabilities = profileCapabilities(profile, "linux");
  const broker = { forLease: () => ({ descriptor }) };
  const result = { state: "succeeded", output: { sessionId } };
  const snapshot = checkpoint();
  let required;
  let shutdown;
  let sent;
  const execute = async (_profile, _input, signal, model, confirmCleanup) => {
    if (required.length) {
      assert.equal(await model.reviewSession.load(signal), null);
      await model.reviewSession.save(snapshot, signal);
    } else {
      assert.equal(model.reviewSession, undefined);
    }
    confirmCleanup();
    return result;
  };
  const sandboxes = new Map([["orchestrator", { profile, capabilities, execute }]]);
  context.mock.method(globalThis, "fetch", (url, init) => {
    const route = url.pathname.split("/").at(-1);
    sent.push([route, init.method, JSON.parse(init.body)]);
    if (route === "claim") return Response.json({ key, lease_for_ms: 30_000, job: {
      id: key.job, project: "pika", profile: "orchestrator", required_capabilities: required,
    } });
    if (route === "complete") shutdown.abort();
    return new Response(null, { status: 204 });
  });
  for (required of [[], ["review.session"], ["review.session", "review.wait"]]) {
    shutdown = new AbortController();
    sent = [];
    const cleaned = [];
    await work(config, key.worker, sandboxes, "fixture-token", broker, async (value) => cleaned.push(value),
      AbortSignal.any([shutdown.signal, AbortSignal.timeout(1_000)]));
    assert.deepEqual(cleaned, [key]);
    assert.deepEqual(sent, [
      ["claim", "POST", { worker: key.worker, profiles: ["orchestrator"], capacity: 1,
        profile_capabilities: { orchestrator: ["sandbox.bubblewrap", "model.broker", "review.session", "review.wait"] } }],
      ...(required.length ? [["review-sessions", "POST", { key }], ["review-sessions", "PUT", { key, ...snapshot }]] : []),
      ["complete", "POST", { key, result }],
    ]);
  }
});

test("the isolated Device returns the lead result without the private checkpoint", {
  skip: process.platform !== "darwin" || process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pika-review-session-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const sandbox = await createSandbox(directory);
  const previous = checkpoint();
  const next = checkpoint("new private conversation");
  const output = { sessionId, actions: [] };
  const script = `
    IFS= read -r hello
    [ "$hello" = '${JSON.stringify({ kind: "hello", model: descriptor, reviewSession: previous })}' ] || exit 1
    printf '%s\\n' '${JSON.stringify({ kind: "review_session_save", ...next })}'
    IFS= read -r receipt
    [ "$receipt" = '{"kind":"review_session_saved"}' ] || exit 2
    printf '%s\\n' '${JSON.stringify(output)}'
  `;
  const profile = { argv: ["/bin/bash", "-c", script], runtimeDirs: [], runtimeFiles: [], timeoutMs: 3_000 };
  const artifact = checkpoint("review artifact");
  const input = { artifact: { content_base64: artifact.bodyBase64, sha256: artifact.sha256 } };
  const result = await sandbox(profile, input, AbortSignal.timeout(5_000), {
    descriptor,
    reviewSession: {
      async load() { return previous; },
      async save(snapshot) { assert.deepEqual(snapshot, next); },
    },
  });
  assert.deepEqual(result, { state: "succeeded", output });
});

test("the isolated Device preserves a setup diagnostic without the private failure transcript", {
  skip: process.platform !== "darwin" || process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pika-review-failure-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const sandbox = await createSandbox(directory);
  const transcript = { version: 1, messages: [{ role: "user", text: "Review this revision." }] };
  const script = `
    IFS= read -r hello
    printf '%s\\n' '${JSON.stringify({ kind: "review_transcript_failure_save", sessionId, transcript })}'
    IFS= read -r receipt
    [ "$receipt" = '{"kind":"review_transcript_failure_saved"}' ] || exit 2
    printf '%s\\n' '{"version":1,"ok":false,"error":{"message":"Private error"}}'
    exit 1
  `;
  const profile = { argv: ["/bin/bash", "-c", script], runtimeDirs: [], runtimeFiles: [], timeoutMs: 3_000 };
  const artifact = checkpoint("review artifact");
  const input = { artifact: { content_base64: artifact.bodyBase64, sha256: artifact.sha256 } };
  const result = await sandbox(profile, input, AbortSignal.timeout(5_000), {
    descriptor, setupFailure: () => "model_provider_unauthorized", reviewTranscript: {
      async save(value) { assert.deepEqual(value, { sessionId, transcript }); },
    },
  });
  assert.deepEqual(result, {
    state: "failed", output: { reason: "sandbox_command_failed", sessionId, modelFailure: "model_provider_unauthorized" },
  });
});
