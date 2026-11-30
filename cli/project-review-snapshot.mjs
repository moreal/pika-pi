import { ReviewSnapshotTooLarge, committedRevisionSnapshot } from "./review-snapshot.mjs";

const [checkout, revision, ...extra] = process.argv.slice(2);

class RevisionUnavailable extends Error {}

try {
  if (!checkout || !revision || extra.length) {
    throw new RevisionUnavailable("Expected a Git checkout path and full commit ID");
  }
  const snapshot = await committedRevisionSnapshot(checkout, revision);
  if (!snapshot) throw new RevisionUnavailable("The requested commit is unavailable in the project checkout");
  process.stdout.write(snapshot);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "Could not export review snapshot"}\n`);
  if (error instanceof RevisionUnavailable) process.exitCode = 65;
  else if (error instanceof ReviewSnapshotTooLarge) process.exitCode = 66;
  else process.exitCode = 1;
}
