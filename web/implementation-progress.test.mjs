import assert from "node:assert/strict";
import test from "node:test";
import { visibleProgress } from "./src/implementation-progress-model.ts";

const events = [1, 2, 3, 4].map((cursor) => ({ cursor }));

test("thread progress reads chronologically while compact timelines keep the newest event first", () => {
  assert.deepEqual(visibleProgress(events, 3, "chronological").map(({ cursor }) => cursor), [2, 3, 4]);
  assert.deepEqual(visibleProgress(events, 3, "newest-first").map(({ cursor }) => cursor), [4, 3, 2]);
});
