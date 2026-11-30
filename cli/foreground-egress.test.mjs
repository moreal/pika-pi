import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { request } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { withEgressSocket } from "./foreground-egress.mjs";
import { createWebFetch } from "./foreground-webfetch.mjs";

function fetchPath(url) {
  return `/v1/fetch?url=${encodeURIComponent(url)}`;
}

function localRequest(socketPath, path, options) {
  return new Promise((resolve, reject) => {
    const client = request({ socketPath, path, agent: false, ...options }, async (response) => {
      try {
        resolve({ status: response.statusCode, body: JSON.parse(await text(response)) });
      } catch (error) {
        reject(error);
      }
    });
    client.on("error", reject);
    client.end();
  });
}

test("a private shell socket uses the same HTTPS origin, DNS and TLS policy as WebFetch", async () => {
  const queries = [];
  const pinned = [];
  const webFetch = createWebFetch({ origins: ["https://example.org"], timeoutMs: 1_000 }, {
    resolve(hostname) {
      queries.push(hostname);
      return ["93.184.216.34"];
    },
    request(options, respond) {
      pinned.push(options);
      const client = new EventEmitter();
      client.destroy = () => {};
      client.end = () => respond(Object.assign(Readable.from([Buffer.from("authorized content")]), {
        statusCode: 200, headers: { "content-type": "text/plain" },
      }));
      return client;
    },
  });
  const url = "https://example.org/docs?section=network&literal=%2B%25";
  const expected = await webFetch(url);
  const endpoint = await withEgressSocket(webFetch, new AbortController().signal, async (socket) => {
    assert.equal((await lstat(socket)).mode & 0o777, 0o600);
    assert.deepEqual(await localRequest(socket, fetchPath(url)), { status: 200, body: expected });
    for (const rejected of ["http://example.org/", "https://example.org:444/", "https://127.0.0.1/", "https://user:private@example.org/"]) {
      const result = await localRequest(socket, fetchPath(rejected));
      assert.equal(result.status, 403);
      assert.doesNotMatch(JSON.stringify(result), /private|127\.0\.0\.1|example\.org/);
    }
    const path = fetchPath(url);
    assert.equal((await localRequest(socket, path + "&url=https://other.example")).status, 400);
    assert.equal((await localRequest(socket, path, { method: "POST" })).status, 400);
    assert.equal((await localRequest(socket, path, { headers: { "Content-Length": 0 } })).status, 400);
    const tunnel = createConnection(socket);
    tunnel.on("connect", () => tunnel.write("CONNECT example.org:443 HTTP/1.1\r\nHost: example.org\r\n\r\n"));
    assert.equal(await text(tunnel), "");
    const reused = createConnection(socket);
    const get = `GET ${path} HTTP/1.1\r\nHost: pika\r\n\r\n`;
    reused.on("connect", () => reused.write(get + get));
    const replies = await text(reused);
    assert.equal(replies.match(/HTTP\/1\.1 200 OK/g)?.length, 1);
    return socket;
  });
  await assert.rejects(lstat(endpoint), { code: "ENOENT" });
  assert.deepEqual(queries, ["example.org", "example.org", "example.org"]);
  assert.deepEqual(pinned.map(({ method, path, servername }) => [method, path, servername]), [
    ["GET", "/docs?section=network&literal=%2B%25", "example.org"],
    ["GET", "/docs?section=network&literal=%2B%25", "example.org"],
    ["GET", "/docs?section=network&literal=%2B%25", "example.org"],
  ]);
});

test("the shell socket is drained and in-flight upstream work is aborted before disposal", async () => {
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  let client;
  const fetchWeb = async (_url, signal) => {
    started.resolve();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    stopped.resolve();
    signal.throwIfAborted();
  };
  const endpoint = await withEgressSocket(fetchWeb, new AbortController().signal, async (socket) => {
    client = assert.rejects(localRequest(socket, fetchPath("https://example.org/")));
    await started.promise;
    return socket;
  });
  await stopped.promise;
  await client;
  await assert.rejects(lstat(endpoint), { code: "ENOENT" });
});

test("a caller-owned private directory holds only the active egress socket", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pika-egress-test-")));
  const signal = new AbortController().signal;
  const fetchWeb = async () => ({ body: "private socket reply" });
  try {
    const socket = await withEgressSocket(fetchWeb, signal, async (socket) => {
      assert.equal(socket, join(directory, "socket"));
      assert.deepEqual(await localRequest(socket, fetchPath("https://example.org/")), {
        status: 200, body: { body: "private socket reply" },
      });
      return socket;
    }, directory);
    await assert.rejects(lstat(socket), { code: "ENOENT" });
    assert.equal((await lstat(directory)).isDirectory(), true);
    await chmod(directory, 0o755);
    await assert.rejects(withEgressSocket(fetchWeb, signal, assert.fail, directory), /private egress socket directory/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
