import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRequest, runSession } from "./runtime.ts";

test("Pi plans two reviews, runs workers on the patch, and finalizes their evidence", async () => {
  const review = { version: 1, command: "review", prompt: "Review the patch." };
  const orchestrator = { ...review, role: "orchestrator" };
  const traceId = "a".repeat(32);
  const parentSpanId = "b".repeat(16);
  const plan = await runSession(parseRequest({ ...orchestrator, phase: "plan", traceId, parentSpanId }));
  assert.deepEqual(plan.messages[0], { role: "user", text: "Review the patch." });
  assert.ok(plan.messages.some((message) => message.role === "assistant" && message.text === "Called delegate"));
  assert.ok(plan.messages.some((message) => message.role === "tool" && message.text === "delegate: completed"));
  assert.deepEqual(plan.toolCalls, [
    { name: "delegate", ok: true },
    { name: "delegate", ok: true },
    { name: "wait", ok: true },
  ]);
  assert.equal(plan.span.traceId, traceId);
  assert.equal(plan.span.parentSpanId, parentSpanId);
  assert.match(plan.span.spanId, /^[a-f0-9]{16}$/);
  assert.ok(plan.span.durationMs >= 0);
  const calls = plan.toolEvents;
  assert.deepEqual(calls.map(({ name, ok }) => ({ name, ok })), plan.toolCalls);
  assert.equal(new Set(calls.map(({ span }) => span.spanId)).size, 3);
  for (const call of calls) {
    assert.equal(call.span.traceId, traceId);
    assert.equal(call.span.parentSpanId, plan.span.spanId);
    assert.ok(call.span.startedAtMs >= plan.span.startedAtMs);
    assert.ok(call.span.durationMs >= 0);
    assert.deepEqual(
      plan.messages.filter((message) => message.toolCallId === call.id).map(({ role }) => role),
      ["assistant", "tool"],
    );
  }
  assert.partialDeepStrictEqual(calls[0].request, { profile: "correctness" });
  assert.partialDeepStrictEqual(calls[0].response, {
    content: [{ type: "text", text: "Delegated correctness." }],
  });
  assert.deepEqual(plan.actions?.map(({ type }) => type), ["delegate", "delegate", "wait"]);
  const delegations = plan.actions?.filter((action) => action.type === "delegate");
  assert.deepEqual(delegations?.map(({ profile }) => profile), ["correctness", "tests"]);
  assert.ok(delegations?.every(({ scope }) => typeof scope === "string" && scope.length > 0));
  const patch = [
    "diff --git a/src/example.ts b/src/example.ts",
    "--- a/src/example.ts",
    "+++ b/src/example.ts",
    "@@ -2 +2,2 @@",
    " export const count = 1;",
    "+// TODO handle an empty response",
    "",
  ].join("\n");
  const workers = await Promise.all(["correctness", "tests"].map((profile) =>
    runSession(parseRequest({ ...review, role: "reviewer", profile, patch })),
  ));
  assert.deepEqual(workers[0].toolCalls, [{ name: "review_patch", ok: true }]);
  assert.partialDeepStrictEqual(workers[0].report?.findings, [
    {
      file: "src/example.ts",
      line: 3,
      evidence: "// TODO handle an empty response",
    },
  ]);
  assert.equal(workers[1].report?.profile, "tests");
  assert.match(workers[1].report?.findings[0]?.message ?? "", /test/);
  const synthesis = await runSession(parseRequest({
    ...orchestrator,
    phase: "synthesize",
    reports: workers.map((worker) => worker.report),
  }));
  assert.deepEqual(synthesis.toolCalls, [{ name: "finalize", ok: true }]);
  assert.deepEqual(synthesis.actions, [
    { type: "finalize", findings: workers.flatMap((worker) => worker.report?.findings ?? []) },
  ]);
});

test("worker CLI reviews the staged artifact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pika-pi-artifact-"));
  try {
    const path = join(directory, "candidate.patch");
    await writeFile(path, [
      "diff --git a/src/data.ts b/src/data.ts",
      "--- a/src/data.ts",
      "+++ b/src/data.ts",
      "@@ -18 +18 @@",
      "-export const value = 1;",
      "+export const value = 2;",
      "",
    ].join("\n"));
    const sdkArgs = process.env.PI_SDK_DIR ? ["--sdk-dir", process.env.PI_SDK_DIR] : [];
    const cli = join(import.meta.dirname, "cli.ts");
    const result = spawnSync(process.execPath, [
      "--experimental-import-meta-resolve", cli, ...sdkArgs, "--artifact", path,
    ], {
      cwd: directory,
      env: {},
      input: JSON.stringify({
        version: 1,
        command: "review",
        role: "reviewer",
        profile: "correctness",
        prompt: "Review the staged patch.",
      }),
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    assert.equal(result.status, 0);
    assert.partialDeepStrictEqual(JSON.parse(result.stdout), {
      toolCalls: [{ name: "review_patch", ok: true }],
      report: {
        profile: "correctness",
        evidence: [{ file: "src/data.ts", line: 18, evidence: "export const value = 2;" }],
        findings: [],
      },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("large tool responses preserve a bounded preview and the report", async () => {
  const evidence = `export const text = "${"가".repeat(6_000)}";`;
  const patch = [
    "diff --git a/src/data.ts b/src/data.ts",
    "--- /dev/null",
    "+++ b/src/data.ts",
    "@@ -0,0 +1 @@",
    `+${evidence}`,
    "",
  ].join("\n");
  const run = await runSession(parseRequest({
    version: 1,
    command: "review",
    role: "reviewer",
    profile: "correctness",
    prompt: "Review the staged line.",
    patch,
  }));
  assert.match(run.span.traceId, /^[a-f0-9]{32}$/);
  assert.equal(run.span.parentSpanId, undefined);
  assert.equal(run.report?.evidence[0]?.evidence, evidence);
  const response = run.toolEvents[0].response;
  assert.ok(response && typeof response === "object" && "truncated" in response && response.truncated);
  assert.ok("preview" in response && typeof response.preview === "string");
  assert.match(response.preview, /export const text/);
  assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 16 * 1024);
});
