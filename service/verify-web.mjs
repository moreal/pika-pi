import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const address = process.argv[2] ?? "http://127.0.0.1:8765";
const issueId = process.argv[3];
const page = await fetch(address);
assert.equal(page.status, 200);
const html = await page.text();
for (const [, asset] of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
  const response = await fetch(new URL(asset, address));
  assert.equal(response.status, 200, asset);
}
assert.match(html, /<script[^>]+src="\/assets\//);

const file = "domain/src/lib.rs";
const git = spawnSync("git", ["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", file], {
  cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8",
});
assert.equal(git.status, 1, git.stderr);
assert.match(git.stdout, /^diff --git /);
const submission = await fetch(new URL("/api/runs", address), {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    revision: "initial-tree",
    prompt: "Review the Rust domain patch for correctness and test coverage.",
    patch: git.stdout,
    ...(issueId ? { issueId } : {}),
  }),
});
assert.equal(submission.status, 202);
let run = await submission.json();
assert.equal(run.phase, "queued");
const url = new URL(`/api/runs/${run.id}`, address);
const deadline = Date.now() + 180_000;
while (!["completed", "failed"].includes(run.phase) && Date.now() < deadline) {
  await delay(1000);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  run = await response.json();
}
assert.equal(run.phase, "completed", run.error ?? JSON.stringify(run));
assert.deepEqual(run.plan.toolCalls.map(({ name }) => name), ["delegate", "delegate", "wait"]);
assert.equal(new Set(run.results.map(({ workerId }) => workerId)).size, 2);
assert.equal(new Set(run.results.map(({ deviceId }) => deviceId)).size, 1);
for (const { result } of run.results) {
  assert.ok(result.report.evidence.some(({ file: observed }) => observed === file));
}
assert.equal(run.review.type, "finalize");
assert.ok(run.submittedAtMs <= run.startedAtMs && run.startedAtMs <= run.finishedAtMs);
for (const phase of ["queued", "delegated", "reviewed"]) {
  assert.ok(Number.isInteger(run.phaseDurationMs[phase]) && run.phaseDurationMs[phase] >= 0);
}
for (const session of [run.plan, run.finalTurn, ...run.results.map(({ result }) => result)]) {
  assert.equal(session.usage.source, "fixture");
  assert.equal(session.usage.totalTokens, 0);
  assert.equal(session.usage.cost, 0);
  assert.ok(session.usage.modelCalls > 0);
}

const inventoryResponse = await fetch(new URL("/api/inventory", address));
assert.equal(inventoryResponse.status, 200);
const inventory = await inventoryResponse.json();
assert.equal(inventory.runs.find(({ id }) => id === run.id)?.phase, "completed");
assert.deepEqual(inventory.profiles.map(({ id }) => id).sort(), ["correctness", "orchestrator", "tests"]);
const sessions = inventory.sessions.filter(({ runId }) => runId === run.id);
assert.equal(sessions.length, 4);
assert.ok(sessions.every(({ messageCount }) => messageCount >= 3));
for (const session of [run.plan, run.finalTurn, ...run.results.map(({ result }) => result)]) {
  assert.ok(session.messages.some(({ role, text }) => role === "user" && text.includes("Review the Rust domain patch")));
  assert.ok(session.messages.some(({ role }) => role === "assistant"));
  assert.ok(session.messages.some(({ role }) => role === "tool"));
}
const issue = inventory.issues.find(({ id }) => id === (issueId ?? run.id));
assert.equal(issue?.latestRunId, run.id);
if (issueId) assert.ok(issue.runCount >= 2);
for (const result of run.results) {
  assert.ok(inventory.devices.some(({ id }) => id === result.deviceId));
  assert.ok(inventory.workers.some(({ id, deviceId }) => id === result.workerId && deviceId === result.deviceId));
}
console.log(JSON.stringify({ id: run.id, phase: run.phase, findings: run.review.findings, sessions, url: String(url) }));
