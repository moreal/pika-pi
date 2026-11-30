import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { promisify } from "node:util";

type Message = { role: string; content: string | { text?: string }[] };

function content(message: Message) {
  return typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
}

test("foreground WebFetch enforces origin grants and respects a narrower resume policy", async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "pika-webfetch-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const project = join(temporary, "project");
  const provider = join(temporary, "provider");
  const config = join(project, ".pika-pi");
  const operator = join(temporary, "operator.toml");
  await mkdir(config, { recursive: true });
  await mkdir(provider);
  const agents = '[agents.browser]\nrole = "reviewer"\n';
  await writeFile(join(config, "config.toml"), agents);
  const traces: string[] = [];
  const blockedResults: string[] = [];
  const publicProbe = process.env.PIKA_TEST_PUBLIC_WEBFETCH === "1";
  const lima = process.platform === "darwin" && process.env.PIKA_TEST_LIMA_RESOURCES === "1";
  let localProbe = false;
  let fetched: string | undefined;
  let origin: string;
  const server = createServer(async (request, response) => {
    try {
      if (request.url === "/probe") {
        localProbe = true;
        response.writeHead(200, { "Content-Type": "text/plain" }).end("HOST_ONLY");
        return;
      }
      if (request.url === "/v1/traces") {
        traces.push(await text(request));
        response.writeHead(200).end("{}");
        return;
      }
      const payload = JSON.parse(await text(request));
      const messages: Message[] = payload.messages;
      const latest = messages.findLastIndex(({ role }) => role === "user");
      const prompt = content(messages[latest]);
      const toolNames = (payload.tools ?? []).map(({ function: tool }: { function: { name: string } }) => tool.name);
      const replies = messages.slice(latest + 1).filter(({ role }) => role === "tool").map(content);
      let next: string | undefined;
      if (prompt === "Try authorized and unauthorized fetches.") {
        assert.deepEqual(toolNames, ["webfetch"]);
        const targets = [
          `${origin}/probe`,
          "https://not-authorized.invalid/?PRIVATE_TOOL_QUERY",
          "https://a:b@example.com/",
          ...(publicProbe ? ["https://example.com/"] : []),
        ];
        blockedResults.splice(0, replies.length, ...replies.slice(0, 3));
        if (replies.length === 4) fetched = replies[3];
        next = targets[replies.length];
      } else if (prompt === "Use default policy.") {
        assert.deepEqual(toolNames, ["read"]);
      } else {
        assert.deepEqual(toolNames, []);
      }
      const delta = next === undefined ? { content: "WebFetch fixture complete." } : { tool_calls: [{
        index: 0, id: `webfetch-${replies.length}`, type: "function",
        function: { name: "webfetch", arguments: JSON.stringify({ url: next }) },
      }] };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const entry of [{ index: 0, delta, finish_reason: null }, {
        index: 0, delta: {}, finish_reason: next === undefined ? "stop" : "tool_calls",
      }]) {
        response.write(`data: ${JSON.stringify({ id: "webfetch", object: "chat.completion.chunk", created: 1, model: payload.model, choices: [entry] })}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    } catch (error) {
      response.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
  await writeFile(join(provider, "models.json"), JSON.stringify({ providers: { web: {
    baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "web-fixture-key",
    models: [{ id: "webfetch" }],
  } } }));
  await writeFile(join(provider, "settings.json"), JSON.stringify({
    defaultProvider: "web", defaultModel: "webfetch", retry: { enabled: false },
  }));
  const brief = join(temporary, "brief.md");
  async function cli(args: string[], prompt: string) {
    await writeFile(brief, prompt);
    const executable = process.env.PIKA_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "pika-pi.mjs");
    const result = await promisify(execFile)(executable, [...args, brief], {
      cwd: project, timeout: 30_000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_") && !key.startsWith("PIKA_BUDGET_"))),
        PIKA_USER_CONFIG_FILE: operator, PI_CODING_AGENT_DIR: provider, PIKA_SESSIONS_DIR: join(temporary, "sessions"),
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${origin}/v1/traces`,
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/json",
      },
    });
    assert.doesNotMatch(result.stdout, /HOST_ONLY|web-fixture-key/);
    return JSON.parse(result.stdout);
  }
  assert.equal((await cli(["run", "browser"], "Use default policy.")).reply, "WebFetch fixture complete.");
  await writeFile(operator, '[sandbox]\nnetwork = "allowlisted"\nweb_origins = ["https://example.com"]\ntools = ["webfetch"]\ntimeout_ms = 8000\n' +
    (lima ? "cpu_percent = 60\nmemory_bytes = 67108864\nmax_processes = 24\n" : ""));
  const run = await cli(["run", "browser"], "Try authorized and unauthorized fetches.");
  assert.deepEqual(run.toolCalls.map(({ name, ok }: { name: string; ok: boolean }) => [name, ok]), [
    ["webfetch", false], ["webfetch", false], ["webfetch", false], ...(publicProbe ? [["webfetch", true]] : []),
  ], publicProbe ? fetched : undefined);
  assert.equal(blockedResults.length, 3);
  assert.doesNotMatch(blockedResults.join("\n"), /a:b@|PRIVATE_TOOL_QUERY|HOST_ONLY/);
  assert.ok(!localProbe);
  if (publicProbe) {
    assert.ok(fetched);
    const page = JSON.parse(fetched);
    assert.equal(page.url, "https://example.com/");
    assert.ok(page.status >= 200 && page.status < 300);
    assert.ok(page.body.length > 0);
  }
  await writeFile(join(config, "config.toml"), agents + '\n[sandbox]\nnetwork = "none"\n');
  const resumed = await cli(["resume", run.sessionId], "Narrow network access.");
  assert.equal(resumed.sessionId, run.sessionId);
  assert.equal(resumed.reply, "WebFetch fixture complete.");
  assert.ok(traces.length >= 3);
  assert.doesNotMatch(traces.join("\n"), /PRIVATE_TOOL_QUERY|web-fixture-key|HOST_ONLY|example\.com/);
});
