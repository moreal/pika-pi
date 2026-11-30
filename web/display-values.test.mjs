import assert from "node:assert/strict";
import test from "node:test";
import { byteLimitMessage, compactValues, formatCount } from "./src/display-values.ts";

test("compact values keep the first visible entries and report the hidden count", () => {
  const values = ["correctness", "tests", "security", "performance", "accessibility"];
  assert.deepEqual(compactValues(values, 3), {
    visible: ["correctness", "tests", "security"],
    hidden: 2,
  });
  assert.deepEqual(values, ["correctness", "tests", "security", "performance", "accessibility"]);
});

test("compact values handle empty input without an impossible negative remainder", () => {
  assert.deepEqual(compactValues(undefined, 3), { visible: [], hidden: 0 });
  assert.deepEqual(compactValues(["one"], 3), { visible: ["one"], hidden: 0 });
});

test("large visible counts use the current locale grouping", () => {
  assert.equal(formatCount(1_284, "en-US"), "1,284");
});

test("byte limits explain multibyte input before submission", () => {
  assert.equal(byteLimitMessage("Title", "한".repeat(170), 512), "");
  assert.equal(byteLimitMessage("Title", "한".repeat(171), 512), "Title must be 512 UTF-8 bytes or fewer (currently 513)." );
});
