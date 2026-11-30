import { createMemo, createResource, createSignal, createUniqueId, For, onCleanup, Show, type JSX } from "solid-js";
import { TextField } from "@kobalte/core/text-field";
import { errorMessage } from "./api";
import { CodeBlock, languageForFile } from "./code-block";
import { DataTable, StatusLabel, textColumn } from "./data-table";
import type { PatchCitation } from "./patch-files";
import { ReviewCriteriaField, reviewCriteria } from "./review-criteria-field";
import { ReviewConversationPanel, type LoadReviewConversation, type ReviewAttemptRef, type ReviewConversation } from "./review-conversation";
import { ReviewPatchDialog } from "./review-patch-dialog";
import { TaskQuestionHistory } from "./task-question-history";
import { beginTaskRequest } from "./task-requests";
import { TraceReference } from "./trace-reference";

export const labels: Record<string, string> = {
  planning: "Planning", waiting: "Waiting for input", reviewing: "Reviewing", synthesizing: "Synthesizing", cancelling: "Cancelling",
  completed: "Completed", partial: "Partially completed", failed: "Failed", cancelled: "Cancelled",
  queued: "Queued", leased: "Running", succeeded: "Succeeded", blocked: "Waiting for model budget", expired: "Expired",
};

const stageLabels = new Map([
  ["plan", "Plan"],
  ["correctness", "Correctness"],
  ["tests", "Tests"],
  ["synthesis", "Synthesis"],
]);
const defaultStageOrder = [...stageLabels.keys()];

const reportVerdicts = {
  accepted: { label: "Report accepted" },
  invalid_report: { label: "Report rejected", reason: "The worker returned an invalid report." },
  unsupported_citation: { label: "Report rejected", reason: "A citation does not match the review input." },
} satisfies Record<string, { label: string; reason?: string }>;

type ReportVerdict = keyof typeof reportVerdicts;

const modelFailureLabels = {
  model_rate_missing: "No rate is registered for the configured model version.",
  model_provider_unauthorized: "The model provider rejected authentication or access.",
};

type ReviewModelFailure = keyof typeof modelFailureLabels;

const criterionVerdicts = {
  passed: "Passed", failed: "Failed", unverified: "Unverified",
};

interface CriterionEvidence {
  slot: string;
  file: string;
  line: number;
  excerpt: string;
}

interface ReviewCriterion {
  id: string;
  criterion: string;
}

interface CriterionResult extends ReviewCriterion {
  status: keyof typeof criterionVerdicts;
  reason: string;
  evidence: CriterionEvidence[];
}

function isReportVerdict(value: unknown): value is ReportVerdict {
  return typeof value === "string" && Object.hasOwn(reportVerdicts, value);
}

export interface ReviewSummary {
  id: string;
  prompt: string;
  phase: string;
  revision: string;
  workflow?: string;
}

export interface TaskQuestion { id: string; question: string; reason: string }

interface ReviewClarification extends TaskQuestion { answer: string }
interface ReviewQuestionTurn extends TaskQuestion { answer?: string }

interface Finding {
  file: string;
  line: number;
  evidence?: string;
  message: string;
  severity: string;
}

interface ReviewFindingReference {
  slot: string;
  index: number;
}

interface ReviewEvidenceGroup {
  canonical: ReviewFindingReference;
  evidence: ReviewFindingReference[];
  disagreementReason?: string;
}

interface ReviewLimitation {
  kind: "failed_slot" | "unverified_criterion";
  id: string;
  reason: string;
}

interface ReviewSynthesisSummary {
  evidenceGroups: ReviewEvidenceGroup[];
  limitations: ReviewLimitation[];
}

interface ReviewAttempt {
  key: { job?: string; generation?: number; device: string; worker: string };
  state?: string;
  started_at_ms?: number | null;
  finished_at_ms?: number | null;
  expires_at_ms?: number | null;
  resumed_at_ms?: number | null;
  cleanup_confirmed_at_ms?: number | null;
  transcriptAvailable?: true;
  modelFailure?: ReviewModelFailure;
}

interface ReviewStage {
  state: string;
  reportVerdict?: ReportVerdict;
  attempts: ReviewAttempt[];
  workerWait?: ReviewWorkerWait;
}

const workerWaitLabels = {
  no_online_workers: "No review workers online",
  no_matching_worker: "No online worker matches the requirements",
  model_check_failed: "Waiting for a matching Device to pass its model check",
  matching_workers_busy: "Matching workers are busy or their Device has no free slots",
  central_capacity: "Waiting for an execution slot in Central",
  awaiting_claim: "Waiting for a matching worker to claim this stage",
};

type WorkerSetupState = "no_online_workers" | "no_matching_worker" | "model_check_failed";

interface ReviewWorkerWait {
  state: keyof typeof workerWaitLabels;
  profile: string;
  requiredCapabilities: string[];
}

type ReviewWait = {
  stage: string;
} & ({ slot: string; deadlineMs: number | null } | { slot: null; deadlineMs: number });

export interface ReviewDetail extends ReviewSummary {
  traceId: string;
  findings: Finding[] | null;
  error: string | null;
  question?: TaskQuestion | null;
  clarifications?: ReviewClarification[];
  questionHistory?: ReviewQuestionTurn[];
  effectiveCriteria?: ReviewCriterion[] | null;
  criterionResults?: CriterionResult[] | null;
  cancellationCleanup?: "unconfirmed" | "confirmed" | "not_required" | null;
  waitingOn?: ReviewWait | null;
  canRetry?: true;
  retryOf?: string;
  sourceOnly?: boolean;
  sourceSnapshotSha256?: string | null;
  synthesisSummary?: ReviewSynthesisSummary | null;
  stageOrder?: string[];
  stages: Record<string, ReviewStage>;
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isReviewIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,128}$/.test(value);
}

export function isTaskQuestion(value: unknown): value is TaskQuestion {
  return record(value) && typeof value.id === "string" && typeof value.question === "string" && typeof value.reason === "string";
}

function isReviewClarification(value: unknown): value is ReviewClarification {
  return record(value) && isTaskQuestion(value) && typeof value.answer === "string";
}

function isReviewQuestionTurn(value: unknown): value is ReviewQuestionTurn {
  return record(value) && isTaskQuestion(value) && (value.answer === undefined || typeof value.answer === "string");
}

export function summary(value: unknown): value is ReviewSummary {
  return record(value) && typeof value.id === "string" && typeof value.prompt === "string" &&
    typeof value.phase === "string" && typeof value.revision === "string" &&
    (value.workflow === undefined || isReviewIdentifier(value.workflow));
}

function timestamp(value: unknown): boolean {
  return value == null || (typeof value === "number" && Number.isSafeInteger(value) &&
    value >= 0 && value <= 8_640_000_000_000_000);
}

function isReviewWait(value: unknown): value is ReviewWait {
  return record(value) && isReviewIdentifier(value.stage) &&
    (value.slot === null || isReviewIdentifier(value.slot)) &&
    (value.deadlineMs === null || (typeof value.deadlineMs === "number" && timestamp(value.deadlineMs))) &&
    (value.slot !== null || value.deadlineMs !== null);
}

function reviewAttempt(value: unknown): value is ReviewAttempt {
  return record(value) && record(value.key) && typeof value.key.device === "string" && typeof value.key.worker === "string" &&
    (value.key.job === undefined || typeof value.key.job === "string") &&
    (value.key.generation === undefined || (typeof value.key.generation === "number" &&
      Number.isSafeInteger(value.key.generation) && value.key.generation > 0)) &&
    (value.transcriptAvailable === undefined ||
      (value.transcriptAvailable === true && value.key.generation !== undefined)) &&
    (value.state === undefined || typeof value.state === "string") &&
    (value.modelFailure === undefined ||
      (typeof value.modelFailure === "string" && Object.hasOwn(modelFailureLabels, value.modelFailure))) &&
    timestamp(value.started_at_ms) && timestamp(value.finished_at_ms) && timestamp(value.expires_at_ms) &&
    timestamp(value.resumed_at_ms) && timestamp(value.cleanup_confirmed_at_ms);
}

export function reviewConversation(value: unknown): value is ReviewConversation {
  const encoder = new TextEncoder();
  return record(value) && typeof value.sessionId === "string" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.sessionId) &&
    record(value.transcript) && value.transcript.version === 1 && Array.isArray(value.transcript.messages) &&
    (value.transcript.truncated === undefined || value.transcript.truncated === true) &&
    value.transcript.messages.length > 0 && value.transcript.messages.length <= 256 &&
    value.transcript.messages.every((message: unknown) =>
      record(message) && (message.role === "user" || message.role === "assistant") &&
      typeof message.text === "string" && message.text.length > 0 && encoder.encode(message.text).length <= 24 * 1024);
}

function isReviewWorkerWait(value: unknown): value is ReviewWorkerWait {
  return record(value) && typeof value.state === "string" && Object.hasOwn(workerWaitLabels, value.state) &&
    isReviewIdentifier(value.profile) && Array.isArray(value.requiredCapabilities) &&
    value.requiredCapabilities.every((capability) => typeof capability === "string");
}

function stage(value: unknown): value is ReviewStage {
  return record(value) && typeof value.state === "string" && Array.isArray(value.attempts) &&
    (value.reportVerdict === undefined || isReportVerdict(value.reportVerdict)) &&
    (value.workerWait === undefined || (value.state === "queued" && isReviewWorkerWait(value.workerWait))) &&
    value.attempts.every(reviewAttempt);
}

function finding(value: unknown): boolean {
  return record(value) && typeof value.file === "string" && Number.isSafeInteger(value.line) &&
    (value.evidence === undefined || typeof value.evidence === "string") &&
    typeof value.message === "string" && typeof value.severity === "string";
}

function isReviewFindingReference(value: unknown): value is ReviewFindingReference {
  return record(value) && isReviewIdentifier(value.slot) && typeof value.index === "number" &&
    Number.isSafeInteger(value.index) && value.index >= 0 && value.index < 20;
}

function sameReference(left: ReviewFindingReference, right: ReviewFindingReference) {
  return left.slot === right.slot && left.index === right.index;
}

function isSynthesisReason(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && new TextEncoder().encode(value).length <= 1200;
}

function isReviewEvidenceGroup(value: unknown): value is ReviewEvidenceGroup {
  if (!record(value) || !isReviewFindingReference(value.canonical) ||
      !Array.isArray(value.evidence) || value.evidence.length === 0 || value.evidence.length > 320 ||
      !value.evidence.every(isReviewFindingReference)) return false;
  const canonical = value.canonical;
  return value.evidence.some((ref) => sameReference(ref, canonical)) &&
    (value.disagreementReason === undefined || isSynthesisReason(value.disagreementReason));
}

function isReviewLimitation(value: unknown): value is ReviewLimitation {
  return record(value) && (value.kind === "failed_slot" || value.kind === "unverified_criterion") &&
    isReviewIdentifier(value.id) && isSynthesisReason(value.reason);
}

function isReviewSynthesisSummary(value: unknown, findings: number): value is ReviewSynthesisSummary {
  if (!record(value) || !Array.isArray(value.evidenceGroups) || value.evidenceGroups.length !== findings ||
      value.evidenceGroups.length > 320 || !value.evidenceGroups.every(isReviewEvidenceGroup) ||
      !Array.isArray(value.limitations) || value.limitations.length > 24 || !value.limitations.every(isReviewLimitation)) return false;
  const refs = value.evidenceGroups.flatMap((group) => group.evidence);
  return refs.length <= 320 && new Set(refs.map(({ slot, index }) => `${slot}:${index}`)).size === refs.length;
}

function isCriterionEvidence(value: unknown): value is CriterionEvidence {
  return record(value) && isReviewIdentifier(value.slot) && typeof value.file === "string" &&
    typeof value.line === "number" && Number.isSafeInteger(value.line) && value.line > 0 &&
    typeof value.excerpt === "string";
}

function isReviewCriterion(value: unknown): value is ReviewCriterion {
  return record(value) && isReviewIdentifier(value.id) && typeof value.criterion === "string";
}

function isCriterionResult(value: unknown): value is CriterionResult {
  return record(value) && isReviewCriterion(value) &&
    typeof value.status === "string" && Object.hasOwn(criterionVerdicts, value.status) &&
    typeof value.reason === "string" && Array.isArray(value.evidence) && value.evidence.every(isCriterionEvidence);
}

export function detail(value: unknown): value is ReviewDetail {
  return record(value) && typeof value.traceId === "string" &&
    (value.error === null || typeof value.error === "string") && record(value.stages) &&
    (value.canRetry === undefined || value.canRetry === true) &&
    (value.retryOf === undefined || isReviewIdentifier(value.retryOf)) &&
    (value.sourceOnly === undefined || typeof value.sourceOnly === "boolean") &&
    (value.sourceSnapshotSha256 == null || (typeof value.sourceSnapshotSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(value.sourceSnapshotSha256))) &&
    (value.synthesisSummary == null || Array.isArray(value.findings) &&
      isReviewSynthesisSummary(value.synthesisSummary, value.findings.length)) &&
    (value.phase === "waiting" ? isTaskQuestion(value.question) : value.question == null) &&
    (value.waitingOn == null || (value.phase === "reviewing" && isReviewWait(value.waitingOn))) &&
    (value.clarifications === undefined || (Array.isArray(value.clarifications) && value.clarifications.every(isReviewClarification))) &&
    (value.questionHistory === undefined || (Array.isArray(value.questionHistory) && value.questionHistory.every(isReviewQuestionTurn))) &&
    (value.effectiveCriteria == null || (Array.isArray(value.effectiveCriteria) && value.effectiveCriteria.every(isReviewCriterion))) &&
    (value.criterionResults == null || (Array.isArray(value.criterionResults) && value.criterionResults.every(isCriterionResult))) &&
    (value.stageOrder === undefined || (Array.isArray(value.stageOrder) && value.stageOrder.length >= 3 &&
      value.stageOrder.at(0) === "plan" && value.stageOrder.at(-1) === "synthesis" &&
      value.stageOrder.every(isReviewIdentifier) &&
      new Set(value.stageOrder).size === value.stageOrder.length)) &&
    (value.cancellationCleanup == null || value.cancellationCleanup === "unconfirmed" ||
      value.cancellationCleanup === "confirmed" || value.cancellationCleanup === "not_required") &&
    Object.values(value.stages).every(stage) &&
    (value.findings === null || (Array.isArray(value.findings) && value.findings.every(finding))) && summary(value);
}

async function request(path: string, options?: RequestInit): Promise<unknown> {
  const timeout = AbortSignal.timeout(10_000);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await fetch(path, { ...options, signal });
  const value: unknown = await response.json();
  if (!response.ok) throw new Error(record(value) && typeof value.error === "string"
    ? value.error : "Could not load Central reviews.");
  return value;
}

export function isActive(phase: string) {
  return ["planning", "waiting", "reviewing", "synthesizing", "cancelling"].includes(phase);
}

export function refreshesReview(review: ReviewDetail | undefined) {
  return !!review && (isActive(review.phase) || review.cancellationCleanup === "unconfirmed");
}

export function IssueReviews(props: { issueId: string }) {
  const base = () => `/api/issues/${encodeURIComponent(props.issueId)}/central-reviews`;
  const [selection, select] = createSignal<string>();
  const [prompt, setPrompt] = createSignal("");
  const [sourceOnly, setSourceOnly] = createSignal(false);
  const [actionError, setActionError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const loadTranscript: LoadReviewConversation = async (id, { stage, generation }, signal) => {
    const path = `${base()}/${encodeURIComponent(id)}/transcripts/${encodeURIComponent(stage)}/${generation}`;
    const value = await request(path, { cache: "no-store", signal });
    if (!reviewConversation(value)) throw new Error("Central returned an unexpected review conversation.");
    return value;
  };
  const [history, { refetch: refreshHistory }] = createResource(base, async (path) => {
    try {
      const value = await request(path);
      if (!record(value) || typeof value.enabled !== "boolean" ||
          !Array.isArray(value.reviews) || !value.reviews.every(summary)) {
        throw new Error("Central returned an invalid review history.");
      }
      return { enabled: value.enabled, reviews: value.reviews };
    } catch (error) {
      return { error: errorMessage(error, "Could not load Central reviews.") };
    }
  });
  const [review, { refetch: refreshReview, mutate: replaceReview }] = createResource(selection, async (id) => {
    try {
      const value = await request(`${base()}/${encodeURIComponent(id)}`);
      if (!detail(value) || value.id !== id) throw new Error("Central returned invalid review details.");
      return { id, review: value };
    } catch (error) {
      return { id, error: errorMessage(error, "Could not load the review.") };
    }
  });
  const selectedReview = () => {
    const current = review();
    return current?.id === selection() ? current : undefined;
  };
  const timer = window.setInterval(() => {
    if (!history.loading && history()?.reviews?.some(({ phase }) => isActive(phase))) void refreshHistory();
    if (!busy() && !review.loading && selection() && (selectedReview()?.error || refreshesReview(selectedReview()?.review))) void refreshReview();
  }, 2500);
  onCleanup(() => window.clearInterval(timer));

  async function submit(form: HTMLFormElement) {
    if (busy()) return;
    const data = new FormData(form);
    setBusy(true);
    setActionError("");
    try {
      const criteria = reviewCriteria(data);
      const outcome = prompt().trim();
      const sourceOnly = data.has("sourceOnly");
      const task = await beginTaskRequest({ kind: "local-review", issueId: props.issueId, outcome, sourceOnly, criteria });
      const result = await request(base(), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: outcome, requestId: task.requestId, ...(sourceOnly && { sourceOnly }), ...(criteria.length && { criteria }),
        }),
      });
      if (!record(result) || typeof result.id !== "string") throw new Error("Central returned an invalid review ID.");
      task.acknowledge();
      select(result.id);
      setPrompt("");
      form.reset();
      setSourceOnly(false);
      void refreshHistory();
    } catch (error) {
      setActionError(errorMessage(error, "Could not submit the review."));
    } finally {
      setBusy(false);
    }
  }

  async function cancel(id: string) {
    setBusy(true);
    setActionError("");
    try {
      await request(`${base()}/${encodeURIComponent(id)}/cancel`, { method: "POST" });
      void refreshReview();
      void refreshHistory();
    } catch (error) {
      setActionError(errorMessage(error, "Could not cancel the review."));
    } finally {
      setBusy(false);
    }
  }

  async function answer(id: string, questionId: string, answer: string) {
    if (busy()) return false;
    setBusy(true);
    setActionError("");
    try {
      const updated = await request(`${base()}/${encodeURIComponent(id)}/answer`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ questionId, answer }),
      });
      if (!detail(updated) || updated.id !== id) throw new Error("Central returned invalid review details.");
      if (selection() === id) {
        replaceReview({ id, review: updated });
        void refreshReview();
      }
      void refreshHistory();
      return true;
    } catch (error) {
      setActionError(errorMessage(error, "Could not answer the review question."));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <Show when={history()?.enabled || history()?.error}>
      <section class="card issue-detail central-reviews" aria-labelledby="central-reviews">
        <h2 id="central-reviews">Central reviews</h2>
        <Show when={history()?.error}>{(error) => <>
          <p class="error" role="alert">{error()}</p>
          <button type="button" disabled={history.loading} onClick={() => void refreshHistory()}>Retry</button>
        </>}</Show>
        <Show when={history()?.enabled}>
          <form onSubmit={(event) => {
            event.preventDefault();
            void submit(event.currentTarget);
          }}>
            <TextField class="field" required disabled={busy()} value={prompt()} onChange={setPrompt}>
              <TextField.Label>Review instructions</TextField.Label>
              <TextField.TextArea class="input" rows={3} maxlength={8192} />
            </TextField>
            <ReviewCriteriaField disabled={busy()} />
            <label><input type="checkbox" name="sourceOnly" checked={sourceOnly()} disabled={busy()}
              onChange={(event) => setSourceOnly(event.currentTarget.checked)} /> Source snapshot only</label>
            <p>{sourceOnly() ? "Reviews the committed source without a patch." :
              "Reviews the current Git changes, or the latest commit when the worktree is clean."}</p>
            <button class="review-action" disabled={busy() || !prompt().trim()} type="submit">Start Central review</button>
          </form>
          <Show when={actionError()}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
          <Show when={history()?.reviews?.length} fallback={<p>No Central reviews yet.</p>}>
            <ul class="central-review-list">
              <For each={history()?.reviews}>{(entry) =>
                <li><button type="button" aria-pressed={selection() === entry.id} onClick={() => select(entry.id)}>
                  <span>{entry.prompt}</span><span>{labels[entry.phase] ?? entry.phase}</span>
                </button></li>
              }</For>
            </ul>
          </Show>
          <Show when={review.loading && !selectedReview()}><p role="status">Loading review…</p></Show>
          <Show when={selectedReview()?.error}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
          <Show when={selectedReview()?.review}>{(current) =>
            <ReviewDetails review={current()} busy={busy()} onCancel={(id) => void cancel(id)}
              onAnswer={answer} loadTranscript={loadTranscript} />
          }</Show>
        </Show>
      </section>
    </Show>
  );
}

const attemptColumns = [
  textColumn("Stage"), textColumn("Attempt"), textColumn("Status"),
  textColumn("Device"), textColumn("Worker"), textColumn("Timing"),
];
const attemptDate = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "medium" });

function reviewStageLabel(stage: string) {
  const planningRound = /^plan\.r([1-9]\d*)$/.exec(stage);
  if (planningRound) return `Plan round ${Number(planningRound[1]) + 1}`;
  const wakeRound = /^wake\.r([1-9]\d*)$/.exec(stage);
  return wakeRound ? `Resume round ${wakeRound[1]}` : stageLabels.get(stage) ?? stage;
}

function ReviewWaitStatus(props: { condition: ReviewWait }) {
  const deadline = () => props.condition.deadlineMs == null ? null : new Date(props.condition.deadlineMs);
  return <span>{props.condition.slot ? "Waiting for " : "Waiting until "}
    <Show when={props.condition.slot}>{(slot) => reviewStageLabel(slot())}</Show>
    <Show when={deadline()}>{(date) => <>
      {props.condition.slot ? " or until " : ""}
      <time dateTime={date().toISOString()}>{attemptDate.format(date())}</time>
    </>}</Show>
  </span>;
}

function reviewStage(review: ReviewDetail, id: string) {
  return Object.hasOwn(review.stages, id) ? review.stages[id] : undefined;
}

function reviewStateLabel(state: string) {
  return Object.hasOwn(labels, state) ? labels[state] : state;
}

function ReviewAttemptHistory(props: { reviewId: string; review: ReviewDetail; loadTranscript?: LoadReviewConversation }) {
  const conversationId = createUniqueId();
  let summaryElement: HTMLElement | undefined;
  const [selected, setSelected] = createSignal<{ attempt: ReviewAttemptRef; opener: HTMLButtonElement }>();
  const attempts = () => [...new Set([
    ...(props.review.stageOrder ?? defaultStageOrder), ...Object.keys(props.review.stages),
  ])].flatMap(stage => reviewStage(props.review, stage)?.attempts.map(attempt => ({ stage, attempt })) ?? []);
  return (
    <Show when={attempts().length}>
      <details class="review-attempt-history" onToggle={(event) => {
        if (!event.currentTarget.open) setSelected(undefined);
      }}>
        <summary ref={summaryElement}>Attempt history ({attempts().length})</summary>
        <DataTable label="Review attempt history" columns={attemptColumns} density="high">
          <For each={attempts()}>{({ stage, attempt }) => {
            const generation = attempt.transcriptAvailable && props.loadTranscript ? attempt.key.generation : undefined;
            const expanded = () => selected()?.attempt.stage === stage && selected()?.attempt.generation === generation;
            const times = [
              { label: "Started", value: attempt.started_at_ms },
              { label: "Lease deadline", value: attempt.expires_at_ms },
              { label: "Finished", value: attempt.finished_at_ms },
              { label: "Resumed", value: attempt.resumed_at_ms },
              { label: "Cleanup confirmed", value: attempt.cleanup_confirmed_at_ms },
            ].flatMap(({ label, value }) => value == null ? [] : [{ label, value }]);
            return <tr>
              <td>{reviewStageLabel(stage)}</td>
              <th scope="row">
                <span>{attempt.key.generation == null ? "—" : `#${attempt.key.generation}`}</span>
                <Show when={attempt.key.job}>{(job) => <code class="review-attempt-job">{job()}</code>}</Show>
                <Show when={generation}>{(available) =>
                  <button type="button" aria-expanded={expanded()} aria-controls={expanded() ? conversationId : undefined}
                    aria-label={`Conversation for ${reviewStageLabel(stage)} attempt #${available()}`}
                    onClick={(event) => {
                      if (expanded()) setSelected(undefined);
                      else setSelected({ attempt: { stage, generation: available() }, opener: event.currentTarget });
                    }}>Conversation</button>
                }</Show>
              </th>
              <td><Show when={attempt.state} fallback="—">{(state) =>
                <StatusLabel phase={state()} label={reviewStateLabel(state())} />
              }</Show>
                <Show when={attempt.modelFailure}>{(failure) => <div>{modelFailureLabels[failure()]}</div>}</Show>
              </td>
              <td><code>{attempt.key.device}</code></td>
              <td><code>{attempt.key.worker}</code></td>
              <td><Show when={times.length} fallback="—">
                <dl class="review-attempt-times">
                  <For each={times}>{({ label, value }) =>
                    <><dt>{label}</dt><dd><time dateTime={new Date(value).toISOString()}>{attemptDate.format(value)}</time></dd></>
                  }</For>
                </dl>
              </Show></td>
            </tr>;
          }}</For>
        </DataTable>
        <Show when={props.loadTranscript}>{(load) =>
          <Show when={selected()} keyed>{({ attempt, opener }) =>
            <ReviewConversationPanel id={conversationId}
              heading={`Conversation · ${reviewStageLabel(attempt.stage)} attempt #${attempt.generation}`}
              load={(signal) => load()(props.reviewId, attempt, signal)}
              close={() => {
                setSelected(undefined);
                if (opener.isConnected) opener.focus();
                else summaryElement?.focus();
              }} />
          }</Show>
        }</Show>
      </details>
    </Show>
  );
}

interface Citation {
  file: string;
  line: number;
  excerpt?: string;
}

function groupCitations<T>(items: readonly T[], cite: (item: T) => Citation) {
  const groups = new Map<string, { citation: Citation; items: T[] }>();
  for (const item of items) {
    const citation = cite(item);
    const key = JSON.stringify([citation.file, citation.line, citation.excerpt]);
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { citation, items: [item] });
  }
  return [...groups.values()];
}

type OpenPatch = (opener: HTMLElement, citation?: PatchCitation) => void;

function ReviewCitation(props: { citation: Citation; openPatch?: OpenPatch }) {
  const location = () => `${props.citation.file}:${props.citation.line}`;
  return <Show when={props.citation.excerpt} fallback={<code class="wrap-path">{location()}</code>}>{(excerpt) => <>
    <CodeBlock source={excerpt()} label={location()} language={languageForFile(props.citation.file)} />
    <Show when={props.openPatch}>{(open) =>
      <button type="button" aria-label={`View ${location()} in patch`} onClick={(event) => open()(event.currentTarget,
        { file: props.citation.file, line: props.citation.line, excerpt: excerpt() })}>View in patch</button>
    }</Show>
  </>}</Show>;
}

function ReviewCriterionResults(props: { results: CriterionResult[]; openPatch?: OpenPatch }) {
  return <ol class="review-criteria">
    <For each={props.results}>{(result) => <li>
      <div class="review-criterion-heading">
        <strong class="central-copy">{result.criterion}</strong>
        <StatusLabel phase={result.status} label={criterionVerdicts[result.status]} />
      </div>
      <p class="central-copy">{result.reason}</p>
      <Show when={result.evidence.length}>
        <ul aria-label="Evidence">
          <For each={groupCitations(result.evidence, (item) => item)}>{({ citation, items }) => <li>
            <ReviewCitation citation={citation} openPatch={props.openPatch} />
            <p class="muted">Cited by {[...new Set(items.map((item) => reviewStageLabel(item.slot)))].join(", ")}</p>
          </li>}</For>
        </ul>
      </Show>
    </li>}</For>
  </ol>;
}

function ReviewFindingSource(props: { reference: ReviewFindingReference }) {
  return <>{reviewStageLabel(props.reference.slot)} · Finding #{props.reference.index + 1}</>;
}

function ReviewFindingEvidence(props: { group: ReviewEvidenceGroup }) {
  const related = () => props.group.evidence.filter((reference) => !sameReference(reference, props.group.canonical));
  return <div class="review-finding-evidence">
    <Show when={props.group.disagreementReason}>{(reason) =>
      <p class="central-copy"><strong>Reviewer disagreement</strong>{" "}{reason()}</p>
    }</Show>
    <details>
      <summary>Reviewer sources</summary>
      <p><span class="muted">Primary reviewer finding</span>{" "}<ReviewFindingSource reference={props.group.canonical} /></p>
      <Show when={related().length}>
        <ul aria-label="Related reviewer findings">
          <For each={related()}>{(reference) => <li><ReviewFindingSource reference={reference} /></li>}</For>
        </ul>
      </Show>
    </details>
  </div>;
}

export function ReviewDetails(props: {
  review: ReviewDetail;
  busy: boolean;
  onCancel: (id: string) => void;
  onAnswer: (id: string, questionId: string, answer: string) => Promise<boolean>;
  loadTranscript?: LoadReviewConversation;
  loadPatch?: (id: string, signal: AbortSignal) => Promise<string>;
  requestedQuestion?: string;
  questionLink?: (id: string) => string;
  workerSetup?: (state: WorkerSetupState) => JSX.Element;
  modelSetup?: (failure: ReviewModelFailure) => JSX.Element;
}) {
  const current = () => props.review;
  const questionHistory = createMemo(() => (current().questionHistory ?? current().clarifications ?? [])
    .map((turn) => ({ ...turn, answer: turn.answer ?? null })));
  const [patchPreview, setPatchPreview] = createSignal<{ id: string; opener: HTMLElement; citation?: PatchCitation }>();
  const openPatch: OpenPatch = (opener, citation) => setPatchPreview({ id: current().id, opener, citation });
  const patchTarget = () => patchPreview()?.id === current().id ? patchPreview() : undefined;
  const patchLoader = () => current().sourceOnly ? undefined : props.loadPatch;
  const findingCitations = createMemo(() => groupCitations((current().findings ?? []).map((finding, index) => ({
    finding, group: current().synthesisSummary?.evidenceGroups[index],
  })), ({ finding }) => ({ file: finding.file, line: finding.line, excerpt: finding.evidence })));
  const budgetBlocked = () => Object.values(current().stages).some((stage) => stage.state === "blocked");
  const workerSetupState = (): WorkerSetupState | undefined => {
    const waiting = Object.values(current().stages).map((stage) => stage.workerWait?.state);
    if (waiting.includes("model_check_failed")) return "model_check_failed";
    if (waiting.includes("no_online_workers")) return "no_online_workers";
    if (waiting.includes("no_matching_worker")) return "no_matching_worker";
  };
  const criterionResults = () => {
    const results = current().criterionResults;
    return results?.length ? results : undefined;
  };
  const cleanupLabels = {
    confirmed: "Process termination confirmed",
    unconfirmed: "Process termination unconfirmed",
    not_required: "No process cleanup required",
  };
  return (
    <section aria-label="Central review details">
      <h3 aria-live="polite">{labels[current().phase] ?? current().phase}</h3>
      <dl class="issue-properties">
        <div><dt>Revision</dt><dd><code>{current().revision.slice(0, 12)}</code></dd></div>
        <Show when={current().sourceOnly}>
          <div><dt>Input</dt><dd>Source snapshot only</dd></div>
        </Show>
        <Show when={current().sourceSnapshotSha256}>{(sha) =>
          <div><dt>Source snapshot</dt><dd><code>{sha()}</code></dd></div>
        }</Show>
        <Show when={current().workflow}>{(workflow) => <div><dt>Workflow</dt><dd><code>{workflow()}</code></dd></div>}</Show>
        <div><dt>Trace</dt><dd><TraceReference id={current().traceId} /></dd></div>
        <Show when={current().cancellationCleanup}>{(cleanup) =>
          <div><dt>Cancellation cleanup</dt><dd>{cleanupLabels[cleanup()]}</dd></div>
        }</Show>
      </dl>
      <Show when={patchLoader()}>{(load) => <>
        <button type="button" class="review-action" onClick={(event) => openPatch(event.currentTarget)}>Open submitted patch</button>
        <Show when={patchTarget()} keyed>{({ id, opener, citation }) =>
          <ReviewPatchDialog id={id} citation={citation} load={load()} onClose={() => {
            setPatchPreview(undefined);
            if (opener.isConnected) opener.focus();
          }} />
        }</Show>
      </>}</Show>
      <ul class="central-review-stages">
        <For each={current().stageOrder ?? defaultStageOrder}>{(id) => {
          const entry = () => reviewStage(current(), id);
          const worker = () => entry()?.attempts.at(-1)?.key;
          const modelFailure = () => entry()?.attempts.at(-1)?.modelFailure;
          const verdict = () => entry()?.reportVerdict;
          const waiting = () => current().waitingOn?.stage === id ? current().waitingOn : undefined;
          return <li><strong class="implementation-summary">{reviewStageLabel(id)}</strong>
            <Show when={verdict()} fallback={<Show when={waiting()}
              fallback={<span>{reviewStateLabel(entry()?.state ?? "Pending")}</span>}>
              {(condition) => <ReviewWaitStatus condition={condition()} />}
            </Show>}>{(key) => {
              const description = (): { label: string; reason?: string } => reportVerdicts[key()];
              return <><span>{description().label}</span><Show when={description().reason}>{(reason) => <small>{reason()}</small>}</Show></>;
            }}</Show>
            <Show when={entry()?.workerWait}>{(wait) => <>
              <small class="wrap-path" data-review-worker-wait={wait().state}>{workerWaitLabels[wait().state]}</small>
              <Show when={wait().state === "no_online_workers" || wait().state === "no_matching_worker" ||
                wait().state === "model_check_failed" || wait().state === "matching_workers_busy"}>
                <small class="wrap-path">Requires <code>{wait().profile}</code>
                  {wait().requiredCapabilities.length > 0 && ` · ${wait().requiredCapabilities.join(", ")}`}
                </small>
              </Show>
            </>}</Show>
            <Show when={worker()}>{(key) => <small class="wrap-path">
              {entry()?.state === "queued" ? "Previous attempt on " : ""}{key().device} / {key().worker}
            </small>}</Show>
            <Show when={modelFailure()}>{(failure) =>
              <small class="wrap-path">{modelFailureLabels[failure()]} {props.modelSetup?.(failure())}</small>
            }</Show>
          </li>;
        }}</For>
      </ul>
      <Show when={workerSetupState()} keyed>{(state) => props.workerSetup?.(state)}</Show>
      <Show when={current().id} keyed>{(reviewId) =>
        <ReviewAttemptHistory reviewId={reviewId} review={current()} loadTranscript={props.loadTranscript} />
      }</Show>
      <Show when={current().id} keyed>{(reviewId) =>
        <Show when={questionHistory().length || current().question || props.requestedQuestion}>
          <section aria-label="Review conversation">
            <h4>Conversation</h4>
            <TaskQuestionHistory kind="review" taskId={reviewId} history={questionHistory()} pending={current().question}
              requested={props.requestedQuestion} questionLink={props.questionLink} canAnswer={current().phase === "waiting"}
              busy={props.busy} onAnswer={(questionId, answer) => props.onAnswer(reviewId, questionId, answer)} />
          </section>
        </Show>
      }</Show>
      <Show when={budgetBlocked()}>
        <p role="status">The project budget cannot cover the next model request. Work resumes when funds are available.</p>
      </Show>
      <Show when={current().error}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
      <Show when={criterionResults() || current().effectiveCriteria?.length}>
        <section aria-label="Acceptance criteria">
          <h4>Acceptance criteria</h4>
          <Show when={criterionResults()} fallback={<ol class="review-criteria">
            <For each={current().effectiveCriteria}>{(item) => <li class="central-copy">{item.criterion}</li>}</For>
          </ol>}>{(results) => <ReviewCriterionResults results={results()} openPatch={patchLoader() && openPatch} />}</Show>
        </section>
      </Show>
      <Show when={current().synthesisSummary?.limitations.length}>
        <section aria-label="Review limitations">
          <h4>Review limitations</h4>
          <ul class="review-criteria">
            <For each={current().synthesisSummary?.limitations}>{(limitation) => <li>
              <strong>{limitation.kind === "failed_slot" ? "Unavailable reviewer" : "Unverified criterion"}</strong>{" "}
              <code>{limitation.id}</code>
              <p class="central-copy">{limitation.reason}</p>
            </li>}</For>
          </ul>
        </section>
      </Show>
      <Show when={current().findings}>{(findings) =>
        <section aria-label="Findings">
          <h4>Findings</h4>
          <Show when={findings().length} fallback={<p>No findings.</p>}>
            <ul class="review-criteria">
              <For each={findingCitations()}>{({ citation, items }) => <li>
                <ReviewCitation citation={citation} openPatch={patchLoader() && openPatch} />
                <ul class="review-citation-findings">
                  <For each={items}>{({ finding, group }) => <li>
                    <p><strong>{finding.severity}</strong>{" "}{finding.message}</p>
                    <Show when={group}>{(evidence) => <ReviewFindingEvidence group={evidence()} />}</Show>
                  </li>}</For>
                </ul>
              </li>}</For>
            </ul>
          </Show>
        </section>
      }</Show>
      <Show when={isActive(current().phase) && current().phase !== "cancelling"}>
        <button type="button" disabled={props.busy} onClick={() => props.onCancel(current().id)}>Cancel review</button>
      </Show>
    </section>
  );
}
