import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { runSession } from "./runtime.ts";

test("independent Pi sessions expose and read only their configured skill", async () => {
  const [orchestrator, reviewer] = await Promise.all([
    runSession({ version: 1, role: "orchestrator", prompt: "Load your skill." }),
    runSession({ version: 1, role: "reviewer", prompt: "Load your skill." }),
  ]);

  assert.notEqual(orchestrator.sessionId, reviewer.sessionId);
  assert.deepEqual(orchestrator.skills, ["delegate-review"]);
  assert.deepEqual(reviewer.skills, ["review-evidence"]);
  assert.deepEqual(orchestrator.tools, ["read"]);
  assert.deepEqual(reviewer.tools, ["read"]);
  assert.deepEqual(orchestrator.toolCalls, [{ name: "read", ok: true }]);
  assert.deepEqual(reviewer.toolCalls, [{ name: "read", ok: true }]);
  assert.ok(orchestrator.reply.includes("Record the review scope before delegation."));
  assert.ok(reviewer.reply.includes("Cite the file and line for every finding."));
  assert.ok(!orchestrator.reply.includes("Cite the file and line"));
  assert.ok(!reviewer.reply.includes("before delegation"));
});

function callCli(input: string) {
  const result = spawnSync(process.execPath, ["--experimental-import-meta-resolve", "cli.ts"], {
    cwd: import.meta.dirname,
    input,
    encoding: "utf8",
  });
  assert.ifError(result.error);
  return { response: JSON.parse(result.stdout), stderr: result.stderr, exitCode: result.status };
}

test("the CLI returns the Pi result as a JSON document", async () => {
  const { response, stderr, exitCode } = callCli(
    '{"version":1,"role":"reviewer","prompt":"Load your skill."}',
  );

  assert.equal(exitCode, 0);
  assert.equal(stderr, "");
  assert.partialDeepStrictEqual(response, {
    version: 1,
    ok: true,
    role: "reviewer",
    piVersion: "1.7.0",
    skills: ["review-evidence"],
    tools: ["read"],
    toolCalls: [{ name: "read", ok: true }],
  });
  assert.ok(response.reply.includes("Cite the file and line for every finding."));
});

test("the runtime continues a W3C parent across agent and tool spans", () => {
  const traceId = "0123456789abcdef0123456789abcdef";
  const parentSpanId = "1234567812345678";
  const { response, exitCode } = callCli(JSON.stringify({
    version: 1, role: "reviewer", prompt: "Load your skill.",
    traceparent: `00-${traceId}-${parentSpanId}-01`,
  }));
  assert.equal(exitCode, 0);
  assert.equal(response.span.traceId, traceId);
  assert.equal(response.span.parentSpanId, parentSpanId);
  assert.equal(response.toolEvents[0].span.traceId, traceId);
  assert.equal(response.toolEvents[0].span.parentSpanId, response.span.spanId);
});

for (const input of [
  "not JSON",
  '{"version":2,"role":"reviewer","prompt":"Review."}',
  '{"version":1,"role":"unknown","prompt":"Review."}',
  '{"version":1,"role":"reviewer","prompt":"  "}',
  '{"version":1,"role":"reviewer","prompt":"Review.","traceId":"00000000000000000000000000000000"}',
  '{"version":1,"role":"reviewer","prompt":"Review.","parentSpanId":"1111111111111111"}',
  '{"version":1,"role":"reviewer","prompt":"Review.","traceId":"abcd5678abcd5678abcd5678abcd5678","traceparent":"00-0123456789abcdef0123456789abcdef-1234567812345678-01"}',
]) {
  test(`the CLI rejects invalid input with a JSON error (${input})`, () => {
    const { response, stderr, exitCode } = callCli(input);
    assert.equal(exitCode, 1);
    assert.equal(stderr, "");
    assert.partialDeepStrictEqual(response, {
      version: 1,
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
  });
}
