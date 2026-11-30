import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWebFetch } from "./foreground-webfetch.mjs";

function incoming(chunks, headers = {}, statusCode = 200) {
  return Object.assign(Readable.from(chunks), {
    headers: { "content-type": "text/plain; charset=UTF-8", ...headers },
    statusCode,
  });
}

function fixture({ answers = ["93.184.216.34"], response = () => incoming([Buffer.from("public")]), timeoutMs = 1_000, resolve } = {}) {
  const queries = [];
  const connections = [];
  const fetch = createWebFetch({ origins: ["https://EXAMPLE.org:443/", "https://example.org:444"], timeoutMs }, {
    resolve(hostname, signal) {
      queries.push({ hostname, signal });
      return resolve ? resolve(hostname, signal) : answers;
    },
    request(options, callback) {
      const client = new EventEmitter();
      const connection = { options, client, destroyed: false };
      connections.push(connection);
      client.end = () => {
        connection.response = response();
        callback(connection.response);
      };
      client.destroy = () => { connection.destroyed = true; };
      return client;
    },
  });
  return { fetch, queries, connections };
}

test("rejects unauthorized targets before DNS or connection and does not reflect credentials", async () => {
  const { fetch, queries, connections } = fixture();
  for (const url of [
    "http://example.org/", "https:example.org", "https://example.org.other.net/",
    "https://other.example.org/", "https://example.org:445/", "https://example.org:0/", "https://user:secret@example.org/",
    "https://@example.org/", "https://example.org/#", "https://example.org./", "https://example.org\\@other.net/",
    "https://2130706433/", "https://0x7f000001/", "https://[::ffff:127.0.0.1]/", "https://localhost/",
    "https://example.org/" + "é".repeat(1_024),
  ]) {
    await assert.rejects(fetch(url), (error) => {
      assert.doesNotMatch(error.message, /secret|other\.net|2130706433/);
      return true;
    });
  }
  for (const origin of ["https://example.org/.", "https://example.org/?", "https://example.org/path", "https://example.org/#"]) {
    assert.throws(() => createWebFetch({ origins: [origin], timeoutMs: 200 }));
  }
  assert.deepEqual(queries, []);
  assert.deepEqual(connections, []);
});

test("checks all DNS answers before pinning a fresh TLS GET to the exact approved host", async () => {
  const { fetch, queries, connections } = fixture({ answers: ["2606:4700::1111", "1.1.1.1"] });
  assert.deepEqual(await fetch("https://example.org:444/guide?q=term"), {
    url: "https://example.org:444/guide?q=term", status: 200, contentType: "text/plain", body: "public",
  });
  assert.equal(queries.length, 1);
  assert.equal(queries[0].hostname, "example.org");
  assert.equal(connections.length, 1);
  const { options, destroyed } = connections[0];
  assert.equal(options.signal, queries[0].signal);
  assert.equal(options.hostname, "example.org");
  assert.equal(options.servername, "example.org");
  assert.equal(Number(options.port), 444);
  assert.equal(options.path, "/guide?q=term");
  assert.equal(options.agent, false);
  assert.equal(options.method, "GET");
  assert.equal(options.rejectUnauthorized, true);
  assert.deepEqual(Object.keys(options.headers).sort(), ["accept", "accept-encoding"]);
  assert.equal(options.headers["accept-encoding"], "identity");
  assert.equal(destroyed, true);
  options.lookup("example.org", { all: false }, (error, address, family) => {
    assert.equal(error, null);
    assert.equal(address, "2606:4700::1111");
    assert.equal(family, 6);
  });
  options.lookup("example.org", { all: true }, (error, addresses) => {
    assert.equal(error, null);
    assert.deepEqual(addresses, [{ address: "2606:4700::1111", family: 6 }]);
  });
  options.lookup("redirect.example.org", {}, (error) => assert.match(error.message, /unexpected/i));
});

test("rejects every connection with a private, mapped, special-use, or oversized DNS answer set", async () => {
  for (const forbidden of [
    "0.0.0.1", "10.0.0.1", "100.127.0.1", "127.0.0.1", "169.254.169.254", "172.31.0.1", "192.168.0.1",
    "192.0.2.1", "198.19.1.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:93.184.216.34", "64:ff9b::7f00:1", "2001:db8::1", "2002::1",
    "3fff::1", "fd00::1", "fe80::1", "ff00::1", "2606:4700::1%eth0", "not-an-ip",
  ]) {
    const { fetch, connections } = fixture({ answers: ["1.1.1.1", forbidden] });
    await assert.rejects(fetch("https://example.org/"), /all DNS answers to be public/);
    assert.deepEqual(connections, []);
  }
  for (const answers of [[], Array(33).fill("1.1.1.1")]) {
    const { fetch, connections } = fixture({ answers });
    await assert.rejects(fetch("https://example.org/"), /bounded set/);
    assert.deepEqual(connections, []);
  }
});

test("rejects redirects before reading their body and closes the connection", async () => {
  let read = false;
  let redirect;
  const { fetch, connections } = fixture({ response: () => {
    redirect = incoming((function* () {
      read = true;
      yield Buffer.from("untrusted response");
    })(), { location: "https://sensitive.other.org/" }, 302);
    return redirect;
  } });
  await assert.rejects(fetch("https://example.org/"), { message: "WebFetch does not follow redirects" });
  assert.equal(read, false);
  assert.equal(redirect.destroyed, true);
  assert.equal(connections.length, 1);
  assert.equal(connections[0].destroyed, true);
});

test("bounds decoded text including streaming bodies and rejects ambiguous or encoded content", async () => {
  for (const [chunks, headers, expected] of [
    [[Buffer.alloc(48 * 1024 + 1, 32)], {}, /exceeds 48 KiB/],
    [[], { "content-length": "49153" }, /exceeds 48 KiB/],
    [[Buffer.from([0xff])], {}, /must use UTF-8/],
    [[], { "content-type": "text/plain; charset=iso-8859-1" }, /must use UTF-8/],
    [[], { "content-type": "application/octet-stream" }, /text content type/],
    [[], { "content-encoding": "gzip" }, /does not accept encoded/],
    [[], { "transfer-encoding": "gzip, chunked" }, /does not accept encoded/],
  ]) {
    const { fetch, connections } = fixture({ response: () => incoming(chunks, headers) });
    await assert.rejects(fetch("https://example.org/"), expected);
    assert.equal(connections[0].response.destroyed, true);
  }
  const { fetch } = fixture({
    response: () => incoming([Buffer.alloc(48 * 1024, 32)], { "content-type": "application/problem+json" }, 404),
  });
  const result = await fetch("https://example.org/missing");
  assert.equal(result.status, 404);
  assert.equal(result.contentType, "application/problem+json");
  assert.equal(Buffer.byteLength(result.body), 48 * 1024);
});

test("applies one deadline across DNS and a stalled response and tears down on caller abort", async () => {
  const { fetch, queries, connections } = fixture({
    timeoutMs: 100,
    resolve: async () => {
      await delay(20);
      return ["1.1.1.1"];
    },
    response: () => Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: { "content-type": "text/plain" } }),
  });
  await assert.rejects(fetch("https://example.org/"), /timed out/);
  assert.equal(queries[0].signal, connections[0].options.signal);
  assert.equal(queries[0].signal.aborted, true);
  assert.equal(connections[0].response.destroyed, true);
  assert.equal(connections[0].destroyed, true);

  const controller = new AbortController();
  let pending;
  const entered = new Promise((resolve) => { pending = resolve; });
  const resolving = fixture({ resolve: () => { pending(); return new Promise(() => {}); } });
  const aborted = resolving.fetch("https://example.org/", controller.signal);
  await entered;
  controller.abort();
  await assert.rejects(aborted, { name: "AbortError" });
  assert.equal(resolving.queries[0].signal.aborted, true);
  assert.deepEqual(resolving.connections, []);
});
