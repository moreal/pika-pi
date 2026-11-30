import assert from "node:assert/strict";
import test from "node:test";

test("catalog fixtures satisfy the production-shaped identifiers and repair history", async () => {
  const fixtures = await import("./src/fixtures/catalog.ts").catch(() => undefined);
  assert.ok(fixtures, "typed catalog fixtures are missing");
  assert.equal(fixtures.catalogIssue.issue_key, "PIK-142");
  assert.equal(fixtures.catalogDevice.workers.length, 2);
  assert.equal(fixtures.catalogImplementation.implementationReviewRounds?.length, 1);
  assert.equal(fixtures.catalogImplementation.implementationRepair?.round, 1);
});

test("collection and conversation states remain explicit discriminated unions", async () => {
  const patterns = await import("./src/patterns/pattern-model.ts").catch(() => undefined);
  assert.ok(patterns, "pattern model is missing");
  assert.equal(patterns.collectionMessage({ kind: "loading" }), "Loading records…");
  assert.equal(patterns.collectionMessage({ kind: "empty", label: "No matching issues" }), "No matching issues");
  assert.equal(patterns.collectionMessage({ kind: "ready" }), "");
  assert.equal(patterns.toolCallSummary({ name: "command", state: "failed", durationMs: 1482 }), "command · Failed · 1,482 ms");
});
