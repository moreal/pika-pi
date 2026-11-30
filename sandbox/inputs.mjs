import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const sourceSnapshotLimit = 32 * 1024 * 1024;

export class InputVerificationError extends Error {}

export async function stageInput(readable, path, digest, { limit = Infinity, signal } = {}) {
  const sha256 = createHash("sha256");
  let bytes = 0;
  const verify = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > limit) {
        done(new InputVerificationError("Input size exceeds its limit"));
        return;
      }
      sha256.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(readable, verify, createWriteStream(path, { flags: "wx", mode: 0o400 }), { signal });
  if (sha256.digest("hex") !== digest) throw new InputVerificationError("Input SHA-256 mismatch");
}
