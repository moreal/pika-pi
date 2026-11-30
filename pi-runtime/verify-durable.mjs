import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, constants } from "node:fs";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const request = { type: "input", content: "Verify the two worker results.", requestId: "portable-swarm" };
const modelName = "gpt-6-sol";
const workerNames = ["completed_worker", "pending_worker", "external_effect"];
const input = { type: "object", properties: {}, additionalProperties: false };

async function open(database, journal, mode, readOnly = false) {
  const record = value => appendFileSync(journal, `${JSON.stringify(value)}\n`);
  const models = createModels();
  const provider = openaiProvider();
  models.setProvider(provider);
  const model = provider.getModels().find(candidate => candidate.id === modelName);
  assert.ok(model, `Missing fixture model ${modelName}`);
  models.streamSimple = (_model, { messages }) => {
    const results = messages.filter(message => message.role === "toolResult");
    record({ model: results.length ? "report" : "delegate" });
    if (results.length) {
      assert.deepEqual(results.map(result => result.toolName), workerNames);
      const [completed, pending, effect] = results;
      assert.equal(completed.content[0].text, "verified:completed_worker");
      assert.equal(pending.content[0].text, "verified:pending_worker");
      assert.equal(effect.isError, true);
    }
    const content = results.length
      ? [{ type: "text", text: "Both results verified." }]
      : workerNames.map(name => ({ type: "toolCall", id: `fixture-${name}`, name, arguments: {} }));
    return {
      async *[Symbol.asyncIterator]() {},
      async result() {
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
    name: "recovery-fixture",
    tools: workerNames.map(name => defineTool({
      name, description: `Verify ${name}.`, parameters: input,
      replay: name === "external_effect" ? "unsafe" : "safe",
      async execute(_args, api, toolContext) {
        const operation = await api.memo("operation", crypto.randomUUID(), toolContext);
        record({ name, operation, taskId: api.taskId });
        if (mode === "capture" && name !== "completed_worker") await delay(120_000);
        return { output: [{ type: "text", text: `verified:${name}` }] };
      },
    })),
  }));
  const harness = await Harness.open(await openNodeSqliteStorage(database), {
    models, registry, readOnly, settings: { toolExecution: "parallel" },
  }, context);
  return { harness, root: await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  }) };
}

async function readText(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function journal(path) {
  const data = await readText(path) ?? "";
  return data.slice(0, data.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function worker(database, events, identity) {
  const { harness, root } = await open(database, events, "capture");
  try {
    const submission = await root.submit(request, context);
    const temporary = `${identity}.tmp`;
    await writeFile(temporary, JSON.stringify({ conversation: root.id, submission: submission.id }), { flag: "wx" });
    await rename(temporary, identity);
    await submission.wait(context);
  } finally {
    await harness.close(context);
  }
}

async function capture(directory) {
  await mkdir(directory);
  const database = join(directory, "live.sqlite");
  const events = join(directory, "capture.ndjson");
  const identity = join(directory, "identity.json");
  const child = spawn(process.execPath, [import.meta.filename, "--worker", database, events, identity], { stdio: "inherit" });
  const closed = once(child, "exit");
  let observation;
  let sandbox;
  try {
    for (let index = 0; index < 200 && !observation; index++) {
      assert.ok(child.exitCode === null && child.signalCode === null, "Worker exited before capture");
      const records = await journal(events);
      const pending = records.find(event => event.name === "pending_worker");
      const effect = records.find(event => event.name === "external_effect");
      const admitted = await readText(identity);
      if (pending && effect && admitted) {
        sandbox ??= await open(database, events, "observe", true);
        const { items } = await sandbox.root.entries({}, 20, undefined, context);
        const messages = items.filter(entry => entry.kind === "pi.tool-result").flatMap(entry => entry.model ?? []);
        const completed = messages.find(message => message.role === "toolResult" && message.toolName === "completed_worker");
        assert.deepEqual(messages.map(message => message.toolName), completed ? ["completed_worker"] : []);
        if (completed) {
          assert.equal(completed.content[0].text, "verified:completed_worker");
          assert.deepEqual(records.filter(event => event.model), [{ model: "delegate" }]);
          observation = { identity: JSON.parse(admitted), pending };
        }
      }
      if (!observation) await delay(50);
    }
    assert.ok(observation, "Completed result and in-flight sibling were never visible together");
  } finally {
    child.kill("SIGKILL");
    const [code, signal] = await closed;
    await sandbox?.harness.close(context);
    assert.equal(signal, "SIGKILL", `Worker exited with ${code} before the crash`);
  }
  const source = new DatabaseSync(database, { readOnly: true });
  try {
    await backup(source, join(directory, "checkpoint.sqlite"));
  } finally {
    source.close();
  }
  await writeFile(join(directory, "expected.json"), JSON.stringify(observation));
  console.log(`PASS ${process.platform} captured a committed result, an interrupted sibling, and a write without a result`);
}

async function resume(directory) {
  const expected = JSON.parse(await readFile(join(directory, "expected.json"), "utf8"));
  const database = join(directory, "recovered.sqlite");
  const events = join(directory, "resume.ndjson");
  await writeFile(events, "", { flag: "wx" });
  await copyFile(join(directory, "checkpoint.sqlite"), database, constants.COPYFILE_EXCL);
  for (const pass of ["resume", "replay"]) {
    const { harness, root } = await open(database, events, pass);
    try {
      const submission = await root.submit(request, context);
      assert.deepEqual({ conversation: root.id, submission: submission.id }, expected.identity);
      const result = await submission.wait(context);
      assert.equal(result.status, "done", JSON.stringify(result));
      const { items } = await root.entries({}, 20, undefined, context);
      const external = items.find(entry => entry.kind === "pi.tool-result" && entry.model?.[0].toolName === "external_effect");
      assert.ok(external?.data.diagnostics.some(diagnostic => diagnostic.code === "interrupted"), JSON.stringify(external));
    } finally {
      await harness.close(context);
    }
    assert.deepEqual(await journal(events), [expected.pending, { model: "report" }]);
  }
  console.log(`PASS ${process.platform} resumed only the safe worker with stable IDs, reported the ambiguous effect, and reused the settled submission`);
}

const [action, directory, ...workerArgs] = process.argv.slice(2);
if (action === "--worker") {
  await worker(directory, ...workerArgs);
} else {
  assert.ok(directory && ["capture", "resume"].includes(action), "Usage: node verify-durable.mjs capture|resume DIRECTORY");
  await (action === "capture" ? capture(resolve(directory)) : resume(resolve(directory)));
}
