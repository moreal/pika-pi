import { record } from "./issue-reviews";

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const maxCount = 8;
const maxBytes = 64 * 1024;

export interface InputArtifactReference {
  kind: "text";
  name: string;
  sha256: string;
  bytes: number;
}

export type InputArtifact = Omit<InputArtifactReference, "bytes"> & { content: string };

export function isInputArtifactReference(value: unknown): value is InputArtifactReference {
  return record(value) && value.kind === "text" && typeof value.name === "string" && namePattern.test(value.name) &&
    typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256) &&
    typeof value.bytes === "number" && Number.isInteger(value.bytes) && value.bytes > 0 && value.bytes <= maxBytes;
}

export async function sha256Hex(content: BufferSource) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", content));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function readInputArtifacts(files: File[]): Promise<InputArtifact[]> {
  if (files.length > maxCount) throw new Error("Select at most eight input files.");
  if (files.reduce((bytes, file) => bytes + file.size, 0) > maxBytes) {
    throw new Error("Input files must fit within 64 KiB total.");
  }
  const names = new Set(files.map(({ name }) => name));
  if (names.size !== files.length || [...names].some((name) => !namePattern.test(name))) {
    throw new Error("Input files must have distinct names of up to 64 letters, digits, '.', '_' or '-' starting with a letter or digit.");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return Promise.all(files.map(async (file) => {
    const bytes = await file.arrayBuffer();
    let content;
    try { content = decoder.decode(bytes); }
    catch { throw new Error(`Input file "${file.name}" must be UTF-8 text.`); }
    if (!content || content.includes("\0")) {
      throw new Error(`Input file "${file.name}" must be nonempty text without NUL characters.`);
    }
    return { kind: "text", name: file.name, sha256: await sha256Hex(bytes), content };
  }));
}
