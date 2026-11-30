import { createHash } from "node:crypto";

const maxFrame = 1024 * 1024;
const maxResponse = 2 * 1024 * 1024;
const maxRequests = 64;
const chunkSize = 16 * 1024;
const maxReviewSessionBytes = 512 * 1024;
const maxReviewSessionEncodedBytes = 4 * Math.ceil(maxReviewSessionBytes / 3);
export const maxReviewTranscriptBytes = 128 * 1024;
export const maxReviewTranscriptMessages = 256;
export const maxReviewTranscriptTextBytes = 24 * 1024;
const sessionIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const projectToolNames = new Set(["read", "bash", "write", "edit", "webfetch"]);

function projectToolObservation(value) {
  if (!object(value) || !projectToolNames.has(value.name) ||
      !Number.isSafeInteger(value.startedAtMs) || value.startedAtMs <= 0 || value.startedAtMs >= 10 ** 13 ||
      !Number.isSafeInteger(value.durationMs) || value.durationMs < 0 ||
      value.startedAtMs + value.durationMs >= 10 ** 13 || typeof value.succeeded !== "boolean") {
    throw new Error("Invalid project tool observation");
  }
  const { name, startedAtMs, durationMs, succeeded } = value;
  return { name, startedAtMs, durationMs, succeeded };
}

export async function* readFrames(stream, limit = maxFrame) {
  let segments = [];
  let size = 0;
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const next = newline < 0 ? chunk.length : newline;
      const bytes = chunk.subarray(start, next);
      size += bytes.length;
      if (size > limit) throw new Error("Model pipe frame exceeds its limit");
      segments.push(bytes);
      if (newline >= 0) {
        yield JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(segments, size)));
        segments = [];
        size = 0;
        start = newline + 1;
      } else {
        start = next;
      }
    }
  }
  if (size !== 0) throw new Error("Model pipe ended with an incomplete frame");
}

export function writeFrame(writable, frame) {
  const line = JSON.stringify(frame) + "\n";
  if (Buffer.byteLength(line) > maxFrame) throw new Error("Model pipe frame exceeds its limit");
  return new Promise((resolve, reject) => {
    writable.write(line, (error) => error ? reject(error) : resolve());
  });
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function reviewSessionPayload(value) {
  if (!object(value)) throw new Error("Invalid review session");
  const { sessionId, bodyBase64, sha256 } = value;
  if (typeof sessionId !== "string" ||
      !sessionIdPattern.test(sessionId) ||
      typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) ||
      typeof bodyBase64 !== "string" || bodyBase64.length > maxReviewSessionEncodedBytes) {
    throw new Error("Invalid review session");
  }
  const bytes = Buffer.from(bodyBase64, "base64");
  if (!bytes.length || bytes.length > maxReviewSessionBytes || bytes.toString("base64") !== bodyBase64 ||
      createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error("Invalid review session payload");
  }
  return { sessionId, bodyBase64, sha256 };
}

function projectSessionPayload(value) {
  if (!object(value) || Object.keys(value).length !== 2 || typeof value.sessionId !== "string" ||
      !sessionIdPattern.test(value.sessionId) || !Object.hasOwn(value, "checkpoint")) {
    throw new Error("Invalid project session scope");
  }
  const checkpoint = value.checkpoint === null ? null : reviewSessionPayload(value.checkpoint);
  if (checkpoint && checkpoint.sessionId !== value.sessionId) throw new Error("Project session ID changed");
  return { sessionId: value.sessionId, checkpoint };
}

function reviewTranscriptPayload(value) {
  const { sessionId, transcript } = value;
  if (typeof sessionId !== "string" || !sessionIdPattern.test(sessionId) ||
      !object(transcript) || transcript.version !== 1 ||
      Object.keys(transcript).length !== (transcript.truncated === true ? 3 : 2) ||
      (transcript.truncated !== undefined && transcript.truncated !== true) ||
      !Array.isArray(transcript.messages) || !transcript.messages.length ||
      transcript.messages.length > maxReviewTranscriptMessages ||
      transcript.messages.some((message) => !object(message) || Object.keys(message).length !== 2 ||
        (message.role !== "user" && message.role !== "assistant") || typeof message.text !== "string" ||
        !message.text.trim() || message.text.includes("\0") || Buffer.byteLength(message.text) > maxReviewTranscriptTextBytes) ||
      Buffer.byteLength(JSON.stringify(transcript)) > maxReviewTranscriptBytes) {
    throw new Error("Invalid review transcript payload");
  }
  return { sessionId, transcript };
}

export async function openModelPipe(input = process.stdin, output = process.stdout, { project = false } = {}) {
  const iterator = readFrames(input)[Symbol.asyncIterator]();
  async function next() {
    const frame = await iterator.next();
    if (frame.done || !object(frame.value)) throw new Error("Model host closed the pipe");
    return frame.value;
  }
  const hello = await next();
  const model = hello.model;
  if (hello.kind !== "hello" || !object(model) || typeof model.id !== "string" || !model.id ||
      (model.api !== undefined && (project || model.api !== "openai-responses")) ||
      !Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1 ||
      !Number.isSafeInteger(model.maxTokens) || model.maxTokens < 1 || model.maxTokens > model.contextWindow) {
    throw new Error("Invalid model pipe descriptor");
  }
  if (project !== Object.hasOwn(hello, "projectRequest")) throw new Error("Invalid project model pipe mode");
  const endpoint = project || model.api === "openai-responses" ? "/v1/responses" : "/v1/chat/completions";
  const reviewSession = hello.reviewSession == null ? hello.reviewSession : reviewSessionPayload(hello.reviewSession);
  const recordTranscript = hello.reviewTranscript === true;
  if (hello.reviewTranscript !== undefined && (!recordTranscript || reviewSession !== undefined)) {
    throw new Error("Invalid review transcript mode");
  }
  const projectSession = hello.projectSession === undefined ? undefined : projectSessionPayload(hello.projectSession);
  if ((projectSession !== undefined) !== (project && hello.projectRequest?.role === "operator") ||
      (project && (reviewSession !== undefined || recordTranscript))) {
    throw new Error("Invalid project session mode");
  }
  let pending = false;
  let broken = false;
  let saved = false;
  const fetch = async (resource, options) => {
    const request = new Request(resource, options);
    if (broken || pending || saved || request.method !== "POST" || new URL(request.url).pathname !== endpoint) {
      throw new Error("Unsupported model pipe request");
    }
    request.signal.throwIfAborted();
    pending = true;
    try {
      const body = await request.json();
      await writeFrame(output, { kind: "model", body });
      const header = await next();
      if (header.kind !== "response" || !Number.isSafeInteger(header.status) || header.status < 200 ||
          header.status > 599 || (header.contentType !== null && typeof header.contentType !== "string")) {
        throw new Error("Invalid model pipe response");
      }
      async function readChunk() {
        const frame = await next();
        if (frame.kind === "end") {
          pending = false;
          return;
        }
        if (frame.kind !== "chunk" || typeof frame.data !== "string") throw new Error("Invalid model pipe chunk");
        const bytes = Buffer.from(frame.data, "base64");
        if (bytes.toString("base64") !== frame.data) throw new Error("Invalid model pipe encoding");
        return bytes;
      }
      let reading;
      let cancelling = false;
      const stream = new ReadableStream({
        async pull(controller) {
          try {
            reading = readChunk();
            const data = await reading;
            if (cancelling) return;
            if (data) controller.enqueue(data);
            else controller.close();
          } catch (error) {
            broken = true;
            if (!cancelling) controller.error(error);
          } finally {
            reading = undefined;
          }
        },
        async cancel() {
          cancelling = true;
          try {
            await reading;
            while (pending) await readChunk();
          }
          catch { broken = true; }
        },
      });
      return new Response(stream, {
        status: header.status,
        headers: header.contentType === null ? {} : { "content-type": header.contentType },
      });
    } catch (error) {
      broken = true;
      throw error;
    }
  };
  async function savePrivate(frame, acknowledgement, label, unavailable) {
    if (broken || pending || saved) throw new Error(`Unsupported ${label} save`);
    pending = true;
    try {
      await writeFrame(output, frame);
      const { kind } = await next();
      if (kind !== acknowledgement && (unavailable === undefined || kind !== unavailable)) {
        throw new Error(`Invalid ${label} acknowledgement`);
      }
      saved = true;
    } catch (error) {
      broken = true;
      throw error;
    } finally {
      pending = false;
    }
  }
  return {
    model: { id: model.id, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
      ...(model.api !== undefined && { api: model.api }) },
    fetch, close: () => input.destroy(),
    ...(project && { projectRequest: hello.projectRequest }),
    ...(project && hello.projectToolsLive === true && {
      recordProjectTool(observation) {
        void writeFrame(output, { kind: "project_tool", tool: projectToolObservation(observation) }).catch(() => { broken = true; });
      },
    }),
    ...(projectSession && {
      projectSession,
      saveProjectSession(snapshot) {
        const checkpoint = reviewSessionPayload(snapshot);
        if (checkpoint.sessionId !== projectSession.sessionId) throw new Error("Project session ID changed");
        return savePrivate({ kind: "project_session_save", ...checkpoint }, "project_session_saved", "project session");
      },
    }),
    ...(reviewSession !== undefined && {
      reviewSession,
      saveReviewSession: (snapshot) => savePrivate(
        { kind: "review_session_save", ...reviewSessionPayload(snapshot) }, "review_session_saved", "review session",
      ),
    }),
    ...(recordTranscript && {
      saveReviewTranscript: (archive) => savePrivate(
        { kind: "review_transcript_save", ...reviewTranscriptPayload(archive) }, "review_transcript_saved", "review transcript",
      ),
      saveFailedReviewTranscript: (archive) => savePrivate(
        { kind: "review_transcript_failure_save", ...reviewTranscriptPayload(archive) },
        "review_transcript_failure_saved", "failed review transcript", "review_transcript_failure_unavailable",
      ),
    }),
  };
}

export async function exchangeModelFrames(child, model, signal, outputLimit, onBudgetDenied) {
  const session = model.reviewSession;
  const transcript = model.reviewTranscript;
  if (session && transcript) throw new Error("Conflicting review persistence modes");
  const projectSession = model.projectSession === undefined ? undefined : projectSessionPayload(model.projectSession);
  if ((projectSession !== undefined) !== (model.projectRequest?.role === "operator") ||
      (model.projectRequest !== undefined && (session || transcript))) throw new Error("Invalid project session mode");
  signal.throwIfAborted();
  const reviewSession = session && await session.load(signal);
  signal.throwIfAborted();
  await writeFrame(child.stdin, { kind: "hello", model: model.descriptor,
    ...(session && { reviewSession }), ...(transcript && { reviewTranscript: true }),
    ...(projectSession && { projectSession }),
    ...(model.projectRequest !== undefined && { projectRequest: model.projectRequest }),
    ...(model.onProjectTool && { projectToolsLive: true }) });
  let result;
  let commandFailed = false;
  let count = 0;
  let savedSessionId;
  let failureCapture = false;
  let failureSessionId;
  let projectCheckpoint;
  for await (const frame of readFrames(child.stdout)) {
    if (!object(frame) || result !== undefined) throw new Error("Invalid model pipe frame");
    if (frame.kind === "project_tool") {
      if (!model.projectRequest || !model.onProjectTool || projectCheckpoint) {
        throw new Error("Unexpected project tool observation");
      }
      signal.throwIfAborted();
      await model.onProjectTool(projectToolObservation(frame.tool));
      continue;
    }
    if (frame.kind === "project_session_save") {
      if (!projectSession || projectCheckpoint || Object.keys(frame).length !== 4) {
        throw new Error("Invalid project session save");
      }
      const checkpoint = reviewSessionPayload(frame);
      if (checkpoint.sessionId !== projectSession.sessionId) throw new Error("Project session ID changed");
      signal.throwIfAborted();
      projectCheckpoint = checkpoint;
      await writeFrame(child.stdin, { kind: "project_session_saved" });
      continue;
    }
    if (frame.kind === "review_session_save") {
      if (!session || savedSessionId) throw new Error("Invalid review session save");
      signal.throwIfAborted();
      const snapshot = reviewSessionPayload(frame);
      if (reviewSession && reviewSession.sessionId !== snapshot.sessionId) {
        throw new Error("Review session ID changed");
      }
      await session.save(snapshot, signal);
      signal.throwIfAborted();
      await writeFrame(child.stdin, { kind: "review_session_saved" });
      savedSessionId = snapshot.sessionId;
      continue;
    }
    if (frame.kind === "review_transcript_save") {
      if (!transcript || savedSessionId || failureCapture) throw new Error("Invalid review transcript save");
      signal.throwIfAborted();
      const archive = reviewTranscriptPayload(frame);
      await transcript.save(archive, signal);
      signal.throwIfAborted();
      await writeFrame(child.stdin, { kind: "review_transcript_saved" });
      savedSessionId = archive.sessionId;
      continue;
    }
    if (frame.kind === "review_transcript_failure_save") {
      if (!transcript || savedSessionId || failureCapture) throw new Error("Invalid failed review transcript save");
      failureCapture = true;
      signal.throwIfAborted();
      try {
        const archive = reviewTranscriptPayload(frame);
        await transcript.save(archive, signal);
        failureSessionId = archive.sessionId;
      } catch {
        signal.throwIfAborted();
      }
      signal.throwIfAborted();
      await writeFrame(child.stdin, {
        kind: failureSessionId ? "review_transcript_failure_saved" : "review_transcript_failure_unavailable",
      });
      continue;
    }
    if (frame.kind !== "model") {
      if (model.projectRequest !== undefined && ((projectSession && !projectCheckpoint) || frame.kind !== undefined ||
          Object.hasOwn(frame, "checkpoint") || Object.hasOwn(frame, "projectSession") || Object.hasOwn(frame, "bodyBase64"))) {
        throw new Error("Invalid project session result");
      }
      if (transcript && frame.version === 1 && frame.ok === false && frame.kind === undefined) {
        commandFailed = true;
        result = "";
        continue;
      }
      if ((session && (!savedSessionId || frame.sessionId !== savedSessionId ||
          Object.hasOwn(frame, "reviewSession") || Object.hasOwn(frame, "bodyBase64"))) ||
          (typeof frame.kind === "string" && frame.kind.startsWith("review_session_"))) {
        throw new Error("Invalid review session result");
      }
      if ((transcript && (failureCapture || !savedSessionId || frame.sessionId !== savedSessionId)) ||
          Object.hasOwn(frame, "reviewTranscript") || Object.hasOwn(frame, "transcript") ||
          (typeof frame.kind === "string" && frame.kind.startsWith("review_transcript_"))) {
        throw new Error("Invalid review transcript result");
      }
      result = JSON.stringify(frame);
      if (Buffer.byteLength(result) > outputLimit) throw new Error("Model pipe result exceeds its limit");
      continue;
    }
    if (savedSessionId || projectCheckpoint || failureCapture || !object(frame.body) || ++count > maxRequests) throw new Error("Invalid model request frame");
    signal.throwIfAborted();
    const response = await model.request(frame.body, signal);
    if (response.status === 402) onBudgetDenied(response.headers.get("x-pika-required-nano-usd"));
    await writeFrame(child.stdin, { kind: "response", status: response.status, contentType: response.headers.get("content-type") });
    let total = 0;
    for await (const chunk of response.body ?? []) {
      signal.throwIfAborted();
      total += chunk.length;
      if (total > maxResponse) throw new Error("Model pipe response exceeds its limit");
      for (let start = 0; start < chunk.length; start += chunkSize) {
        const data = Buffer.from(chunk.subarray(start, start + chunkSize)).toString("base64");
        await writeFrame(child.stdin, { kind: "chunk", data });
      }
    }
    await writeFrame(child.stdin, { kind: "end" });
    if (response.status === 402) break;
  }
  return {
    stdout: result ?? "",
    ...(result && projectCheckpoint && { projectCheckpoint }),
    ...(commandFailed && { commandFailed: true, ...(failureSessionId && { failureSessionId }) }),
  };
}
