import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { readFrames, writeFrame } from "../pi-runtime/model-pipe.mjs";
import { LeaseInterrupted } from "./lease.mjs";
import { exchangeCheckpointFrames, runtimeCheckpointClient } from "./runtime-checkpoints.mjs";
import { createSandbox } from "./sandbox.mjs";

const format = "fixture.v1";
const endpoint = new URL("https://central.invalid/v1/devices/second/runtime-checkpoints");
const key = { job: "review", generation: 4, device: "second", worker: "worker-1" };

function payload(sequence, bytes = Buffer.from("private checkpoint bytes")) {
  return { format, sequence, sha256: createHash("sha256").update(bytes).digest("hex"), bodyBase64: bytes.toString("base64") };
}

test("an attempt loads a verified older checkpoint and retries the exact save after a lost reply", async (context) => {
  const snapshot = { generation: 2, ...payload(7) };
  const saved = payload(8, Buffer.alloc(512 * 1024, 0x62));
  const calls = [];
  context.mock.method(globalThis, "fetch", (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, redirect: init.redirect, body: init.body });
    if (init.method === "POST") return Response.json({ ...snapshot, private: "never forwarded" });
    if (calls.length === 2) throw new TypeError("Lost response after write");
    return new Response(null, { status: 204 });
  });
  const child = { stdin: new PassThrough(), stdout: new PassThrough() };
  context.after(() => { child.stdin.destroy(); child.stdout.destroy(); });
  const responses = readFrames(child.stdin)[Symbol.asyncIterator]();
  const signal = AbortSignal.timeout(5_000);
  const before = Date.now();
  const recoveries = [];
  const exchange = exchangeCheckpointFrames(child, runtimeCheckpointClient(endpoint, "second-secret", key), signal,
    1024, (recovery) => recoveries.push(recovery));

  assert.deepEqual((await responses.next()).value, { kind: "checkpoint-hello" });
  await writeFrame(child.stdout, { kind: "checkpoint-load", format });
  assert.deepEqual((await responses.next()).value, { kind: "checkpoint", snapshot });
  await writeFrame(child.stdout, { kind: "checkpoint-save", ...saved, private: "never forwarded" });
  assert.deepEqual((await responses.next()).value, { kind: "checkpoint-saved" });
  await writeFrame(child.stdout, { reviewed: true });
  child.stdout.end();
  assert.deepEqual(await exchange, { stdout: '{"reviewed":true}' });
  assert.equal(recoveries.length, 1);
  const [{ generation, durationMs, startedAtMs }] = recoveries;
  assert.deepEqual(recoveries[0], { generation: 2, startedAtMs, durationMs });
  assert.ok(startedAtMs >= before && startedAtMs <= Date.now() && Number.isFinite(durationMs) && durationMs >= 0);
  const headers = { authorization: "Bearer second-secret", "content-type": "application/json" };
  const request = (method, data) => ({ url: String(endpoint), method, headers, redirect: "error", body: JSON.stringify({ key, ...data }) });
  assert.deepEqual(calls, [request("POST", { format }), request("PUT", saved), request("PUT", saved)]);
});

test("checkpoint protocol rejects malformed payloads and limits saves per attempt", async () => {
  const load = { kind: "checkpoint-load", format };
  const save = (sequence, bytes) => ({ kind: "checkpoint-save", ...payload(sequence, bytes) });
  const good = save(1);
  const scenarios = [
    { frames: [{ ...load, format: "invalid/format" }], saves: 0, loads: 0 },
    { frames: [load, load], saves: 0, loads: 1 },
    { frames: [good], saves: 0, loads: 0 },
    { frames: [{ reviewed: true }], saves: 0, loads: 0 },
    { frames: [load, good], snapshot: { generation: 2, ...payload(1) }, saves: 0, loads: 1 },
    { frames: [load], snapshot: { generation: key.generation, ...payload(1) }, saves: 0, loads: 1 },
    { frames: [load], snapshot: { generation: 2, ...payload(1), format: "other.v1" }, saves: 0, loads: 1 },
    { frames: [load, { ...good, sequence: Number.MAX_SAFE_INTEGER + 1 }], saves: 0, loads: 1 },
    { frames: [load, { ...good, sha256: "a".repeat(64) }], saves: 0, loads: 1 },
    { frames: [load, { ...good, bodyBase64: good.bodyBase64 + " " }], saves: 0, loads: 1 },
    { frames: [load, save(1, Buffer.alloc(0))], saves: 0, loads: 1 },
    { frames: [load, save(1, Buffer.alloc(512 * 1024 + 1))], saves: 0, loads: 1 },
    { frames: [load, good, { ...save(2), format: "other.v1" }], saves: 1, loads: 1 },
    { frames: [load, { kind: "checkpoint-saved" }], saves: 0, loads: 1 },
    { frames: [load, ...Array.from({ length: 65 }, (_, i) => save(i + 1))], saves: 64, loads: 1 },
  ];
  for (const { frames, snapshot = null, saves, loads } of scenarios) {
    const stdin = new PassThrough().resume();
    const stdout = Readable.from(frames.map(frame => Buffer.from(JSON.stringify(frame) + "\n")));
    let loaded = 0;
    let saved = 0;
    const checkpoint = {
      generation: key.generation,
      async load() { loaded++; return snapshot; },
      async save() { saved++; },
    };
    await assert.rejects(exchangeCheckpointFrames({ stdin, stdout }, checkpoint, AbortSignal.timeout(5_000), 1024, () => {}));
    stdin.destroy();
    assert.equal(saved, saves);
    assert.equal(loaded, loads);
  }
});

test("Central checkpoint responses are bounded and permanent denials are not retried", async (context) => {
  const responses = [new Response(null, { status: 404 }), new Response("a".repeat(1024 * 1024)),
    new Response('{"generation":'), new Response(null, { status: 409 })];
  const fetch = context.mock.method(globalThis, "fetch", () => responses.shift());
  const checkpoint = runtimeCheckpointClient(endpoint, "second-secret", key);
  const signal = AbortSignal.timeout(5_000);
  assert.equal(await checkpoint.load(format, signal), null);
  await assert.rejects(checkpoint.load(format, signal), /response is too large/);
  await assert.rejects(checkpoint.load(format, signal), SyntaxError);
  await assert.rejects(checkpoint.save(payload(2), signal), /did not accept/);
  assert.equal(fetch.mock.callCount(), 4);
});

test("checkpoint transport retries truncated downloads and leaves an exhausted lease interrupted", async (context) => {
  const snapshot = { generation: 1, ...payload(2) };
  const truncatedBody = new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('{"generation":')); },
    pull(controller) { controller.error(new TypeError("Connection closed")); },
  }));
  const responses = [truncatedBody, Response.json(snapshot), new Response(null, { status: 503 }), new Response(null, { status: 503 })];
  const fetch = context.mock.method(globalThis, "fetch", () => responses.shift());
  const checkpoint = runtimeCheckpointClient(endpoint, "second-secret", key);
  const signal = AbortSignal.timeout(5_000);
  assert.deepEqual(await checkpoint.load(format, signal), snapshot);
  await assert.rejects(checkpoint.save(payload(2), signal), LeaseInterrupted);
  assert.equal(fetch.mock.callCount(), 4);
});

test("the isolated sandbox accepts checkpoint frames and returns recovery metadata from the host", {
  skip: process.platform !== "darwin" || process.env.PIKA_TEST_MACOS_SANDBOX !== "1",
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "pika-runtime-checkpoint-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const sandbox = await createSandbox(directory);
  const snapshot = { generation: 1, ...payload(2) };
  const saved = payload(3, Buffer.from("new private checkpoint"));
  const worker = (script) => ({ argv: ["/bin/bash", "-c", script], runtimeDirs: [], runtimeFiles: [], timeoutMs: 3_000 });
  const artifact = payload(1);
  const input = { artifact: { content_base64: artifact.bodyBase64, sha256: artifact.sha256 } };
  const signal = AbortSignal.timeout(5_000);
  const checkpoint = {
    generation: key.generation,
    async load(name) { assert.equal(name, format); return snapshot; },
    async save(value) { assert.deepEqual(value, saved); },
  };
  const output = '{"reviewed":true,"checkpointRecovery":{"generation":999}}';
  const result = await sandbox(worker(`
    IFS= read -r hello
    [ "$hello" = '{"kind":"checkpoint-hello"}' ] || exit 1
    printf '%s\\n' '${JSON.stringify({ kind: "checkpoint-load", format })}'
    IFS= read -r checkpoint
    [ "$checkpoint" = '${JSON.stringify({ kind: "checkpoint", snapshot })}' ] || exit 2
    printf '%s\\n' '${JSON.stringify({ kind: "checkpoint-save", ...saved })}'
    IFS= read -r acknowledgement
    [ "$acknowledgement" = '{"kind":"checkpoint-saved"}' ] || exit 3
    printf '%s\\n' '${output}'
  `), input, signal, undefined, undefined, undefined, checkpoint);
  const recovery = result.output.checkpointRecovery;
  assert.equal(recovery.generation, 1);
  assert.deepEqual(Object.keys(recovery), ["generation", "startedAtMs", "durationMs"]);
  assert.deepEqual(result, { state: "succeeded", output: { reviewed: true, checkpointRecovery: recovery } });
  const ordinary = await sandbox(worker(`printf '%s' '${output}'`), input, signal);
  assert.deepEqual(ordinary, { state: "succeeded", output: { reviewed: true } });

  let cleanups = 0;
  await assert.rejects(sandbox(worker(`
    IFS= read -r hello
    printf '%s\\n' '${JSON.stringify({ kind: "checkpoint-load", format })}'
    IFS= read -r checkpoint
  `), input, signal, undefined, () => { cleanups++; }, undefined, {
    ...checkpoint,
    async load() { throw new LeaseInterrupted("download unavailable"); },
  }), LeaseInterrupted);
  assert.equal(cleanups, 1);
});
