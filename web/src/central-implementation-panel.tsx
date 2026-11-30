import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import { budgetHoldMessage } from "./budget";
import type { CentralClient, ExecutorTaskFeature, ImplementationDetail, ImplementationTask, Issue } from "./central-api";
import { ActiveImplementationSessions, ImplementationAttempts, ImplementationProgress, ImplementationSession } from "./central-implementation-history";
import { budgetLink, executorSetupLink, implementationLink, implementationSessionLink, reviewLink, taskGroupLink, taskQuestionLink } from "./central-routes";
import { createTaskDetail } from "./central-task-detail";
import { createTaskHistory } from "./central-task-history";
import { readInputArtifacts, type InputArtifactReference } from "./input-artifacts";
import { isActive as isReviewActive, labels as reviewLabels } from "./issue-reviews";
import { ImplementationConversation } from "./implementation-conversation";
import { ImplementationResult } from "./implementation-result";
import type { ImplementationDraft, WorkspaceDrafts } from "./task-drafts";
import { Markdown } from "./markdown";
import { createExecutorPresence, ExecutorStatus } from "./project-executor-status";
import { beginTaskRequest } from "./task-requests";
import { downloadBlob } from "./text-download";
import { TraceReference } from "./trace-reference";

const labels: Record<ImplementationTask["state"], string> = {
  queued: "Queued", running: "Running", waiting: "Waiting",
  succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled",
};

const featureLabels: Record<ExecutorTaskFeature, string> = {
  skills: "task skills",
  sandbox: "task sandbox settings",
  followUp: "follow-up implementations",
};

const instructionLimit = 16 * 1024;
const instructionLimitMessage = "The outcome, constraints, and completion criteria must fit within 16 KiB total.";
type InstructionFeedback =
  | { kind: "reading" }
  | { kind: "imported"; filename: string }
  | { kind: "error"; message: string };

function validateInstructions(...parts: string[]) {
  if (parts.some((part) => part.includes("\0"))) {
    throw new Error("Task instructions cannot contain NUL characters.");
  }
  const encoder = new TextEncoder();
  if (parts.reduce((bytes, part) => bytes + encoder.encode(part.trim()).length, 0) > instructionLimit) {
    throw new Error(instructionLimitMessage);
  }
}

function active(task: Pick<ImplementationTask, "state">) {
  return task.state === "queued" || task.state === "running" || task.state === "waiting";
}

function cancelling(task: ImplementationTask) {
  return active(task) && (task.cancelRequested || task.phase === "cancelling");
}

function status(task: ImplementationTask, hasQuestion = false) {
  if (cancelling(task)) return "Cancelling";
  if (task.state === "waiting") {
    if (task.budgetHold) return "Waiting for budget";
    if (hasQuestion) return "Waiting for input";
  }
  return labels[task.state];
}

export function IssueImplementationPanel(props: {
  active: boolean;
  taskRevision: number;
  client: CentralClient;
  drafts: WorkspaceDrafts["implementation"];
  restoringDraft: boolean;
  project: string;
  issue: Issue;
  taskId?: string;
  sessionId?: string;
  requestedPatchFile?: string;
  requestedQuestion?: string;
  onFollow: (event: MouseEvent, path: string) => void;
  onNavigate: (path: string) => void;
}) {
  const selected = () => props.taskId;
  const taskLink = (id: string) => implementationLink(props.project, props.issue.id, id);
  const sessionLink = (task: string, id: string) => implementationSessionLink(props.project, props.issue.id, task, id);
  const sessionAnchor = (task: string, id: string) => {
    const href = sessionLink(task, id);
    return { href, onClick: (event: MouseEvent) => props.onFollow(event, href) };
  };
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [pendingInput, setPendingInput] = createSignal<"download" | "reuse">();
  const [inputError, setInputError] = createSignal("");
  const [instructionFeedback, setInstructionFeedback] = createSignal<InstructionFeedback>();
  const readingInstructions = () => instructionFeedback()?.kind === "reading";
  const [followUpSource, setFollowUpSource] = createSignal<ImplementationDetail>();
  const followUp = () => followUpSource()?.id === selected() ? followUpSource() : undefined;
  const draftKey = (source?: string) => JSON.stringify([props.project, props.issue.id, source ?? null]);
  const draft = () => props.drafts.get(draftKey(followUp()?.id));
  const draftLoading = () => props.restoringDraft || props.drafts.loading();
  function updateDraft(change: ImplementationDraft) {
    if (followUp() && "files" in change) cancelCopy();
    props.drafts.set(draftKey(followUp()?.id), { ...draft(), ...change });
    if (!readingInstructions()) setInstructionFeedback(undefined);
  }
  let composer: HTMLDetailsElement | undefined;
  let outcomeInput: HTMLTextAreaElement | undefined;
  let disposed = false;
  let inputRequest: AbortController | undefined;
  const executor = createExecutorPresence(props.client, () => props.project, () => props.active);
  const executorState = () => executor.unavailable() ? undefined : executor.presence()?.state;
  const executorMissing = () => executorState() === "unconfigured";
  const executorDisconnected = () => {
    const state = executorState();
    return state !== undefined && state !== "online";
  };
  const executorModelFailed = () => !executor.unavailable() && executor.presence()?.modelCheck?.outcome === "failed";
  const runtimeLink = () => executorSetupLink(props.project);
  const history = createTaskHistory((cursor) => props.client.implementations(props.project, props.issue.id, cursor), "implementation tasks", () => props.active);
  const detail = createTaskDetail({
    selection: selected,
    load: (id) => props.client.implementation(id, { project: props.project, issueId: props.issue.id }),
    failureMessage: "Could not load the implementation task.",
  });
  const waitingToStart = () => {
    const task = detail.data();
    return task?.state === "queued" && !cancelling(task);
  };
  const executorUpgrade = () => {
    const block = detail.data()?.queueBlock;
    return block?.reason === "executor_upgrade" ? block : undefined;
  };
  const copyingInputs = () => Boolean(followUp()) && pendingInput() === "reuse";
  createEffect(on(() => props.taskRevision, () => {
    if (!props.active || busy()) return;
    void history.refetch();
    if (selected()) void detail.refetch();
  }, { defer: true }));
  createEffect(on([selected, () => props.active, () => props.sessionId], () => {
    inputRequest?.abort();
    setPendingInput(undefined);
    setInputError("");
  }));
  createEffect(on([selected, () => props.active, () => followUp()?.id], () => {
    setInstructionFeedback(undefined);
  }));

  const timer = window.setInterval(() => {
    const task = detail.data();
    if (props.active && !document.hidden && !busy() && !detail.loading() &&
        (detail.unavailable() || task && (active(task) || task.retries?.some(active) ||
          task.remoteReview && isReviewActive(task.remoteReview.phase)))) void detail.refetch();
  }, 2500);
  onCleanup(() => {
    disposed = true;
    inputRequest?.abort();
    window.clearInterval(timer);
  });

  async function apply(change: () => Promise<ImplementationDetail | void>, fallback = "Could not update the implementation task.") {
    if (busy()) return false;
    setBusy(true);
    setError("");
    try {
      const updated = await change();
      if (!disposed) {
        if (updated) detail.replace(updated);
        void history.refetch();
      }
      return true;
    } catch (cause) {
      if (!disposed) setError(errorMessage(cause, fallback));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function retryImplementation(taskId: string) {
    void apply(async () => {
      const scope = { project: props.project, issueId: props.issue.id, taskId };
      const request = await beginTaskRequest({ kind: "implementation-retry", ...scope });
      let id: string;
      try {
        id = await props.client.retryImplementation(scope, request.requestId);
      } catch (cause) {
        if (!disposed && selected() === taskId && cause instanceof RunRequestError && cause.status === 409) {
          void detail.refetch();
        }
        throw cause;
      }
      request.acknowledge();
      if (!disposed && selected() === taskId) {
        if (props.active && !props.sessionId) props.onNavigate(taskLink(id));
        else void detail.refetch();
      }
    }, "Could not run the implementation again.");
  }

  function startFollowUp(task: ImplementationDetail) {
    setFollowUpSource(task);
    setError("");
    if (composer) composer.open = true;
    queueMicrotask(() => outcomeInput?.focus());
  }

  function loadInput(taskId: string, artifact: InputArtifactReference, signal: AbortSignal) {
    return props.client.implementationInputArtifact(
      { project: props.project, issueId: props.issue.id, taskId }, artifact, signal,
    );
  }

  async function runInputAction(kind: "download" | "reuse", run: (signal: AbortSignal) => Promise<void>, fallback: string) {
    if (pendingInput()) return;
    const request = new AbortController();
    inputRequest = request;
    setPendingInput(kind);
    setInputError("");
    try { await run(request.signal); }
    catch (cause) {
      if (!request.signal.aborted) setInputError(errorMessage(cause, fallback));
    } finally {
      if (!request.signal.aborted) setPendingInput(undefined);
    }
  }

  function cancelCopy() {
    if (pendingInput() !== "reuse") return;
    inputRequest?.abort();
    setPendingInput(undefined);
  }

  function downloadInput(taskId: string, artifact: InputArtifactReference) {
    void runInputAction("download", async (signal) => {
      const file = await loadInput(taskId, artifact, signal);
      if (!signal.aborted) downloadBlob(file.name, file);
    }, "Could not download the input file.");
  }

  function reuseInputs(source: ImplementationDetail) {
    const key = draftKey(source.id);
    if (!source.inputArtifacts?.length || props.drafts.get(key)?.files?.length) return;
    const artifacts = source.inputArtifacts;
    void runInputAction("reuse", async (signal) => {
      const files = await Promise.all(artifacts.map((artifact) => loadInput(source.id, artifact, signal)));
      const current = props.drafts.get(key);
      if (!signal.aborted && !current?.files?.length) props.drafts.set(key, { ...current, files });
    }, "Could not reuse the original files.");
  }

  async function importInstructions(file: File) {
    const reading: InstructionFeedback = { kind: "reading" };
    setInstructionFeedback(reading);
    try {
      if (file.size > instructionLimit) throw new Error(instructionLimitMessage);
      const bytes = await file.arrayBuffer();
      let markdown: string;
      try {
        markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n").trim();
      } catch {
        throw new Error("Choose a UTF-8 Markdown file.");
      }
      if (!markdown) throw new Error("The Markdown file is empty.");
      if (disposed || instructionFeedback() !== reading) return;
      const current = draft();
      const existing = current?.outcome?.trim();
      const outcome = existing ? existing + "\n\n" + markdown : markdown;
      validateInstructions(outcome, current?.constraints ?? "", current?.criteria ?? "");
      updateDraft({ outcome });
      setInstructionFeedback({ kind: "imported", filename: file.name });
    } catch (cause) {
      if (!disposed && instructionFeedback() === reading) {
        setInstructionFeedback({ kind: "error", message: errorMessage(cause, "Could not read the Markdown file.") });
      }
    }
  }

  return <>
  <section class="card issue-detail central-reviews" aria-labelledby="implementation-tasks-title" hidden={Boolean(props.sessionId)}>
    <h2 id="implementation-tasks-title">Implementation tasks</h2>
    <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={inputError()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <details ref={composer} hidden={Boolean(props.issue.duplicateOf)} open={!selected() || Boolean(followUp())}>
      <summary>{followUp() ? "New follow-up" : "New implementation"}</summary>
      <Show when={!draftLoading()} fallback={<p class="muted" role="status">Loading task draft…</p>}>
      <form aria-label={followUp() ? "Submit follow-up" : "Submit implementation"} onSubmit={(event) => {
        event.preventDefault();
        if (props.issue.duplicateOf || executorMissing() || copyingInputs() || readingInstructions()) return;
        const form = event.currentTarget;
        const data = new FormData(form);
        const value = data.get("outcome");
        if (typeof value !== "string" || !value.trim()) return;
        const outcome = value.trim();
        const constraints = String(data.get("constraints") ?? "").trim();
        const criteria = String(data.get("criteria") ?? "").trim();
        try {
          validateInstructions(outcome, constraints, criteria);
        } catch (cause) {
          setInstructionFeedback({ kind: "error", message: errorMessage(cause, instructionLimitMessage) });
          return;
        }
        const { project, issue } = props;
        const issueId = issue.id;
        const source = followUp();
        const key = draftKey(source?.id);
        const submittedDraft = draft();
        const files = submittedDraft?.files ?? [];
        void apply(async () => {
          const inputArtifacts = await readInputArtifacts(files);
          const inputs = inputArtifacts.length ? { inputArtifacts } : {};
          const submission = {
            project, issueId, outcome, ...inputs,
            ...(constraints && { constraints: [constraints] }),
            ...(criteria && { criteria: [criteria] }),
            ...(source && { followUpTaskId: source.id }),
          };
          const request = await beginTaskRequest({ kind: "implementation", ...submission });
          const accepted = await props.client.submitImplementation({ requestId: request.requestId, ...submission });
          request.acknowledge();
          if (props.drafts.get(key) === submittedDraft) props.drafts.set(key, undefined);
          setFollowUpSource(undefined);
          if (!disposed && props.active) props.onNavigate(taskLink(accepted.id));
          return accepted;
        });
      }}>
        <div>
          <ExecutorStatus presence={executor.presence()} unavailable={executor.unavailable()} />
          <Show when={executor.presence()?.state !== "online"}>
            <a href={runtimeLink()} onClick={(event) => props.onFollow(event, runtimeLink())}>Connect project executor</a>
          </Show>
        </div>
        <Show when={props.drafts.warning()}><p class="muted" role="status">Browser storage could not save this task draft for reload.</p></Show>
        <Show when={followUp()}>{(source) =>
          <div class="implementation-follow-up-context">
            <strong>Previous implementation</strong>
            <p>{source().outcome}</p>
            <button class="review-action" type="button" onClick={() => {
              cancelCopy();
              setFollowUpSource(undefined);
              queueMicrotask(() => document.getElementById("start-implementation-follow-up")?.focus());
            }}>Close follow-up</button>
          </div>
        }</Show>
        <label class="field">Desired outcome
          <textarea ref={outcomeInput} name="outcome" class="input" value={draft()?.outcome ?? (followUp() ? "" : props.issue.description)}
            onInput={(event) => updateDraft({ outcome: event.currentTarget.value })} disabled={busy()}
            placeholder={followUp() ? "Describe what should happen next" : undefined} required rows={3} maxlength={instructionLimit} />
        </label>
        <label class="field">Import Markdown
          <input name="instructionFile" type="file" accept=".md,.markdown,text/markdown"
            aria-describedby="implementation-instruction-limit" disabled={busy() || readingInstructions()} onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void importInstructions(file);
            }} />
        </label>
        <p id="implementation-instruction-limit" class="field-description">Adds to any outcome you have edited. Instructions share a 16 KiB limit.</p>
        <Show when={instructionFeedback()}>{(feedback) => {
          const message = () => {
            const current = feedback();
            switch (current.kind) {
              case "reading": return "Reading Markdown…";
              case "imported": return `Imported ${current.filename} into the draft.`;
              case "error": return current.message;
            }
          };
          return <p role={feedback().kind === "error" ? "alert" : "status"}
            class={feedback().kind === "error" ? "error wrap-path" : "muted wrap-path"}>{message()}</p>;
        }}</Show>
        <details open={Boolean(draft()?.constraints || draft()?.criteria)}>
          <summary>Task instructions</summary>
          <p class="field-description">Optional. Central includes the issue description and acceptance criteria when you submit.</p>
          <label class="field">Additional constraints
            <textarea name="constraints" class="input" rows={3} maxlength={instructionLimit} disabled={busy()} value={draft()?.constraints ?? ""}
              onInput={(event) => updateDraft({ constraints: event.currentTarget.value })} />
          </label>
          <label class="field">Additional completion criteria
            <textarea name="criteria" class="input" rows={3} maxlength={instructionLimit} disabled={busy()} value={draft()?.criteria ?? ""}
              onInput={(event) => updateDraft({ criteria: event.currentTarget.value })} />
          </label>
        </details>
        <label class="field">
          Input files
          <input name="inputArtifacts" type="file" multiple aria-describedby="implementation-input-limits" disabled={busy()}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              if (files.length) updateDraft({ files });
              event.currentTarget.value = "";
            }} />
        </label>
        <p id="implementation-input-limits" class="field-description">Optional. Up to eight UTF-8 text files, 64 KiB total.</p>
        <Show when={followUp()}>{(source) =>
          <Show when={source().inputArtifacts?.length && !draft()?.files?.length}>
            <button class="review-action" type="button" disabled={busy() || Boolean(pendingInput())} onClick={() => reuseInputs(source())}>
              {copyingInputs() ? "Loading original files…" : "Reuse original files"}
            </button>
          </Show>
        }</Show>
        <Show when={draft()?.files?.length}>
          <div class="task-draft-files">
            <ul aria-label="Selected input files"><For each={draft()?.files}>{(file) => <li>{file.name}</li>}</For></ul>
            <button type="button" disabled={busy()} onClick={() => updateDraft({ files: [] })}>Remove files</button>
          </div>
        </Show>
        <Show when={draft()}>
          <div class="task-draft-actions">
            <p class="muted">Task draft in this tab.</p>
            <button type="button" disabled={busy() || readingInstructions()} onClick={() => {
              if (followUp()) cancelCopy();
              props.drafts.set(draftKey(followUp()?.id), undefined);
              setInstructionFeedback(undefined);
            }}>Discard draft</button>
          </div>
        </Show>
        <button class="review-action" type="submit" disabled={busy() || executorMissing() || copyingInputs() || readingInstructions()}>
          {followUp() ? "Submit follow-up" : "Submit implementation"}
        </button>
      </form>
      </Show>
    </details>
    <Show when={history.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <ul class="central-review-list">
      <For each={history.ids()} fallback={<Show when={!history.initialLoading() && !history.error()}><li>No implementation tasks.</li></Show>}>
        {(id) => <Show when={history.task(id)}>{(task) => {
          const label = () => {
            const current = selected() === id ? detail.data() : undefined;
            return status(current ?? task(), current?.question != null);
          };
          return <li><a class="implementation-task-link" href={taskLink(id)} aria-current={selected() === id ? "page" : undefined}
            onClick={(event) => props.onFollow(event, taskLink(id))}>
            <span>{task().outcome}</span><span>{label()}</span>
          </a></li>;
        }}</Show>}
      </For>
    </ul>
    <Show when={history.olderError()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={history.nextCursor()}>
      <button type="button" disabled={history.loadingOlder()} onClick={() => void history.loadOlder()}>
        {history.loadingOlder() ? "Loading…" : "Load older tasks"}
      </button>
    </Show>
    <Show when={detail.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={detail.loading() && !detail.data()}><p role="status">Loading implementation task…</p></Show>
    <Show when={detail.data()}>{(current) =>
      <section aria-label="Implementation task details">
        <div role="status">
          <p>{status(current(), current().question != null)}</p>
          <Show when={waitingToStart()}>
            <Show when={current().dispatched === true}>
              <p class="muted">Central assigned the task and is waiting for the project executor to report progress.</p>
            </Show>
            <Show when={current().queueBlock?.reason === "prerequisites"}>
              <p class="muted">Waiting for prerequisite tasks to succeed.</p>
            </Show>
            <Show when={current().queueBlock?.reason === "shared_capacity"}>
              <p class="muted">Waiting for an execution slot in Central. Reviews and implementations share this limit.</p>
            </Show>
            <Show when={current().queueBlock?.reason === "implementation_capacity"}>
              <p class="muted">Waiting for an implementation slot in Central.</p>
            </Show>
            <Show when={current().queueBlock?.reason === "executor_model_check_failed"}>
              <p class="muted">Waiting for the project executor to pass its model check.</p>
            </Show>
            <Show when={executorUpgrade()}>
              {(block) => <p class="muted">Update the project executor to run this task. Its last poll did not support {block().features.map((feature) => featureLabels[feature]).join(", ")}.</p>}
            </Show>
            <Show when={current().dispatched === false && !current().queueBlock}>
              <p class="muted">Waiting for the project executor to pick up this task.</p>
            </Show>
            <Show when={executorDisconnected() || executorModelFailed()}>
              <ExecutorStatus presence={executor.presence()} unavailable={false} showLastPoll showModelCheck={executorModelFailed()} />
            </Show>
          </Show>
        </div>
        <Show when={waitingToStart() && (executorDisconnected() || executorModelFailed() || executorUpgrade() ||
          current().queueBlock?.reason === "executor_model_check_failed")}>
          <a href={runtimeLink()} onClick={(event) => props.onFollow(event, runtimeLink())}>View executor setup</a>
        </Show>
        <Show when={current().activeSessions?.length ? current().activeSessions : undefined}>{(sessions) =>
          <ActiveImplementationSessions sessions={sessions()} link={(id) => sessionAnchor(current().id, id)} />
        }</Show>
        <Show when={(!active(current()) && !props.issue.duplicateOf) || current().retryOfTaskId}>
          <div class="runtime-actions">
            <Show when={current().canRetry && !props.issue.duplicateOf}>
              <button class="review-action" type="button" disabled={busy()}
                onClick={() => retryImplementation(current().id)}>Run implementation again</button>
            </Show>
            <Show when={!active(current()) && !props.issue.duplicateOf}>
              <button id="start-implementation-follow-up" class="review-action" type="button" disabled={busy()}
                onClick={() => startFollowUp(current())}>{props.drafts.get(draftKey(current().id)) ? "Resume follow-up" : "Start follow-up"}</button>
            </Show>
            <Show when={current().retryOfTaskId}>{(id) =>
              <a href={taskLink(id())} onClick={(event) => props.onFollow(event, taskLink(id()))}>Original implementation</a>
            }</Show>
          </div>
        </Show>
        <Show when={current().followUp}>{(source) =>
          <p class="implementation-follow-up-original">Follows up on <a href={taskLink(source().taskId)}
            onClick={(event) => props.onFollow(event, taskLink(source().taskId))}>{source().outcome}</a></p>
        }</Show>
        <Show when={current().followUps?.length}>
          <h3>Follow-up tasks</h3>
          <ul class="central-review-list">
            <For each={current().followUps}>{(child) =>
              <li><a class="implementation-task-link" href={taskLink(child.id)} onClick={(event) => props.onFollow(event, taskLink(child.id))}>
                <span>{child.outcome}</span><span>{labels[child.state]}</span>
              </a></li>
            }</For>
          </ul>
        </Show>
        <Show when={current().retries?.length}>
          <h3>Reruns</h3>
          <ul class="central-review-list">
            <For each={current().retries}>{(retry) =>
              <li><a class="implementation-task-link" href={taskLink(retry.id)} onClick={(event) => props.onFollow(event, taskLink(retry.id))}>
                <span>{retry.outcome}</span><span>{labels[retry.state]}</span>
              </a></li>
            }</For>
          </ul>
        </Show>
        <ImplementationConversation task={current()} canAnswer={!cancelling(current()) && current().state === "waiting"}
          requestedQuestion={props.requestedQuestion} questionLink={(id) => taskQuestionLink(taskLink(current().id), id)}
          activity={<ImplementationProgress loadPage={(cursor) => props.client.implementationEvents(current().id, cursor)}
            active={props.active && !props.sessionId} presentation="thread" attempts={current().implementationSpans ?? []}
            sessionLink={(id) => sessionAnchor(current().id, id)} />}
          result={<ImplementationResult task={current()} client={props.client} requestedFile={props.requestedPatchFile}
            fileLink={(file) => taskLink(current().id) + "?" + new URLSearchParams({ file })} />}
          busy={busy()} onAnswer={(questionId, answer) => {
            const id = current().id;
            return apply(() => props.client.answerImplementation(id, questionId, answer));
          }} />
        <Show when={current().executionInstructions}>{(instructions) =>
          <Show when={instructions().constraints.length || instructions().criteria.length}>
            <details>
              <summary>Execution instructions</summary>
              <Show when={instructions().constraints.length}>
                <h3>Constraints</h3>
                <For each={instructions().constraints}>{(source) => <Markdown source={source} />}</For>
              </Show>
              <Show when={instructions().criteria.length}>
                <h3>Completion criteria</h3>
                <For each={instructions().criteria}>{(source) => <Markdown source={source} />}</For>
              </Show>
            </details>
          </Show>
        }</Show>
        <Show when={!cancelling(current()) && current().budgetHold}>{(hold) =>
          <p>{budgetHoldMessage(hold())} <a href={budgetLink(props.project)}
            onClick={(event) => props.onFollow(event, budgetLink(props.project))}>Manage model settings</a></p>
        }</Show>
        <dl class="issue-properties">
          <div><dt>Task</dt><dd><code>{current().id}</code></dd></div>
          <Show when={current().groupId}>{(id) => <div>
            <dt>Task group</dt>
            <dd><a href={taskGroupLink(id())} onClick={(event) => props.onFollow(event, taskGroupLink(id()))}>Open task group</a></dd>
          </div>}</Show>
          <div><dt>Phase</dt><dd>{current().phase}</dd></div>
          <Show when={current().traceId}>{(trace) => <div><dt>Trace ID</dt><dd><TraceReference id={trace()} /></dd></div>}</Show>
          <Show when={current().operatorSessionId}>{(sessionId) => <div><dt>Project operator session</dt><dd><code>{sessionId()}</code></dd></div>}</Show>
          <Show when={current().remoteReview}>{(review) => {
            const link = () => reviewLink(props.project, props.issue.id, review().id);
            return <div>
              <dt>Remote review</dt>
              <dd><a href={link()} onClick={(event) => props.onFollow(event, link())}>Open remote review</a> · {reviewLabels[review().phase]}</dd>
            </div>;
          }}</Show>
        </dl>
        <ImplementationAttempts task={current()} sessionLink={(id) => sessionLink(current().id, id)} onFollow={props.onFollow} />
        <Show when={current().inputArtifacts?.length}>
          <details>
            <summary>Input artifacts ({current().inputArtifacts?.length})</summary>
            <ul>
              <For each={current().inputArtifacts}>{(artifact) => (
                <li>
                  <div class="runtime-actions">
                    <strong class="wrap-path">{artifact.name}</strong>
                    <button class="review-action" type="button" disabled={Boolean(pendingInput())} aria-label={`Download ${artifact.name}`}
                      onClick={() => downloadInput(current().id, artifact)}>Download file</button>
                  </div>
                  <dl class="metadata">
                    <dt>Size</dt><dd>{artifact.bytes.toLocaleString()} bytes</dd>
                    <dt>SHA-256</dt><dd><code>{artifact.sha256}</code></dd>
                  </dl>
                </li>
              )}</For>
            </ul>
          </details>
        </Show>
        <Show when={errorMessage(current().error, "")}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <Show when={active(current()) && current().phase !== "reviewed" && !cancelling(current())}>
          <button type="button" disabled={busy()} onClick={() => {
            const id = current().id;
            void apply(() => props.client.cancelImplementation(id));
          }}>Cancel implementation</button>
        </Show>
      </section>
    }</Show>
  </section>
  <Show when={props.sessionId} keyed>{(session) => <section class="card issue-detail central-reviews" aria-labelledby="implementation-session">
    <Show when={props.taskId}>{(id) =>
      <a href={taskLink(id())} onClick={(event) => props.onFollow(event, taskLink(id()))}>Back to implementation task</a>
    }</Show>
    <h2 id="implementation-session" tabindex={-1} ref={(heading) => queueMicrotask(() => heading.focus())}>Execution session</h2>
    <Show when={detail.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={detail.loading() && !detail.data()}><p role="status">Loading execution session…</p></Show>
    <Show when={detail.data()}>{(task) =>
      <ImplementationSession client={props.client} task={task()} sessionId={session}
        link={(id) => sessionAnchor(task().id, id)} />
    }</Show>
  </section>}</Show>
  </>;
}
