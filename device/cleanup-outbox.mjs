import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { parseLeaseKey } from "./lease.mjs";

async function syncDirectory(path) {
  const directory = await open(path, "r");
  try { await directory.sync(); }
  finally { await directory.close(); }
}

export async function openCleanupOutbox({ state, origin, device }) {
  const directory = join(state, "cleanup-outbox");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await syncDirectory(state);

  const filename = (data) => createHash("sha256").update(origin + "\n" + data).digest("hex") + ".json";
  return {
    async record(value) {
      const key = parseLeaseKey(value, device);
      if (!key) throw new Error("Invalid Device cleanup lease key");
      const data = JSON.stringify(key);
      const path = join(directory, filename(data));
      const scratch = join(directory, "." + randomBytes(16).toString("hex") + ".pending");
      try {
        await writeFile(scratch, data, { flag: "wx", mode: 0o600, flush: true });
        await rename(scratch, path);
        await syncDirectory(directory);
      } finally {
        await rm(scratch, { force: true });
      }
    },

    async deliver(send, signal) {
      while (!signal.aborted) {
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
          if (signal.aborted) return;
          if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue;
          const path = join(directory, entry.name);
          let key;
          try { key = parseLeaseKey(JSON.parse(await readFile(path, "utf8")), device); }
          catch (error) {
            if (error.code === "ENOENT" || error instanceof SyntaxError) continue;
            throw error;
          }
          if (!key || filename(JSON.stringify(key)) !== entry.name) continue;
          await syncDirectory(directory);
          if (signal.aborted) return;
          let status;
          try { status = await send(key, signal); }
          catch { continue; }
          if (status === 204 || status === 410) {
            await rm(path, { force: true });
            await syncDirectory(directory);
          }
        }
        try { await sleep(1_000, undefined, { signal }); }
        catch (error) { if (!signal.aborted) throw error; }
      }
    },
  };
}
