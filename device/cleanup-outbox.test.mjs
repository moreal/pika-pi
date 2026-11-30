import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { openCleanupOutbox } from "./cleanup-outbox.mjs";

const original = { job: "job", generation: 1, device: "device", worker: "worker-2" };

async function waitFor(predicate) {
  const signal = AbortSignal.timeout(8_000);
  while (!(await predicate())) await sleep(20, undefined, { signal });
}

test("replays a private receipt after reopening the Device state directory", async (t) => {
  const state = await mkdtemp(join(tmpdir(), "pika-cleanup-test-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const settings = { state, origin: "https://central.example", device: "device" };
  const outbox = await openCleanupOutbox(settings);
  const directory = join(state, "cleanup-outbox");
  await Promise.all([outbox.record(original), outbox.record({ ...original, credential: "auth" })]);
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(directory, files[0]))).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(join(directory, files[0]), "utf8")), original);

  const restarted = await openCleanupOutbox(settings);
  const shutdown = new AbortController();
  const sent = [];
  const delivery = restarted.deliver(async (key) => {
    sent.push(key);
    return 204;
  }, shutdown.signal);
  try {
    await waitFor(async () => (await readdir(directory)).length === 0);
    assert.deepEqual(sent, [original]);
  } finally {
    shutdown.abort();
    await delivery;
  }
});

test("retries uncertain delivery while letting a newer receipt finish", async (t) => {
  const state = await mkdtemp(join(tmpdir(), "pika-cleanup-test-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const settings = { state, origin: "https://central.example", device: "device" };
  const outbox = await openCleanupOutbox(settings);
  const directory = join(state, "cleanup-outbox");
  const shutdown = new AbortController();
  const next = { ...original, generation: 2 };
  const sent = [];
  const oldResponses = [409, 404, 425, undefined, 410];
  await outbox.record(original);
  const delivery = outbox.deliver(async (key) => {
    sent.push(key);
    if (key.generation === 2) return 204;
    const response = oldResponses.shift();
    if (response === undefined) throw new Error("connection closed");
    return response;
  }, shutdown.signal);
  try {
    await waitFor(() => sent.length > 0);
    await outbox.record(next);
    await waitFor(async () => (await readdir(directory)).length === 0);
    assert.deepEqual(sent.filter((key) => key.generation === 1), [original, original, original, original, original]);
    assert.deepEqual(sent.filter((key) => key.generation === 2), [next]);
    assert.ok(sent.findIndex((key) => key.generation === 2) < sent.findLastIndex((key) => key.generation === 1));
  } finally {
    shutdown.abort();
    await delivery;
  }
});
