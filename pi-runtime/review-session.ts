import { createHash } from "node:crypto";
import type { FileEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { openModelPipe } from "./model-pipe.mjs";
import { maxReviewTranscriptBytes, maxReviewTranscriptMessages, maxReviewTranscriptTextBytes } from "./model-pipe.mjs";
import { isRecord } from "./review.ts";

export type ReviewSessionSnapshot = { sessionId: string; bodyBase64: string; sha256: string };
type TranscriptMessage = { role: "user" | "assistant"; text: string };
export type ReviewTranscriptArchive = {
  sessionId: string;
  transcript: { version: 1; messages: TranscriptMessage[]; truncated?: true };
};
export type DeviceModelPipe = Pick<Awaited<ReturnType<typeof openModelPipe>>, "model" | "fetch" | "close"> & {
  reviewSession?: ReviewSessionSnapshot | null;
  saveReviewSession?(snapshot: ReviewSessionSnapshot): Promise<void>;
  saveReviewTranscript?(archive: ReviewTranscriptArchive): Promise<void>;
  saveFailedReviewTranscript?(archive: ReviewTranscriptArchive): Promise<void>;
};

export type ReviewSessionPersistence = {
  restored: ReviewSessionSnapshot | null;
  save(snapshot: ReviewSessionSnapshot): Promise<void>;
};

type SessionCodec = Pick<typeof import("@earendil-works/pi-coding-agent"), "CURRENT_SESSION_VERSION" | "parseSessionEntries">;

const maxBytes = 512 * 1024;
const sessionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const entryTypes = new Set([
  "message", "thinking_level_change", "model_change", "usage", "compaction", "branch_summary", "custom",
  "custom_message", "context_edit", "label", "session_info",
]);

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function decodeReviewSession(snapshot: ReviewSessionSnapshot, sdk: SessionCodec): FileEntry[] {
  const invalid = () => new Error("Invalid Device review session checkpoint");
  if (!sessionIdPattern.test(snapshot.sessionId) || snapshot.bodyBase64.length > 4 * Math.ceil(maxBytes / 3)) throw invalid();
  const bytes = Buffer.from(snapshot.bodyBase64, "base64");
  if (!bytes.length || bytes.length > maxBytes || bytes.toString("base64") !== snapshot.bodyBase64 || digest(bytes) !== snapshot.sha256) {
    throw invalid();
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalid();
  }
  if (!isRecord(payload) || payload.version !== 1 || !Array.isArray(payload.entries)) throw invalid();
  const [header, ...entries] = payload.entries;
  if (!isRecord(header) || header.type !== "session" || header.id !== snapshot.sessionId ||
      header.version !== sdk.CURRENT_SESSION_VERSION || typeof header.cwd !== "string" ||
      typeof header.timestamp !== "string" || !entries.length) throw invalid();
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.type !== "string" || !entryTypes.has(entry.type) ||
        typeof entry.id !== "string" || !entry.id || seen.has(entry.id) || typeof entry.timestamp !== "string" ||
        (entry.parentId !== null && (typeof entry.parentId !== "string" || !seen.has(entry.parentId)))) throw invalid();
    if (entry.type === "message" && (!isRecord(entry.message) || typeof entry.message.role !== "string" ||
        !["system", "user", "assistant", "toolResult"].includes(entry.message.role) ||
        (!Array.isArray(entry.message.content) && typeof entry.message.content !== "string"))) throw invalid();
    seen.add(entry.id);
  }
  return sdk.parseSessionEntries(payload.entries.map((entry) => JSON.stringify(entry)).join("\n"));
}

export function encodeReviewSession(manager: Pick<SessionManager, "getHeader" | "getEntries">): ReviewSessionSnapshot {
  const header = manager.getHeader();
  if (!header || !sessionIdPattern.test(header.id)) throw new Error("Device review session has no valid ID");
  const bytes = Buffer.from(JSON.stringify({ version: 1, entries: [header, ...manager.getEntries()] }));
  if (bytes.length > maxBytes) throw new Error("Device review session exceeds the checkpoint size limit");
  return { sessionId: header.id, bodyBase64: bytes.toString("base64"), sha256: digest(bytes) };
}

function boundedTranscriptText(value: string): string {
  if (Buffer.byteLength(JSON.stringify(value)) <= maxReviewTranscriptTextBytes) return value;
  const bytes = Buffer.from(value);
  let end = Math.min(bytes.length, maxReviewTranscriptTextBytes - 3);
  for (;;) {
    while ((bytes[end] & 0xc0) === 0x80) end--;
    const prefix = bytes.subarray(0, end).toString("utf8") + "…";
    if (Buffer.byteLength(JSON.stringify(prefix)) <= maxReviewTranscriptTextBytes) return prefix;
    end = Math.floor(end / 2);
  }
}

export function projectReviewTranscript(
  result: { sessionId: string; messages: readonly { role: "user" | "assistant" | "tool"; text: string; toolCallId?: string }[] },
  scope: "conversation" | "user" = "conversation",
): ReviewTranscriptArchive {
  let truncated = false;
  const messages = result.messages.flatMap((message): TranscriptMessage[] => {
    if (message.role === "tool" || message.toolCallId !== undefined || (scope === "user" && message.role !== "user")) return [];
    const normalized = message.text.toWellFormed().replaceAll("\0", "").trim();
    const text = boundedTranscriptText(normalized);
    truncated ||= text !== normalized;
    return text ? [{ role: message.role, text }] : [];
  });
  const firstUser = messages.findIndex((message) => message.role === "user");
  const first = firstUser < 0 ? undefined : messages[firstUser];
  let size = Buffer.byteLength('{"version":1,"messages":[],"truncated":true}');
  if (first) size += Buffer.byteLength(JSON.stringify(first)) + 1;
  const retained: TranscriptMessage[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    if (index === firstUser) continue;
    const message = messages[index];
    const bytes = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (size + bytes > maxReviewTranscriptBytes || retained.length + Number(first !== undefined) >= maxReviewTranscriptMessages) {
      truncated = true;
      break;
    }
    size += bytes;
    retained.push(message);
  }
  const transcript: ReviewTranscriptArchive["transcript"] = {
    version: 1,
    messages: [...(first ? [first] : []), ...retained.reverse()],
    ...(truncated && { truncated: true }),
  };
  return { sessionId: result.sessionId, transcript };
}
