import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);

async function watch(context, remote, responses) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    (responses[requests.length - 1] ?? ((response) => response.writeHead(404).end('{}')))(response);
  });
  context.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const directory = await mkdtemp(join(tmpdir(), "pika-task-watch-"));
  context.after(() => rm(directory, { force: true, recursive: true }));
  const tokenFile = join(directory, "token");
  await writeFile(tokenFile, "a".repeat(64), { mode: 0o600 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const args = [join(import.meta.dirname, "pika-pi.mjs"), "task", ...(remote ? ["--central"] : []), "watch", "task-example", "4"];
  const result = run(process.execPath, args, { timeout: 12_000, env: {
    ...process.env,
    PIKA_SERVICE_URL: origin,
    PIKA_CENTRAL_URL: origin,
    PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP: "1",
    PIKA_ADMIN_TOKEN_FILE: tokenFile,
  } });
  return { result, requests };
}

const page = (event) => (response) => response.writeHead(200, { "Content-Type": "application/json" })
  .end(JSON.stringify({ state: event.state, events: [event] }));

for (const remote of [false, true]) {
  const target = remote ? "Central" : "local service";
  test(`task watch resumes its last cursor through ${target} interruptions`, async (context) => {
    const first = { cursor: 5, state: "running" };
    const last = { cursor: 9, state: "succeeded" };
    const { result, requests } = await watch(context, remote, [
      page(first),
      (response) => response.socket.destroy(),
      (response) => response.writeHead(503).end("temporarily unavailable"),
      page(last),
    ]);
    const { stdout } = await result;
    assert.deepEqual(stdout.trim().split("\n").map((line) => JSON.parse(line)), [first, last]);
    assert.deepEqual(requests, [4, 5, 5, 5].map((cursor) => `/v1/tasks/task-example/events?after=${cursor}`));
  });

  test(`task watch fails immediately when ${target} denies access`, async (context) => {
    const { result, requests } = await watch(context, remote, [
      (response) => response.writeHead(401, { "Content-Type": "application/json" }).end('{"error":"Denied"}'),
    ]);
    await assert.rejects(result, { code: 1, stderr: /Denied/ });
    assert.equal(requests.length, 1);
  });
}
