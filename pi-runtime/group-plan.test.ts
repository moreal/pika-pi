import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { runDeviceGroupPlan } from "./group-plan.ts";

const request = {
  version: 1,
  command: "implementation-group-plan",
  traceId: "1".repeat(32),
  prompt: "Roll out a backwards-compatible JSON contract.",
  targets: [
    { project: "consumer" },
    { project: "producer", constraints: ["Retain the previous fields."] },
  ],
};

const plan = {
  targets: [
    { project: "consumer", outcome: "Adopt the new response fields.", dependsOn: ["producer"] },
    { project: "producer", outcome: "Expose the new response fields.", constraints: ["Retain the previous fields."] },
  ],
};

function model(answers: object[], inspect?: (request: Record<string, unknown>) => void) {
  let index = 0;
  return {
    model: { id: "group-planner-test", contextWindow: 8_192, maxTokens: 1_024 },
    async fetch(resource: string, options: RequestInit) {
      const request = await new Request(resource, options).json();
      inspect?.(request);
      const arguments_ = answers[index++];
      const delta = arguments_ ? { tool_calls: [{ index: 0, id: `call_${index}`, type: "function", function: {
        name: "plan_group", arguments: JSON.stringify(arguments_),
      } }] } : { content: "Done." };
      const chunks = [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: arguments_ ? "tool_calls" : "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ];
      return new Response(chunks.map((chunk) => `data: ${JSON.stringify({
        id: "group-planner-test", object: "chat.completion.chunk", created: 1, model: request.model, ...chunk,
      })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
    close() {},
  };
}

test("the metered Pi planner sees only its assigned metadata and returns a digest-bound plan", async () => {
  const artifact = Buffer.from(JSON.stringify(request));
  const modelPipe = model([plan], (prompt) => {
    assert.ok(Array.isArray(prompt.tools));
    assert.deepEqual(prompt.tools.map(({ function: tool }) => tool.name), ["plan_group"]);
    assert.ok(JSON.stringify(prompt.messages).includes(request.prompt));
    assert.ok(JSON.stringify(prompt.messages).includes("Retain the previous fields."));
    const context = JSON.stringify(prompt.messages);
    assert.match(context, /Selected skill plan-implementation/);
    assert.match(context, /Name an observable acceptance check for each project/);
    assert.doesNotMatch(context, /delegate-review|review-evidence/);
  });
  const result = await runDeviceGroupPlan(artifact, { modelPipe });
  assert.deepEqual(result.plan, plan);
  assert.equal(result.artifactSha256, createHash("sha256").update(artifact).digest("hex"));
  assert.equal(result.span.traceId, request.traceId);
  assert.equal(result.usage.source, "provider");
  assert.equal(result.usage.modelCalls, 2);
  assert.equal("messages" in result, false);
  assert.equal("toolEvents" in result, false);
});

test("the planner rejects invalid graph output and allows the model to correct it", async () => {
  const artifact = Buffer.from(JSON.stringify(request));
  const producer = { ...plan.targets[1], dependsOn: ["consumer"] };
  const cycle = { targets: [plan.targets[0], producer] };
  const modelPipe = model([cycle, plan]);
  const result = await runDeviceGroupPlan(artifact, { modelPipe });
  assert.deepEqual(result.plan, plan);
  assert.equal(result.usage.modelCalls, 3);
  await assert.rejects(runDeviceGroupPlan(artifact, { modelPipe: model([cycle]) }), /no implementation group plan/);
});

test("the planner refuses unscoped metadata, non-metered runs and outputs outside the allowlist", async () => {
  const artifact = Buffer.from(JSON.stringify(request));
  await assert.rejects(runDeviceGroupPlan(artifact, {}), /metered model pipe/);
  const secret = { ...request, targets: [{ project: "producer", issueId: "private" }, { project: "consumer" }] };
  await assert.rejects(runDeviceGroupPlan(Buffer.from(JSON.stringify(secret)), { modelPipe: model([]) }), /invalid Device implementation group/i);
  const invalid = { targets: [plan.targets[0], { project: "not-assigned", outcome: "Expand scope." }] };
  await assert.rejects(runDeviceGroupPlan(artifact, { modelPipe: model([invalid]) }), /no implementation group plan/);
});
