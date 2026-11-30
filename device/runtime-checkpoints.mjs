import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { readFrames, reviewSessionPayload, writeFrame } from "../pi-runtime/model-pipe.mjs";
import { LeaseInterrupted } from "./lease.mjs";

const maxBytes = 512 * 1024;
const maxEncodedBytes = 4 * Math.ceil(maxBytes / 3);
const maxDocumentBytes = maxEncodedBytes + 2_048;
const maxSaves = 64;
const formatPattern = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)*$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
export const reviewSessionCapability = "review.session";
export const reviewWaitCapability = "review.wait";
export const reviewTranscriptCapability = "review.transcript";

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validFormat(value) {
  return typeof value === "string" && value.length <= 64 && formatPattern.test(value);
}

function checkpointPayload(value) {
  if (!object(value)) throw new Error("Invalid runtime checkpoint");
  const { format, sequence, sha256, bodyBase64 } = value;
  if (!validFormat(format) || !Number.isSafeInteger(sequence) || sequence < 1 ||
      typeof sha256 !== "string" || !sha256Pattern.test(sha256) ||
      typeof bodyBase64 !== "string" || bodyBase64.length > maxEncodedBytes) {
    throw new Error("Invalid runtime checkpoint");
  }
  const bytes = Buffer.from(bodyBase64, "base64");
  if (bytes.length === 0 || bytes.length > maxBytes || bytes.toString("base64") !== bodyBase64 ||
      createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error("Invalid runtime checkpoint payload");
  }
  return { format, sequence, sha256, bodyBase64 };
}

async function checkpointDocument(response, signal) {
  if (!response.body) throw new Error("Invalid Central runtime checkpoint response");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read().catch((cause) => {
        signal.throwIfAborted();
        throw new LeaseInterrupted("Central runtime checkpoint response was interrupted", { cause });
      });
      if (done) break;
      size += value.length;
      if (size > maxDocumentBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Central runtime checkpoint response is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const snapshot = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
  if (!object(snapshot)) throw new Error("Invalid Central runtime checkpoint response");
  return snapshot;
}

function checkpointRequest(url, token, key, emptyStatus) {
  async function requestOnce(init, signal) {
    signal.throwIfAborted();
    let response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]) });
    } catch (cause) {
      signal.throwIfAborted();
      throw new LeaseInterrupted("Central runtime checkpoint transport is unavailable", { cause });
    }
    if (response.status === 200 && init.method === "POST") return checkpointDocument(response, signal);
    await response.body?.cancel().catch(() => {});
    if (response.status === emptyStatus && init.method === "POST") return null;
    if (response.status === 204 && init.method === "PUT") return;
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      throw new LeaseInterrupted("Central runtime checkpoint transport is unavailable");
    }
    throw new Error("Central did not accept the runtime checkpoint request");
  }

  return async function request(method, data, signal) {
    const init = { method, redirect: "error", headers: {
      authorization: "Bearer " + token, "content-type": "application/json",
    }, body: JSON.stringify({ key, ...data }) };
    try {
      return await requestOnce(init, signal);
    } catch (error) {
      if (!(error instanceof LeaseInterrupted)) throw error;
      signal.throwIfAborted();
      await sleep(100, undefined, { signal });
      return requestOnce(init, signal);
    }
  };
}

export function runtimeCheckpointClient(url, token, key) {
  const request = checkpointRequest(url, token, key, 404);
  return {
    generation: key.generation,
    load: (format, signal) => request("POST", { format }, signal),
    save: (snapshot, signal) => request("PUT", snapshot, signal),
  };
}

export function reviewSessionClient(url, token, key) {
  const request = checkpointRequest(url, token, key, 204);
  return {
    async load(signal) {
      const snapshot = await request("POST", {}, signal);
      return snapshot === null ? null : reviewSessionPayload(snapshot);
    },
    save: (snapshot, signal) => request("PUT", snapshot, signal),
  };
}

export function reviewTranscriptClient(url, token, key, containsProviderCredential) {
  const request = checkpointRequest(url, token, key, 204);
  return {
    async save(archive, signal) {
      signal.throwIfAborted();
      if (archive.transcript.messages.some(({ text }) => text.includes(token) || containsProviderCredential?.(text))) {
        throw new Error("Review transcript contains a managed credential");
      }
      return request("PUT", archive, signal);
    },
  };
}

export async function exchangeCheckpointFrames(child, checkpoint, signal, outputLimit, onRecovered) {
  await writeFrame(child.stdin, { kind: "checkpoint-hello" });
  let stdout;
  let format;
  let sequence = 0;
  let saves = 0;
  for await (const frame of readFrames(child.stdout)) {
    if (!object(frame) || stdout !== undefined) throw new Error("Invalid runtime checkpoint frame");
    if (frame.kind === "checkpoint-load") {
      if (format !== undefined || !validFormat(frame.format)) throw new Error("Invalid runtime checkpoint load");
      signal.throwIfAborted();
      format = frame.format;
      const startedAtMs = Date.now();
      const started = performance.now();
      const value = await checkpoint.load(format, signal);
      let snapshot = null;
      if (value !== null) {
        const payload = checkpointPayload(value);
        const { generation } = value;
        if (payload.format !== format || !Number.isSafeInteger(generation) || generation < 1 || generation >= checkpoint.generation) {
          throw new Error("Invalid Central runtime checkpoint snapshot");
        }
        sequence = payload.sequence;
        snapshot = { generation, ...payload };
      }
      signal.throwIfAborted();
      await writeFrame(child.stdin, { kind: "checkpoint", snapshot });
      if (snapshot) onRecovered({ generation: snapshot.generation, startedAtMs, durationMs: performance.now() - started });
    } else if (frame.kind === "checkpoint-save") {
      signal.throwIfAborted();
      const snapshot = checkpointPayload(frame);
      if (snapshot.format !== format || snapshot.sequence <= sequence || ++saves > maxSaves) {
        throw new Error("Invalid runtime checkpoint save");
      }
      sequence = snapshot.sequence;
      await checkpoint.save(snapshot, signal);
      signal.throwIfAborted();
      await writeFrame(child.stdin, { kind: "checkpoint-saved" });
    } else {
      if (format === undefined || frame.kind === "checkpoint" ||
          (typeof frame.kind === "string" && frame.kind.startsWith("checkpoint-"))) {
        throw new Error("Invalid runtime checkpoint frame");
      }
      stdout = JSON.stringify(frame);
      if (Buffer.byteLength(stdout) > outputLimit) throw new Error("Runtime checkpoint result exceeds its limit");
    }
  }
  return { stdout: stdout ?? "" };
}
