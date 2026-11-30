import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

const groupPath = "/v1/task-groups/group-example";

async function taskGroup(context, routes = {}) {
  const directory = await mkdtemp(join(tmpdir(), "pika-task-group-"));
  context.after(() => rm(directory, { force: true, recursive: true }));
  const tokenFile = join(directory, "token");
  const token = "a".repeat(64);
  await writeFile(tokenFile, token, { mode: 0o600 });

  const requests = [];
  const server = createServer(async (request, response) => {
    const { method, url, headers } = request;
    const content = await text(request);
    if (url === "/v1/traces") {
      response.writeHead(200).end();
      return;
    }
    requests.push({ method, url, body: content ? JSON.parse(content) : null, traceparent: headers.traceparent });
    const key = `${method} ${url}`;
    const authorized = headers.authorization === `Bearer ${token}`;
    response.writeHead(authorized && Object.hasOwn(routes, key) ? 200 : 404, { "Content-Type": "application/json" });
    response.end(JSON.stringify(authorized ? routes[key] ?? { error: "Unexpected route" } : { error: "Unauthorized" }));
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_")));

  async function run(args, input = "", remote = true) {
    const child = spawn(process.execPath, [join(import.meta.dirname, "pika-pi.mjs"), "task",
      ...(remote ? ["--central"] : []), "group", ...args], {
      timeout: 8_000,
      env: {
        ...env,
        PIKA_SERVICE_URL: origin,
        PIKA_CENTRAL_URL: origin,
        PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP: "1",
        PIKA_ADMIN_TOKEN_FILE: tokenFile,
        OTEL_EXPORTER_OTLP_ENDPOINT: origin,
      },
    });
    child.stdin.end(input);
    const [stdout, stderr, [status]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
    return { stdout, stderr, status };
  }

  return { run, requests, directory };
}

const group = {
  id: "group-example", kind: "implementation-group", outcome: "Shared outcome\n", state: "queued", phase: "queued",
  targets: [
    { id: "implementation-child-one", project: "one", issueId: "issue-1", state: "queued", phase: "queued" },
    { id: "implementation-child-two", project: "two", issueId: null, state: "queued", phase: "queued" },
  ],
};

test("Central group submit sends an explicit ordered list of project targets and a trace context", async (context) => {
  const { run, requests } = await taskGroup(context, { "POST /v1/task-groups": group });
  const result = await run(["submit", "-", "example", "--target=one:issue-1", "--target=two"], "Shared outcome\n");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), group);
  assert.equal(requests.length, 1);
  assert.match(requests[0].traceparent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
  assert.deepEqual(requests[0].body, {
    requestId: "example", outcome: "Shared outcome\n",
    targets: [{ project: "one", issueId: "issue-1" }, { project: "two" }],
  });
});

test("group submit rejects ambiguous targets and local group actions before contacting the service", async (context) => {
  const { run, requests } = await taskGroup(context);
  const cases = [
    ["--target=one"],
    ["--target=one:issue-1", "--target=one:issue-2"],
    ["--target=one", "--target=two:"],
    ["--target=one:issue:extra", "--target=two"],
    ["--targets=-"],
    ["--targets=targets.json", "--target=one", "--target=two"],
    ["--target=one", "--target=two", "--planning-project=other"],
    Array.from({ length: 9 }, (_, index) => `--target=project-${index}`),
  ];
  for (const targets of cases) {
    const result = await run(["submit", "-", "example", ...targets], "Shared outcome");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /targets|project identifier/i);
  }
  const local = await run(["status", "group-example"], "", false);
  assert.equal(local.status, 1, local.stderr);
  assert.deepEqual(requests, []);
});

test("Central group submit passes through project-specific instructions and dependencies", async (context) => {
  const { run, requests, directory } = await taskGroup(context, { "POST /v1/task-groups": group });
  const targetsPath = join(directory, "targets.json");
  const targets = [
    { project: "two", outcome: "Update consumer", criteria: ["Uses new schema"], dependsOn: ["one"] },
    { project: "one", issueId: "issue-1", outcome: "Publish schema", constraints: ["Keep old clients working"] },
  ];
  await writeFile(targetsPath, JSON.stringify(targets));

  const result = await run(["submit", "-", "example", `--targets=${targetsPath}`, "--planning-project=one"], "Shared outcome");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(requests[0].body, { requestId: "example", outcome: "Shared outcome", targets, planningProject: "one" });
});

test("Central group status and cancel report the aggregate and the child tasks", async (context) => {
  const cancelled = { ...group, state: "cancelled", phase: "cancelled" };
  const { run, requests } = await taskGroup(context, {
    [`GET ${groupPath}`]: group,
    [`POST ${groupPath}/cancel`]: cancelled,
  });
  for (const [action, expected] of [["status", group], ["cancel", cancelled]]) {
    const result = await run([action, "group-example"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected);
  }
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`), [`GET ${groupPath}`, `POST ${groupPath}/cancel`]);
});

test("Central group watch drains other projects' events after an early child failure", async (context) => {
  const failed = { cursor: 8, taskId: "implementation-child-one", project: "one", phase: "failed", state: "failed" };
  const succeeded = { cursor: 12, taskId: "implementation-child-two", project: "two", phase: "completed", state: "succeeded" };
  const { run, requests } = await taskGroup(context, {
    [`GET ${groupPath}/events?after=5`]: { state: "running", phase: "running", events: [failed] },
    [`GET ${groupPath}/events?after=8`]: { state: "failed", phase: "failed", events: [succeeded] },
    [`GET ${groupPath}/events?after=12`]: { state: "failed", phase: "failed", events: [] },
  });
  const result = await run(["watch", "group-example", "5"]);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(result.stdout.trim().split("\n").map(JSON.parse), [failed, succeeded]);
  assert.deepEqual(requests.map(({ url }) => url), [5, 8, 12].map((cursor) => `${groupPath}/events?after=${cursor}`));
});
