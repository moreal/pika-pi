import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import { errorMessage } from "./api";
import type {
  CentralClient, ImplementationAttempt, ImplementationDetail, ImplementationPreparationSpan,
  ImplementationToolEvent, ImplementationToolSpan, TimedImplementationStep,
} from "./central-api";
import { DataTable, numericColumn, StatusLabel, textColumn } from "./data-table";
import { visibleProgress } from "./implementation-progress-model";
import { ImplementationReviewRoster } from "./implementation-review-roster";

type EventPage = Awaited<ReturnType<CentralClient["implementationEvents"]>>;
type ProgressEvent = EventPage["events"][number];
type Attempt = Extract<ProgressEvent, { kind: "implementation_attempt" }>["attempt"];
type SessionLink = (id: string) => { href: string; onClick: (event: MouseEvent) => void };

const pageSize = 100;
const pagesPerRefresh = 4;
const visibleMilestones = 12;
const roleLabels: Record<Attempt["role"], string> = {
  operator: "Project operator",
  implementation: "Implementation",
  correctness: "Correctness review",
  tests: "Test coverage review",
};
const attemptLabels = {
  running: { phase: "running", label: "Running" },
  succeeded: { phase: "completed", label: "Succeeded" },
  failed: { phase: "failed", label: "Failed" },
  interrupted: { phase: "cancelled", label: "Interrupted" },
  cancelled: { phase: "cancelled", label: "Cancelled" },
} satisfies Record<Attempt["state"], { phase: string; label: string }>;
const toolLabels: Record<ImplementationToolSpan["name"], string> = {
  read: "Read", write: "Write", edit: "Edit", command: "Command", webfetch: "WebFetch",
};
const preparationLabels: Record<ImplementationPreparationSpan["name"], string> = {
  checkout: "Prepare checkout",
  apply_review_patch: "Apply patch for review",
};

function Timestamp(props: { ms: number }) {
  const date = () => new Date(props.ms);
  return <time datetime={date().toISOString()}>{date().toLocaleString()}</time>;
}

export function ActiveImplementationSessions(props: {
  sessions: NonNullable<ImplementationDetail["activeSessions"]>;
  link: SessionLink;
}) {
  const sessions = createMemo(() => new Map(props.sessions.map((session) => [session.sessionId, session])));
  return <section aria-labelledby="active-implementation-sessions">
    <h3 id="active-implementation-sessions">Active execution sessions</h3>
    <ul class="central-review-list">
      <For each={[...sessions().keys()]}>{(id) =>
        <Show when={sessions().get(id)}>{(session) => <li>
          <a class="implementation-task-link" {...props.link(id)}>
            <span>{roleLabels[session().role]}{session().slotId && ` · ${session().slotId}`}</span>
            <Timestamp ms={session().startedAtMs} />
          </a>
        </li>}</Show>
      }</For>
    </ul>
  </section>;
}

function eventTimestamp(event: ProgressEvent) {
  if (event.kind !== "implementation_attempt") return event.createdAtMs;
  const instant = event.attempt.finishedAtMs ?? event.attempt.startedAtMs;
  return Number.isFinite(new Date(instant).getTime()) ? instant : event.createdAtMs;
}

function StepTable<Name extends string>(props: {
  label: string;
  firstColumn: string;
  steps: readonly TimedImplementationStep<Name>[];
  names: Record<Name, string>;
}) {
  return <DataTable label={props.label} columns={[
    textColumn(props.firstColumn), textColumn("Status"), textColumn("Started"), textColumn("Finished"), numericColumn("Duration"),
  ]} density="high">
    <For each={props.steps}>{(step) => <tr>
      <th scope="row">{props.names[step.name]}</th>
      <td><StatusLabel {...attemptLabels[step.state]} /></td>
      <td><Timestamp ms={step.startedAtMs} /></td>
      <td><Timestamp ms={step.finishedAtMs} /></td>
      <td class="numeric">{(step.finishedAtMs - step.startedAtMs).toLocaleString()} ms</td>
    </tr>}</For>
  </DataTable>;
}

function ToolActivity(props: { spans?: readonly ImplementationToolSpan[] | null; filterable?: boolean }) {
  const visibleBatch = 20;
  const ordered = createMemo(() => {
    const spans = [...(props.spans ?? [])];
    return props.filterable ? spans.reverse() : spans.sort((left, right) => left.startedAtMs - right.startedAtMs);
  });
  const [toolName, setToolName] = createSignal("");
  const [failedOnly, setFailedOnly] = createSignal(false);
  const [limit, setLimit] = createSignal(visibleBatch);
  const matching = createMemo(() => ordered().filter((tool) =>
    (!toolName() || tool.name === toolName()) && (!failedOnly() || tool.state === "failed")));
  const visible = () => props.filterable ? matching().slice(0, limit()) : matching();
  return <div class="central-tool-activity">
    <Show when={ordered().length} fallback={<p class="muted">No tool activity recorded.</p>}>
      <Show when={props.filterable}>
        <div class="issue-list-actions">
          <label class="field">Tool
            <select class="input" value={toolName()} onChange={(event) => { setToolName(event.currentTarget.value); setLimit(visibleBatch); }}>
              <option value="">All tools</option>
              <For each={Object.entries(toolLabels)}>{([name, label]) =>
                <option value={name}>{label}</option>
              }</For>
            </select>
          </label>
          <label><input type="checkbox" checked={failedOnly()}
            onChange={(event) => { setFailedOnly(event.currentTarget.checked); setLimit(visibleBatch); }} /> Failed calls only</label>
        </div>
      </Show>
      <Show when={visible().length} fallback={<p class="muted">No tool calls match these filters.</p>}>
        <StepTable label="Tool activity" firstColumn="Tool" steps={visible()} names={toolLabels} />
        <Show when={props.filterable && matching().length > limit()}>
          <button type="button" onClick={() => setLimit((current) => current + visibleBatch)}>Show earlier tool calls</button>
        </Show>
      </Show>
    </Show>
  </div>;
}

export function ImplementationSession(props: {
  client: CentralClient;
  task: ImplementationDetail;
  sessionId: string;
  link: SessionLink;
}) {
  type Page = Awaited<ReturnType<CentralClient["implementationSession"]>>;
  type Session = { attempt: Page["attempt"]; tools: ImplementationToolEvent[]; more: boolean; error?: string };
  const sessionMayStart = () => props.task.state === "queued" || props.task.state === "running" || props.task.state === "waiting";
  const taskState = () => sessionMayStart() ? "active" : "terminal";
  const [result, { refetch }] = createResource<Session, ReturnType<typeof taskState>>(taskState, async (stage, { value }) => {
    let attempt = value?.attempt ?? null;
    let tools = value?.tools ?? [];
    let more = value?.more ?? false;
    const { id, project, issueId } = props.task;
    try {
      for (let index = 0; index < pagesPerRefresh; index++) {
        const page = await props.client.implementationSession(id, props.sessionId, { project, issueId }, tools.at(-1)?.cursor ?? 0);
        attempt = page.attempt;
        if (page.toolEvents.length) tools = [...tools, ...page.toolEvents];
        more = page.nextToolCursor !== null;
        if (!more || taskState() !== stage || document.hidden) break;
      }
      return { attempt, tools, more };
    } catch (cause) {
      return { attempt, tools, more, error: errorMessage(cause, "Could not load execution session.") };
    }
  });
  const recorded = () => props.task.implementationSpans?.find((attempt) => attempt.sessionId === props.sessionId);
  const attempt = () => result()?.attempt ?? recorded();
  const tools = () => {
    const durable = result()?.tools;
    if (durable?.length) return durable;
    const final = recorded()?.toolSpans;
    return final?.length ? final : result()?.attempt?.toolSpans;
  };
  const refresh = () => {
    const current = attempt();
    if (!document.hidden && !result.loading && (result()?.more || (current ? current.state === "running" : sessionMayStart()))) void refetch();
  };
  const timer = window.setInterval(refresh, 2_500);
  document.addEventListener("visibilitychange", refresh);
  onCleanup(() => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", refresh);
  });
  return <>
    <Show when={result()?.error}>{(message) =>
      <p class="error" role="alert">{message()} <button type="button" onClick={() => void refetch()}>Retry</button></p>
    }</Show>
    <Show when={result.loading && !attempt() && (!result() || !sessionMayStart())}><p role="status">Loading execution session…</p></Show>
    <Show when={result() && !result()?.error && !attempt() && (!result.loading || sessionMayStart())}>
      <p role="status">{sessionMayStart() ? "Waiting for this execution session to be recorded." :
        "No execution session with this ID was recorded for this task."}</p>
    </Show>
    <Show when={attempt()}>{(current) => <>
    <dl class="metadata">
      <dt>Role</dt><dd>{roleLabels[current().role]}</dd>
      <dt>Session ID</dt><dd>{current().sessionId}</dd>
      <dt>Status</dt><dd><StatusLabel {...attemptLabels[current().state]} /></dd>
      <dt>Started</dt><dd><Timestamp ms={current().startedAtMs} /></dd>
      <Show when={current().finishedAtMs !== null ? current().finishedAtMs : undefined}>{(end) =>
        <><dt>Finished</dt><dd><Timestamp ms={end()} /></dd></>
      }</Show>
      <Show when={result()?.attempt?.retryOf}>{(id) =>
        <><dt>Retry of</dt><dd><a {...props.link(id())}>{id()}</a></dd></>
      }</Show>
    </dl>
    <Show when={recorded()?.preparationSpans}>{(steps) =>
      <Show when={steps().length}>
        <h3>Execution preparation</h3>
        <StepTable label="Preparation steps" firstColumn="Step"
          steps={[...steps()].sort((left, right) => left.startedAtMs - right.startedAtMs)} names={preparationLabels} />
      </Show>
    }</Show>
    <h3>Recorded tool activity</h3>
    <Show when={result()?.more && !result()?.error}><p class="muted" role="status">Loading remaining tool calls…</p></Show>
    <Show when={current().state !== "running" || tools()?.length}
      fallback={<p class="muted">Waiting for the first tool call to finish.</p>}>
      <ToolActivity spans={tools()} filterable />
    </Show>
    </>}</Show>
  </>;
}

export function ImplementationAttempts(props: {
  task: ImplementationDetail;
  sessionLink: (id: string) => string;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  return <>
    <Show when={props.task.implementationReviewPlan}>{(plan) =>
      <ImplementationReviewRoster plan={plan()} reviews={props.task.implementationReviews}
        patchSha256={props.task.patchSha256} finished={["succeeded", "failed", "cancelled"].includes(props.task.state)} />
    }</Show>
    <Show when={props.task.implementationSpans?.length}>
      <details>
        <summary>Execution attempts ({props.task.implementationSpans?.length})</summary>
        <DataTable label="Implementation execution attempts" columns={[
          textColumn("Role"), textColumn("Session"), textColumn("Status"), textColumn("Started"), textColumn("Finished"),
        ]} density="high">
          <For each={props.task.implementationSpans}>{(attempt) =>
            <tr>
              <th scope="row">{roleLabels[attempt.role]}</th>
              <td><a href={props.sessionLink(attempt.sessionId)} onClick={(event) => props.onFollow(event, props.sessionLink(attempt.sessionId))}>
                <code>{attempt.sessionId}</code>
              </a></td>
              <td><StatusLabel {...attemptLabels[attempt.state]} /></td>
              <td><Timestamp ms={attempt.startedAtMs} /></td>
              <td><Timestamp ms={attempt.finishedAtMs} /></td>
            </tr>
          }</For>
        </DataTable>
      </details>
    </Show>
    <Show when={props.task.implementationReviews?.length}>
      <details>
        <summary>Independent reviews ({props.task.implementationReviews?.length})</summary>
        <div class="findings">
          <For each={props.task.implementationReviews}>{(review) =>
            <article class="finding">
              <h4>{roleLabels[review.focus]} · {review.approved ? "Approved" : "Changes requested"}</h4>
              <p class="central-copy">{review.reason}</p>
              <dl class="metadata">
                <Show when={review.workflow !== undefined ? review : undefined}>{(assignment) => <>
                  <dt>Workflow</dt><dd><code>{assignment().workflow}</code></dd>
                  <dt>Slot</dt><dd><code>{assignment().slot}</code></dd>
                  <dt>Session ID</dt><dd><code>{assignment().sessionId}</code></dd>
                </>}</Show>
                <dt>Patch SHA-256</dt><dd><code>{review.patchSha256}</code></dd>
              </dl>
            </article>
          }</For>
        </div>
      </details>
    </Show>
  </>;
}

function eventContent(event: ProgressEvent, executionAttempts: () => readonly ImplementationAttempt[] | undefined, sessionLink?: SessionLink) {
  switch (event.kind) {
    case "answer_accepted": return <span>Answer accepted</span>;
    case "cancellation_requested": return <span>Cancellation requested</span>;
    case "review_progress": return <>
      <span>Review progress</span>
      <span>{event.resultsCompleted} completed · {event.resultsFailed} failed</span>
    </>;
    case "verification_progress": return <>
      <span>Verification</span>
      <span>{event.verification.id} · {event.verification.status.replaceAll("_", " ")}</span>
    </>;
    case "implementation_attempt": {
      const attempt = event.attempt;
      return <>
        <span>{roleLabels[attempt.role]}<Show when={attempt.slotId}>{(slot) => <> · {slot()}</>}</Show></span>
        <StatusLabel {...attemptLabels[attempt.state]} />
        <details class="central-progress-session">
          <summary>{attempt.state === "running" && attempt.retryOf ? "Retry details" : "Session details"}</summary>
          <dl class="metadata">
            <dt>Session ID</dt><dd><Show when={sessionLink} fallback={<code>{attempt.sessionId}</code>}>{(link) =>
              <a {...link()(attempt.sessionId)}><code>{attempt.sessionId}</code></a>
            }</Show></dd>
            <Show when={attempt.retryOf}>{(session) => <>
              <dt>Retry of</dt><dd><code>{session()}</code></dd>
            </>}</Show>
          </dl>
          <Show when={attempt.state !== "running" && executionAttempts()}>{(spans) =>
            <ToolActivity spans={spans().find((entry) =>
              entry.sessionId === attempt.sessionId && entry.role === attempt.role)?.toolSpans} />
          }</Show>
        </details>
      </>;
    }
    default: return <span>{event.phase.replaceAll("_", " ").replace(/^./, (first) => first.toUpperCase())}</span>;
  }
}

export function ImplementationProgress<T extends ProgressEvent>(props: {
  loadPage: (cursor?: number) => Promise<{ events: T[]; finished: boolean }>;
  active?: boolean;
  initiallyOpen?: boolean;
  presentation?: "disclosure" | "thread";
  subject?: (event: T) => string;
  attempts?: readonly ImplementationAttempt[];
  sessionLink?: SessionLink;
}) {
  const [events, setEvents] = createSignal<T[]>([]);
  const [caughtUp, setCaughtUp] = createSignal(false);
  const [finished, setFinished] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const [visibleLimit, setVisibleLimit] = createSignal(visibleMilestones);
  const milestones = createMemo(() => events().filter((event) => event.kind !== "implementation_tool"));
  const thread = () => props.presentation === "thread";
  const visible = () => visibleProgress(milestones(), visibleLimit(), thread() ? "chronological" : "newest-first");
  const pageVisible = () => props.active !== false && !document.hidden;
  let disposed = false;

  async function load() {
    if (disposed || loading() || finished() || !pageVisible()) return;
    setLoading(true);
    try {
      for (let pageIndex = 0; pageIndex < pagesPerRefresh; pageIndex++) {
        const page = await props.loadPage(events().at(-1)?.cursor);
        if (disposed) return;
        if (page.events.length) setEvents((previous) => [...previous, ...page.events]);
        setError("");
        if (page.events.length < pageSize) {
          setCaughtUp(true);
          setFinished(page.finished);
          break;
        }
        if (!pageVisible()) break;
      }
    } catch (cause) {
      if (!disposed) setError(errorMessage(cause, "Could not load implementation progress."));
    } finally {
      if (!disposed) setLoading(false);
    }
  }

  const refresh = () => void load();
  createEffect(on(() => props.active, refresh));
  const timer = window.setInterval(refresh, 2500);
  document.addEventListener("visibilitychange", refresh);
  onCleanup(() => {
    disposed = true;
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", refresh);
  });

  const showEarlier = () => <Show when={visibleLimit() < milestones().length}>
    <button type="button" onClick={() => setVisibleLimit((limit) => limit + visibleMilestones)}>Show earlier events</button>
  </Show>;
  const content = () => <>
    <Show when={!caughtUp() && !error()}>
      <p class="muted" role="status">Loading progress…</p>
    </Show>
    <Show when={caughtUp() && !milestones().length && !error()}>
      <p class="muted" role="status">{finished() ? "No progress recorded." : "Waiting for the first progress update."}</p>
    </Show>
    <Show when={thread()}>{showEarlier()}</Show>
    <ol class="central-progress" role={thread() ? "log" : undefined} aria-live={thread() ? "polite" : undefined}>
      <For each={visible()}>{(event) =>
        <li>
          <Show when={props.subject}>{(subject) => <strong>{subject()(event)}</strong>}</Show>
          {eventContent(event, () => props.attempts, props.sessionLink)}
          <Timestamp ms={eventTimestamp(event)} />
        </li>
      }</For>
    </ol>
    <Show when={!thread()}>{showEarlier()}</Show>
    <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={error()}>
      <button type="button" disabled={loading()} onClick={refresh}>Retry loading progress</button>
    </Show>
  </>;
  return <Show when={thread()} fallback={<details open={props.initiallyOpen}>
    <summary>Progress timeline</summary>
    {content()}
  </details>}>
    <section class="implementation-thread-progress" aria-label="Implementation activity">
      <div class="implementation-thread-heading">
        <strong>Pi activity</strong>
        <StatusLabel phase={finished() ? "completed" : "running"} label={finished() ? "Finished" : "Live"} />
      </div>
      {content()}
    </section>
  </Show>;
}
