import { createEffect, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import type { CentralClient, ReviewTaskInput } from "./central-api";
import { errorMessage } from "./api";
import { labels, refreshesReview, ReviewDetails, type ReviewDetail } from "./issue-reviews";
import { ModelBudget } from "./central-budget";
import { createTaskDetail } from "./central-task-detail";
import { createTaskHistory } from "./central-task-history";
import { ReviewCriteriaField, reviewCriteria } from "./review-criteria-field";
import { ReviewWorkerCoverage } from "./review-worker-coverage";
import type { ReviewDraft, WorkspaceDrafts } from "./task-drafts";
import { beginTaskRequest } from "./task-requests";
import { budgetLink, devicesLink, deviceSetupLink, reviewLink, reviewWorkerSetupLink, taskQuestionLink } from "./central-routes";

const defaultWorkflow = "review";
type ReviewAction = "detail" | "submit";

export function IssueReviewPanel(props: {
  active: boolean;
  taskRevision: number;
  client: CentralClient;
  drafts: WorkspaceDrafts["review"];
  restoringDraft: boolean;
  project: string;
  issue: string;
  duplicate: boolean;
  reviewId?: string;
  requestedQuestion?: string;
  onNavigate: (path: string) => void;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const selected = () => props.reviewId;
  const [error, setError] = createSignal<{ action: ReviewAction; message: string }>();
  const [busy, setBusy] = createSignal(false);
  const draftKey = () => JSON.stringify([props.project, props.issue]);
  const draft = () => props.drafts.get(draftKey());
  const updateDraft = (change: ReviewDraft) => props.drafts.set(draftKey(), { ...draft(), ...change });
  const sourceOnly = () => draft()?.sourceOnly ?? false;
  const draftLoading = () => props.restoringDraft || props.drafts.loading();
  const [composerOpen, setComposerOpen] = createSignal(Boolean(draft()));
  createEffect(on(draftLoading, (loading) => {
    if (!loading && draft()) setComposerOpen(true);
  }));
  const registerDevice = () => deviceSetupLink(props.project);
  let disposed = false;
  const history = createTaskHistory((cursor) => props.client.reviews(props.project, props.issue, cursor), "reviews", () => props.active);
  const [workflows, { refetch: refreshWorkflows }] = createResource(() => !props.duplicate && props.project, async (project) => {
    try {
      const names = await props.client.reviewWorkflows(project);
      return { names: names.includes(defaultWorkflow) ? [defaultWorkflow, ...names.filter((name) => name !== defaultWorkflow)] : names };
    } catch (cause) {
      return { error: errorMessage(cause, "Could not load review workflows.") };
    }
  });
  const selectedWorkflow = () => {
    const names = workflows()?.names;
    const choice = draft()?.workflow;
    return choice && names?.includes(choice) ? choice : names?.[0];
  };
  const review = createTaskDetail({
    selection: selected,
    load: (id) => props.client.review(id, { project: props.project, issueId: props.issue }),
    failureMessage: "Could not load the review.",
  });
  createEffect(on(() => props.taskRevision, () => {
    if (!props.active || busy()) return;
    void history.refetch();
    if (selected()) void review.refetch();
  }, { defer: true }));

  createEffect(() => {
    if (props.active && selected() && !props.requestedQuestion) queueMicrotask(() => {
      if (!disposed && props.active && !props.requestedQuestion) document.getElementById("central-selected-review")?.focus();
    });
  });

  function chooseReview(id: string) {
    if (props.reviewId === id) return;
    props.onNavigate(reviewLink(props.project, props.issue, id));
  }

  const timer = window.setInterval(() => {
    if (props.active && !document.hidden && !busy() && !review.loading() &&
        (review.unavailable() || refreshesReview(review.data()))) void review.refetch();
  }, 2500);
  onCleanup(() => {
    disposed = true;
    window.clearInterval(timer);
  });

  function actionError(action: ReviewAction) {
    const failure = error();
    return failure?.action === action ? failure.message : undefined;
  }

  async function apply(action: ReviewAction, save: () => Promise<void>) {
    if (busy()) return false;
    setBusy(true);
    setError(undefined);
    try {
      await save();
      return true;
    } catch (cause) {
      setError({ action, message: errorMessage(cause, "Could not update review.") });
      return false;
    }
    finally { setBusy(false); }
  }

  function updateReview(id: string, change: () => Promise<ReviewDetail>) {
    return apply("detail", async () => {
      const updated = await change();
      if (updated.id !== id) throw new Error("Central returned a different review.");
      if (selected() === id) {
        review.replace(updated);
        void review.refetch();
      }
      void history.refetch();
    });
  }

  function retryReview(reviewId: string) {
    void apply("detail", async () => {
      const scope = { reviewId, project: props.project, issueId: props.issue };
      const request = await beginTaskRequest({ kind: "review-retry", ...scope });
      const id = await props.client.retryReview(scope, request.requestId);
      request.acknowledge();
      if (!disposed && props.active && selected() === reviewId) chooseReview(id);
      void history.refetch();
    });
  }

  return <section class="card issue-detail central-reviews" aria-labelledby="central-review-title">
    <h2 id="central-review-title">Reviews</h2>
    <Show when={history.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <ul class="central-review-list">
      <For each={history.ids()} fallback={<Show when={!history.initialLoading() && !history.error()}><li>No reviews.</li></Show>}>
        {(id) => <Show when={history.task(id)}>{(entry) => {
          const phase = () => {
            const current = review.data();
            return current?.id === id ? current.phase : entry().phase;
          };
          return <li><button type="button" aria-pressed={selected() === id} onClick={() => chooseReview(id)}>
            <span>{entry().prompt}</span><span>{labels[phase()] ?? phase()}</span>
          </button></li>;
        }}</Show>}
      </For>
    </ul>
    <Show when={history.olderError()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={history.nextCursor()}>
      <button type="button" disabled={history.loadingOlder()} onClick={() => void history.loadOlder()}>
        {history.loadingOlder() ? "Loading…" : "Load older reviews"}
      </button>
    </Show>
    <section id="central-selected-review" tabIndex={selected() ? -1 : undefined} aria-label={selected() ? "Selected review" : undefined}>
      <Show when={review.loading() && !review.data()}><p role="status">Loading review…</p></Show>
      <Show when={review.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
      <Show when={review.data()}>{(current) => <>
        <Show when={current().retryOf || current().canRetry}>
          <div class="runtime-actions">
            <Show when={current().retryOf}>{(id) => {
              const path = () => reviewLink(props.project, props.issue, id());
              return <a href={path()} onClick={(event) => props.onFollow(event, path())}>Original review</a>;
            }}</Show>
            <Show when={current().canRetry && !props.duplicate}>
              <button class="review-action" disabled={busy()} type="button" onClick={() => retryReview(current().id)}>Run review again</button>
            </Show>
          </div>
        </Show>
        <ReviewDetails review={current()} busy={busy()} loadTranscript={props.client.reviewTranscript} loadPatch={props.client.reviewPatch}
          requestedQuestion={props.requestedQuestion}
          questionLink={(id) => taskQuestionLink(reviewLink(props.project, props.issue, current().id), id)}
          onCancel={(id) => updateReview(id, () => props.client.cancelReview(id))}
          onAnswer={(id, questionId, answer) => updateReview(id, () => props.client.answerReview(id, questionId, answer))}
          modelSetup={(failure) => {
            const missingRate = failure === "model_rate_missing";
            const path = missingRate ? budgetLink(props.project) : reviewWorkerSetupLink(props.project);
            return <a href={path} onClick={(event) => props.onFollow(event, path)}>
              {missingRate ? "Model settings" : "Configure review workers"}
            </a>;
          }}
          workerSetup={(state) => {
            const needsDevice = state === "no_online_workers";
            const path = needsDevice ? registerDevice() : devicesLink(props.project);
            return <a href={path} onClick={(event) => props.onFollow(event, path)}>
              {needsDevice ? "Register a Device" : "View Devices and workers"}
            </a>;
          }} />
        <Show when={actionError("detail")}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <ModelBudget client={props.client} project={props.project}
          view={{ kind: "review", id: current().id, phase: current().phase }} onManage={props.onFollow} />
      </>}</Show>
    </section>
    <details hidden={props.duplicate} open={composerOpen()} onToggle={(event) => setComposerOpen(event.currentTarget.open)}>
      <summary>New review</summary>
      <Show when={!draftLoading()} fallback={<p class="muted" role="status">Loading review draft…</p>}>
      <form aria-label="Submit review" onSubmit={(event) => {
        event.preventDefault();
        if (props.duplicate) return;
        const form = event.currentTarget;
        const data = new FormData(form);
        const key = draftKey();
        const submittedDraft = draft();
        void apply("submit", async () => {
          const revision = data.get("revision");
          const prompt = data.get("prompt");
          const workflow = data.get("workflow");
          const snapshot = data.get("sourceSnapshot");
          if (typeof revision !== "string" || typeof prompt !== "string") {
            throw new Error("Enter a Git revision and review instructions.");
          }
          if (typeof workflow !== "string" || workflows.loading || !workflows()?.names?.includes(workflow)) {
            throw new Error("Choose an available review workflow.");
          }
          const sourceSnapshotSha256 = typeof snapshot === "string" ? snapshot.trim() : "";
          const sourceOnly = data.has("sourceOnly");
          if ((sourceOnly || sourceSnapshotSha256) && !/^[a-f0-9]{64}$/.test(sourceSnapshotSha256)) {
            throw new Error("Enter the 64-digit SHA-256 of a registered source snapshot.");
          }
          const project = props.project;
          const issueId = props.issue;
          const outcome = prompt.trim();
          const criteria = reviewCriteria(data);
          const acceptance = criteria.length ? { criteria } : {};
          const target = { revision: revision.trim(), ...(workflow !== defaultWorkflow && { workflow }) };
          let input: ReviewTaskInput;
          if (sourceOnly) {
            input = { ...target, sourceSnapshotSha256 };
          } else {
            const file = submittedDraft?.patch;
            if (!file || file.size === 0 || file.size > 512 * 1024) {
              throw new Error("Choose a nonempty Git patch of up to 512 KiB.");
            }
            const patch = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
            input = { ...target, patch, ...(sourceSnapshotSha256 && { sourceSnapshotSha256 }) };
          }
          const task = await beginTaskRequest({ kind: "review", project, issueId, outcome, ...input, ...acceptance });
          const accepted = await props.client.submitReview({ requestId: task.requestId, project, issueId, outcome, review: input, ...acceptance });
          task.acknowledge();
          if (props.drafts.get(key) === submittedDraft) props.drafts.set(key, undefined);
          if (!disposed && props.active) chooseReview(accepted.id);
          void history.refetch();
        });
      }}>
        <Show when={props.drafts.warning()}><p class="muted" role="status">Browser storage could not save this review draft for reload.</p></Show>
        <label class="field">Workflow<select name="workflow" class="input"
          disabled={busy() || workflows.loading || !workflows()?.names?.length} required
          onChange={(event) => updateDraft({ workflow: event.currentTarget.value })}>
          <For each={workflows()?.names} fallback={<option value="">No workflow selected</option>}>{(workflow) =>
            <option value={workflow} selected={workflow === selectedWorkflow()}>
              {workflow === defaultWorkflow ? `${workflow} (default)` : workflow}
            </option>
          }</For>
        </select></label>
        <Show when={workflows.loading}><p role="status">Loading review workflows…</p></Show>
        <Show when={!workflows.loading && workflows()?.error}>{(message) => <>
          <p class="error" role="alert">{message()}</p>
          <button type="button" onClick={() => void refreshWorkflows()}>Retry loading workflows</button>
        </>}</Show>
        <Show when={!workflows.loading && workflows()?.names?.length === 0}>
          <p role="status">No review workflows are available for this project.</p>
        </Show>
        <label class="field">Git revision<input name="revision" class="input" required disabled={busy()} pattern="[a-f0-9]{40}|[a-f0-9]{64}"
          value={draft()?.revision ?? ""} onInput={(event) => updateDraft({ revision: event.currentTarget.value })} /></label>
        <label><input type="checkbox" name="sourceOnly" checked={sourceOnly()} disabled={busy()}
          onChange={(event) => updateDraft({ sourceOnly: event.currentTarget.checked })} /> Source snapshot only</label>
        <Show when={props.active && composerOpen() && selectedWorkflow()} fallback={
          <a href={registerDevice()} onClick={(event) => props.onFollow(event, registerDevice())}>Register a Device</a>
        }>{(workflow) =>
          <ReviewWorkerCoverage client={props.client} project={props.project} workflow={workflow()}
            sourceOnly={sourceOnly()} onFollow={props.onFollow} />
        }</Show>
        <div hidden={sourceOnly()}>
          <label class="field">Patch file<input name="patch" type="file" accept=".patch,.diff,text/plain"
            disabled={busy() || sourceOnly()} required={!sourceOnly() && !draft()?.patch}
            onChange={(event) => {
              const patch = event.currentTarget.files?.[0];
              if (patch) updateDraft({ patch });
              event.currentTarget.value = "";
            }} /></label>
          <Show when={draft()?.patch}>{(patch) => <div class="task-draft-files">
            <p>Selected patch <strong>{patch().name}</strong></p>
            <button type="button" disabled={busy()} onClick={() => updateDraft({ patch: undefined })}>Remove patch</button>
          </div>}</Show>
        </div>
        <label class="field">Registered source snapshot (SHA-256){sourceOnly() ? "" : " · Optional"}
          <input name="sourceSnapshot" class="input" required={sourceOnly()} disabled={busy()}
            pattern="[a-f0-9]{64}" maxlength={64} spellcheck={false}
            value={draft()?.sourceSnapshot ?? ""} onInput={(event) => updateDraft({ sourceSnapshot: event.currentTarget.value })} />
        </label>
        <label class="field">Review instructions<textarea name="prompt" rows={3} class="input" required disabled={busy()} maxlength={8192}
          value={draft()?.prompt ?? ""} onInput={(event) => updateDraft({ prompt: event.currentTarget.value })} /></label>
        <ReviewCriteriaField disabled={busy()} value={draft()?.criteria ?? ""} onInput={(criteria) => updateDraft({ criteria })} />
        <Show when={draft()}>
          <div class="task-draft-actions">
            <p class="muted">Review draft in this tab.</p>
            <button type="button" disabled={busy()} onClick={() => props.drafts.set(draftKey(), undefined)}>Discard draft</button>
          </div>
        </Show>
        <Show when={actionError("submit")}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <button class="review-action" type="submit" disabled={busy() || workflows.loading || !workflows()?.names?.length}>Submit review</button>
      </form>
      </Show>
    </details>
  </section>;
}
