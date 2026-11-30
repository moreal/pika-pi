import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { loadModelBroker } from "./model-broker.mjs";

test("the Device broker exposes only canonical Central budget quotes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pika-device-budget-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, "config.json");
  const token = join(directory, "provider-token");
  await writeFile(config, JSON.stringify({ endpoint: "https://fixture.invalid/v1/chat/completions", id: "model",
    provider: "fixture", version: "v1", contextWindow: 8192, maxTokens: 256 }));
  await writeFile(token, "not-a-real-provider-token", { mode: 0o600 });
  const broker = await loadModelBroker(directory, {
    PIKA_DEVICE_MODEL_CONFIG_FILE: config, PIKA_DEVICE_MODEL_TOKEN_FILE: token,
  });
  const assignment = { job: { project: "pika" }, key: { job: "job", generation: 1, device: "device", worker: "worker" } };
  const payload = { model: "model", messages: [{ role: "user", content: "Review." }] };
  const provider = t.mock.method(globalThis, "fetch", () => assert.fail("The denied request reached the provider"));
  const cases = [
    ["9223372036854775807", "9223372036854775807"],
    ["0", "0"],
    ["9223372036854775808", null],
    ["019", null],
    ["-1", null],
    ["19\n", null],
    [19, null],
    [undefined, null],
  ];
  for (const [requiredNanoUsd, expected] of cases) {
    const bridge = broker.forLease(assignment, async () => ({ status: 402, body: { error: "budget exceeded", requiredNanoUsd } }));
    const response = await bridge.request(payload, AbortSignal.timeout(1_000));
    assert.equal(response.status, 402);
    assert.equal(response.headers.get("x-pika-required-nano-usd"), expected);
  }
  const legacy = broker.forLease(assignment, async () => 402);
  const response = await legacy.request(payload, AbortSignal.timeout(1_000));
  assert.equal(response.status, 402);
  assert.equal(response.headers.get("x-pika-required-nano-usd"), null);
  assert.equal(provider.mock.callCount(), 0);
  assert.deepEqual(await readdir(join(directory, "model-settlements")), []);
});

test("the Device broker identifies model setup failures without returning provider details", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pika-device-model-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, "config.json");
  const token = join(directory, "provider-token");
  await writeFile(config, JSON.stringify({ endpoint: "https://fixture.invalid/v1/chat/completions", id: "model",
    provider: "fixture", version: "v1", contextWindow: 8192, maxTokens: 256 }));
  await writeFile(token, "fixture-private-token");
  const broker = await loadModelBroker(directory, {
    PIKA_DEVICE_MODEL_CONFIG_FILE: config, PIKA_DEVICE_MODEL_TOKEN_FILE: token,
  });
  const key = { job: "job", generation: 1, device: "device", worker: "worker" };
  const payload = { model: "model", messages: [{ role: "user", content: "Review." }] };
  let upstreamStatus = 401;
  const upstream = t.mock.method(globalThis, "fetch", async () => new Response("fixture-private-token", { status: upstreamStatus }));
  let reservation = { status: 404, body: { code: "model_rate_missing" } };
  const lease = broker.forLease({ job: { project: "pika" }, key }, async (path) =>
    path.endsWith("/reservation") ? reservation : 204);

  await lease.request(payload, AbortSignal.timeout(1_000));
  assert.equal(lease.setupFailure(), "model_rate_missing");
  assert.equal(upstream.mock.callCount(), 0);

  reservation = { status: 404, body: { error: "record not found" } };
  await lease.request(payload, AbortSignal.timeout(1_000));
  assert.equal(lease.setupFailure(), undefined);
  assert.equal(upstream.mock.callCount(), 0);

  reservation = 204;
  for (const status of [401, 403, 503]) {
    upstreamStatus = status;
    const response = await lease.request(payload, AbortSignal.timeout(1_000));
    assert.equal(response.status, 502);
    assert.ok(!(await response.text()).includes("fixture-private-token"));
    assert.equal(lease.setupFailure(), status === 503 ? undefined : "model_provider_unauthorized");
  }
});

test("Device host reserves before the provider and durably settles streamed usage", async (t) => {
  const events = [];
  const remote = createServer(async (request, response) => {
    events.push({ event: "provider", auth: request.headers.authorization, body: JSON.parse(await text(request)) });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"choices":[{"delta":{"content":"private output"}}]}\n\n');
    response.write('data: {"usage":{"prompt_tokens":30,');
    response.end('"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":5}}}\n\ndata: [DONE]\n\n');
  });
  try {
    remote.listen(0, "127.0.0.1");
    await once(remote, "listening");
  } catch (error) {
    if (error.code === "EPERM") return t.skip("Loopback sockets are unavailable in this sandbox");
    throw error;
  }
  t.after(() => remote.close());
  const directory = await mkdtemp(join(tmpdir(), "pika-device-model-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, "config.json");
  const token = join(directory, "provider-token");
  const endpoint = `http://127.0.0.1:${remote.address().port}/v1/chat/completions`;
  await writeFile(config, JSON.stringify({ endpoint, id: "model", provider: "fixture", version: "v1", contextWindow: 8192, maxTokens: 256 }));
  await writeFile(token, "not-a-real-provider-token", { mode: 0o600 });
  const env = {
    PIKA_DEVICE_MODEL_CONFIG_FILE: config, PIKA_DEVICE_MODEL_TOKEN_FILE: token, PIKA_DEVICE_MODEL_ALLOW_LOOPBACK_HTTP: "1",
  };
  const broker = await loadModelBroker(directory, env);
  let blocked = true;
  let failSettlement = false;
  const assignment = { job: { project: "pika" }, key: { job: "job", generation: 1, device: "device", worker: "worker" } };
  async function put(path, body) {
    const event = path.split("/").at(-1);
    events.push({ event, path, body });
    return event === "reservation" ? (blocked ? 402 : 204) : (failSettlement ? 503 : 204);
  }
  const bridge = broker.forLease(assignment, put);
  const signal = new AbortController().signal;
  const payload = { model: "model", messages: [{ role: "user", content: "Review." }], max_tokens: 100, n: 4 };
  assert.equal((await bridge.request(payload, signal)).status, 402);
  assert.deepEqual(events.map(({ event }) => event), ["reservation"]);
  blocked = false;
  failSettlement = true;
  events.length = 0;
  const before = Date.now();
  const response = await bridge.request(payload, signal);
  await assert.rejects(response.text(), /Central did not accept model settlement/);
  assert.deepEqual(events.map(({ event }) => event), ["reservation", "provider", "settlement"]);
  assert.equal(events[1].auth, "Bearer not-a-real-provider-token");
  assert.equal(events[1].body.n, undefined);
  assert.deepEqual(events[2].body.usage, { input: 25, output: 7, cacheRead: 5, cacheWrite: 0 });
  const original = events[2];
  const { telemetry } = original.body;
  assertModelTelemetry(telemetry, "succeeded", before, true);
  const journal = join(directory, "model-settlements");
  const journals = await readdir(journal);
  assert.equal(journals.length, 1);
  const pending = JSON.parse(await readFile(join(journal, journals[0]), "utf8"));
  assert.deepEqual(pending.telemetry, telemetry);
  failSettlement = false;
  events.length = 0;
  const restarted = await loadModelBroker(directory, env);
  await restarted.flush(put);
  assert.deepEqual(events, [original]);
  assert.deepEqual(await readdir(journal), []);

  delete pending.telemetry;
  await writeFile(join(journal, journals[0]), JSON.stringify(pending));
  events.length = 0;
  await restarted.flush(put);
  assert.deepEqual(events, [{ ...original, body: { key: original.body.key, usage: original.body.usage } }]);
  assert.deepEqual(await readdir(journal), []);
});

function assertModelTelemetry(telemetry, outcome, before, hasFirstOutput) {
  const { startedAtMs, durationMs, firstOutputMs } = telemetry;
  assert.deepEqual(telemetry, { startedAtMs, durationMs, outcome, ...(hasFirstOutput ? { firstOutputMs } : {}) });
  assert.ok(Number.isSafeInteger(startedAtMs) && startedAtMs >= before && startedAtMs <= Date.now());
  assert.ok(Number.isFinite(durationMs) && durationMs >= 0);
  if (hasFirstOutput) assert.ok(Number.isFinite(firstOutputMs) && firstOutputMs >= 0 && firstOutputMs <= durationMs);
}

test("Device exports timing for observed provider output without blocking settlement", async (t) => {
  const reports = [];
  const collector = new EventEmitter();
  const settlements = [];
  let attempts = 0;
  const usage = { prompt_tokens: 30, completion_tokens: 12 };
  const remote = createServer(async (request, response) => {
    if (request.url === "/v1/metrics") {
      reports.push({ headers: request.headers, body: await text(request), settled: settlements.length, response });
      collector.emit("report");
      return;
    }
    await text(request);
    const attempt = ++attempts;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n');
    await sleep(55);
    if (attempt < 3) {
      response.write('data: {"choices":[{"delta":\r\ndata: {"content":"PRIVATE_PROVIDER_TEXT"}}]}\r\n\r\n');
    }
    await sleep(55);
    if (attempt === 1) {
      response.write('data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{}"}}]}}]}\n\n');
    }
    await sleep(105);
    response.end(`data: ${JSON.stringify({ usage })}\n\ndata: [DONE]\n\n`);
  });
  try {
    remote.listen(0, "127.0.0.1");
    await once(remote, "listening");
  } catch (error) {
    if (error.code === "EPERM") return t.skip("Loopback sockets are unavailable in this sandbox");
    throw error;
  }
  t.after(() => { remote.closeAllConnections(); remote.close(); });
  const directory = await mkdtemp(join(tmpdir(), "pika-device-model-metrics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, "config.json");
  const token = join(directory, "provider-token");
  const origin = `http://127.0.0.1:${remote.address().port}`;
  await writeFile(config, JSON.stringify({ endpoint: `${origin}/v1/chat/completions`, id: "model", provider: "fixture",
    version: "v1", contextWindow: 8192, maxTokens: 256 }));
  await writeFile(token, "PRIVATE_PROVIDER_TOKEN", { mode: 0o600 });
  const broker = await loadModelBroker(directory, {
    PIKA_DEVICE_MODEL_CONFIG_FILE: config, PIKA_DEVICE_MODEL_TOKEN_FILE: token, PIKA_DEVICE_MODEL_ALLOW_LOOPBACK_HTTP: "1",
    PIKA_DEVICE_ID: "fixture-device",
    OTEL_EXPORTER_OTLP_ENDPOINT: origin, OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20PRIVATE_COLLECTOR_TOKEN",
    OTEL_EXPORTER_OTLP_TIMEOUT: "5000",
  });
  const bridge = broker.forLease({ job: { project: "private-project", profile: "correctness" }, key: { job: "private-job" } },
    async (path, body) => {
      if (path.endsWith("/settlement")) settlements.push(body);
      return 204;
    });
  const payload = { model: "model", messages: [{ role: "user", content: "PRIVATE_PROMPT" }] };
  async function runModel() {
    const response = await bridge.request(payload, AbortSignal.timeout(1_000));
    assert.match(await response.text(), /\[DONE\]/);
  }
  const waitForReport = () => once(collector, "report", { signal: AbortSignal.timeout(1_000) });
  await Promise.all([waitForReport(), runModel()]);
  // The collector is still waiting to respond while two concurrent streams settle.
  await Promise.all([runModel(), runModel()]);
  assert.deepEqual(settlements.map(({ usage }) => usage),
    Array(3).fill({ input: 30, output: 12, cacheRead: 0, cacheWrite: 0 }));
  const [emitted, ...singleFrame] = settlements.map(({ telemetry }) => telemetry);
  assert.ok(emitted.firstOutputMs < emitted.lastOutputMs && emitted.lastOutputMs <= emitted.durationMs);
  assert.ok(singleFrame.every(telemetry => !Object.hasOwn(telemetry, "lastOutputMs")));
  assert.equal(reports.length, 1);
  const next = waitForReport();
  reports[0].response.writeHead(503).end();
  await next;
  reports[1].response.writeHead(200).end();
  const series = reports.map(({ body, headers, settled }, index) => {
    assert.equal(headers.authorization, "Bearer PRIVATE_COLLECTOR_TOKEN");
    assert.equal(settled, index === 0 ? 1 : 3);
    assert.doesNotMatch(body, /PRIVATE_|private-project|private-job/);
    const [{ resource, scopeMetrics: [{ scope, metrics }] }] = JSON.parse(body).resourceMetrics;
    assert.deepEqual(resource.attributes, [
      { key: "service.name", value: { stringValue: "pika-pi-device" } },
      { key: "service.instance.id", value: { stringValue: "fixture-device" } },
    ]);
    assert.equal(scope.name, "pika-pi.device");
    return Object.fromEntries(metrics.map(({ name, histogram }) => {
      assert.equal(histogram.aggregationTemporality, 2);
      return [name, histogram.dataPoints];
    }));
  });
  const duration = "gen_ai.client.operation.duration";
  const first = "pika.model.time_to_first_output";
  const rate = "pika.model.output_tokens_per_second";
  const [full, concurrent] = series;
  const [point] = full[duration];
  assert.equal(point.count, "1");
  assert.deepEqual(Object.fromEntries(point.attributes.map(({ key, value }) => [key, value.stringValue])), {
    "gen_ai.operation.name": "chat", "gen_ai.provider.name": "fixture", "gen_ai.request.model": "model",
    "pika.outcome": "succeeded", "pika.agent.role": "reviewer",
  });
  const firstDelay = full[first][0].sum;
  assert.ok(firstDelay >= 0.03, `Only real output starts the generation timer, got ${firstDelay}s`);
  const generationTime = 12 / full[rate][0].sum;
  assert.ok(Math.abs(generationTime - (emitted.lastOutputMs - emitted.firstOutputMs) / 1000) < 0.001);
  assert.ok(generationTime >= 0.03 && generationTime < point.sum - firstDelay - 0.04,
    `Provider usage and terminal metadata must not extend ${generationTime}s of generation`);
  assert.equal(concurrent[duration][0].count, "3");
  assert.equal(concurrent[duration][0].startTimeUnixNano, point.startTimeUnixNano);
  assert.ok(BigInt(concurrent[duration][0].timeUnixNano) > BigInt(point.timeUnixNano));
  assert.equal(concurrent[first][0].count, "2");
  assert.equal(concurrent[rate][0].count, "1");
});

async function checkpointBroker(t, endpoint = "https://fixture.invalid/v1/chat/completions") {
  const directory = await mkdtemp(join(tmpdir(), "pika-device-model-checkpoint-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, "config.json");
  const token = join(directory, "provider-token");
  await writeFile(config, JSON.stringify({ endpoint, id: "model",
    provider: "fixture", version: "v1", contextWindow: 8192, maxTokens: 256 }));
  await writeFile(token, "not-a-real-provider-token", { mode: 0o600 });
  return loadModelBroker(directory, { PIKA_DEVICE_MODEL_CONFIG_FILE: config, PIKA_DEVICE_MODEL_TOKEN_FILE: token });
}

function reviewAssignment(generation, device, slot = "correctness") {
  const id = "review-workflow-" + "a".repeat(64) + slot;
  return { job: { id, project: "pika", profile: "correctness" }, key: { job: id, generation, device, worker: "worker" } };
}

const checkpointPrompt = { model: "model", messages: [{ role: "user", content: "Review." }] };
const delta = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n';
const terminal = 'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":30,"completion_tokens":7}}\n\ndata: [DONE]\n\n';

function choiceEvent(choice) {
  return "data: " + JSON.stringify({ choices: [choice] }) + "\n\n";
}

function finishEvent(reason) {
  return terminal.replace('"stop"', JSON.stringify(reason));
}

function toolDelta(call) {
  return choiceEvent({ delta: { tool_calls: [call] } });
}

function providerStream(...chunks) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(Buffer.from(chunk));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

test("failed and cancelled provider calls settle their timed outcome", async (t) => {
  const cancellation = new AbortController();
  const provider = t.mock.method(globalThis, "fetch", (_url, { signal }) => {
    if (signal !== cancellation.signal) return new Response("private provider error", { status: 503 });
    cancellation.abort();
    throw cancellation.signal.reason;
  });
  const broker = await checkpointBroker(t);
  const assignment = reviewAssignment(1, "device");
  const settlements = [];
  const bridge = broker.forLease(assignment, async (path, body, signal) => {
    if (path.endsWith("/settlement")) {
      assert.equal(signal.aborted, false);
      settlements.push(body);
    }
    return 204;
  });

  const before = Date.now();
  assert.equal((await bridge.request(checkpointPrompt, AbortSignal.timeout(5_000))).status, 502);
  assert.equal((await bridge.request(checkpointPrompt, cancellation.signal)).status, 502);
  assert.equal(provider.mock.callCount(), 2);
  assert.equal(settlements.length, 2);
  for (const [index, outcome] of ["failed", "cancelled"].entries()) {
    const { telemetry } = settlements[index];
    assert.deepEqual(settlements[index], { key: assignment.key, usage: null, telemetry });
    assertModelTelemetry(telemetry, outcome, before, false);
  }
});

test("reassigned review slot replays a fully settled model response from another Device", async (t) => {
  const events = [];
  const saved = Promise.withResolvers();
  const acknowledge = Promise.withResolvers();
  const provider = t.mock.method(globalThis, "fetch", () => {
    events.push("provider");
    return providerStream(delta, terminal);
  });
  const firstAssignment = reviewAssignment(1, "first-device", "behavior");
  const before = Date.now();
  let checkpoint;
  let checkpointPath;
  async function write(path, body) {
    if (path.endsWith("/reservation")) {
      events.push("reservation");
      assert.equal(body.key.generation, 1);
      return 204;
    }
    if (path.endsWith("/settlement")) {
      events.push("settlement");
      assert.deepEqual(body.usage, { input: 30, output: 7, cacheRead: 0, cacheWrite: 0 });
      assertModelTelemetry(body.telemetry, "succeeded", before, true);
      return 204;
    }
    events.push("checkpoint");
    assert.match(path, /^model-checkpoints\/[a-f0-9]{64}$/);
    assert.equal(path, checkpointPath);
    assert.deepEqual(body.key, firstAssignment.key);
    assert.match(body.modelRequestId, /^[a-f0-9-]{36}$/);
    checkpoint = { generation: body.key.generation, bodyBase64: body.bodyBase64 };
    saved.resolve();
    await acknowledge.promise;
    return 204;
  }
  async function read(path, key) {
    events.push("lookup");
    checkpointPath ??= path;
    assert.equal(path, checkpointPath);
    return key.generation === 1 ? { status: 404 } : { status: 200, body: checkpoint };
  }
  const first = (await checkpointBroker(t)).forLease(firstAssignment, write, read);
  const signal = AbortSignal.timeout(5_000);
  const response = await first.request(checkpointPrompt, signal);
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), delta);
  try {
    let delivered = false;
    const tail = reader.read().then((value) => { delivered = true; return value; });
    await saved.promise;
    assert.deepEqual(events, ["lookup", "reservation", "provider", "settlement", "checkpoint"]);
    assert.equal(delivered, false);
    assert.equal(Buffer.from(checkpoint.bodyBase64, "base64").toString(), delta + terminal);
    acknowledge.resolve();
    assert.equal(Buffer.from((await tail).value).toString(), terminal);
    assert.equal((await reader.read()).done, true);
  } finally {
    acknowledge.resolve();
  }
  assert.equal(first.recovery(), undefined);

  const second = (await checkpointBroker(t)).forLease(reviewAssignment(2, "replacement", "behavior"), write, read);
  const replay = await second.request({ messages: [{ content: "Review.", role: "user" }], model: "model" }, signal);
  assert.equal(replay.headers.get("content-type"), "text/event-stream");
  assert.equal(await replay.text(), delta + terminal);
  assert.deepEqual(events, ["lookup", "reservation", "provider", "settlement", "checkpoint", "lookup"]);
  assert.equal(provider.mock.callCount(), 1);
  const recovered = second.recovery();
  assert.deepEqual(recovered.generations, [1]);
  assert.equal(recovered.replays, 1);
  assert.ok(Number.isFinite(recovered.startedAtMs) && recovered.durationMs >= 0);
});

test("failed, incomplete, and oversized provider streams are never checkpointed", async (t) => {
  const unfinished = 'data: {"usage":{"prompt_tokens":30,"completion_tokens":7}}\n\n';
  const errored = 'event: error\ndata: {"error":{"message":"unavailable"}}\n\n' + terminal;
  const oversized = ": " + "a".repeat(250 * 1024) + "\n\n";
  const invalidToolCalls = [
    { index: 0, id: "call-1", function: { name: "read_patch", arguments: "{" } },
    { index: 0, id: "call-1", function: { name: "read_patch", arguments: "[]" } },
    { index: 0, function: { name: "read_patch", arguments: "{}" } },
    { index: 0, id: "call-1", function: { arguments: "{}" } },
  ];
  const streams = [
    [delta, unfinished], [delta, errored], [delta, oversized, oversized, oversized, terminal],
    [delta, finishEvent("length")], [delta, finishEvent("content_filter")], [delta, unfinished, "data: [DONE]\n\n"],
    ...invalidToolCalls.map((call) => [toolDelta(call), finishEvent("tool_calls")]),
  ];
  const provider = t.mock.method(globalThis, "fetch", () => providerStream(...streams.shift()));
  const bridge = (await checkpointBroker(t)).forLease(reviewAssignment(1, "first-device"), async (path) => {
    assert.ok(path.endsWith("/reservation") || path.endsWith("/settlement"));
    return 204;
  }, async () => ({ status: 404 }));
  const count = streams.length;
  for (let index = 0; index < count; index++) {
    const response = await bridge.request(checkpointPrompt, AbortSignal.timeout(1_000));
    assert.match(await response.text(), /data:/);
  }
  assert.equal(provider.mock.callCount(), count);
  assert.equal(bridge.recovery(), undefined);
});

test("model checkpoints preserve split tool calls and distinguish provider endpoints", async (t) => {
  const parts = [
    toolDelta({ index: 0, id: "call-1", type: "function", function: { name: "read_patch", arguments: "{" } }),
    toolDelta({ index: 0, function: { arguments: '"cursor":0}' } }),
    finishEvent("tool_calls"),
  ];
  const provider = t.mock.method(globalThis, "fetch", () => providerStream(...parts));
  const stored = new Map();
  const digests = [];
  async function read(path) {
    digests.push(path);
    return stored.has(path) ? { status: 200, body: stored.get(path) } : { status: 404 };
  }
  async function write(path, body) {
    if (path.startsWith("model-checkpoints/")) stored.set(path, { generation: body.key.generation, bodyBase64: body.bodyBase64 });
    return 204;
  }
  const first = (await checkpointBroker(t)).forLease(reviewAssignment(1, "first-device"), write, read);
  const second = (await checkpointBroker(t)).forLease(reviewAssignment(2, "replacement"), write, read);
  const alternate = (await checkpointBroker(t, "https://other-provider.invalid/v1/chat/completions"))
    .forLease(reviewAssignment(2, "replacement"), write, read);
  for (const bridge of [first, second, alternate]) {
    assert.equal(await (await bridge.request(checkpointPrompt, AbortSignal.timeout(1_000))).text(), parts.join(""));
  }
  assert.equal(digests[0], digests[1]);
  assert.notEqual(digests[0], digests[2]);
  assert.equal(second.recovery().replays, 1);
  assert.equal(alternate.recovery(), undefined);
  assert.equal(provider.mock.callCount(), 2);
});

test("Responses checkpoints reject completed tool calls with a different streamed identity", async (t) => {
  const broker = await checkpointBroker(t, "https://fixture.invalid/v1/responses");
  const started = { type: "function_call", id: "fc_started", call_id: "call_started",
    name: "read_patch", status: "in_progress", arguments: "" };
  const finished = { ...started, call_id: "call_other", name: "submit_review", status: "completed", arguments: "{}" };
  const events = [
    { type: "response.output_item.added", output_index: 0, item: started },
    { type: "response.output_item.done", output_index: 0, item: finished },
    { type: "response.completed", response: { status: "completed", output: [finished],
      usage: { input_tokens: 20, output_tokens: 2 } } },
  ];
  t.mock.method(globalThis, "fetch", () => providerStream(...events.map((event) => `data: ${JSON.stringify(event)}\n\n`)));
  const writes = [];
  const bridge = broker.forLease(reviewAssignment(1, "first-device"), async (path) => {
    writes.push(path);
    return 204;
  }, async () => ({ status: 404 }));
  const response = await bridge.request({
    model: checkpointPrompt.model, stream: true, input: [{ role: "user", content: "Review." }],
  }, AbortSignal.timeout(1_000));
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.deepEqual(writes.map((path) => path.split("/").at(-1)), ["reservation", "settlement"]);
});

test("malformed or uncertain model checkpoints cannot trigger another paid call", async (t) => {
  const provider = t.mock.method(globalThis, "fetch", () => assert.fail("Invalid checkpoint reached the provider"));
  let reads = 0;
  const replay = Buffer.from(delta + terminal).toString("base64");
  const responses = [
    { status: 200, body: { generation: 3, bodyBase64: replay } },
    { status: 200, body: { generation: 1, bodyBase64: replay + "\n" } },
    { status: 200, body: { generation: 1, bodyBase64: Buffer.from(delta).toString("base64") } },
    { status: 503 }, { status: 503 },
  ];
  const bridge = (await checkpointBroker(t)).forLease(reviewAssignment(2, "replacement"),
    async () => assert.fail("Invalid checkpoint reached accounting"),
    async () => { reads++; return responses.shift(); });
  for (let index = 0; index < 4; index++) {
    assert.equal((await bridge.request(checkpointPrompt, AbortSignal.timeout(1_000))).status, 503);
  }
  assert.equal(reads, 5);
  await assert.rejects(() => bridge.request(checkpointPrompt, AbortSignal.abort(new Error("lost lease"))), /lost lease/);
  assert.equal(reads, 5);
  assert.equal(provider.mock.callCount(), 0);
  assert.equal(bridge.recovery(), undefined);
});

test("repeated input uses separate checkpoint ordinals and works through an older Central", async (t) => {
  const provider = t.mock.method(globalThis, "fetch", () => providerStream(delta, terminal));
  const reads = [];
  const writes = [];
  let reservations = 0;
  const broker = await checkpointBroker(t);
  const bridge = broker.forLease(reviewAssignment(1, "first-device"), async (path) => {
    if (path.startsWith("model-checkpoints/")) {
      writes.push(path);
      return 404;
    }
    if (path.endsWith("/reservation")) reservations++;
    return 204;
  }, async (path) => {
    reads.push(path);
    return { status: 404 };
  });
  for (let index = 0; index < 2; index++) {
    const response = await bridge.request(checkpointPrompt, AbortSignal.timeout(1_000));
    assert.equal(await response.text(), delta + terminal);
  }
  assert.deepEqual(writes, reads);
  assert.equal(new Set(reads).size, 2);
  const direct = broker.forLease({ job: { ...reviewAssignment(1, "first-device").job, id: "direct-review" },
    key: { ...reviewAssignment(1, "first-device").key, job: "direct-review" } },
    async (path) => {
      assert.doesNotMatch(path, /model-checkpoints/);
      if (path.endsWith("/reservation")) reservations++;
      return 204;
    },
    async () => assert.fail("A direct job requested a checkpoint"));
  assert.equal(await (await direct.request(checkpointPrompt, AbortSignal.timeout(1_000))).text(), delta + terminal);
  assert.equal(reservations, 3);
  assert.equal(provider.mock.callCount(), 3);
});
