import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isRecord } from "./review.ts";

const maxSnapshotBytes = 32 * 1024 * 1024;

type Entry =
  | { kind: "text" | "binary"; mode: "100644" | "100755"; bytes: Buffer }
  | { kind: "symlink"; mode: "120000"; bytes: Buffer }
  | { kind: "gitlink"; mode: "160000"; objectId: string };

function entryMetadata(entry: Entry) {
  return entry.mode === "160000"
    ? { mode: entry.mode, objectId: entry.objectId }
    : { mode: entry.mode, sizeBytes: entry.bytes.length };
}

function validPath(path: string) {
  return path.isWellFormed() && !path.includes("\\") && !path.includes("\0") &&
    path.split("/").every((component) =>
      component && component !== "." && component !== ".." && component.toLowerCase() !== ".git");
}

function parseEntries(bytes: Buffer, revision: string) {
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Invalid source snapshot JSON");
  }
  if (!isRecord(document) || Object.keys(document).length !== 3 ||
      document.version !== 1 || document.revision !== revision || !Array.isArray(document.files)) {
    throw new Error("Invalid source snapshot version, revision, or file list");
  }

  const entries = new Map<string, Entry>();
  for (const file of document.files) {
    if (!isRecord(file) || Object.keys(file).length !== 3 || typeof file.path !== "string" ||
        !validPath(file.path) || entries.has(file.path)) {
      throw new Error("Invalid source snapshot file entry");
    }
    const { path, mode } = file;
    if (mode === "160000" && typeof file.objectId === "string" &&
        file.objectId.length === revision.length && /^[a-f0-9]+$/.test(file.objectId)) {
      entries.set(path, { kind: "gitlink", mode, objectId: file.objectId });
    } else if ((mode === "100644" || mode === "100755" || mode === "120000") && typeof file.contentBase64 === "string") {
      const content = Buffer.from(file.contentBase64, "base64");
      if (content.toString("base64") !== file.contentBase64) throw new Error("Invalid source snapshot file encoding");
      if (mode === "120000") {
        entries.set(path, { kind: "symlink", mode, bytes: content });
      } else {
        const kind = content.includes(0) || !isUtf8(content) ? "binary" : "text";
        entries.set(path, { kind, mode, bytes: content });
      }
    } else {
      throw new Error("Invalid source snapshot file mode or contents");
    }
  }
  const rootedPaths = [...entries.keys()].map((path) => path + "/").sort();
  for (let index = 1; index < rootedPaths.length; index++) {
    if (rootedPaths[index].startsWith(rootedPaths[index - 1])) throw new Error("Invalid source snapshot overlapping paths");
  }
  return entries;
}

function continuationByte(byte: number) {
  return (byte & 0xc0) === 0x80;
}

function readPage(bytes: Buffer, cursor: number, maxBytes: number) {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > bytes.length ||
      (cursor < bytes.length && continuationByte(bytes[cursor]))) {
    throw new Error("Expected a source cursor at a UTF-8 byte boundary");
  }
  let end = Math.min(cursor + maxBytes, bytes.length);
  if (end < bytes.length) {
    const newline = bytes.subarray(cursor, end).lastIndexOf(10);
    if (newline >= maxBytes / 2) end = cursor + newline + 1;
    while (continuationByte(bytes[end])) end--;
  }
  return {
    text: bytes.toString("utf8", cursor, end),
    bytesRead: end - cursor,
    nextCursor: end < bytes.length ? end : null,
  };
}

export type SourceSnapshot = Awaited<ReturnType<typeof loadSourceSnapshot>>;

export async function loadSourceSnapshot(path: string, sha256: string, revision: string) {
  if (!isAbsolute(path)) throw new Error("Expected an absolute staged source snapshot path");
  let bytes: Buffer;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxSnapshotBytes) throw new Error("Invalid staged source snapshot size");
      bytes = await file.readFile();
    } finally {
      await file.close();
    }
  } catch {
    throw new Error("Cannot read the staged source snapshot");
  }
  if (bytes.length > maxSnapshotBytes) throw new Error("Invalid staged source snapshot size");
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("Source snapshot SHA-256 mismatch");
  const entries = parseEntries(bytes, revision);
  let manifest: Buffer | undefined;

  return {
    sha256,
    supportsLine(path: string, line: number, excerpt: string) {
      const entry = entries.get(path);
      if (entry?.kind !== "text" || !Number.isSafeInteger(line) || line < 1 || !excerpt.trim()) return false;
      const { bytes } = entry;
      let start = 0;
      for (let index = 1; index < line; index++) {
        const newline = bytes.indexOf(10, start);
        if (newline < 0) return false;
        start = newline + 1;
      }
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline > start && bytes[newline - 1] === 13 ? newline - 1 : newline;
      return bytes.toString("utf8", start, end).includes(excerpt);
    },
    list(cursor: number, pageBytes: number) {
      manifest ??= Buffer.from([...entries]
        .map(([path, entry]) => JSON.stringify({ path, ...entryMetadata(entry) }) + "\n").join(""));
      const page = readPage(manifest, cursor, pageBytes);
      return { kind: "manifest", entries: page.text, bytesRead: page.bytesRead, nextCursor: page.nextCursor };
    },
    read(path: string, cursor: number, pageBytes: number) {
      const entry = entries.get(path);
      if (!entry) throw new Error("Path is absent from the declared source snapshot");
      if (entry.kind === "text") {
        return { kind: entry.kind, ...entryMetadata(entry), ...readPage(entry.bytes, cursor, pageBytes) };
      }
      if (cursor !== 0) throw new Error("Source metadata has no further pages");
      return { kind: entry.kind, ...entryMetadata(entry), bytesRead: 0, nextCursor: null };
    },
  };
}
