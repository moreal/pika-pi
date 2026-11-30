import { sha256Hex } from "./input-artifacts";
import type { ImplementationTaskRequest, ReviewTaskInput, TaskGroupTargetRequest } from "./central-api";

type TaskIdentity = { project: string; issueId: string; outcome: string } & (
  ({ kind: "implementation" } & Omit<ImplementationTaskRequest, "requestId">) |
  ({ kind: "review"; criteria?: string[] } & ReviewTaskInput)
) |
  { kind: "local-review"; issueId: string; outcome: string; sourceOnly: boolean; criteria: string[] } |
  { kind: "review-retry"; project: string; issueId: string; reviewId: string } |
  { kind: "implementation-retry"; project: string; issueId: string; taskId: string } |
  { kind: "implementation-group"; outcome: string; targets: TaskGroupTargetRequest[]; planningProject?: string };

const pendingRequests = new Map<string, string>();

function requestFields(task: TaskIdentity) {
  if (task.kind === "review-retry") {
    return [task.kind, task.project, task.issueId, task.reviewId];
  }
  if (task.kind === "implementation-retry") {
    return [task.kind, task.project, task.issueId, task.taskId];
  }
  if (task.kind === "implementation-group") {
    const targets = task.targets.map(({ project, issueId, outcome, constraints, criteria, dependsOn }) =>
      outcome || constraints?.length || criteria?.length || dependsOn?.length
        ? [project, issueId, outcome ?? "", constraints ?? [], criteria ?? [], dependsOn ?? []]
        : [project, issueId]);
    return task.planningProject
      ? [task.kind, task.outcome, targets, task.planningProject]
      : [task.kind, task.outcome, targets];
  }
  if (task.kind === "local-review") {
    return [task.kind, task.issueId, task.outcome, task.sourceOnly, task.criteria];
  }
  const fields: (string | string[] | string[][])[] = [task.project, task.issueId, task.outcome];
  if (task.kind === "review") {
    fields.push(task.kind, task.revision, task.patch ?? ["source-only"]);
    if (task.workflow !== undefined) fields.push(task.workflow);
    if (task.criteria?.length) fields.push(task.criteria);
    if (task.sourceSnapshotSha256 !== undefined) fields.push([["sourceSnapshotSha256", task.sourceSnapshotSha256]]);
  } else if (task.kind === "implementation" && task.inputArtifacts?.length) {
    fields.push(task.kind, task.inputArtifacts.map(({ kind, name, sha256 }) => [kind, name, sha256]));
  }
  if (task.kind === "implementation" && task.followUpTaskId) {
    fields.push([["followUpTaskId", task.followUpTaskId]]);
  }
  if (task.kind === "implementation" && (task.constraints?.length || task.criteria?.length)) {
    fields.push([["constraints", ...(task.constraints ?? [])], ["criteria", ...(task.criteria ?? [])]]);
  }
  return fields;
}

export async function beginTaskRequest(task: TaskIdentity) {
  const content = new TextEncoder().encode(JSON.stringify(requestFields(task)));
  const key = `pika-pi.task.${await sha256Hex(content)}`;
  let requestId = pendingRequests.get(key) ?? crypto.randomUUID();
  try {
    requestId = sessionStorage.getItem(key) ?? requestId;
    sessionStorage.setItem(key, requestId);
  } catch {}
  pendingRequests.set(key, requestId);
  return {
    requestId,
    acknowledge() {
      pendingRequests.delete(key);
      try { sessionStorage.removeItem(key); } catch {}
    },
  };
}
