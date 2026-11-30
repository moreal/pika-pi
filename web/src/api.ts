import { isBudgetHold, type BudgetHold } from "./budget";

export const phases = ["queued", "delegated", "reviewed", "completed"] as const;

type Phase = (typeof phases)[number] | "failed" | "error" | "cancelled" | "waiting";

export interface Evidence {
  file: string;
  line: number;
  evidence: string;
}

export interface Finding extends Evidence {
  message: string;
}

export interface SessionUsage {
  source: "fixture";
  currency: "USD";
  modelCalls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startedAtMs: number;
  durationMs: number;
}

export interface ToolEvent {
  id: string;
  name: string;
  request: unknown;
  response: unknown;
  ok: boolean;
  span: Span;
}

export interface Session {
  sessionId: string;
  usage?: SessionUsage;
  span?: Span;
  toolEvents?: ToolEvent[];
  messages?: { role: "user" | "assistant" | "tool"; text: string; toolCallId?: string }[];
}

const verificationStatuses = ["running", "passed", "failed", "timed_out", "interrupted"] as const;
export type VerificationStatus = (typeof verificationStatuses)[number];

export interface VerificationArtifactReference {
  sha256: string;
  sizeBytes: number;
}

export interface VerificationEvidence {
  id: string;
  status: string;
  attempt?: number | null;
  durationMs?: number | null;
  revision?: string | null;
  resultTree?: string | null;
  patchSha256?: string | null;
  artifact?: VerificationArtifactReference;
}

interface VerificationCheck extends VerificationEvidence {
  status: VerificationStatus;
  attempt: number;
  startedAtMs: number;
  durationMs?: number;
  revision: string;
  resultTree: string;
  patchSha256: string;
}

export interface VerificationReport {
  requiredChecks: string[];
  checks: VerificationEvidence[];
}

interface ImplementationVerification extends VerificationReport {
  policySha256?: string;
  checks: VerificationCheck[];
}

export type ImplementationReview = {
  focus: "correctness" | "tests";
  approved: boolean;
  reason: string;
  patchSha256: string;
} & (
  | { workflow?: never; slot?: never; sessionId?: never }
  | { workflow: string; slot: string; sessionId: string }
);

interface ImplementationReviewSlot {
  id: string;
  role: ImplementationReview["focus"];
}

export interface ImplementationReviewPlan {
  name: string;
  concurrency: number;
  slots: ImplementationReviewSlot[];
}

type OperatorBrief = { scope: string; evidence?: string; verification?: string };
type OperatorDecision = { summary: string } & (
  | ({ action: "delegate" } & OperatorBrief)
  | ({ action: "swarm"; workflow: string } & OperatorBrief)
  | { action: "ask"; question: string; reason: string }
);

interface OperatorTurn {
  id: string;
  taskId: string;
  answerCount: number;
  startedAtMs: number;
  finishedAtMs: number;
  decision: OperatorDecision;
  answer?: string | null;
  taskPhase?: string;
}

interface OperatorSession {
  id: string;
  project: string;
  turns: OperatorTurn[];
}

export interface Run {
  kind?: "implementation";
  resultDiff?: string;
  commitSha?: string;
  implementationSummary?: string;
  question?: { id: string; question: string; reason: string };
  budgetHold?: BudgetHold | null;
  answerViaCentral?: boolean;
  implementationSessions?: (Session & { profile: string })[];
  implementationReviewPlan?: ImplementationReviewPlan | null;
  implementationReviews?: ImplementationReview[];
  implementationVerification?: ImplementationVerification;
  id: string;
  project?: string;
  operatorSessionId?: string | null;
  operatorTurns?: OperatorTurn[];
  traceId?: string | null;
  issueId?: string;
  requirements?: { version: number } | null;
  submittedAtMs?: number;
  startedAtMs?: number;
  finishedAtMs?: number;
  phaseDurationMs?: Partial<Record<"queued" | "delegated" | "reviewed", number>>;
  phase: Phase;
  prompt: string;
  revision: string;
  patchSha256: string;
  error?: string | { message?: string };
  plan?: Session & { actions?: { type: string; profile?: string; scope?: string }[] };
  finalTurn?: Session;
  results?: {
    jobId: string;
    deviceId: string;
    workerId: string;
    attemptId: string;
    result: Session & { report: { profile: string; evidence: Evidence[]; findings: Finding[] } };
  }[];
  review?: { findings: Finding[] };
}

export class RunRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object" && "message" in error &&
      typeof error.message === "string" && error.message.trim()) return error.message;
  return fallback;
}

export function isTerminal(phase: Phase): boolean {
  return phase === "completed" || phase === "failed" || phase === "error" || phase === "cancelled";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isReviewerAssignmentId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(value);
}

function isImplementationReviewSlot(value: unknown): value is ImplementationReviewSlot {
  return isRecord(value) && isReviewerAssignmentId(value.id) &&
    (value.role === "correctness" || value.role === "tests");
}

export function isImplementationReviewPlan(value: unknown): value is ImplementationReviewPlan {
  return isRecord(value) && isReviewerAssignmentId(value.name) && Array.isArray(value.slots) &&
    value.slots.length >= 2 && value.slots.length <= 8 &&
    isCount(value.concurrency) && value.concurrency > 0 && value.concurrency <= value.slots.length &&
    value.slots.every(isImplementationReviewSlot) &&
    new Set(value.slots.map(({ id }) => id)).size === value.slots.length &&
    new Set(value.slots.map(({ role }) => role)).size === 2;
}

export function isImplementationReview(value: unknown): value is ImplementationReview {
  if (!isRecord(value) || (value.focus !== "correctness" && value.focus !== "tests") ||
      typeof value.approved !== "boolean" || typeof value.reason !== "string" ||
      typeof value.patchSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.patchSha256)) return false;
  const { workflow, slot, sessionId } = value;
  if (workflow === undefined && slot === undefined && sessionId === undefined) return true;
  return isReviewerAssignmentId(workflow) && isReviewerAssignmentId(slot) &&
    typeof sessionId === "string" &&
    /^([A-Za-z0-9-]{1,100})-(correctness|tests)-[0-9a-f]{32}$/.exec(sessionId)?.[2] === value.focus;
}

export function isVerificationEvidence(value: unknown): value is VerificationEvidence {
  return isRecord(value) && typeof value.id === "string" && typeof value.status === "string" &&
    (value.attempt == null || isCount(value.attempt) && value.attempt > 0) &&
    (value.durationMs == null || isCount(value.durationMs)) &&
    (value.revision == null || typeof value.revision === "string") &&
    (value.resultTree == null || typeof value.resultTree === "string") &&
    (value.patchSha256 == null || typeof value.patchSha256 === "string") &&
    (value.artifact === undefined || isVerificationArtifactReference(value.artifact));
}

function isVerificationArtifactReference(value: unknown): value is VerificationArtifactReference {
  return isRecord(value) && typeof value.sha256 === "string" && /^[0-9a-f]{64}$/.test(value.sha256) &&
    isCount(value.sizeBytes) && value.sizeBytes > 0 && value.sizeBytes <= 320 * 1024;
}

export function isVerificationStatus(value: string): value is VerificationStatus {
  return verificationStatuses.some((status) => status === value);
}

function isVerificationCheck(value: unknown): value is VerificationCheck {
  return isRecord(value) && isVerificationEvidence(value) &&
    isVerificationStatus(value.status) && value.attempt != null && value.durationMs !== null &&
    isCount(value.startedAtMs) && value.revision != null && value.resultTree != null && value.patchSha256 != null;
}

function isImplementationVerification(value: unknown): value is ImplementationVerification {
  return isRecord(value) && (value.policySha256 === undefined || typeof value.policySha256 === "string") &&
    Array.isArray(value.requiredChecks) && value.requiredChecks.every((id) => typeof id === "string") &&
    Array.isArray(value.checks) && value.checks.every(isVerificationCheck);
}

export function isOperatorSessionId(value: unknown): value is string {
  return typeof value === "string" && /^operator-[a-f0-9]{64}$/.test(value);
}

function isOperatorDecision(value: unknown): value is OperatorDecision {
  if (!isRecord(value) || typeof value.summary !== "string") return false;
  switch (value.action) {
    case "delegate":
    case "swarm":
      return (value.action === "delegate" || isReviewerAssignmentId(value.workflow)) &&
        typeof value.scope === "string" &&
        (value.evidence === undefined || typeof value.evidence === "string") &&
        (value.verification === undefined || typeof value.verification === "string");
    case "ask":
      return typeof value.question === "string" && typeof value.reason === "string" &&
        (value.evidence === undefined || value.evidence === "") &&
        (value.verification === undefined || value.verification === "");
    default: return false;
  }
}

function isOperatorTurn(value: unknown): value is OperatorTurn {
  return isRecord(value) && typeof value.id === "string" && typeof value.taskId === "string" &&
    isCount(value.answerCount) && isCount(value.startedAtMs) && isCount(value.finishedAtMs) &&
    value.startedAtMs <= value.finishedAtMs && value.finishedAtMs <= 8_640_000_000_000_000 &&
    isOperatorDecision(value.decision) && (value.answer == null || typeof value.answer === "string") &&
    (value.taskPhase === undefined || typeof value.taskPhase === "string");
}

function isOperatorSession(value: unknown): value is OperatorSession {
  return isRecord(value) && isOperatorSessionId(value.id) && typeof value.project === "string" &&
    Array.isArray(value.turns) && value.turns.every(isOperatorTurn);
}

export async function requestOperatorSession(project: string, sessionId: string): Promise<OperatorSession> {
  const response = await fetch(`/v1/projects/${encodeURIComponent(project)}/operator-session`);
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = isRecord(data) ? data.error ?? data : data;
    throw new RunRequestError(errorMessage(error, "Could not load the project operator session."), response.status);
  }
  if (!isOperatorSession(data) || data.project !== project || data.id !== sessionId) {
    throw new Error("The service returned an invalid project operator session.");
  }
  return data;
}

export async function requestRun(path: string, options?: RequestInit): Promise<Run> {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new RunRequestError(errorMessage(data?.error ?? data, `Request failed (${response.status}).`), response.status);
  }
  if (!data || typeof data.id !== "string" || typeof data.prompt !== "string" ||
      (data.project !== undefined && typeof data.project !== "string") ||
      (data.operatorSessionId != null && !isOperatorSessionId(data.operatorSessionId)) ||
      (data.operatorTurns !== undefined && (!Array.isArray(data.operatorTurns) || !data.operatorTurns.every(isOperatorTurn))) ||
      (data.traceId != null && typeof data.traceId !== "string") ||
      (data.answerViaCentral !== undefined && typeof data.answerViaCentral !== "boolean") ||
      (data.budgetHold != null && (data.kind !== "implementation" ||
        data.phase !== "waiting" || data.question != null || !isBudgetHold(data.budgetHold))) ||
      typeof data.revision !== "string" || typeof data.patchSha256 !== "string" ||
      (data.implementationReviewPlan != null && !isImplementationReviewPlan(data.implementationReviewPlan)) ||
      (data.implementationReviews !== undefined && (!Array.isArray(data.implementationReviews) || !data.implementationReviews.every(isImplementationReview))) ||
      (data.implementationVerification !== undefined && !isImplementationVerification(data.implementationVerification)) ||
      ![...phases, "failed", "error", "cancelled", "waiting"].includes(data.phase)) {
    throw new Error("The review service returned an invalid run.");
  }
  return data;
}
