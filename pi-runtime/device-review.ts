import { createHash } from "node:crypto";
import { isRecord } from "./review.ts";
import { parseRequest, runSession } from "./runtime.ts";
import { loadSourceSnapshot } from "./source-snapshot.ts";
import { projectReviewTranscript, type DeviceModelPipe } from "./review-session.ts";

export async function runDeviceReview(
  artifact: string | Buffer, expectedProfile: string, sdkDir?: string, modelPipe?: DeviceModelPipe, sourceSnapshotPath?: string,
) {
  const { value, revision } = parseArtifact(artifact);
  if (value.role !== "reviewer" || value.profile !== expectedProfile) {
    throw new Error("Device review requires the assigned reviewer profile");
  }
  if (value.sourceOnly !== true && (typeof value.patch !== "string" || !value.patch.trim())) {
    throw new Error("Device review requires a patch or a snapshot-only assignment");
  }
  if (modelPipe?.reviewSession !== undefined || modelPipe?.saveReviewSession !== undefined) {
    throw new Error("Only the Device review lead can receive a session checkpoint");
  }
  const request = parseRequest(value, { allowSourceReview: true });
  const sha256 = value.sourceSnapshotSha256;
  if (value.sourceOnly === true && sha256 === undefined) {
    throw new Error("Snapshot-only Device review requires a pinned source snapshot");
  }
  if (sha256 !== undefined && (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256))) {
    throw new Error("Expected a lowercase source snapshot SHA-256");
  }
  if (sha256 !== undefined && sourceSnapshotPath === undefined) throw new Error("Device review requires a staged source snapshot");
  if (sha256 === undefined && sourceSnapshotPath !== undefined) throw new Error("Device review received an unexpected staged source snapshot");
  const sourceSnapshot = sha256 !== undefined && sourceSnapshotPath !== undefined
    ? await loadSourceSnapshot(sourceSnapshotPath, sha256, revision)
    : undefined;
  const transcriptScope = request.review?.sourceOnly ? "user" : "conversation";
  const saveFailed = modelPipe?.saveFailedReviewTranscript;
  const result = await runSession(request, {
    sdkDir, modelPipe, sourceSnapshot,
    captureFailedReview: saveFailed && (async (conversation) => {
      const archive = projectReviewTranscript(conversation, transcriptScope);
      if (archive.transcript.messages.length) await saveFailed(archive);
    }),
  });
  if (!result.report) throw new Error("Pi returned no Device review report");
  if (modelPipe?.saveReviewTranscript) await modelPipe.saveReviewTranscript(projectReviewTranscript(result, transcriptScope));
  const { version, sessionId, piVersion, span, toolCalls, toolEvents, usage, report } = result;
  return {
    version, sessionId, piVersion, span, toolCalls, toolEvents, usage, report,
    revision,
    artifactSha256: createHash("sha256").update(artifact).digest("hex"),
    ...(sourceSnapshot && { sourceSnapshotSha256: sourceSnapshot.sha256 }),
  };
}

export async function runDeviceReviewLead(
  artifact: string | Buffer, sdkDir?: string, modelPipe?: DeviceModelPipe, sourceSnapshotPath?: string,
) {
  if (modelPipe?.saveReviewTranscript || modelPipe?.saveFailedReviewTranscript) {
    throw new Error("Device review leads cannot use reviewer transcript transport");
  }
  const { value, revision } = parseArtifact(artifact);
  if (value.role !== "orchestrator" || (value.phase !== "plan" && value.phase !== "wake" && value.phase !== "synthesize")) {
    throw new Error("Device review lead requires a coordinator plan, wake, or synthesis request");
  }
  if (value.sourceSnapshotSha256 !== undefined || sourceSnapshotPath !== undefined) {
    throw new Error("Device review lead received an unexpected source snapshot");
  }
  const restored = modelPipe?.reviewSession;
  const save = modelPipe?.saveReviewSession;
  if (restored === undefined ? save !== undefined : !save) throw new Error("Incomplete Device review session transport");
  const reviewSession = restored !== undefined && save ? { restored, save } : undefined;
  const result = await runSession(parseRequest(value, { allowReviewSwarm: true, allowSourceReview: true }), { sdkDir, modelPipe, reviewSession });
  if (!result.actions?.length) throw new Error("Pi returned no review lead actions");
  const { version, sessionId, piVersion, span, toolCalls, toolEvents, usage, actions } = result;
  return { version, sessionId, piVersion, span, toolCalls, toolEvents, usage, actions, revision,
    artifactSha256: createHash("sha256").update(artifact).digest("hex") };
}

function parseArtifact(artifact: string | Buffer) {
  const value: unknown = JSON.parse(typeof artifact === "string"
    ? artifact : new TextDecoder("utf-8", { fatal: true }).decode(artifact));
  if (!isRecord(value) || value.command !== "review" || typeof value.revision !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.revision)) {
    throw new Error("Device review requires a full Git revision and a review request");
  }
  return { value, revision: value.revision };
}
