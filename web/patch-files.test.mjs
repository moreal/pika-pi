import assert from "node:assert/strict";
import test from "node:test";
import { matchesPatchCitation, patchFiles, patchLines } from "./src/patch-files.ts";

test("unified hunks number original and modified lines independently", () => {
  const source = [
    "diff --git a/theme.css b/theme.css", "--- a/theme.css", "+++ b/theme.css",
    "@@ -8,3 +10,4 @@ body", " shared", "-old", "+replacement", "+extra", " next",
    "@@ -20 +23,0 @@", "-last", "\\ No newline at end of file", "",
  ].join("\n");
  const diff = patchLines(source);
  assert.deepEqual(diff.rows.filter((row) => row.oldLine || row.newLine).map(({ kind, oldLine, newLine }) =>
    [kind, oldLine, newLine]), [
    ["context", 8, 10], ["removed", 9, undefined], ["added", undefined, 11],
    ["added", undefined, 12], ["context", 10, 13], ["removed", 20, undefined],
  ]);
  assert.equal(diff.additions, 2);
  assert.equal(diff.deletions, 2);
});

test("citations match both renamed-file paths and only the cited changed line", () => {
  const [file] = patchFiles([
    "diff --git a/old.txt b/new.txt", "rename from old.txt", "rename to new.txt", "--- a/old.txt", "+++ b/new.txt",
    "@@ -2,2 +2,2 @@", "-old spelling", "+new spelling", " unchanged context", "",
  ].join("\n"));
  const { rows } = patchLines(file.source);
  const cite = (fileName, line, excerpt) => rows.filter((row) => matchesPatchCitation(file, row, { file: fileName, line, excerpt }));
  assert.deepEqual(cite("old.txt", 2, "spelling").map((row) => row.kind), ["removed"]);
  assert.deepEqual(cite("new.txt", 2, "spelling").map((row) => row.kind), ["added"]);
  assert.equal(cite("old.txt", 2, "new spelling").length, 0);
  assert.equal(cite("new.txt", 3, "unchanged context").length, 0);
});

test("file metadata and binary patches remain plain text", () => {
  const source = [
    'diff --git "a/caf\\303\\251 notes.txt" "b/caf\\303\\251 notes.txt"',
    "new file mode 100644", "--- /dev/null", '+++ "b/caf\\303\\251 notes.txt"', "@@ -0,0 +1 @@", "+New content",
    "diff --git a/icon.png b/icon.png", "GIT binary patch", "literal 4", "+fake", "",
  ].join("\n");
  const [added, binary] = patchFiles(source);
  assert.equal(added.path, "café notes.txt");
  assert.equal(patchLines(added.source).rows.at(-1).newLine, 1);
  assert.equal(binary.path, "icon.png");
  assert.equal(patchLines(binary.source).additions, 0);
  assert.deepEqual(patchLines(binary.source).rows.map((row) => row.kind), ["metadata", "metadata", "metadata", "metadata"]);
});
