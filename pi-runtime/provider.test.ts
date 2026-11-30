import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

test("Pi CLI uses the configured HTTP model and restores it with the saved conversation", async (context) => {
  const calls: { authorization: string | undefined; body: { model: string; messages: { role: string; content: string | { type: string; text?: string }[] }[] } }[] = [];
  const telemetry: { path: string; body: string }[] = [];
  const budgetEvents: { event: string; id?: string; body?: unknown }[] = [];
  let allowBudget = false;
  let failSettlement = false;
  const server = createServer(async (request, response) => {
    const raw = await text(request);
    if (request.url === "/v1/traces" || request.url === "/v1/metrics") {
      telemetry.push({ path: request.url, body: raw });
      response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      return;
    }
    const billing = /^\/v1\/projects\/budget-test\/model-requests\/([^/]+)\/(reservation|settlement)$/.exec(request.url ?? "");
    if (billing) {
      assert.equal(request.headers.authorization, "Bearer " + "e".repeat(64));
      const [, id, event] = billing;
      budgetEvents.push({ event, id, body: JSON.parse(raw) });
      if (event === "reservation" && !allowBudget) {
        response.writeHead(402, { "Content-Type": "application/json" }).end('{"error":"project budget cannot reserve this model request"}');
      } else if (event === "settlement" && failSettlement) {
        response.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"central unavailable"}');
      } else {
        response.writeHead(204).end();
      }
      return;
    }
    const body = JSON.parse(raw);
    budgetEvents.push({ event: "provider" });
    calls.push({ authorization: request.headers.authorization, body });
    if (calls.length === 3) {
      response.writeHead(400, { "Content-Type": "application/json" }).end('{"error":{"message":"PRIVATE_PROVIDER_FAILURE"}}');
      return;
    }
    if (calls.length === 4 || calls.length === 9) {
      response.writeHead(503, { "Content-Type": "application/json" }).end('{"error":{"message":"Service unavailable"}}');
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (fragment: object) => response.write(`data: ${JSON.stringify({
      id: "pika-provider-test", object: "chat.completion.chunk", created: 1,
      model: body.model, ...fragment,
    })}\n\n`);
    await delay(25);
    send({ choices: [{ index: 0, delta: { content: "Configured provider " }, finish_reason: null }] });
    await delay(35);
    send({ choices: [{ index: 0, delta: { content: "answered." }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    if (calls.length === 1 || calls.length === 6) send({ choices: [], usage: {
      prompt_tokens: 40, completion_tokens: 9, total_tokens: 49,
      prompt_tokens_details: { cached_tokens: 12, cache_write_tokens: 3 },
    } });
    response.end("data: [DONE]\n\n");
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EPERM") {
      context.skip("Loopback sockets are unavailable in this sandbox");
      return;
    }
    throw error;
  }
  context.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const temporary = await mkdtemp(join(tmpdir(), "pika-provider-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const piDir = join(temporary, "pi");
  const config = join(temporary, ".pika-pi");
  await mkdir(piDir);
  await mkdir(config);
  await writeFile(join(config, "config.toml"), '[agents.pika-provider-test]\n');
  await writeFile(join(piDir, "models.json"), JSON.stringify({
    providers: {
      "pika-test": {
        baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions",
        apiKey: "$PIKA_TEST_PROVIDER_KEY", models: [{ id: "first-model" }, { id: "second-model" }],
      },
    },
  }));
  const settings = (model: string, providerRetries = 0) => writeFile(join(piDir, "settings.json"), JSON.stringify({
    defaultProvider: "pika-test", defaultModel: model,
    retry: { maxRetries: 1, baseDelayMs: 20, provider: { maxRetries: providerRetries } },
  }));
  const brief = join(temporary, "brief.md");
  const cli = async (args: string[], prompt: string, extraEnv: NodeJS.ProcessEnv = {}) => {
    await writeFile(brief, prompt);
    const command = process.env.PIKA_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "pika-pi.mjs");
    const response = await promisify(execFile)(command, [...args, brief], {
      cwd: temporary, timeout: 15_000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_"))),
        PI_CODING_AGENT_DIR: piDir,
        PIKA_TEST_PROVIDER_KEY: "fixture-key",
        PIKA_SESSIONS_DIR: join(temporary, "sessions"),
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}`,
        ...extraEnv,
      },
    });
    assert.doesNotMatch(response.stdout, /fixture-key/);
    return JSON.parse(response.stdout);
  };

  await settings("first-model");
  const first = await cli(["run", "pika-provider-test"], "First prompt.");
  assert.equal(first.usage.source, "provider");
  assert.match(first.reply, /Configured provider answered/);
  await settings("second-model");
  const resumed = await cli(["resume", first.sessionId], "Second prompt.");
  assert.equal(resumed.sessionId, first.sessionId);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(({ body }) => body.model), ["first-model", "first-model"]);
  assert.ok(calls.every(({ authorization }) => authorization === "Bearer fixture-key"));
  const userPrompts = calls[1].body.messages.filter(({ role }) => role === "user")
    .map(({ content }) => typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""));
  assert.deepEqual(userPrompts, ["First prompt.", "Second prompt."]);
  await assert.rejects(cli(["resume", first.sessionId], "Third prompt."), /PRIVATE_PROVIDER_FAILURE/);
  const journal = join(temporary, "sessions", first.sessionId, "model-requests");
  const records = await Promise.all((await readdir(journal)).map(async (file) => {
    const raw = await readFile(join(journal, file), "utf8");
    assert.doesNotMatch(raw, /First prompt|Second prompt|Third prompt|PRIVATE_PROVIDER_FAILURE|fixture-key/);
    const record = JSON.parse(raw);
    assert.equal(file, record.requestId + ".json");
    return record;
  }));
  records.sort((a, b) => a.span.startedAtMs - b.span.startedAtMs);
  assert.equal(records.length, 3);
  assert.equal(new Set(records.map((record) => record.requestId)).size, 3);
  assert.deepEqual(records.map((record) => record.outcome), ["succeeded", "succeeded", "failed"]);
  assert.deepEqual(records.map((record) => record.usage), [
    { input: 25, output: 9, cacheRead: 12, cacheWrite: 3 }, null, null,
  ]);
  assert.ok(records[0].firstOutputMs >= 20);
  assert.ok(records[0].outputTokensPerSecond > 0);
  assert.equal(records[1].outputTokensPerSecond, undefined);
  assert.equal(records[2].firstOutputMs, undefined);
  const exported = telemetry.filter(({ path }) => path === "/v1/traces").flatMap(({ body }) => {
    assert.doesNotMatch(body, /First prompt|Second prompt|Third prompt|PRIVATE_PROVIDER_FAILURE|fixture-key/);
    const spans = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans;
    const agent = spans.find((span) => span.name === "pika.agent");
    return spans.filter((span) => span.name === "chat first-model").map((span) => {
      assert.equal(span.parentSpanId, agent.spanId);
      return span;
    });
  });
  assert.deepEqual(exported.map((span) => span.status.code), [1, 1, 2]);
  assert.ok(exported[0].attributes.some(({ key, value }) => key === "gen_ai.usage.input_tokens" && value.intValue === "40"));
  const metrics = telemetry.filter(({ path }) => path === "/v1/metrics").flatMap(({ body }) => {
    assert.doesNotMatch(body, new RegExp(first.sessionId));
    return JSON.parse(body).resourceMetrics[0].scopeMetrics[0].metrics;
  });
  assert.equal(metrics.filter(({ name }) => name === "gen_ai.client.operation.duration").length, 3);
  assert.equal(metrics.filter(({ name }) => name === "gen_ai.client.token.usage").length, 1);
  assert.equal(metrics.filter(({ name }) => name === "pika.model.output_tokens_per_second").length, 1);
  const retry = await cli(["resume", first.sessionId], "Retry prompt.");
  assert.equal(retry.sessionId, first.sessionId);
  assert.equal(calls.length, 5);
  const knownRequestIds = new Set(records.map(({ requestId }) => requestId));
  const retryRecords = await Promise.all((await readdir(journal)).map(async (file) =>
    JSON.parse(await readFile(join(journal, file), "utf8"))));
  const retries = retryRecords.filter(({ requestId }) => !knownRequestIds.has(requestId))
    .sort((a, b) => a.span.startedAtMs - b.span.startedAtMs);
  assert.deepEqual(retries.map(({ outcome }) => outcome), ["failed", "succeeded"]);
  assert.equal(retries[0].span.traceId, retries[1].span.traceId);
  const modelsPath = join(piDir, "models.json");
  const models = JSON.parse(await readFile(modelsPath, "utf8"));
  models.providers["pika-test"].models = [{ id: "second-model" }];
  await writeFile(modelsPath, JSON.stringify(models));
  await assert.rejects(cli(["resume", first.sessionId], "Third prompt."), /Cannot restore the model pika-test\/first-model/);
  assert.equal(calls.length, 5);
  const tokenFile = join(temporary, "central-token");
  await writeFile(tokenFile, "e".repeat(64), { mode: 0o600 });
  const billingEnv = {
    PIKA_CENTRAL_URL: `http://127.0.0.1:${address.port}`,
    PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP: "1",
    PIKA_ADMIN_TOKEN_FILE: tokenFile,
    PIKA_BUDGET_PROJECT: "budget-test",
    PIKA_BUDGET_RATE_VERSION: "v1",
  };
  budgetEvents.length = 0;
  await assert.rejects(cli(["run", "pika-provider-test"], "Denied request.", billingEnv), /project budget cannot reserve/);
  assert.deepEqual(budgetEvents.map(({ event }) => event), ["reservation"]);
  assert.equal(calls.length, 5);
  allowBudget = true;
  budgetEvents.length = 0;
  const funded = await cli(["run", "pika-provider-test"], "Funded request.", billingEnv);
  assert.deepEqual(budgetEvents.map(({ event }) => event), ["reservation", "provider", "settlement"]);
  assert.equal(budgetEvents[0].id, budgetEvents[2].id);
  assert.deepEqual(budgetEvents[2].body, { usage: { input: 25, output: 9, cacheRead: 12, cacheWrite: 3 } });
  failSettlement = true;
  budgetEvents.length = 0;
  await assert.rejects(cli(["resume", funded.sessionId], "Deferred settlement.", billingEnv), /central unavailable/);
  assert.deepEqual(budgetEvents.map(({ event }) => event), ["reservation", "provider", "settlement"]);
  const unsettledId = budgetEvents[2].id;
  failSettlement = false;
  budgetEvents.length = 0;
  await cli(["resume", funded.sessionId], "Reconcile and continue.", billingEnv);
  assert.deepEqual(budgetEvents.map(({ event }) => event), ["settlement", "reservation", "provider", "settlement"]);
  assert.equal(budgetEvents[0].id, unsettledId);
  await settings("second-model", 1);
  budgetEvents.length = 0;
  await cli(["resume", funded.sessionId], "Budgeted retry.", billingEnv);
  assert.deepEqual(budgetEvents.map(({ event }) => event), [
    "reservation", "provider", "settlement", "reservation", "provider", "settlement",
  ]);
  assert.notEqual(budgetEvents[0].id, budgetEvents[3].id);
});
