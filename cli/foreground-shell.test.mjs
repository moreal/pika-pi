import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { runForegroundShell } from "./foreground-shell.mjs";

test("Bash connects only to its granted egress socket", {
  skip: !process.env.PIKA_FOREGROUND_BASH || !process.env.PIKA_FOREGROUND_CURL,
}, async (context) => {
  const directory = await mkdtemp(join(await realpath("/tmp"), "pika-test-egress-"));
  const grantedSocket = join(directory, "granted.sock");
  const unrelatedSocket = join(directory, "unrelated.sock");
  const requests = [];
  const granted = createServer((request, response) => {
    requests.push(request.url);
    response.end("granted");
  });
  const unrelated = createServer((_request, response) => {
    requests.push("unrelated");
    response.end("unrelated");
  });
  const tcp = createServer((_request, response) => {
    requests.push("tcp");
    response.end("tcp");
  });
  context.after(async () => {
    await Promise.all([granted, unrelated, tcp].map((server) => new Promise((resolve) => server.close(resolve))));
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([
    once(granted.listen(grantedSocket), "listening"),
    once(unrelated.listen(unrelatedSocket), "listening"),
    once(tcp.listen(0, "127.0.0.1"), "listening"),
  ]);
  await chmod(grantedSocket, 0o600);
  const run = (command, egressSocket) => runForegroundShell({
    command, directory, egressSocket, timeoutMs: 5_000, signal: new AbortController().signal, env: process.env,
  });
  const noEgress = await run('test -z "${PIKA_EGRESS_SOCKET-}" && ! curl --version');
  assert.equal(noEgress.exitCode, 0, noEgress.stderr);
  const response = await run([
    "set -e",
    `test "$(curl -fsS --unix-socket "$PIKA_EGRESS_SOCKET" http://pika/granted)" = granted`,
    `if curl -fsS --unix-socket "${unrelatedSocket}" http://pika/unrelated 2>/dev/null; then exit 41; fi`,
    `if curl -fsS --noproxy '*' http://127.0.0.1:${tcp.address().port}/ 2>/dev/null; then exit 42; fi`,
  ].join("\n"), grantedSocket);
  assert.equal(response.exitCode, 0, response.stderr);
  assert.deepEqual(requests, ["/granted"]);
});
