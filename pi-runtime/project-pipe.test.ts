import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { exchangeModelFrames, openModelPipe, writeFrame } from "./model-pipe.mjs";

const sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
function checkpoint(text: string, id = sessionId) {
  const bytes = Buffer.from(text);
  return { sessionId: id, bodyBase64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
}

function begin() {
  const child = { stdin: new PassThrough(), stdout: new PassThrough() };
  const previous = checkpoint("private earlier tool result");
  const exchange = exchangeModelFrames(child, {
    descriptor: { id: "fixture", contextWindow: 8192, maxTokens: 512 },
    projectRequest: { role: "operator", sessionId: "attempt" },
    projectSession: { sessionId, checkpoint: previous },
  }, new AbortController().signal, 1024, () => {});
  return { child, exchange, previous, pipe: openModelPipe(child.stdin, child.stdout, { project: true }) };
}

test("project model pipe stages the private session separately from the scoped result", async () => {
  const turn = begin();
  const pipe = await turn.pipe;
  assert.deepEqual(pipe.projectSession, { sessionId, checkpoint: turn.previous });
  const updated = checkpoint("private updated history");
  await pipe.saveProjectSession(updated);
  await writeFrame(turn.child.stdout, { version: 1, sessionId: "attempt", result: { action: "ask" } });
  turn.child.stdout.end();
  const receipt = await turn.exchange;
  assert.deepEqual(receipt.projectCheckpoint, updated);
  assert.deepEqual(JSON.parse(receipt.stdout), { version: 1, sessionId: "attempt", result: { action: "ask" } });
  pipe.close();
});

test("project tool metadata continues reaching the broker after sixteen calls", async () => {
  const child = { stdin: new PassThrough(), stdout: new PassThrough() };
  const observations: unknown[] = [];
  const exchange = exchangeModelFrames(child, {
    descriptor: { id: "fixture", contextWindow: 8192, maxTokens: 512 },
    projectRequest: { role: "implementation", sessionId: "attempt" },
    onProjectTool: (observation) => { observations.push(observation); },
  }, new AbortController().signal, 1024, () => {});
  const pipe = await openModelPipe(child.stdin, child.stdout, { project: true });
  const tool = { name: "write", startedAtMs: 100, durationMs: 5, succeeded: true };
  assert.ok(pipe.recordProjectTool);
  const read = { ...tool, name: "read" };
  for (let index = 0; index < 16; index++) pipe.recordProjectTool(read);
  pipe.recordProjectTool({ ...tool, path: "/private.txt", output: "private contents" });
  await writeFrame(child.stdout, { version: 1, sessionId: "attempt", result: { status: "ready" } });
  child.stdout.end();
  assert.deepEqual(JSON.parse((await exchange).stdout).result, { status: "ready" });
  assert.equal(observations.length, 17);
  assert.deepEqual(observations.at(-1), tool);
  pipe.close();
});

test("project model pipe rejects a different session, an unstaged result, and a receipt with embedded checkpoint data", async () => {
  for (const failure of ["different", "unstaged", "embedded"]) {
    const turn = begin();
    const rejection = assert.rejects(turn.exchange, /Project session ID changed|Invalid project session result/);
    const pipe = await turn.pipe;
    const answer = { version: 1, sessionId: "attempt", result: { action: "ask" } };
    if (failure === "different") {
      await writeFrame(turn.child.stdout, { kind: "project_session_save", ...checkpoint("history", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb") });
    } else {
      if (failure === "embedded") await pipe.saveProjectSession(checkpoint("updated"));
      await writeFrame(turn.child.stdout, failure === "embedded" ? { ...answer, checkpoint: turn.previous } : answer);
    }
    turn.child.stdout.end();
    await rejection;
    pipe.close();
  }
});
