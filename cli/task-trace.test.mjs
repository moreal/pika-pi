import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

test("implementation submissions propagate W3C context without including task content in telemetry", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pika-cli-task-trace-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, "token");
  await writeFile(tokenFile, "e".repeat(64), { mode: 0o600 });

  const requests = [];
  const exports = [];
  const server = createServer(async (request, response) => {
    const body = JSON.parse(await text(request));
    if (request.url === "/v1/traces") {
      exports.push(body);
      response.writeHead(200).end("{}");
      return;
    }
    const { traceparent, authorization } = request.headers;
    requests.push({ path: request.url, body, traceparent, authorization });
    const central = Boolean(authorization);
    const legacy = request.url === "/api/implementations";
    const id = `${central || legacy ? "implementation" : "task"}-${body.requestId}`;
    const traceId = traceparent?.split("-")[1];
    const result = body.requestId === "rejected" ? { error: "Rejected" } : {
      id, phase: "queued", ...(body.requestId !== "old-service" && { traceId }),
    };
    response.writeHead(body.requestId === "rejected" ? 409 : 202, { "Content-Type": "application/json" });
    response.end(JSON.stringify(result));
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_")));
  const submit = async (args, telemetry = {}) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "pika-pi.mjs"), ...args], {
      env: {
        ...env,
        PIKA_SERVICE_URL: origin,
        PIKA_CENTRAL_URL: origin,
        PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP: "1",
        PIKA_ADMIN_TOKEN_FILE: tokenFile,
        OTEL_EXPORTER_OTLP_ENDPOINT: origin,
        ...telemetry,
      },
    });
    child.stdin.end("private implementation instructions");
    const [stdout, stderr, [status]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
    return { stdout, stderr, status };
  };

  const localSandbox = { implementation: { tools: ["read", "edit"], timeoutMs: 10_000, resources: { cpuPercent: 50 } } };
  const centralSandbox = { reviewer: { network: "none", workspace: "read-only" } };
  for (const { args, id, path, central, skills, sandbox } of [
    { args: ["task", "submit", "example", "-", "new-local", "--skills=operator:", `--sandbox=${JSON.stringify(localSandbox)}`],
      id: "task-new-local", path: "/v1/tasks", central: false, skills: { operator: [] }, sandbox: localSandbox },
    { args: ["task", "--central", "submit", "example", "-", "new-central", "--skills=implementation:private-proof,check", `--sandbox=${JSON.stringify(centralSandbox)}`],
      id: "implementation-new-central", path: "/v1/tasks", central: true, skills: { implementation: ["private-proof", "check"] }, sandbox: centralSandbox },
    { args: ["submit", "issue-id", "-", "new-legacy"], id: "implementation-new-legacy", path: "/api/implementations", central: false },
  ]) {
    const result = await submit(args);
    assert.equal(result.status, 0, result.stderr);
    const submitted = JSON.parse(result.stdout);
    const request = requests.at(-1);
    assert.equal(request.path, path);
    assert.equal(Boolean(request.authorization), central);
    assert.deepEqual(request.body.skills, skills);
    assert.deepEqual(request.body.sandbox, sandbox);
    assert.match(request.traceparent, /^00-(?!0{32})[a-f0-9]{32}-(?!0{16})[a-f0-9]{16}-01$/);
    assert.equal(Object.hasOwn(request.body, "traceparent"), false);
    assert.equal(Object.hasOwn(request.body, "traceId"), false);
    const span = exports.at(-1).resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(span.name, "pika.implementation.submit");
    assert.equal(span.kind, 3);
    assert.equal(span.status.code, 1);
    assert.equal(span.traceId, submitted.traceId);
    assert.equal(`00-${span.traceId}-${span.spanId}-01`, request.traceparent);
    assert.equal(submitted.id, id);
    assert.deepEqual(span.attributes, [{ key: "pika.run.id", value: { stringValue: id } }]);
    assert.doesNotMatch(JSON.stringify(exports), /private implementation instructions|private-proof/);
  }
  assert.equal(exports.length, 3);
  for (const argv of [
    ["task", "submit", "example", "-", "invalid-skills", "--skills=operator:one,one"],
    ["task", "submit", "example", "-", "invalid-skills", "--skills=operator:", "--skills=operator:one"],
    ["task", "--central", "submit", "example", "-", "review-skills", `--revision=${"a".repeat(40)}`, "--skills=reviewer:"],
  ]) {
    const invalid = await submit(argv);
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.match(invalid.stderr, /skill/i);
  }
  assert.equal(requests.length, 3);

  for (const flags of [["--sandbox={"], ["--sandbox=null"], ["--sandbox=[]"],
    [`--revision=${"a".repeat(40)}`, "--sandbox={}"],
  ]) {
    const result = await submit(["task", "--central", "submit", "example", "-", "invalid-sandbox", ...flags]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /sandbox/i);
  }
  assert.equal(requests.length, 3);

  const older = await submit(["submit", "issue-id", "-", "old-service"], { OTEL_SDK_DISABLED: "true" });
  assert.equal(older.status, 0, older.stderr);
  assert.deepEqual(JSON.parse(older.stdout), { id: "implementation-old-service", phase: "queued" });
  assert.equal(requests.at(-1).traceparent, undefined);
  assert.equal(exports.length, 3);

  const rejected = await submit(["task", "submit", "example", "-", "rejected"]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Rejected/);
  assert.equal(exports.length, 4);
  const failure = exports.at(-1).resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(failure.status.code, 2);
  assert.equal(`00-${failure.traceId}-${failure.spanId}-01`, requests.at(-1).traceparent);

  const empty = await submit(["task", "submit", "example", "-", "empty-sandbox", "--sandbox={}"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(Object.hasOwn(requests.at(-1).body, "sandbox"), false);
});
