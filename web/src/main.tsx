import { TextField } from "@kobalte/core/text-field";
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { render } from "solid-js/web";
import { createStore, reconcile } from "solid-js/store";
import { errorMessage, isTerminal, requestRun, RunRequestError, type Run } from "./api";
import { InventoryPanel, type Inventory } from "./inventory";
import { entityLink, readRoute, reviewLink, runLink, sections } from "./routes";
import { NewIssue } from "./new-issue";
import { ReviewRun } from "./review-run";
import { SessionDetail } from "./session-detail";
import { beginTaskRequest } from "./task-requests";
import "./styles.css";

const taskPath = (id: string) => `/v1/tasks/${encodeURIComponent(id)}`;

function App() {
  const [route, setRoute] = createSignal(readRoute(new URL(window.location.href)));
  const section = () => route().view;
  const query = () => route().query;
  const [inventory, setInventory] = createStore<Inventory>({
    project: "", issues: [], runs: [], devices: [], workers: [], profiles: [], sessions: [], toolCalls: [],
  });
  const [inventoryLoaded, setInventoryLoaded] = createSignal(false);
  const [inventoryError, setInventoryError] = createSignal("");
  const issueId = () => query().get("issue") ?? "";
  const [refreshVersion, setRefreshVersion] = createSignal(0);

  function refreshVisiblePage() {
    if (document.visibilityState === "visible") setRefreshVersion((version) => version + 1);
  }

  document.addEventListener("visibilitychange", refreshVisiblePage);
  onCleanup(() => document.removeEventListener("visibilitychange", refreshVisiblePage));

  function focusPage() {
    queueMicrotask(() => {
      const heading = document.querySelector<HTMLElement>("main h1");
      heading?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    });
  }

  function navigate(path: string) {
    window.history.pushState(null, "", path);
    setRoute(readRoute(new URL(window.location.href)));
    focusPage();
  }

  createEffect(() => {
    refreshVersion();
    const view = section();
    if (view === "new-issue" || view === "not-found") return;
    if (view === "review" && (!issueId() || query().has("run"))) return;
    const controller = new AbortController();
    let timer: number | undefined;
    async function refresh() {
      let interval = 3_000;
      try {
        const response = await fetch("/api/inventory", {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) throw new Error("Could not load the workspace records.");
        const records: Inventory = await response.json();
        if (!controller.signal.aborted) {
          if (records.runs.some(({ phase }) => phase === "queued" || phase === "delegated" || phase === "reviewed")) {
            interval = 750;
          }
          const { workers, ...collections } = records;
          setInventory(reconcile({ ...collections, toolCalls: collections.toolCalls ?? [], workers: inventory.workers }, { key: "id" }));
          setInventory("workers", reconcile(
            workers.map((worker) => ({ ...worker, key: JSON.stringify([worker.deviceId, worker.id]) })),
            { key: "key" },
          ));
          setInventoryLoaded(true);
          setInventoryError("");
        }
      } catch (error) {
        if (!controller.signal.aborted) setInventoryError(errorMessage(error, "Could not load the workspace records."));
      }
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, interval);
    }
    void refresh();
    onCleanup(() => {
      controller.abort();
      window.clearTimeout(timer);
    });
  });
  const [draftPrompt, setDraftPrompt] = createSignal<string>();
  const prompt = () => {
    const draft = draftPrompt();
    if (draft !== undefined) return draft;
    const issue = inventory.issues.find((entry) => entry.id === issueId());
    if (!issue) return "";
    const requirements = issue.acceptedRequirements;
    const criteria = requirements?.criteria ?? issue.criteria;
    return [
      requirements?.goal ?? (issue.goal || issue.title),
      requirements?.scope && `Scope:\n${requirements.scope}`,
      criteria && `Completion criteria:\n${criteria}`,
    ].filter(Boolean).join("\n\n");
  };
  const [runId, setRunId] = createSignal(query().get("run"));
  const [run, setRun] = createSignal<Run>();
  const [submitting, setSubmitting] = createSignal(false);
  const [formError, setFormError] = createSignal("");
  const [statusError, setStatusError] = createSignal("");
  const viewingSession = () => section() === "sessions" && !!query().get("session");
  const refinementSession = () => inventory.sessions.find((session) => !session.runId && session.id === query().get("session"));
  const selectedSession = () => {
    const current = run();
    const id = query().get("session");
    return refinementSession()?.execution ?? [current?.plan, current?.finalTurn, ...(current?.implementationSessions ?? []), ...(current?.results?.map(({ result }) => result) ?? [])]
      .find((session) => session?.sessionId === id);
  };
  const readLocation = () => {
    const next = readRoute(new URL(window.location.href));
    setRun(undefined);
    setRunId(next.query.get("run"));
    if (next.query.get("issue") !== query().get("issue")) setDraftPrompt(undefined);
    setRoute(next);
  };
  window.addEventListener("popstate", readLocation);
  onCleanup(() => window.removeEventListener("popstate", readLocation));

  createEffect(() => {
    refreshVersion();
    const id = runId();
    setStatusError("");
    if (!id) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const poll = async () => {
      try {
        const current = await requestRun(taskPath(id), {
          signal: controller.signal,
          cache: "no-store",
        });
        if (controller.signal.aborted) return;
        setRun(current);
        setStatusError("");
        if (isTerminal(current.phase)) return;
      } catch (error) {
        if (controller.signal.aborted) return;
        setStatusError(errorMessage(error, "Could not retrieve run progress."));
        if (error instanceof RunRequestError && error.status === 404) return;
      }
      timer = window.setTimeout(poll, 750);
    };
    void poll();
    onCleanup(() => {
      controller.abort();
      window.clearTimeout(timer);
    });
  });

  const [cancelling, setCancelling] = createSignal(false);

  async function cancelRun(id: string) {
    if (cancelling()) return;
    setCancelling(true);
    try {
      const cancelled = await requestRun(`${taskPath(id)}/cancel`, { method: "POST" });
      if (runId() === id) {
        setRun(cancelled);
        setStatusError("");
        setRefreshVersion((version) => version + 1);
      }
    } catch (error) {
      if (runId() === id) setStatusError(errorMessage(error, "Could not cancel this run."));
    } finally {
      setCancelling(false);
    }
  }

  async function answerRun(id: string, questionId: string, answer: string) {
    const updated = await requestRun(`${taskPath(id)}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ questionId, answer }),
    });
    if (runId() === id) {
      setRun(updated);
      setStatusError("");
      setRefreshVersion((version) => version + 1);
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (submitting()) return;
    const outcome = prompt().trim();
    if (!outcome) {
      setFormError("Describe the expected outcome.");
      return;
    }
    const issue = issueId();
    const project = inventory.project;
    if (issue && !project) {
      setFormError("The project is still loading.");
      return;
    }
    setSubmitting(true);
    setFormError("");
    try {
      const task = issue ? await beginTaskRequest({ kind: "implementation", project, issueId: issue, outcome }) : undefined;
      const submitted = await requestRun(issue ? "/v1/tasks" : "/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(task
          ? { project, issueId: issue, outcome, requestId: task.requestId }
          : { prompt: outcome }),
      });
      task?.acknowledge();
      window.history.pushState(null, "", runLink(submitted.id));
      setRoute(readRoute(new URL(window.location.href)));
      setRun(submitted);
      setRunId(submitted.id);
      focusPage();
    } catch (error) {
      setFormError(errorMessage(error, "Could not submit the review."));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div class="console-shell">
      <a class="skip-link" href="#main-content">Skip to content</a>
      <aside class="console-sidebar" aria-label="Workspace navigation">
        <a class="brand" href="/" aria-label="pika-pi issues"><span class="brand-mark" aria-hidden="true">π</span> pika-pi</a>
        <a class="review-action nav-action" href="/issues/new" aria-current={section() === "new-issue" ? "page" : undefined}>New issue</a>
        <nav class="workspace-nav" aria-label="Workspace">
          <For each={[
            { label: "Work", items: ["issues", "runs", "sessions"] as const },
            { label: "Runtime", items: ["agents", "toolCalls", "devices", "workers", "profiles"] as const },
          ]}>{(group) =>
            <div class="nav-group" aria-label={group.label} role="group">
              <span class="nav-label">{group.label}</span>
              <For each={group.items}>{(item) =>
                <a href={entityLink(item)} aria-current={section() === item || (item === "runs" && section() === "review" && !!runId()) ? "page" : undefined}>{sections[item]}</a>
              }</For>
            </div>
          }</For>
        </nav>
      </aside>
      <main class="page" id="main-content" tabindex={-1}>
        <Show when={section() === "not-found"}>
          <div class="page-heading">
            <h1 tabindex={-1}>Page not found</h1>
            <a class="back-link" href={entityLink("issues")}>‹ Issues</a>
          </div>
        </Show>
        <Show when={section() === "new-issue"}>
          <NewIssue onCreated={(id) => navigate(entityLink("issues", { issue: id }))} />
        </Show>
        <Show when={viewingSession()}>
          <Show when={selectedSession()} fallback={
            <div class="page-heading">
              <a class="back-link" href={entityLink("sessions")}>‹ Sessions</a>
              <h1 tabindex={-1}>Session detail</h1>
              <p>{statusError() || (run() || (!runId() && inventoryLoaded()) ? "Session unavailable." : "Loading session…")}</p>
            </div>
          }>{(session) => <SessionDetail run={run()} issueId={refinementSession()?.issueId} session={session()} toolId={query().get("tool")} />}</Show>
        </Show>
        <Show when={section() !== "review" && section() !== "new-issue" && section() !== "not-found" && !viewingSession()}>
          <InventoryPanel section={section() as keyof typeof sections} inventory={inventoryLoaded() ? inventory : undefined} error={inventoryError()}
            query={query()}
            updateIssue={(saved) => setInventory("issues", (issue) => issue.id === saved.id, (issue) => ({
              ...issue, ...saved, phase: issue.phase, latestRunId: issue.latestRunId, runCount: issue.runCount,
            }))}
            followUp={(issue) => {
              setRun(undefined);
              setRunId(null);
              setFormError("");
              setDraftPrompt(undefined);
              navigate(reviewLink(issue.id));
            }} />
        </Show>
        <Show when={section() === "review"}>
          <Show when={!runId()} fallback={
            <ReviewRun run={run()} error={statusError()} cancelling={cancelling()} onCancel={cancelRun} onAnswer={answerRun} />
          }>
            <div class="page-heading">
              <h1 tabindex={-1}>{issueId() ? "Run issue" : "Review patch"}</h1>
              <p>{issueId()
                ? "Describe what to implement. pika-pi will apply changes after independent review."
                : "Describe what to verify in the registered project’s Git changes."}</p>
            </div>
            <section class="card review-form" aria-label="Review submission">
              <form onSubmit={submit}>
                <Show when={issueId()}>
                  <div class="follow-up">
                    <a href={entityLink("issues", { issue: issueId() })}>View issue</a>
                  </div>
                </Show>
                <TextField class="field" value={prompt()} onChange={setDraftPrompt} required>
                  <TextField.Label>Task instructions</TextField.Label>
                  <TextField.TextArea class="input" rows={3} placeholder="Describe what changed and what reviewers should verify." />
                </TextField>
                <Show when={formError()}><p class="error" role="alert">{formError()}</p></Show>
                <div class="form-footer">
                  <button type="submit" disabled={submitting()}>
                    {submitting() ? "Submitting…" : "Start run"}
                  </button>
                </div>
              </form>
            </section>
          </Show>
        </Show>
      </main>
    </div>
  );
}

render(() => <App />, document.getElementById("app")!);
