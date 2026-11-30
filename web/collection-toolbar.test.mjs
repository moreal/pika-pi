import assert from "node:assert/strict";
import test from "node:test";
import { collectionFilterSummary } from "./src/ui/collection-toolbar-model.ts";

test("collection filters expose their count without letting chips dominate the collection", () => {
  assert.deepEqual(collectionFilterSummary([]), {
    buttonLabel: "Filters",
    visible: [],
    hidden: 0,
  });
  assert.deepEqual(collectionFilterSummary(["Status: In progress", "Priority: Urgent", "Assignee: Me", "Due: Today"]), {
    buttonLabel: "Filters (4)",
    visible: ["Status: In progress", "Priority: Urgent", "Assignee: Me"],
    hidden: 1,
  });
});
