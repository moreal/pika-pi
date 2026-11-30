import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

const origin = process.argv[2] ?? "http://127.0.0.1:8765";
async function call(path, status, body, options = {}) {
  const response = await fetch(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...options },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

const first = await call("/api/issues", 201, { request: "Check how save failures are reported." });
const second = await call("/api/issues", 201, { request: "Check a separate issue." });
const scoped = (issue) => `/api/issues/${issue.id}/central-reviews`;
assert.deepEqual(await call(scoped(first), 200), { enabled: true, reviews: [] });
const criteria = ["Preserve existing settings", "Report failed saves"];
const draft = {
  requestId: "same-request",
  prompt: "Verify the changed code and its regression tests.",
  criteria: ["  " + criteria[0], criteria[1] + "  "],
};
await call(scoped(first), 403, draft, { origin: "https://untrusted.example" });
await call(scoped(first), 400, { ...draft, criteria: ["same", " same "] });
const created = await call(scoped(first), 201, draft);
assert.deepEqual(await call(scoped(first), 200, { ...draft, criteria }), created);
await call(scoped(first), 409, { ...draft, prompt: "A different review" });
await call(scoped(first), 409, { ...draft, criteria: [...criteria].reverse() });
await call(scoped(first), 409, { ...draft, criteria: undefined });

const path = scoped(first) + "/" + created.id;
const answer = { questionId: "question-1", answer: "Use the criteria from the issue." };
await call(scoped(second) + "/" + created.id, 404);
await call(scoped(second) + "/" + created.id + "/cancel", 404, {});
await call(scoped(second) + "/" + created.id + "/answer", 404, answer);
await call(path + "/answer", 403, answer, { origin: "https://untrusted.example" });
assert.deepEqual((await call(scoped(second), 200)).reviews, []);
assert.deepEqual((await call(scoped(first), 200)).reviews.map((review) => review.id), [created.id]);

let review;
for (let attempt = 0; attempt < 100; attempt++) {
  review = await call(path, 200);
  if (["completed", "failed", "partial"].includes(review.phase)) break;
  await sleep(150);
}
assert.equal(review.phase, "completed", JSON.stringify(review));
assert.equal(review.issueId, first.id);
assert.match(review.sourceSnapshotSha256, /^[0-9a-f]{64}$/);
assert.deepEqual(review.criteria, criteria);
assert.deepEqual(Object.keys(review.stages).sort(), ["correctness", "plan", "synthesis", "tests"]);
assert.ok(review.findings.some(({ file, line, severity }) => file && line > 0 && severity === "warning"));
await call(path + "/answer", 409, answer);
console.log(JSON.stringify({ issue: first.id, review: created.id, phase: review.phase }));
