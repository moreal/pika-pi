import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { stdin, stdout } from "node:process";
import { backup, DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { readFrames, writeFrame } from "./model-pipe.mjs";

const format = "pi-durable-sqlite-v1";
const database = "device-fixture.sqlite";
const request = { type: "input", content: "Verify checkpoint-private-fixture-evidence.", requestId: "checkpoint-fixture" };
const toolNames = ["completed_worker", "pending_worker"];
const calls = [];
const generations = [];
const frames = readFrames(stdin);

async function receive(kind) {
  const { value, done } = await frames.next();
  assert.ok(!done, `checkpoint pipe ended before ${kind}`);
  assert.equal(value.kind, kind);
  return value;
}

const send = frame => writeFrame(stdout, frame);

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

await receive("checkpoint-hello");
await send({ kind: "checkpoint-load", format });
const { snapshot } = await receive("checkpoint");
assert.ok(snapshot === null || snapshot?.format === format);
if (snapshot) {
  const bytes = Buffer.from(snapshot.bodyBase64, "base64");
  assert.equal(digest(bytes), snapshot.sha256);
  assert.equal(snapshot.generation, 1);
  assert.equal(snapshot.sequence, 1);
  await writeFile(database, bytes, { flag: "wx" });
}

const models = createModels();
const provider = openaiProvider();
models.setProvider(provider);
const model = provider.getModels().find(candidate => candidate.id === "gpt-6-sol");
assert.ok(model);
models.streamSimple = (_model, { messages }) => {
  const results = messages.filter(message => message.role === "toolResult");
  generations.push(results.length ? "report" : "delegate");
  if (results.length) {
    assert.deepEqual(results.map(result => result.toolName), toolNames);
    assert.deepEqual(results.map(result => result.content[0].text), toolNames.map(name => `verified:${name}`));
  }
  return {
    async *[Symbol.asyncIterator]() {},
    async result() {
      const content = results.length
        ? [{ type: "text", text: "Both results verified." }]
        : toolNames.map(name => ({ type: "toolCall", id: `fixture-${name}`, name, arguments: {} }));
      return {
        role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: results.length ? "stop" : "toolUse",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
    },
  };
};
const registry = createRegistry();
registry.install(defineExtension({
  name: "device-recovery-fixture",
  tools: toolNames.map(name => defineTool({
    name, description: `Verify ${name}.`, parameters: { type: "object", properties: {} }, replay: "safe",
    async execute(_args, api, toolContext) {
      const operation = await api.memo("operation", randomUUID(), toolContext);
      calls.push({ name, operation, taskId: api.taskId });
      if (!snapshot && name === "pending_worker") await delay(120_000);
      return { output: [{ type: "text", text: `verified:${name}` }] };
    },
  })),
}));

const harness = await Harness.open(await openNodeSqliteStorage(database), {
  models, registry, settings: { toolExecution: "parallel" },
}, context);
try {
  const root = await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id } } });
  const submission = await root.submit(request, context);
  const identity = { conversation: root.id, submission: submission.id };
  if (snapshot) {
    const source = new DatabaseSync(database, { readOnly: true });
    let expected;
    try {
      expected = JSON.parse(source.prepare("SELECT proof FROM fixture_expectation").get().proof);
    } finally {
      source.close();
    }
    assert.deepEqual(identity, expected.identity);
    assert.equal((await submission.wait(context)).status, "done");
    assert.deepEqual(calls, [expected.pending]);
    assert.deepEqual(generations, ["report"]);
    await send({ stableIds: true, completedWorkerReused: true, resumedWorkers: ["pending_worker"] });
  } else {
    let pending;
    let completed;
    for (let attempt = 0; attempt < 200 && !completed; attempt++) {
      pending = calls.find(call => call.name === "pending_worker");
      if (pending) {
        const { items } = await root.entries({}, 20, undefined, context);
        const results = items.filter(entry => entry.kind === "pi.tool-result");
        completed = results.find(entry => entry.model?.[0]?.toolName === "completed_worker");
        if (completed) assert.equal(results.length, 1);
      }
      if (!completed) await delay(25);
    }
    assert.ok(completed && pending, "completed result and pending sibling never became visible together");
    assert.deepEqual(generations, ["delegate"]);
    const source = new DatabaseSync(database);
    try {
      source.exec("CREATE TABLE fixture_expectation(proof TEXT NOT NULL)");
      source.prepare("INSERT INTO fixture_expectation VALUES (?)").run(JSON.stringify({ identity, pending, donorPid: process.pid }));
      await backup(source, "checkpoint.sqlite");
    } finally {
      source.close();
    }
    const bytes = await readFile("checkpoint.sqlite");
    assert.ok(bytes.length > 0 && bytes.length <= 512 * 1024, `checkpoint has ${bytes.length} bytes`);
    await send({ kind: "checkpoint-save", format, sequence: 1, sha256: digest(bytes), bodyBase64: bytes.toString("base64") });
    await receive("checkpoint-saved");
    await submission.wait(context);
    throw new Error("capture worker should be stopped before its pending tool settles");
  }
} finally {
  await harness.close(context);
  await frames.return();
  stdin.pause();
}
