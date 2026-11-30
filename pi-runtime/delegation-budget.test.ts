import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { promisify } from "node:util";

test("the root session reconciles a delegated model settlement before its next request", async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "pika-delegated-budget-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const events: { event: string; id?: string; run?: string }[] = [];
  let delayedSettlement: string | undefined;
  let centralAvailable = false;
  let requests = 0;
  const server = createServer(async (request, response) => {
    const payload = JSON.parse(await text(request));
    const billing = /^\/v1\/projects\/sample\/model-requests\/([^/]+)\/(reservation|settlement)$/.exec(request.url ?? "");
    if (billing) {
      const [, id, event] = billing;
      events.push({ event, id, run: payload.run });
      if (event === "settlement" && id === delayedSettlement && !centralAvailable) {
        response.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"settlement delayed"}');
      } else {
        response.writeHead(204).end();
      }
      return;
    }
    events.push({ event: "provider" });
    const first = ++requests === 1;
    if (requests === 2) {
      delayedSettlement = events.at(-2)?.id;
    }
    const delta = first ? {
      tool_calls: [{ index: 0, id: "delegated-budget", type: "function", function: {
        name: "delegate", arguments: JSON.stringify({ tasks: [{
          agent: "worker",
          instructions: "Check the calculation.",
          evidence: "Return the independent total.",
          verification: "Recompute the total from the inputs.",
        }] }),
      } }],
    } : { content: "Completed." };
    const fragments = [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }] },
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
    ];
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const fragment of fragments) {
      response.write(`data: ${JSON.stringify({ id: "budget", object: "chat.completion.chunk", created: 1, model: payload.model, ...fragment })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const provider = join(temporary, "provider");
  const config = join(temporary, ".pika-pi");
  const token = join(temporary, "central-token");
  await mkdir(provider);
  await mkdir(config);
  await writeFile(token, "e".repeat(64), { mode: 0o600 });
  await writeFile(join(config, "config.toml"), '[agents.lead]\ndelegates = ["worker"]\n[agents.worker]\nrole = "reviewer"\n');
  await writeFile(join(provider, "models.json"), JSON.stringify({
    providers: { fixture: {
      baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "budget-fixture",
      models: [{ id: "fixture" }],
    } },
  }));
  await writeFile(join(provider, "settings.json"), JSON.stringify({
    defaultProvider: "fixture", defaultModel: "fixture", retry: { enabled: false },
  }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_") && !key.startsWith("PIKA_BUDGET_")));
  const brief = join(temporary, "brief.md");
  await writeFile(brief, "Check the run.");
  async function cli(...args: string[]) {
    const command = process.env.PIKA_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "pika-pi.mjs");
    const result = await promisify(execFile)(command, [...args, brief], {
      cwd: temporary, timeout: 15_000,
      env: {
        ...env, PI_CODING_AGENT_DIR: provider, PIKA_SESSIONS_DIR: join(temporary, "sessions"),
        PIKA_USER_CONFIG_FILE: join(temporary, "user.toml"), PIKA_CENTRAL_URL: origin,
        PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP: "1", PIKA_ADMIN_TOKEN_FILE: token,
        PIKA_BUDGET_PROJECT: "sample", PIKA_BUDGET_RATE_VERSION: "v1",
      },
    });
    return JSON.parse(result.stdout);
  }
  const first = await cli("run", "lead");
  assert.equal(first.reply, "Completed.");
  assert.ok(delayedSettlement);
  const reservations = events.filter(({ event }) => event === "reservation");
  assert.equal(reservations.length, 3);
  assert.ok(reservations.every(({ run }) => run === first.sessionId));
  assert.ok(events.some(({ event, id }) => event === "settlement" && id === delayedSettlement));
  const workerResult = JSON.parse(first.toolEvents[0].response.content[0].text).results[0];
  assert.equal(workerResult.state, "failed");
  assert.notEqual(workerResult.runId, first.sessionId);

  centralAvailable = true;
  events.length = 0;
  const resumed = await cli("resume", first.sessionId);
  assert.equal(resumed.sessionId, first.sessionId);
  assert.deepEqual(events.map(({ event }) => event), ["settlement", "reservation", "provider", "settlement"]);
  assert.equal(events[0].id, delayedSettlement);
});
