import {
  isImplementationReview, isImplementationReviewPlan, isOperatorSessionId, isVerificationEvidence, RunRequestError,
  type ImplementationReview, type ImplementationReviewPlan, type VerificationArtifactReference,
  type VerificationEvidence, type VerificationReport,
} from "./api";
import { isBudgetHold, type BudgetHold } from "./budget";
import { isInputArtifactReference, sha256Hex, type InputArtifact, type InputArtifactReference } from "./input-artifacts";
import { detail, isReviewIdentifier, isTaskQuestion, record, reviewConversation, summary, type ReviewDetail, type ReviewSummary, type TaskQuestion } from "./issue-reviews";
import type { LoadReviewConversation } from "./review-conversation";
import { calendarToday, isCalendarDate } from "./issue-due-date";
import { isIssueAssigneeFilter, isIssueDueFilter, isIssuePriority, isIssueSort, isIssueStatus, issueQuery, type IssueFilters, type IssueTriage, type IssueTriageChange } from "./issue-triage";

export interface Project { id: string; name: string }
export interface ModelRate {
  provider: string;
  model: string;
  version: string;
  nanoUsdPerToken: { input: number; output: number; cacheRead: number; cacheWrite: number };
}
export type ModelRateCursor = Pick<ModelRate, "provider" | "model" | "version">;
type ModelRateQuery = { q: string; after?: ModelRateCursor; provider?: string };

function isModelRateCursor(value: unknown): value is ModelRateCursor {
  return record(value) && isReviewIdentifier(value.provider) && isReviewIdentifier(value.version) &&
    typeof value.model === "string" && /^[A-Za-z0-9_.:/@-]{1,256}$/.test(value.model);
}

function isModelRate(value: unknown): value is ModelRate {
  if (!record(value)) return false;
  const rates = value.nanoUsdPerToken;
  if (!record(rates) || !isModelRateCursor(value)) return false;
  const { input, output, cacheRead, cacheWrite } = rates;
  return [input, output, cacheRead, cacheWrite].every(
    (price) => typeof price === "number" && Number.isInteger(price) && price >= 0 && price <= 1_000_000_000,
  );
}
export type WorkspaceSearchHit =
  | { kind: "project"; id: string; title: string }
  | { kind: "issue"; id: string; title: string; projectId: string; projectName: string; issueKey?: string;
      status: IssueTriage["status"]; archived?: boolean }
  | { kind: "task"; id: string; title: string; projectId: string; projectName: string; issueId: string;
      issueKey?: string; taskKind: "implementation" | "review"; commitSha: string | null; excerpt?: string }
  | { kind: "comment"; id: string; title: string; projectId: string; projectName: string; issueId: string;
      issueKey?: string; excerpt: string };
export type EditableIssueRelationKind = "related" | "blocks" | "blocked_by";
export type IssueRelationKind = EditableIssueRelationKind | "duplicate_of" | "has_duplicate";
export interface IssueLocation { project: string; issue: string }
export type TaskUpdateScope = { kind: "workspace" } | ({ kind: "issue" } & IssueLocation);
export type WorkspaceUpdate = "tasks" | "notifications" | "all";
export interface IssueReference extends IssueLocation {
  title: string;
  status: IssueTriage["status"];
}
export interface IssueRelation extends IssueReference {
  kind: IssueRelationKind;
}
export type ProjectExecutorPresence = (
  | { state: "unconfigured" | "awaiting_connection"; lastPollAtMs: null }
  | { state: "online" | "stale"; lastPollAtMs: number }
) & { modelCheck?: ModelCheck };
const modelCheckReasons = ["configuration", "credentials", "access_denied", "rate_limited", "unavailable", "invalid_response"] as const;
export type ModelCheckReason = typeof modelCheckReasons[number];
type ModelCheck = { checkedAtMs: number } & (
  | { outcome: "passed"; reason?: never }
  | { outcome: "failed"; reason?: ModelCheckReason }
);
interface ReviewStageRequirement {
  stage: string;
  profile: string;
  capabilities: string[];
  modelCheckFailed?: boolean;
}
interface ReviewWorkflowCoverage {
  onlineWorkers: number;
  missing: ReviewStageRequirement[];
  supportedMode: boolean;
}
interface DeviceWorker {
  id: string;
  status: "online" | "stale";
  active: boolean;
  lastSeenAtMs: number;
  profileCapabilities: Record<string, string[]>;
}
export interface Device {
  id: string;
  status: "online" | "disconnected" | "pending" | "revoked";
  grantVersion?: number;
  profiles?: string[];
  capacity: number;
  activeSlots: number;
  availableSlots: number;
  workers: DeviceWorker[];
  setup?: DeviceSetupStatus | null;
}
interface DeviceSetupStatus {
  runtime?: { mode: "enrollment_only" | "workers"; reportedAtMs: number };
  provider?: ModelCheck;
}
export interface Issue extends IssueTriage {
  id: string;
  issue_key?: string;
  archived_at?: string | null;
  title: string;
  description: string;
  criteria: string;
  version: number;
  assigneeName?: string | null;
  assignmentVersion?: number;
  labels?: IssueLabel[];
  parent_issue_id?: string | null;
  duplicate_of_issue_id?: string | null;
  duplicateOf?: IssueReference | null;
  due_date?: string | null;
}
export type IssueInput = Pick<Issue, "title" | "description" | "criteria" | "status" | "priority"> & { dueDate?: string | null };
export type IssueTemplateInput = Omit<IssueInput, "dueDate"> & { name: string };
export interface IssueTemplate extends IssueTemplateInput {
  id: string;
  version: number;
  archived: boolean;
}
type HierarchyIssue = Pick<Issue, "id" | "title" | "status">;
export interface IssueHierarchy {
  parent: HierarchyIssue | null;
  children: HierarchyIssue[];
  total: number;
  completed: number;
  nextCursor: string | null;
}
export type IssueLabel = { id: string; name: string };
export interface SavedIssueView {
  id: string;
  name: string;
  mode: "list" | "board";
  filters: IssueFilters;
}
interface ProjectIssue extends Issue {
  openBlockerCount: number;
}
export type IssueAssignment = {
  assigneeName: string | null;
  assigneeId?: string | null;
  assignedToMe: boolean;
  canAssign: boolean;
  version?: number;
};
export type WorkspaceMember = { id: string; name: string; handle?: string | null; isMe: boolean };
export interface IssuePage extends Issue { reviews: ReviewSummary[]; assignment: IssueAssignment; following: boolean | null }
export type AssignedIssue = Pick<Issue, "id" | "issue_key" | "title" | "status" | "priority"> & { projectId: string; projectName: string; openBlockerCount: number };
export type MyIssuesQuery = { includeClosed: boolean; after?: string; blocked?: boolean };
export type WorkspaceNotification = {
  id: string;
  projectId: string;
  projectName: string;
  issueId: string;
  issueTitle: string;
  actorName: string | null;
  createdAt: string;
  read: boolean;
} & (
  | { kind: "comment"; taskId: null; state: null; activityId?: string | null; mentioned?: boolean }
  | { kind: "edited" | "unblocked" | "assignment"; taskId: null; state: null }
  | { kind: "review" | "implementation"; taskId: string; state: string; questionId?: string }
);
export type WorkspaceActor =
  | { kind: "account"; name: string }
  | { kind: "administrator_token" }
  | { kind: "operator_token" };

type WorkspaceProfile = WorkspaceActor & { canManageDeviceGrants?: boolean; canManageModelSettings?: boolean; draftScope?: string };

export function workspaceActorLabel(actor: WorkspaceActor) {
  switch (actor.kind) {
    case "account": return actor.name;
    case "administrator_token": return "Administrator token";
    case "operator_token": return "Operator token";
  }
}

type Change<T> = { from: T; to: T };
type IssueChanges = {
  status?: Change<Issue["status"]>;
  priority?: Change<Issue["priority"]>;
  dueDate?: Change<string | null>;
  archived?: boolean;
  title?: true;
  description?: true;
  criteria?: true;
};
export type IssueActivityEvent = { id: string; at: string } & (
  | { kind: "created"; author?: WorkspaceActor | null }
  | { kind: "edited"; changes: IssueChanges; author?: WorkspaceActor | null }
  | { kind: "comment"; commentId: string; body: string; revision: number; editedAt: string | null; canEdit: boolean; mentions?: string[]; author?: WorkspaceActor | null }
  | { kind: "assignment"; assigned: boolean; assigneeName?: string; author: WorkspaceActor }
  | { kind: "relation"; relationship: IssueRelationKind; added: boolean; target: IssueLocation & { title: string }; author: WorkspaceActor }
  | { kind: "review"; phase: string; taskId: string; outcome: string }
  | { kind: "implementation"; phase: string; state: TaskState; taskId: string; outcome: string; action: string | null }
);
export type IssueActivityQuery = { kind?: "comment" | "relation" | "work"; before?: string; at?: string };
export type ProjectActivityEvent = { issueId: string; issueKey: string; issueTitle: string } & (
  Extract<IssueActivityEvent, { kind: "created" | "edited" | "assignment" | "review" | "implementation" }> |
  (Pick<Extract<IssueActivityEvent, { kind: "comment" }>, "id" | "at" | "kind" | "author" | "editedAt"> & { excerpt: string })
);
export type ProjectActivityQuery = { kind?: Extract<IssueActivityQuery["kind"], "comment" | "work">; before?: string };
interface TaskSubmission {
  requestId: string;
  project: string;
  issueId: string;
  outcome: string;
}
export type ReviewTaskInput = { revision: string; workflow?: string } & (
  { patch: string; sourceSnapshotSha256?: string } |
  { patch?: never; sourceSnapshotSha256: string }
);
interface ReviewTaskRequest extends TaskSubmission {
  review: ReviewTaskInput;
  criteria?: string[];
}
export interface ImplementationTaskRequest extends TaskSubmission {
  constraints?: string[];
  criteria?: string[];
  inputArtifacts?: InputArtifact[];
  followUpTaskId?: string;
}
export interface TaskPage<T> { tasks: T[]; nextCursor: string | null }

export const taskStates = ["queued", "running", "waiting", "succeeded", "failed", "cancelled"] as const;
export type TaskState = (typeof taskStates)[number];

export interface WorkspaceTask {
  id: string;
  kind: "implementation" | "review";
  project: string;
  projectName: string;
  issueId: string;
  issueTitle: string;
  outcome: string;
  state: TaskState;
  phase: string;
  needsAnswer: boolean;
  cancelRequested: boolean;
  createdAtMs: number;
}

export interface WorkspaceTaskQuery {
  project?: string;
  issue?: string;
  state?: TaskState;
  kind?: WorkspaceTask["kind"];
  assignee?: "me";
  after?: string;
  limit?: number;
}

export interface ImplementationTask {
  kind: "implementation";
  id: string;
  phase: string;
  state: TaskState;
  outcome: string;
  cancelRequested?: boolean | null;
  budgetHold?: BudgetHold | null;
}

interface TaskGroupTarget extends Pick<ImplementationTask, "phase" | "state" | "cancelRequested"> {
  id: string | null;
  project: string;
  issueId: string | null;
  outcome?: string;
  constraints?: string[];
  criteria?: string[];
  dependsOn?: string[];
}

const planningStates = ["pending", "applied", "failed", "cancelled"] as const;

interface TaskGroupPlanning {
  project: string;
  state: (typeof planningStates)[number];
  error?: string | null;
}

export interface TaskGroup extends Pick<ImplementationTask, "id" | "outcome" | "phase" | "state" | "cancelRequested"> {
  kind: "implementation-group";
  targets: TaskGroupTarget[];
  cancellable: boolean;
  planning?: TaskGroupPlanning;
}

export interface TaskGroupTargetRequest extends Pick<TaskSubmission, "project" | "issueId"> {
  outcome?: string;
  constraints?: string[];
  criteria?: string[];
  dependsOn?: string[];
}

interface TaskGroupRequest {
  requestId: string;
  outcome: string;
  targets: TaskGroupTargetRequest[];
  planningProject?: string;
}

const implementationRoles = ["operator", "implementation", "correctness", "tests"] as const;
const terminalStates = ["succeeded", "failed", "cancelled"] as const;
const finishedAttemptStates = [...terminalStates, "interrupted"] as const;
const toolNames = ["read", "write", "edit", "command", "webfetch"] as const;
const preparationNames = ["checkout", "apply_review_patch"] as const;
const maxToolSpans = 16;

export interface TimedImplementationStep<Name extends string> {
  name: Name;
  state: "succeeded" | "failed";
  startedAtMs: number;
  finishedAtMs: number;
}

export type ImplementationToolSpan = TimedImplementationStep<(typeof toolNames)[number]>;
export type ImplementationToolEvent = ImplementationToolSpan & { cursor: number };
export type ImplementationPreparationSpan = TimedImplementationStep<(typeof preparationNames)[number]>;

export interface ImplementationAttempt {
  role: (typeof implementationRoles)[number];
  sessionId: string;
  state: (typeof terminalStates)[number];
  startedAtMs: number;
  finishedAtMs: number;
  toolSpans?: ImplementationToolSpan[] | null;
  preparationSpans?: ImplementationPreparationSpan[] | null;
}

type ObservedImplementationAttempt = Omit<ImplementationAttempt, "toolSpans" | "preparationSpans"> & {
  toolSpans?: unknown;
  preparationSpans?: unknown;
};

export type ImplementationAttemptEvent = Pick<ImplementationAttempt, "role" | "sessionId" | "startedAtMs"> & {
  slotId: string | null;
  retryOf: string | null;
} & (
  | { state: "running"; finishedAtMs: null }
  | { state: (typeof finishedAttemptStates)[number]; finishedAtMs: number }
);

type ActiveImplementationSession = Extract<ImplementationAttemptEvent, { state: "running" }>;

type ImplementationEvent = {
  cursor: number;
  createdAtMs: number;
  phase: string;
  state: TaskState;
} & (
  | { kind: "phase" | "answer_accepted" | "cancellation_requested" | "implementation_tool" }
  | { kind: "review_progress"; resultsCompleted: number; resultsFailed: number }
  | { kind: "verification_progress"; verification: VerificationEvidence }
  | { kind: "implementation_attempt"; attempt: ImplementationAttemptEvent }
);

const reviewPhases = ["planning", "waiting", "reviewing", "synthesizing", "cancelling", "completed", "partial", "failed", "cancelled"] as const;

interface RemoteReview {
  id: string;
  phase: (typeof reviewPhases)[number];
}

interface ImplementationClarification {
  id: string;
  question: string | null;
  reason: string | null;
  answer: string | null;
}

interface ExecutionInstructions {
  constraints: string[];
  criteria: string[];
}

type ImplementationReference = Pick<ImplementationTask, "id" | "outcome" | "state">;

const executorTaskFeatures = ["skills", "sandbox", "followUp"] as const;
export type ExecutorTaskFeature = (typeof executorTaskFeatures)[number];
type ImplementationQueueBlock = { reason: "prerequisites" | "shared_capacity" | "implementation_capacity" | "executor_model_check_failed" } |
  { reason: "executor_upgrade"; features: ExecutorTaskFeature[] };

export interface ImplementationDetail extends ImplementationTask {
  project: string;
  issueId: string;
  dispatched?: boolean;
  queueBlock?: ImplementationQueueBlock;
  executionInstructions?: ExecutionInstructions;
  groupId?: string | null;
  followUp?: { taskId: string; outcome: string } | null;
  followUps?: ImplementationReference[];
  canRetry?: boolean;
  retryOfTaskId?: string | null;
  retries?: ImplementationReference[];
  question?: TaskQuestion | null;
  clarifications?: ImplementationClarification[];
  answerPending?: boolean | null;
  commitSha?: string | null;
  traceId?: string | null;
  operatorSessionId?: string | null;
  patchSha256?: string | null;
  resultDiff?: string | null;
  resultSummary?: { patchSha256: string; markdown: string };
  inputArtifacts?: InputArtifactReference[] | null;
  implementationVerification?: VerificationReport | null;
  implementationSpans?: ImplementationAttempt[] | null;
  activeSessions?: ActiveImplementationSession[];
  implementationReviewPlan?: ImplementationReviewPlan | null;
  implementationReviews?: ImplementationReview[] | null;
  remoteReview?: RemoteReview | null;
  error?: unknown;
}

type ObservedImplementationDetail = Omit<ImplementationDetail, "implementationSpans"> & {
  implementationSpans?: ObservedImplementationAttempt[] | null;
};

export interface BudgetSummary {
  project: string;
  run: string | null;
  budget: {
    limitNanoUsd: string | null;
    estimatedSpentNanoUsd: string;
    reservedNanoUsd: string;
    availableNanoUsd: string | null;
  };
  usage: {
    estimatedCostNanoUsd: string;
    unknownRequests: number;
    reportedRequests: number;
    tokens: { input: string; output: string; cacheRead: string; cacheWrite: string };
  };
}

const isProject = (value: unknown): value is Project =>
  record(value) && typeof value.id === "string" && typeof value.name === "string";

const isCommentActivityId = (value: unknown): value is string =>
  typeof value === "string" && /^comment:[1-9][0-9]*$/.test(value);

const isWorkspaceSearchHit = (value: unknown): value is WorkspaceSearchHit =>
  record(value) && typeof value.id === "string" && typeof value.title === "string" &&
  (value.kind === "project" || typeof value.projectId === "string" && typeof value.projectName === "string" &&
    (value.issueKey === undefined || typeof value.issueKey === "string") &&
    (value.kind === "issue" && isIssueStatus(value.status) && (value.archived === undefined || typeof value.archived === "boolean") ||
      value.kind === "comment" && isCommentActivityId(value.id) && typeof value.issueId === "string" && typeof value.excerpt === "string" ||
      value.kind === "task" && typeof value.issueId === "string" &&
      (value.taskKind === "implementation" || value.taskKind === "review") &&
      (value.excerpt === undefined || typeof value.excerpt === "string") &&
      (value.commitSha === null || typeof value.commitSha === "string")));

const isIssueRelationKind = (value: unknown): value is IssueRelationKind =>
  value === "related" || value === "blocks" || value === "blocked_by" ||
  value === "duplicate_of" || value === "has_duplicate";

const isIssueReference = (value: unknown): value is IssueReference =>
  record(value) &&
  isReviewIdentifier(value.project) && isReviewIdentifier(value.issue) &&
  typeof value.title === "string" && isIssueStatus(value.status);

const isIssueRelation = (value: unknown): value is IssueRelation =>
  record(value) && isIssueRelationKind(value.kind) && isIssueReference(value);

const isIssueLabel = (value: unknown): value is IssueLabel =>
  record(value) && isReviewIdentifier(value.id) && typeof value.name === "string";

const isIssueTemplate = (value: unknown): value is IssueTemplate =>
  record(value) && isReviewIdentifier(value.id) && typeof value.name === "string" &&
  typeof value.title === "string" && typeof value.description === "string" && typeof value.criteria === "string" &&
  isIssueStatus(value.status) && isIssuePriority(value.priority) &&
  typeof value.archived === "boolean" && typeof value.version === "number" &&
  Number.isSafeInteger(value.version) && value.version > 0;

const isSavedIssueView = (value: unknown): value is SavedIssueView => {
  if (!record(value) || !isReviewIdentifier(value.id) || typeof value.name !== "string" ||
      (value.mode !== "list" && value.mode !== "board") || !record(value.filters)) return false;
  const { q, status, priority, blocked, label, due, assignee, sort } = value.filters;
  return (q === undefined || typeof q === "string") && (status === undefined || isIssueStatus(status)) &&
    (priority === undefined || isIssuePriority(priority)) && (blocked === undefined || typeof blocked === "boolean") &&
    (label === undefined || isReviewIdentifier(label)) && (due === undefined || isIssueDueFilter(due)) &&
    (assignee === undefined || isIssueAssigneeFilter(assignee)) && (sort === undefined || isIssueSort(sort));
};

const isDateTime = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

const isIssueArchive = (value: unknown): value is { version: number; archivedAt: string | null } =>
  record(value) && isNatural(value.version) && value.version > 0 &&
  (value.archivedAt === null ? value.archived === false : value.archived === true && isDateTime(value.archivedAt));

const isIssue = (value: unknown): value is Issue =>
  record(value) && typeof value.id === "string" && typeof value.title === "string" &&
  (value.issue_key === undefined || typeof value.issue_key === "string") &&
  (value.archived_at === undefined || value.archived_at === null || isDateTime(value.archived_at)) &&
  typeof value.description === "string" && typeof value.criteria === "string" &&
  (value.assigneeName == null || typeof value.assigneeName === "string") &&
  (value.assignmentVersion === undefined || isNatural(value.assignmentVersion)) &&
  (value.parent_issue_id == null || isReviewIdentifier(value.parent_issue_id)) &&
  (value.duplicate_of_issue_id == null || isReviewIdentifier(value.duplicate_of_issue_id)) &&
  (value.duplicateOf == null || isIssueReference(value.duplicateOf)) &&
  (value.due_date == null || isCalendarDate(value.due_date)) &&
  (value.labels === undefined || (Array.isArray(value.labels) && value.labels.every(isIssueLabel))) &&
  isIssueStatus(value.status) && isIssuePriority(value.priority) &&
  typeof value.version === "number" && Number.isSafeInteger(value.version);

const isAssignedIssue = (value: unknown): value is AssignedIssue => record(value) &&
  typeof value.id === "string" && typeof value.title === "string" &&
  (value.issue_key === undefined || typeof value.issue_key === "string") &&
  typeof value.projectId === "string" && typeof value.projectName === "string" &&
  isIssueStatus(value.status) && isIssuePriority(value.priority) && isNatural(value.openBlockerCount);

const isIssueAssignment = (value: unknown): value is IssueAssignment =>
  record(value) && (value.assigneeName === null || typeof value.assigneeName === "string") &&
  (value.assigneeId == null || isMemberId(value.assigneeId)) &&
  (value.version === undefined || isNatural(value.version)) &&
  typeof value.assignedToMe === "boolean" && typeof value.canAssign === "boolean";

const isMemberId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

const isWorkspaceMember = (value: unknown): value is WorkspaceMember =>
  record(value) && isMemberId(value.id) && typeof value.name === "string" &&
  (value.handle == null || typeof value.handle === "string") && typeof value.isMe === "boolean";

function isChange<T>(value: unknown, check: (value: unknown) => value is T): value is Change<T> {
  return record(value) && check(value.from) && check(value.to);
}

const isWorkspaceActor = (value: unknown): value is WorkspaceActor =>
  record(value) && (value.kind === "administrator_token" || value.kind === "operator_token" ||
    value.kind === "account" && typeof value.name === "string" && value.name.length > 0);

const isWorkspaceProfile = (value: unknown): value is WorkspaceProfile =>
  record(value) && (value.canManageDeviceGrants === undefined || typeof value.canManageDeviceGrants === "boolean") &&
  (value.canManageModelSettings === undefined || typeof value.canManageModelSettings === "boolean") &&
  (value.draftScope === undefined || value.kind === "account" && typeof value.draftScope === "string" && /^[0-9a-f]{64}$/.test(value.draftScope)) &&
  isWorkspaceActor(value);

function isIssueActivityEvent(value: unknown): value is IssueActivityEvent {
  if (!record(value) || typeof value.id !== "string" || typeof value.at !== "string" ||
      !Number.isFinite(Date.parse(value.at)) || value.author != null && !isWorkspaceActor(value.author)) return false;
  switch (value.kind) {
    case "created": return true;
    case "edited": {
      const changes = value.changes;
      return record(changes) && (changes.status === undefined || isChange(changes.status, isIssueStatus)) &&
        (changes.priority === undefined || isChange(changes.priority, isIssuePriority)) &&
        (changes.archived === undefined || typeof changes.archived === "boolean") &&
        (changes.dueDate === undefined || isChange(changes.dueDate, (date): date is string | null => date === null || isCalendarDate(date))) &&
        [changes.title, changes.description, changes.criteria].every((change) => change === undefined || change === true);
    }
    case "comment": return typeof value.body === "string" && isReviewIdentifier(value.commentId) &&
      isNatural(value.revision) && value.revision > 0 && typeof value.canEdit === "boolean" &&
      (value.mentions === undefined || Array.isArray(value.mentions) && value.mentions.every((name) => typeof name === "string")) &&
      (value.editedAt === null || typeof value.editedAt === "string" && Number.isFinite(Date.parse(value.editedAt)));
    case "assignment": return typeof value.assigned === "boolean" && isWorkspaceActor(value.author) &&
      (value.assigneeName === undefined || typeof value.assigneeName === "string");
    case "relation":
      return typeof value.added === "boolean" && isIssueRelationKind(value.relationship) && isWorkspaceActor(value.author) &&
        record(value.target) && isReviewIdentifier(value.target.project) && isReviewIdentifier(value.target.issue) &&
        typeof value.target.title === "string";
    case "review":
    case "implementation":
      return typeof value.taskId === "string" && typeof value.outcome === "string" && typeof value.phase === "string" &&
        (value.kind === "review" || taskStates.some((state) => state === value.state) &&
          (value.action === null || typeof value.action === "string"));
    default: return false;
  }
}

function isProjectActivityEvent(value: unknown): value is ProjectActivityEvent {
  if (!record(value) || !isReviewIdentifier(value.issueId) ||
      typeof value.issueKey !== "string" || typeof value.issueTitle !== "string") return false;
  if (value.kind === "comment") {
    return typeof value.id === "string" && typeof value.at === "string" && Number.isFinite(Date.parse(value.at)) &&
      (value.author == null || isWorkspaceActor(value.author)) && typeof value.excerpt === "string" &&
      (value.editedAt === null || typeof value.editedAt === "string" && Number.isFinite(Date.parse(value.editedAt)));
  }
  return value.kind !== "relation" && isIssueActivityEvent(value);
}

const isIssuePage = (value: unknown): value is IssuePage =>
  record(value) && Array.isArray(value.reviews) && value.reviews.every(summary) &&
  (value.following === null || typeof value.following === "boolean") &&
  isIssueAssignment(value.assignment) && isIssue(value);

const isWorkspaceNotification = (value: unknown): value is WorkspaceNotification =>
  record(value) && typeof value.id === "string" && typeof value.projectId === "string" &&
  typeof value.projectName === "string" && typeof value.issueId === "string" &&
  typeof value.issueTitle === "string" && (value.actorName === null || typeof value.actorName === "string") &&
  typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt)) && typeof value.read === "boolean" &&
  (value.kind !== "comment" || (value.activityId == null || isCommentActivityId(value.activityId)) &&
    (value.mentioned === undefined || typeof value.mentioned === "boolean")) &&
  ((value.kind === "comment" || value.kind === "edited" || value.kind === "unblocked" || value.kind === "assignment") &&
    value.taskId === null && value.state === null ||
   (value.kind === "review" || value.kind === "implementation") && typeof value.taskId === "string" && typeof value.state === "string" &&
    (value.questionId === undefined || value.state === "needs_answer" && typeof value.questionId === "string" && /^[a-zA-Z0-9-]{1,100}$/.test(value.questionId)));

const isImplementationTask = (value: unknown): value is ImplementationTask =>
  record(value) && value.kind === "implementation" && typeof value.id === "string" &&
  typeof value.phase === "string" && taskStates.some((state) => state === value.state) &&
  typeof value.outcome === "string" && (value.cancelRequested == null || typeof value.cancelRequested === "boolean") &&
  (value.budgetHold == null || (value.state === "waiting" && value.question == null && isBudgetHold(value.budgetHold)));

const isWorkspaceTask = (value: unknown): value is WorkspaceTask =>
  record(value) && (value.kind === "implementation" || value.kind === "review") &&
  typeof value.id === "string" && typeof value.project === "string" && typeof value.projectName === "string" &&
  typeof value.issueId === "string" && typeof value.issueTitle === "string" && typeof value.outcome === "string" && typeof value.phase === "string" &&
  taskStates.some((state) => state === value.state) && typeof value.needsAnswer === "boolean" &&
  typeof value.cancelRequested === "boolean" && isTimestamp(value.createdAtMs);

const isTaskGroupTarget = (value: unknown): value is TaskGroupTarget =>
  record(value) && (typeof value.id === "string" || value.id === null) && typeof value.project === "string" &&
  (typeof value.issueId === "string" || value.issueId === null) && typeof value.phase === "string" &&
  (value.outcome === undefined || typeof value.outcome === "string") &&
  (value.constraints === undefined || (Array.isArray(value.constraints) && value.constraints.every((entry) => typeof entry === "string"))) &&
  (value.criteria === undefined || (Array.isArray(value.criteria) && value.criteria.every((entry) => typeof entry === "string"))) &&
  (value.dependsOn === undefined || (Array.isArray(value.dependsOn) && value.dependsOn.every(isReviewIdentifier))) &&
  taskStates.some((state) => state === value.state) && (value.cancelRequested == null || typeof value.cancelRequested === "boolean");

const isTaskGroupPlanning = (value: unknown): value is TaskGroupPlanning =>
  record(value) && isReviewIdentifier(value.project) && planningStates.some((state) => state === value.state) &&
  (value.error == null || typeof value.error === "string");

const isTaskGroup = (value: unknown): value is TaskGroup =>
  record(value) && value.kind === "implementation-group" && typeof value.id === "string" &&
  typeof value.outcome === "string" && typeof value.phase === "string" && typeof value.cancellable === "boolean" &&
  taskStates.some((state) => state === value.state) && (value.cancelRequested == null || typeof value.cancelRequested === "boolean") &&
  (value.planning === undefined || isTaskGroupPlanning(value.planning)) &&
  Array.isArray(value.targets) && value.targets.length >= 2 && value.targets.length <= 8 &&
  value.targets.every(isTaskGroupTarget);

const isTaskVerification = (value: unknown): value is VerificationReport =>
  record(value) && Array.isArray(value.requiredChecks) && value.requiredChecks.every((check) => typeof check === "string") &&
  Array.isArray(value.checks) && value.checks.every(isVerificationEvidence);

const isNatural = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isHierarchyIssue = (value: unknown): value is HierarchyIssue =>
  record(value) && isReviewIdentifier(value.id) && typeof value.title === "string" && isIssueStatus(value.status);

const isIssueHierarchy = (value: unknown): value is IssueHierarchy =>
  record(value) && (value.parent === null || isHierarchyIssue(value.parent)) &&
  Array.isArray(value.children) && value.children.every(isHierarchyIssue) &&
  isNatural(value.total) && isNatural(value.completed) && value.completed <= value.total &&
  (value.nextCursor === null || isReviewIdentifier(value.nextCursor));

const isProjectIssue = (value: unknown): value is ProjectIssue =>
  record(value) && isNatural(value.openBlockerCount) && isIssue(value);

const isTimestamp = (value: unknown): value is number =>
  isNatural(value) && value <= 8_640_000_000_000_000;

const isReviewStageRequirement = (value: unknown): value is ReviewStageRequirement =>
  record(value) && typeof value.stage === "string" && typeof value.profile === "string" &&
  (value.modelCheckFailed === undefined || typeof value.modelCheckFailed === "boolean") &&
  Array.isArray(value.capabilities) && value.capabilities.every((capability) => typeof capability === "string");

const isReviewWorkflowCoverage = (value: unknown): value is ReviewWorkflowCoverage =>
  record(value) && isNatural(value.onlineWorkers) && typeof value.supportedMode === "boolean" &&
  Array.isArray(value.missing) && value.missing.every(isReviewStageRequirement);

const isDeviceWorker = (value: unknown): value is DeviceWorker =>
  record(value) && typeof value.id === "string" && (value.status === "online" || value.status === "stale") &&
  typeof value.active === "boolean" && isTimestamp(value.lastSeenAtMs) && record(value.profileCapabilities) &&
  Object.values(value.profileCapabilities).every((caps) => Array.isArray(caps) && caps.every((cap) => typeof cap === "string"));

const isModelCheck = (value: unknown): value is ModelCheck =>
  record(value) && isTimestamp(value.checkedAtMs) &&
  (value.outcome === "passed" && value.reason === undefined ||
    value.outcome === "failed" && (value.reason === undefined || modelCheckReasons.some((reason) => reason === value.reason)));

const isDeviceSetupStatus = (value: unknown): value is DeviceSetupStatus =>
  record(value) && (value.runtime === undefined || record(value.runtime) &&
    (value.runtime.mode === "enrollment_only" || value.runtime.mode === "workers") && isTimestamp(value.runtime.reportedAtMs)) &&
  (value.provider === undefined || isModelCheck(value.provider));

const isDevice = (value: unknown): value is Device =>
  record(value) && typeof value.id === "string" &&
  ["online", "disconnected", "pending", "revoked"].some((state) => state === value.status) &&
  (value.grantVersion === undefined || (isNatural(value.grantVersion) && value.grantVersion > 0)) &&
  (value.profiles === undefined || (Array.isArray(value.profiles) && value.profiles.every((profile) => typeof profile === "string"))) &&
  isNatural(value.capacity) && isNatural(value.activeSlots) && isNatural(value.availableSlots) &&
  Array.isArray(value.workers) && value.workers.every(isDeviceWorker) && (value.setup == null || isDeviceSetupStatus(value.setup));

const isImplementationAttempt = (value: unknown): value is ObservedImplementationAttempt =>
  record(value) && implementationRoles.some((role) => role === value.role) &&
  typeof value.sessionId === "string" && terminalStates.some((state) => state === value.state) &&
  isTimestamp(value.startedAtMs) && isTimestamp(value.finishedAtMs) && value.finishedAtMs >= value.startedAtMs;

function projectTimedSteps<Name extends string>(
  value: unknown,
  names: readonly Name[],
  limit: number,
  attempt: Pick<ImplementationAttempt, "startedAtMs" | "finishedAtMs">,
): TimedImplementationStep<Name>[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).flatMap((step: unknown) => {
    if (!record(step)) return [];
    const name = names.find((entry) => entry === step.name);
    const { state, startedAtMs, finishedAtMs } = step;
    if (!name || (state !== "succeeded" && state !== "failed") || !isTimestamp(startedAtMs) || !isTimestamp(finishedAtMs) ||
        startedAtMs < attempt.startedAtMs || finishedAtMs < startedAtMs || finishedAtMs > attempt.finishedAtMs) return [];
    return [{ name, state, startedAtMs, finishedAtMs }];
  });
}

function projectAttempt(attempt: ObservedImplementationAttempt): ImplementationAttempt {
  const { role, sessionId, state, startedAtMs, finishedAtMs } = attempt;
  return {
    role, sessionId, state, startedAtMs, finishedAtMs,
    toolSpans: projectTimedSteps(attempt.toolSpans, toolNames, maxToolSpans, attempt),
    preparationSpans: projectTimedSteps(attempt.preparationSpans, preparationNames, preparationNames.length, attempt),
  };
}

function parseSessionToolPage(value: Record<string, unknown>, after: number, startedAtMs?: number) {
  if (value.toolEvents === undefined && value.nextToolCursor === undefined) {
    return { toolEvents: [], nextToolCursor: null };
  }
  const invalid = () => new Error("Central returned an unexpected tool activity page.");
  if (!Array.isArray(value.toolEvents) || value.toolEvents.length > 100) throw invalid();
  const toolEvents = value.toolEvents.map((event): ImplementationToolEvent => {
    if (!record(event) || !isNatural(event.cursor) || event.cursor <= after || startedAtMs === undefined) throw invalid();
    const [span] = projectTimedSteps([event], toolNames, 1, { startedAtMs, finishedAtMs: Number.MAX_SAFE_INTEGER });
    if (!span) throw invalid();
    after = event.cursor;
    return { ...span, cursor: event.cursor };
  });
  const { nextToolCursor } = value;
  if (nextToolCursor !== null && (nextToolCursor !== after || toolEvents.length !== 100)) throw invalid();
  return { toolEvents, nextToolCursor };
}

const isAttemptSessionId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9-]{1,160}$/.test(value);

const isImplementationAttemptEvent = (value: unknown): value is ImplementationAttemptEvent =>
  record(value) && implementationRoles.some((role) => role === value.role) &&
  isAttemptSessionId(value.sessionId) &&
  (value.slotId === null || typeof value.slotId === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(value.slotId)) &&
  (value.retryOf === null || isAttemptSessionId(value.retryOf) && value.retryOf !== value.sessionId) &&
  isNatural(value.startedAtMs) &&
  (value.state === "running" ? value.finishedAtMs === null :
    finishedAttemptStates.some((state) => state === value.state) &&
    isNatural(value.finishedAtMs) && value.finishedAtMs >= value.startedAtMs);

const isActiveImplementationSession = (value: unknown): value is ActiveImplementationSession =>
  isImplementationAttemptEvent(value) && value.state === "running";

function parseImplementationEvent(value: unknown): ImplementationEvent {
  if (!record(value) || !isNatural(value.cursor) || !isTimestamp(value.createdAtMs) ||
      typeof value.phase !== "string" || (value.kind !== undefined && typeof value.kind !== "string")) {
    throw new Error("Central returned an unexpected implementation event.");
  }
  const state = taskStates.find((state) => state === value.state);
  if (!state) throw new Error("Central returned an unexpected implementation event state.");
  const base = { cursor: value.cursor, createdAtMs: value.createdAtMs, phase: value.phase, state };
  switch (value.kind) {
    case "implementation_attempt":
      return { ...base, kind: value.kind, attempt: decode(value.attempt, isImplementationAttemptEvent) };
    case "review_progress":
      return {
        ...base, kind: value.kind,
        resultsCompleted: decode(value.resultsCompleted, isNatural),
        resultsFailed: decode(value.resultsFailed, isNatural),
      };
    case "verification_progress":
      return { ...base, kind: value.kind, verification: decode(value.verification, isVerificationEvidence) };
    case "answer_accepted":
    case "cancellation_requested":
    case "implementation_tool":
      return { ...base, kind: value.kind };
    default:
      return { ...base, kind: "phase" };
  }
}

function parseTaskGroupEvent(value: unknown) {
  if (!record(value) || typeof value.taskId !== "string" || typeof value.project !== "string") {
    throw new Error("Central returned an unexpected task group event.");
  }
  return { ...parseImplementationEvent(value), taskId: value.taskId, project: value.project };
}

function parseEventPage<T extends ImplementationEvent>(value: unknown, parse: (value: unknown) => T, after = 0) {
  if (!record(value) || !Array.isArray(value.events) || !taskStates.some((state) => state === value.state)) {
    throw new Error("Central returned an unexpected event page.");
  }
  const events = value.events.map(parse);
  if (events.some((event, index) => event.cursor <= (events[index - 1]?.cursor ?? after))) {
    throw new Error("Central returned an unexpected event page.");
  }
  return { events, finished: terminalStates.some((state) => state === value.state) };
}

export const isImplementationReviewId = (value: unknown): value is string =>
  typeof value === "string" && /^implementation-review-[a-f0-9]{32}$/.test(value);

const isRemoteReview = (value: unknown): value is RemoteReview =>
  record(value) && isImplementationReviewId(value.id) && reviewPhases.some((phase) => phase === value.phase);

const isImplementationClarification = (value: unknown): value is ImplementationClarification =>
  record(value) && typeof value.id === "string" &&
  (value.answer === null || typeof value.answer === "string") &&
  (typeof value.question === "string" && typeof value.reason === "string" ||
    value.question === null && value.reason === null && typeof value.answer === "string");

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

const isExecutionInstructions = (value: unknown): value is ExecutionInstructions =>
  record(value) && isStringList(value.constraints) && isStringList(value.criteria);

const isImplementationReference = (value: unknown): value is ImplementationReference =>
  record(value) && typeof value.id === "string" && typeof value.outcome === "string" &&
  taskStates.some((state) => state === value.state);

const isImplementationQueueBlock = (value: unknown): value is ImplementationQueueBlock =>
  record(value) && (value.reason === "prerequisites" || value.reason === "shared_capacity" ||
    value.reason === "implementation_capacity" || value.reason === "executor_model_check_failed" || value.reason === "executor_upgrade" &&
    Array.isArray(value.features) && value.features.length > 0 &&
    value.features.every((feature) => executorTaskFeatures.some((known) => known === feature)));

const isImplementationDetail = (value: unknown): value is ObservedImplementationDetail =>
  record(value) && typeof value.project === "string" && typeof value.issueId === "string" &&
  (value.dispatched === undefined || typeof value.dispatched === "boolean") &&
  (value.queueBlock === undefined || isImplementationQueueBlock(value.queueBlock)) &&
  (value.executionInstructions === undefined || isExecutionInstructions(value.executionInstructions)) &&
  (value.groupId == null || typeof value.groupId === "string") &&
  (value.followUp == null || record(value.followUp) && typeof value.followUp.taskId === "string" &&
    typeof value.followUp.outcome === "string") &&
  (value.followUps === undefined || Array.isArray(value.followUps) && value.followUps.every(isImplementationReference)) &&
  (value.canRetry === undefined || typeof value.canRetry === "boolean") &&
  (value.retryOfTaskId == null || isReviewIdentifier(value.retryOfTaskId)) &&
  (value.retries === undefined || Array.isArray(value.retries) && value.retries.every(isImplementationReference)) &&
  (value.question == null || isTaskQuestion(value.question)) &&
  (value.clarifications === undefined || Array.isArray(value.clarifications) && value.clarifications.every(isImplementationClarification)) &&
  (value.answerPending == null || typeof value.answerPending === "boolean") &&
  (value.commitSha == null || typeof value.commitSha === "string") &&
  (value.traceId == null || typeof value.traceId === "string") &&
  (value.operatorSessionId == null || isOperatorSessionId(value.operatorSessionId)) &&
  (value.patchSha256 == null || typeof value.patchSha256 === "string") &&
  (value.resultDiff == null || typeof value.resultDiff === "string") &&
  (value.resultSummary === undefined || record(value.resultSummary) &&
    typeof value.resultSummary.patchSha256 === "string" && /^[0-9a-f]{64}$/.test(value.resultSummary.patchSha256) &&
    typeof value.resultSummary.markdown === "string") &&
  (value.inputArtifacts == null || Array.isArray(value.inputArtifacts) && value.inputArtifacts.every(isInputArtifactReference)) &&
  (value.implementationVerification == null || isTaskVerification(value.implementationVerification)) &&
  (value.implementationSpans == null || Array.isArray(value.implementationSpans) && value.implementationSpans.every(isImplementationAttempt)) &&
  (value.activeSessions === undefined || Array.isArray(value.activeSessions) &&
    value.activeSessions.length <= 64 && value.activeSessions.every(isActiveImplementationSession)) &&
  (value.implementationReviewPlan == null || isImplementationReviewPlan(value.implementationReviewPlan)) &&
  (value.implementationReviews == null || Array.isArray(value.implementationReviews) && value.implementationReviews.every(isImplementationReview)) &&
  (value.remoteReview == null || isRemoteReview(value.remoteReview)) &&
  isImplementationTask(value);

function parseImplementationDetail(value: unknown): ImplementationDetail {
  const task = decode(value, isImplementationDetail);
  const spans = task.implementationSpans;
  return { ...task, implementationSpans: spans == null ? spans : spans.map(projectAttempt) };
}

const nonnegativeDecimal = (value: unknown): value is string =>
  typeof value === "string" && /^\d+$/.test(value);

function isBudgetSummary(value: unknown): value is BudgetSummary {
  if (!record(value) || typeof value.project !== "string" ||
      (value.run !== null && typeof value.run !== "string") ||
      !record(value.budget) || !record(value.usage) || !record(value.usage.tokens)) return false;
  const { budget, usage } = value;
  const { input, output, cacheRead, cacheWrite } = value.usage.tokens;
  return (budget.limitNanoUsd === null || nonnegativeDecimal(budget.limitNanoUsd)) &&
    (budget.availableNanoUsd === null ||
      (typeof budget.availableNanoUsd === "string" && /^-?\d+$/.test(budget.availableNanoUsd))) &&
    [budget.estimatedSpentNanoUsd, budget.reservedNanoUsd, usage.estimatedCostNanoUsd,
      input, output, cacheRead, cacheWrite].every(nonnegativeDecimal) &&
    [usage.unknownRequests, usage.reportedRequests].every((count) =>
      typeof count === "number" && Number.isSafeInteger(count) && count >= 0);
}

function decode<T>(value: unknown, check: (value: unknown) => value is T): T {
  if (!check(value)) throw new Error("Central returned an unexpected response.");
  return value;
}

function list<T>(value: unknown, check: (value: unknown) => value is T): T[] {
  if (!Array.isArray(value)) throw new Error("Central returned an unexpected response.");
  return value.map((entry) => decode(entry, check));
}

export type CentralClient = ReturnType<typeof centralClient>;

export function centralClient(token?: string) {
  function fetchResponse(path: string, method = "GET", body?: string, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(10_000);
    return fetch(path, {
      method, redirect: "error", cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: token === undefined ? { "Content-Type": "application/json" }
        : { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body,
    });
  }

  async function readJson(response: Response): Promise<unknown> {
    const text = await response.text();
    let value: unknown = null;
    if (response.headers.get("content-type")?.includes("application/json")) {
      try { value = JSON.parse(text); }
      catch (error) { if (response.ok) throw error; }
    }
    if (!response.ok) throw new RunRequestError(record(value) && typeof value.error === "string"
      ? value.error : `Central request failed (HTTP ${response.status}).`, response.status);
    return value;
  }

  async function request(path: string, method = "GET", payload?: unknown, signal?: AbortSignal) {
    return readJson(await fetchResponse(path, method, JSON.stringify(payload), signal));
  }

  const projectPath = (project: string) => `/v1/projects/${encodeURIComponent(project)}`;
  const adminDevicePath = (device: string) => `/v1/admin/devices/${encodeURIComponent(device)}`;
  const issuePath = (project: string, issue: string) => `${projectPath(project)}/issues/${encodeURIComponent(issue)}`;
  const relationPath = (source: IssueLocation) => `${issuePath(source.project, source.issue)}/relations`;
  const taskPath = (id: string) => `/v1/tasks/${encodeURIComponent(id)}`;
  const taskGroupsPath = "/v1/task-groups";
  const taskGroupPath = (id: string) => `${taskGroupsPath}/${encodeURIComponent(id)}`;
  const after = (id?: string | number) => id === undefined ? "" : `?after=${encodeURIComponent(id)}`;
  const reviewTranscript: LoadReviewConversation = async (id, { stage, generation }, signal) =>
    decode(await request(`/v1/reviews/${encodeURIComponent(id)}/transcripts/${encodeURIComponent(stage)}/${generation}`, "GET", undefined, signal), reviewConversation);

  async function taskPage<T>(kind: "implementation" | "review", project: string, issue: string,
    check: (value: unknown) => value is T, cursor?: string): Promise<TaskPage<T>> {
    const query = new URLSearchParams({ project, issue, kind });
    if (cursor) query.set("after", cursor);
    const page = decode(await request(`/v1/tasks?${query}`), record);
    if (page.nextCursor !== null && (typeof page.nextCursor !== "string" || !page.nextCursor)) {
      throw new Error("Central returned an unexpected response.");
    }
    return { tasks: list(page.tasks, check), nextCursor: page.nextCursor };
  }

  async function modelRatePage<T>(path: string, query: ModelRateQuery, check: (value: unknown) => value is T) {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.after) params.set("after", JSON.stringify(query.after));
    if (query.provider) params.set("provider", query.provider);
    const page = decode(await request(path + "?" + params), record);
    if (page.nextCursor !== null && !isModelRateCursor(page.nextCursor)) {
      throw new Error("Central returned an unexpected model rate cursor.");
    }
    return { rates: list(page.rates, check), nextCursor: page.nextCursor };
  }

  return {
    login: () => request("/v1/operator/session"),
    profile: async () => decode(await request("/v1/operator/profile?draft_scope=true"), isWorkspaceProfile),
    async watchTaskUpdates(scope: TaskUpdateScope, refresh: (update: WorkspaceUpdate) => void, signal: AbortSignal) {
      const headers = new Headers({ Accept: "text/event-stream" });
      if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
      const path = scope.kind === "issue" ? issuePath(scope.project, scope.issue) : "/v1/workspace";
      const response = await fetch(`${path}/task-updates`, {
        headers, cache: "no-store", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(65_000)]),
      });
      if ([401, 403, 404].includes(response.status)) return false;
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
        throw new Error("Could not connect to task updates.");
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      try {
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          const lines = (pending + chunk.value).split("\n");
          pending = lines.pop() ?? "";
          if (pending.length > 1024) throw new Error("Invalid task update.");
          const signals = new Set(lines.map((line) => line.replace(/\r$/, "")));
          if (signals.has("data: refresh-all") ||
              signals.has("data: refresh") && signals.has("data: notifications")) refresh("all");
          else if (signals.has("data: refresh")) refresh("tasks");
          else if (signals.has("data: notifications")) refresh("notifications");
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      return true;
    },
    signInMethods: async () => {
      const value = decode(await request("/v1/operator/sign-in"), record);
      if (typeof value.oidc !== "boolean" || typeof value.token !== "boolean") {
        throw new Error("Central returned an unexpected sign-in configuration.");
      }
      return { oidc: value.oidc, token: value.token };
    },
    logout: () => token === undefined ? request("/v1/operator/logout", "POST") : Promise.resolve(),
    traceViewer: () => request("/v1/trace-viewer"),
    projects: async (cursor?: string) => list(await request("/v1/projects" + after(cursor)), isProject),
    project: async (project: string) => decode(await request(projectPath(project)), isProject),
    searchWorkspace: async (term: string, signal: AbortSignal, kind?: WorkspaceSearchHit["kind"], project?: string) => {
      const params = new URLSearchParams({ q: term });
      if (project) params.set("project", project);
      if (kind) params.set("kind", kind);
      else {
        params.set("include_tasks", "true");
        params.set("include_comments", "true");
      }
      const response = decode(await request(`/v1/workspace/search?${params}`, "GET", undefined, signal), record);
      if (typeof response.hasMore !== "boolean") throw new Error("Central returned an unexpected search page.");
      return { results: list(response.results, isWorkspaceSearchHit), hasMore: response.hasMore };
    },
    workspaceTasks: async (query: WorkspaceTaskQuery, needsAnswer: boolean): Promise<TaskPage<WorkspaceTask>> => {
      const params = new URLSearchParams({ issue_linked: "true" });
      if (needsAnswer) params.set("needs_answer", "true");
      if (query.project) params.set("project", query.project);
      if (query.issue) params.set("issue", query.issue);
      if (query.state) params.set("state", query.state);
      if (query.kind) params.set("kind", query.kind);
      if (query.assignee) params.set("assignee", query.assignee);
      if (query.after) params.set("after", query.after);
      if (query.limit !== undefined) params.set("limit", String(query.limit));
      const page = decode(await request(`/v1/tasks?${params}`), record);
      if (page.nextCursor !== null && (typeof page.nextCursor !== "string" || !page.nextCursor)) {
        throw new Error("Central returned an unexpected task cursor.");
      }
      return { tasks: list(page.tasks, isWorkspaceTask), nextCursor: page.nextCursor };
    },
    executorPresence: async (project: string): Promise<ProjectExecutorPresence> => {
      const value = decode(await request(`${projectPath(project)}/executor`), record);
      const { state, lastPollAtMs, modelCheck } = value;
      if (modelCheck !== undefined && !isModelCheck(modelCheck)) throw new Error("Central returned an unexpected model check.");
      if ((state === "unconfigured" || state === "awaiting_connection") && lastPollAtMs === null) return { state, lastPollAtMs, modelCheck };
      if ((state === "online" || state === "stale") && isTimestamp(lastPollAtMs)) return { state, lastPollAtMs, modelCheck };
      throw new Error("Central returned an unexpected executor status.");
    },
    executorGrant: async (project: string, signal?: AbortSignal) => {
      const result = await request(`${projectPath(project)}/executor/grant`, "GET", undefined, signal);
      if (result === null) return null;
      if (record(result) && typeof result.executorId === "string" && result.executorId &&
        typeof result.version === "number" && Number.isSafeInteger(result.version) && result.version > 0 &&
        typeof result.canReplaceToken === "boolean") {
        return { executorId: result.executorId, version: result.version, canReplaceToken: result.canReplaceToken };
      }
      throw new Error("Central returned an unexpected executor grant.");
    },
    registerExecutor: (project: string, executorId: string, token: string, signal: AbortSignal) =>
      request(`${projectPath(project)}/executor/grant`, "PUT", { executorId, token }, signal),
    replaceExecutorToken: (project: string, version: number, token: string, signal: AbortSignal) =>
      request(`${projectPath(project)}/executor/grant/${version}/token`, "PUT", { token }, signal),
    devices: async (project: string, signal: AbortSignal) => {
      const page = decode(await request(`${projectPath(project)}/devices`, "GET", undefined, signal), record);
      return list(page.devices, isDevice);
    },
    registerDevice: (grant: { id: string; project: string; profiles: string[]; capacity: number; enrollmentToken: string },
      signal: AbortSignal) => request(adminDevicePath(grant.id), "PUT", {
      projects: [grant.project], profiles: grant.profiles, capacity: grant.capacity, enrollment_token: grant.enrollmentToken,
    }, signal),
    revokeDevice: (device: { id: string; grantVersion: number }, signal: AbortSignal) =>
      request(`${adminDevicePath(device.id)}/grants/${device.grantVersion}`, "DELETE", undefined, signal),
    replaceDeviceEnrollmentToken: (grant: { id: string; grantVersion: number; enrollmentToken: string }, signal: AbortSignal) =>
      request(`${adminDevicePath(grant.id)}/grants/${grant.grantVersion}/enrollment-token`, "PUT",
        { enrollment_token: grant.enrollmentToken }, signal),
    budget: async (project: string, run?: string) =>
      decode(await request(`${projectPath(project)}/budget${run ? `?run=${encodeURIComponent(run)}` : ""}`), isBudgetSummary),
    registerModelRate: (rate: ModelRate, signal?: AbortSignal) =>
      request("/v1/admin/model-rates", "PUT", rate, signal),
    modelRates: (query: ModelRateQuery) => modelRatePage("/v1/admin/model-rates", query, isModelRate),
    modelRateOptions: (project: string, query: ModelRateQuery) =>
      modelRatePage(`${projectPath(project)}/model-rate-options`, query, isModelRateCursor),
    setModelBudget: async (project: string, limitNanoUsd: bigint | null, signal?: AbortSignal) => {
      const body = `{"limitNanoUsd":${limitNanoUsd ?? "null"}}`;
      return readJson(await fetchResponse(`${projectPath(project)}/budget`, "PUT", body, signal));
    },
    register: async (id: string, name: string) => decode(await request(projectPath(id), "PUT", { name }), isProject),
    issues: async (project: string, options?: { filters: IssueFilters; after?: string; archived?: boolean }) => {
      const query = new URLSearchParams(options ? issueQuery(options.filters, options.after) : "");
      if (options?.filters.due && options.filters.due !== "none") query.set("on", calendarToday());
      if (options?.archived) query.set("archived", "true");
      return list(await request(`${projectPath(project)}/issues${query.size ? `?${query}` : ""}`), isProjectIssue);
    },
    issue: async (project: string, id: string) => decode(await request(issuePath(project, id)), isIssuePage),
    setIssueArchived: async (scope: IssueLocation, version: number, archived: boolean) =>
      decode(await request(`${issuePath(scope.project, scope.issue)}/archive`, "PUT", { version, archived }), isIssueArchive),
    setIssuesArchived: async (project: string, issues: Pick<Issue, "id" | "version">[], archived: boolean) => {
      const result = decode(await request(`${projectPath(project)}/issue-archive`, "PUT", { issues, archived }), record);
      return decode(result.updated, isNatural);
    },
    issueHierarchy: async (project: string, id: string, after?: string) => {
      const query = after ? `?${new URLSearchParams({ after })}` : "";
      return decode(await request(`${issuePath(project, id)}/sub-issues${query}`), isIssueHierarchy);
    },
    updateSubIssue: (project: string, parent: string, child: string, attach: boolean) =>
      request(`${issuePath(project, parent)}/sub-issues/${encodeURIComponent(child)}`, attach ? "PUT" : "DELETE"),
    createSubIssue: async (project: string, id: string, parentIssueId: string, issue: IssueInput) =>
      decode(await request(issuePath(project, id), "PUT", { ...issue, parentIssueId }), isIssue),
    savedIssueViews: async (project: string) =>
      list(await request(`${projectPath(project)}/saved-views`), isSavedIssueView),
    saveIssueView: async (project: string, view: Omit<SavedIssueView, "id">) =>
      decode(await request(`${projectPath(project)}/saved-views`, "POST", view), isSavedIssueView),
    removeIssueView: (project: string, id: string) =>
      request(`${projectPath(project)}/saved-views/${encodeURIComponent(id)}`, "DELETE"),
    issueLabels: async (project: string) => list(await request(`${projectPath(project)}/labels`), isIssueLabel),
    createIssueLabel: async (project: string, name: string) =>
      decode(await request(`${projectPath(project)}/labels`, "POST", { name }), isIssueLabel),
    updateIssueLabel: (source: IssueLocation, label: string, attach: boolean) =>
      request(`${issuePath(source.project, source.issue)}/labels/${encodeURIComponent(label)}`, attach ? "PUT" : "DELETE"),
    issueRelations: async (source: IssueLocation) =>
      list(decode(await request(relationPath(source)), record).relations, isIssueRelation),
    updateIssueRelation: (options: { source: IssueLocation; target: IssueLocation; kind: EditableIssueRelationKind; method: "PUT" | "DELETE" }) =>
      request(`${relationPath(options.source)}/${options.kind}/${encodeURIComponent(options.target.project)}/${encodeURIComponent(options.target.issue)}`, options.method),
    markIssueDuplicate: (source: IssueLocation, target: IssueLocation, version: number) =>
      request(`${issuePath(source.project, source.issue)}/duplicate`, "PUT", {
        version, targetProject: target.project, targetIssue: target.issue,
      }),
    clearIssueDuplicate: (source: IssueLocation, version: number) =>
      request(`${issuePath(source.project, source.issue)}/duplicate`, "DELETE", { version }),
    workspaceMembers: async (term: string, signal: AbortSignal) => {
      const query = new URLSearchParams({ q: term });
      const page = decode(await request(`/v1/workspace/members?${query}`, "GET", undefined, signal), record);
      return list(page.members, isWorkspaceMember);
    },
    assignIssue: async (scope: IssueLocation, version: number, memberId: string | null) =>
      decode(await request(`${issuePath(scope.project, scope.issue)}/assignee`, "PATCH", { version, memberId }), isIssueAssignment),
    assignIssues: async (project: string, issues: { id: string; assignmentVersion: number }[], memberId: string | null) => {
      const result = decode(await request(`${projectPath(project)}/issue-assignments`, "PATCH", { issues, memberId }), record);
      return decode(result.updated, isNatural);
    },
    followIssue: async (project: string, id: string, follow: boolean) => {
      const value = decode(await request(`${issuePath(project, id)}/follow`, follow ? "PUT" : "DELETE"), record);
      if (typeof value.following !== "boolean") throw new Error("Central returned an unexpected follow state.");
      return value.following;
    },
    notifications: async (query: { unread: boolean; after?: string }) => {
      const params = new URLSearchParams({ include_unblocked: "true", include_assignment: "true" });
      if (query.unread) params.set("unread", "true");
      if (query.after) params.set("after", query.after);
      const page = decode(await request(`/v1/workspace/notifications?${params}`), record);
      if (page.nextCursor !== null && typeof page.nextCursor !== "string") {
        throw new Error("Central returned an unexpected notification cursor.");
      }
      return { notifications: list(page.notifications, isWorkspaceNotification), nextCursor: page.nextCursor };
    },
    unreadNotifications: async () => {
      const value = decode(await request("/v1/workspace/notifications/unread-count?include_unblocked=true&include_assignment=true"), record);
      if (typeof value.unread !== "number" || !Number.isSafeInteger(value.unread) || value.unread < 0) {
        throw new Error("Central returned an unexpected unread count.");
      }
      return value.unread;
    },
    setNotificationRead: (id: string, read: boolean) =>
      request(`/v1/workspace/notifications/${encodeURIComponent(id)}/read`, read ? "PUT" : "DELETE"),
    markNotificationsReadThrough: async (id: string) => {
      const result = decode(await request(`/v1/workspace/notifications/read-through/${encodeURIComponent(id)}`, "PUT"), record);
      return decode(result.updated, isNatural);
    },
    myIssues: async (query: MyIssuesQuery) => {
      const params = new URLSearchParams();
      if (query.includeClosed) params.set("include_closed", "true");
      if (query.blocked !== undefined) params.set("blocked", String(query.blocked));
      if (query.after) params.set("after", query.after);
      const page = decode(await request(`/v1/workspace/my-issues?${params}`), record);
      if (page.nextCursor !== null && typeof page.nextCursor !== "string") {
        throw new Error("Central returned an unexpected My issues cursor.");
      }
      return { issues: list(page.issues, isAssignedIssue), nextCursor: page.nextCursor };
    },
    saveIssue: async (project: string, id: string, issue: IssueInput, version?: number) =>
      decode(await request(issuePath(project, id), version === undefined ? "PUT" : "PATCH", { ...issue, version }), isIssue),
    issueTemplates: async (project: string, options: { after?: string; includeArchived?: boolean } = {}) => {
      const params = new URLSearchParams();
      if (options.after !== undefined) params.set("after", options.after);
      if (options.includeArchived) params.set("includeArchived", "true");
      const path = `${projectPath(project)}/issue-templates`;
      const page = decode(await request(params.size ? `${path}?${params}` : path), record);
      if (page.nextCursor !== null && !isReviewIdentifier(page.nextCursor)) {
        throw new Error("Central returned an unexpected template cursor.");
      }
      return { templates: list(page.templates, isIssueTemplate), nextCursor: page.nextCursor };
    },
    saveIssueTemplate: async (project: string, id: string, template: IssueTemplateInput, version?: number) =>
      decode(await request(`${projectPath(project)}/issue-templates/${encodeURIComponent(id)}`, "PUT",
        { ...template, version }), isIssueTemplate),
    setIssueTemplateArchived: async (project: string, template: IssueTemplate, archived: boolean) =>
      decode(await request(`${projectPath(project)}/issue-templates/${encodeURIComponent(template.id)}/archival`,
        "PUT", { version: template.version, archived }), isIssueTemplate),
    updateIssueTriage: async (project: string, selection: Pick<Issue, "id" | "version">[], changes: IssueTriageChange) => {
      const response = decode(await request(`${projectPath(project)}/issues`, "PATCH", { issues: selection, ...changes }), record);
      return decode(response.updated, isNatural);
    },
    projectActivity: async (project: string, query: ProjectActivityQuery) => {
      const search = new URLSearchParams();
      if (query.kind) search.set("kind", query.kind);
      if (query.before) search.set("before", query.before);
      const result = decode(await request(`${projectPath(project)}/activity${search.size ? `?${search}` : ""}`), record);
      if (result.nextCursor !== null && typeof result.nextCursor !== "string") {
        throw new Error("Central returned an unexpected activity cursor.");
      }
      return { events: list(result.events, isProjectActivityEvent), nextCursor: result.nextCursor };
    },
    issueActivity: async (project: string, id: string, query: IssueActivityQuery) => {
      const parameters = new URLSearchParams();
      if (query.kind) parameters.set("kind", query.kind);
      if (query.before) parameters.set("before", query.before);
      if (query.at) parameters.set("at", query.at);
      const path = `${issuePath(project, id)}/activity`;
      const result = decode(await request(parameters.size ? `${path}?${parameters}` : path), record);
      if (result.nextCursor !== null && typeof result.nextCursor !== "string") {
        throw new Error("Central returned an unexpected activity cursor.");
      }
      return { events: list(result.events, isIssueActivityEvent), nextCursor: result.nextCursor };
    },
    comment: (project: string, id: string, commentId: string, body: string, mentionedMemberIds: string[]) =>
      request(`${issuePath(project, id)}/comments`, "POST", {
        id: commentId, body, ...(mentionedMemberIds.length ? { mentionedMemberIds } : {}),
      }),
    editComment: (project: string, id: string, commentId: string, revision: number, body: string) =>
      request(`${issuePath(project, id)}/comments/${encodeURIComponent(commentId)}`, "PATCH", { revision, body }),
    reviewPatch: async (id: string, signal: AbortSignal) => {
      const response = await fetchResponse(`${taskPath(id)}/review-patch`, "GET", undefined, signal);
      if (!response.ok) await readJson(response);
      if (!response.headers.get("content-type")?.startsWith("text/plain")) throw new Error("Central did not return a review patch.");
      return new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(await response.arrayBuffer());
    },
    review: async (id: string, scope: { project: string; issueId: string }): Promise<ReviewDetail> => {
      const value = decode(await request(taskPath(id)), record);
      if (value.project !== scope.project || value.issueId !== scope.issueId) {
        throw new Error("This review does not belong to the current issue.");
      }
      return decode(value, detail);
    },
    reviewWorkflows: async (project: string) =>
      list(decode(await request(`${projectPath(project)}/review-workflows`), record).workflows, isReviewIdentifier),
    reviewWorkflowCoverage: async (selection: { project: string; workflow: string; sourceOnly: boolean }, signal: AbortSignal) =>
      decode(await request(
        `${projectPath(selection.project)}/review-workflows/${encodeURIComponent(selection.workflow)}/coverage?sourceOnly=${selection.sourceOnly}`,
        "GET", undefined, signal,
      ), isReviewWorkflowCoverage),
    reviews: (project: string, issue: string, cursor?: string) => taskPage("review", project, issue, summary, cursor),
    submitReview: async (submission: ReviewTaskRequest) =>
      decode(await request("/v1/tasks", "POST", submission), detail),
    retryReview: async (scope: { project: string; issueId: string; reviewId: string }, requestId: string) => {
      const path = issuePath(scope.project, scope.issueId) + "/reviews/" + encodeURIComponent(scope.reviewId) + "/retry";
      const value = decode(await request(path, "POST", { requestId }), record);
      return decode(value.id, isReviewIdentifier);
    },
    answerReview: async (id: string, questionId: string, answer: string) =>
      decode(await request(`${taskPath(id)}/answer`, "POST", { questionId, answer }), detail),
    cancelReview: async (id: string) => decode(await request(`${taskPath(id)}/cancel`, "POST"), detail),
    reviewTranscript,
    implementations: (project: string, issue: string, cursor?: string) =>
      taskPage("implementation", project, issue, isImplementationTask, cursor),
    retryImplementation: async (scope: { project: string; issueId: string; taskId: string }, requestId: string) => {
      const path = issuePath(scope.project, scope.issueId) + "/implementations/" + encodeURIComponent(scope.taskId) + "/retry";
      const value = decode(await request(path, "POST", { requestId }), record);
      return decode(value.id, isReviewIdentifier);
    },
    implementationInputArtifact: async (
      scope: { project: string; issueId: string; taskId: string }, artifact: InputArtifactReference, signal: AbortSignal,
    ) => {
      const path = issuePath(scope.project, scope.issueId) + "/implementations/" + encodeURIComponent(scope.taskId) +
        "/input-artifacts/" + encodeURIComponent(artifact.name);
      const response = await fetchResponse(path, "GET", undefined, signal);
      if (!response.ok) await readJson(response);
      const bytes = await response.arrayBuffer();
      if (response.headers.get("content-type")?.split(";")[0] !== "text/plain" ||
        bytes.byteLength !== artifact.bytes || await sha256Hex(bytes) !== artifact.sha256) {
        throw new Error("Central returned an input file that does not match the saved attachment.");
      }
      return new File([bytes], artifact.name, { type: "text/plain" });
    },
    verificationArtifact: async (id: string, artifact: VerificationArtifactReference, signal: AbortSignal) => {
      const path = `${taskPath(id)}/verification-artifacts/${encodeURIComponent(artifact.sha256)}`;
      const response = await fetchResponse(path, "GET", undefined, signal);
      if (!response.ok) await readJson(response);
      const file = await response.blob();
      if (file.size !== artifact.sizeBytes || file.type.split(";")[0] !== "application/json") {
        throw new Error("Central returned an unexpected verification artifact.");
      }
      return file;
    },
    implementation: async (id: string, scope: { project: string; issueId: string }): Promise<ImplementationDetail> => {
      const task = parseImplementationDetail(await request(taskPath(id)));
      if (task.project !== scope.project || task.issueId !== scope.issueId) {
        throw new Error("This implementation task does not belong to the current issue.");
      }
      return task;
    },
    implementationEvents: async (id: string, cursor?: number) =>
      parseEventPage(await request(`${taskPath(id)}/events?progress_only=true&after=${cursor ?? 0}`), parseImplementationEvent, cursor),
    implementationSession: async (id: string, session: string, scope: { project: string; issueId: string }, after: number) => {
      const path = `${taskPath(id)}/sessions/${encodeURIComponent(session)}?tool_after=${after}`;
      const value = decode(await request(path), record);
      if (value.project !== scope.project || value.issueId !== scope.issueId) {
        throw new Error("This execution session does not belong to the current issue.");
      }
      if (value.attempt === null) return { attempt: null, ...parseSessionToolPage(value, after) };
      const attempt = decode(value.attempt, isImplementationAttemptEvent);
      if (attempt.sessionId !== session) throw new Error("Central returned an unexpected execution session.");
      const toolSpans = record(value.attempt) ? projectTimedSteps(value.attempt.toolSpans, toolNames, maxToolSpans, {
        startedAtMs: attempt.startedAtMs,
        finishedAtMs: attempt.finishedAtMs ?? Number.MAX_SAFE_INTEGER,
      }) : [];
      return { attempt: { ...attempt, toolSpans }, ...parseSessionToolPage(value, after, attempt.startedAtMs) };
    },
    submitImplementation: async (submission: ImplementationTaskRequest) =>
      parseImplementationDetail(await request("/v1/tasks", "POST", submission)),
    answerImplementation: async (id: string, questionId: string, answer: string) =>
      parseImplementationDetail(await request(`${taskPath(id)}/answer`, "POST", { questionId, answer })),
    cancelImplementation: async (id: string) =>
      parseImplementationDetail(await request(`${taskPath(id)}/cancel`, "POST")),
    taskGroups: async () => list(decode(await request(taskGroupsPath), record).items, isTaskGroup),
    taskGroup: async (id: string) => decode(await request(taskGroupPath(id)), isTaskGroup),
    taskGroupEvents: async (id: string, cursor?: number) =>
      parseEventPage(await request(`${taskGroupPath(id)}/events?progress_only=true&after=${cursor ?? 0}`), parseTaskGroupEvent, cursor),
    submitTaskGroup: async (submission: TaskGroupRequest) =>
      decode(await request(taskGroupsPath, "POST", submission), isTaskGroup),
    cancelTaskGroup: async (id: string) => decode(await request(`${taskGroupPath(id)}/cancel`, "POST"), isTaskGroup),
  };
}
