import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const daemon = fileURLToPath(new URL("./daemon.mjs", import.meta.url));
const token = "2".repeat(64);
const runtimePathsFile = process.env.PIKA_TEST_DEVICE_NODE_CLOSURE;
const supported = process.platform === "darwin" || (process.platform === "linux" &&
  runtimePathsFile && process.env.PIKA_BWRAP && process.env.PIKA_SANDBOX_PROBE && process.env.PIKA_SANDBOX_PROBE_CLOSURE);

async function deviceFixture(context, statusFor) {
  const directory = await mkdtemp(join(tmpdir(), "pika-enrollment-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, "state");
  const profiles = join(directory, "profiles.json");
  const enrollment = join(directory, "enrollment-token");
  const review = { argv: [process.execPath] };
  if (process.platform === "linux") review.runtimePathsFile = runtimePathsFile;
  await writeFile(profiles, JSON.stringify({ review }));
  await writeFile(enrollment, token, { mode: 0o600 });

  const requests = [];
  const reports = [];
  const server = createServer(async (request, reply) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const received = { path: request.url, auth: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) };
    if (request.url.endsWith("/setup-status")) {
      reports.push(received);
      reply.writeHead(204).end();
      return;
    }
    requests.push(received);
    const status = statusFor(requests.at(-1));
    if (status === "timeout") return;
    if (status === "disconnect") request.socket.destroy();
    else reply.writeHead(status).end();
  });
  context.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PIKA_DEVICE_")));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const start = (enrollmentOnly = false) => run(process.execPath, enrollmentOnly ? [daemon, "--enroll-only"] : [daemon], { timeout: 10_000, env: {
    ...env,
    PIKA_CENTRAL_URL: origin,
    PIKA_DEVICE_ALLOW_LOOPBACK_HTTP: "1",
    PIKA_DEVICE_ID: "worker",
    STATE_DIRECTORY: state,
    PIKA_DEVICE_PROFILES_FILE: enrollmentOnly ? "" : profiles,
    PIKA_ENROLLMENT_TOKEN_FILE: enrollment,
  } });
  return { start, state, origin, enrollment, requests, reports };
}

test("checking the model uses the configured provider without enrolling or printing provider data", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pika-model-check-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = join(directory, "state");
  const config = join(directory, "model.json");
  const credential = join(directory, "model-token");
  const requests = [];
  const reports = [];
  let status = 200;
  let frames = [];
  const server = createServer(async (request, reply) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const received = { path: request.url, auth: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) };
    if (request.url.endsWith("/setup-status")) {
      reports.push(received);
      reply.writeHead(204).end();
      return;
    }
    requests.push(received);
    reply.writeHead(status, { "content-type": "text/event-stream" }).end(frames.join(""));
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(credential, "fixture-provider-token", { mode: 0o600 });
  await writeFile(config, JSON.stringify({
    endpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, id: "fixture",
    provider: "fixture", version: "v1", contextWindow: 8192, maxTokens: 40,
  }));
  const check = (report = {}) => run(process.execPath, [daemon, "--check-model"], { timeout: 5_000, env: {
    STATE_DIRECTORY: state, PIKA_DEVICE_MODEL_CONFIG_FILE: config, PIKA_DEVICE_MODEL_TOKEN_FILE: credential,
    PIKA_DEVICE_MODEL_ALLOW_LOOPBACK_HTTP: "1",
    ...report,
  } });
  const output = 'data: {"choices":[{"delta":{"content":"fixture-private-output"}}]}\n\n';
  const usage = 'data: {"usage":{"prompt_tokens":8,"completion_tokens":1}}\n\n';
  const terminal = "data: [DONE]\n\n";
  frames = [output, usage, terminal];
  const { stdout } = await check();
  assert.match(stdout, /returned a response with usage/);
  assert.doesNotMatch(stdout, /fixture-private-output|fixture-provider-token/);
  assert.deepEqual(requests, [{
    path: "/v1/chat/completions", auth: "Bearer fixture-provider-token", body: {
      model: "fixture", messages: [{ role: "user", content: "Reply with OK." }],
      max_completion_tokens: 40, stream: true, stream_options: { include_usage: true },
    },
  }]);

  status = 401;
  frames = ["fixture-provider-token"];
  await assert.rejects(check(), ({ stderr }) => {
    assert.match(stderr, /rejected authentication or access \(HTTP 401\)/);
    assert.doesNotMatch(stderr, /fixture-provider-token/);
    return true;
  });
  status = 200;
  frames = [usage, terminal];
  assert.match((await check()).stdout, /returned a response with usage/);
  frames = [output, terminal];
  await assert.rejects(check(), /did not report usage/);
  frames = [output, usage];
  await assert.rejects(check(), /did not complete a response/);
  await assert.rejects(readFile(join(state, "identity.json")), { code: "ENOENT" });
  assert.deepEqual(reports, []);

  const origin = `http://127.0.0.1:${server.address().port}`;
  const deviceToken = "3".repeat(64);
  await mkdir(state);
  await writeFile(join(state, "identity.json"), JSON.stringify({ origin, device: "worker", token: deviceToken }));
  const reporting = { PIKA_CENTRAL_URL: origin, PIKA_DEVICE_ALLOW_LOOPBACK_HTTP: "1", PIKA_DEVICE_ID: "worker" };
  frames = [output, usage, terminal];
  await check(reporting);
  status = 401;
  await assert.rejects(check(reporting), /rejected authentication or access/);
  status = 429;
  await assert.rejects(check(reporting), /limited the request/);
  await assert.rejects(check({ ...reporting, PIKA_DEVICE_MODEL_TOKEN_FILE: join(directory, "missing-token") }),
    /token file could not be read/);
  assert.deepEqual(reports, [
    { outcome: "passed" },
    { outcome: "failed", reason: "access_denied" },
    { outcome: "failed", reason: "rate_limited" },
    { outcome: "failed", reason: "credentials" },
  ].map((report) => ({
    path: "/v1/devices/worker/setup-status", auth: `Bearer ${deviceToken}`, body: { kind: "provider_check", ...report },
  })));
});

test("enrollment-only mode provisions and rotates credentials without polling for work", async context => {
  const { start, state, enrollment, requests, reports } = await deviceFixture(context, ({ path }) =>
    path.endsWith("/enroll") ? 204 : 401);
  await start(true);
  const identityPath = join(state, "identity.json");
  const identity = JSON.parse(await readFile(identityPath, "utf8"));
  assert.deepEqual(requests, [{
    path: "/v1/devices/worker/enroll", auth: `Bearer ${token}`, body: { credential: identity.token },
  }]);
  assert.deepEqual(reports[0], {
    path: "/v1/devices/worker/setup-status", auth: `Bearer ${identity.token}`, body: { kind: "runtime", mode: "enrollment_only" },
  });
  await start(true);
  assert.equal(requests.length, 1);
  const freshGrant = "4".repeat(64);
  await writeFile(enrollment, freshGrant);
  await start(true);
  const rotated = JSON.parse(await readFile(identityPath, "utf8"));
  assert.notEqual(rotated.token, identity.token);
  assert.deepEqual(requests.slice(1), [{
    path: "/v1/devices/worker/enroll", auth: `Bearer ${freshGrant}`, body: { credential: rotated.token },
  }]);
  await start(true);
  assert.equal(requests.length, 2);
  if (supported) {
    await assert.rejects(start(), { code: 1, stderr: /Central refused Device claims \(HTTP 401\)/ });
    assert.equal(requests.at(-1).path, "/v1/devices/worker/claim");
    assert.equal(requests.at(-1).auth, `Bearer ${rotated.token}`);
    assert.equal(requests.length, 3);
    assert.deepEqual(reports.at(-1), {
      path: "/v1/devices/worker/setup-status", auth: `Bearer ${rotated.token}`, body: { kind: "runtime", mode: "workers" },
    });
  }
});

async function startDevice(context, enrollmentStatuses) {
  let submitted = 0;
  const fixture = await deviceFixture(context, ({ path }) =>
    path.endsWith("/enroll") ? enrollmentStatuses[submitted++] ?? 400 : 401);
  return { ...fixture, result: fixture.start() };
}

for (const failure of ["disconnect", "timeout"]) {
  test(`Device keeps its credential after enrollment ${failure} and a temporary refusal`, { skip: !supported }, async context => {
    const { result, state, requests } = await startDevice(context, [failure, 503, 204]);
    await assert.rejects(result, { code: 1, stderr: /Central refused Device claims \(HTTP 401\)/ });
    const identity = JSON.parse(await readFile(join(state, "identity.json"), "utf8"));
    assert.match(identity.token, /^[a-f0-9]{64}$/);
    assert.equal(await readFile(join(state, "enrolled"), "utf8"), "");
    assert.deepEqual(requests.map(({ path, auth }) => ({ path, auth })), [
      ...Array(3).fill({ path: "/v1/devices/worker/enroll", auth: `Bearer ${token}` }),
      { path: "/v1/devices/worker/claim", auth: `Bearer ${identity.token}` },
    ]);
    assert.deepEqual(requests.slice(0, 3).map(({ body }) => body), Array(3).fill({ credential: identity.token }));
  });
}

test("Device stops immediately when Central rejects its enrollment token", { skip: !supported }, async context => {
  const { result, state, requests } = await startDevice(context, [401]);
  await assert.rejects(result, { code: 1, stderr: /Central refused Device enrollment \(HTTP 401\)/ });
  assert.equal(requests.length, 1);
  await assert.rejects(readFile(join(state, "enrolled")), { code: "ENOENT" });
});

test("Device stops after three transient enrollment failures", { skip: !supported }, async context => {
  const { result, state, requests } = await startDevice(context, [408, 429, 503]);
  await assert.rejects(result, { code: 1, stderr: /Central refused Device enrollment \(HTTP 503\)/ });
  assert.equal(requests.length, 3);
  await assert.rejects(readFile(join(state, "enrolled")), { code: "ENOENT" });
});

test("a legacy Device retries the same replacement credential after a lost enrollment response", { skip: !supported }, async context => {
  const former = "3".repeat(64);
  const freshGrant = "4".repeat(64);
  let credential;
  let failReply = true;
  const { start, state, origin, enrollment, requests } = await deviceFixture(context, ({ path, auth, body }) => {
    if (path.endsWith("/enroll")) {
      assert.equal(auth, `Bearer ${freshGrant}`);
      assert.notEqual(body.credential, former);
      credential ??= body.credential;
      assert.equal(body.credential, credential);
      return failReply ? "disconnect" : 204;
    }
    return auth === `Bearer ${former}` ? 401 : 403;
  });
  await writeFile(enrollment, freshGrant);
  await mkdir(state);
  const identityPath = join(state, "identity.json");
  await writeFile(identityPath, JSON.stringify({ origin, device: "worker", token: former }));
  await writeFile(join(state, "enrolled"), "");
  await writeFile(join(state, "preserved-state"), "keep");

  await assert.rejects(start(), { code: 1 });
  assert.equal(requests.filter(({ path }) => path.endsWith("/enroll")).length, 3);
  assert.equal(JSON.parse(await readFile(identityPath, "utf8")).token, former);
  failReply = false;
  await assert.rejects(start(), { code: 1, stderr: /Central refused Device claims \(HTTP 403\)/ });
  assert.equal(JSON.parse(await readFile(identityPath, "utf8")).token, credential);
  assert.equal(await readFile(join(state, "preserved-state"), "utf8"), "keep");

  const beforeRestart = requests.length;
  await assert.rejects(start(), { code: 1, stderr: /Central refused Device claims \(HTTP 403\)/ });
  assert.deepEqual(requests.slice(beforeRestart).map(({ path, auth }) => ({ path, auth })), [
    { path: "/v1/devices/worker/claim", auth: `Bearer ${credential}` },
  ]);
});
