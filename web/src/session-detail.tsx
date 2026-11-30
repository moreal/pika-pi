import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { Run, Session, Span, ToolEvent } from "./api";
import { Markdown } from "./markdown";
import { ToolCall as ToolCallPattern } from "./patterns/tool-call";

import { entityLink, runLink, sessionLink } from "./routes";
import { TraceReference } from "./trace-reference";

function spanTime(span: Span) {
  return `${span.durationMs.toLocaleString(undefined, { maximumFractionDigits: 2 })} ms`;
}

function SpanDetail(props: { span: Span }) {
  return <dl class="trace-fields">
    <dt>Trace ID</dt><dd><TraceReference id={props.span.traceId} /></dd>
    <dt>Span ID</dt><dd>{props.span.spanId}</dd>
    <Show when={props.span.parentSpanId}>{(parent) => <><dt>Parent span</dt><dd>{parent()}</dd></>}</Show>
    <dt>Started</dt><dd>{new Date(props.span.startedAtMs).toLocaleString()}</dd>
    <dt>Duration</dt><dd>{spanTime(props.span)}</dd>
  </dl>;
}

function ToolCall(props: {
  event: ToolEvent;
  link: string;
  expanded: boolean;
  focusLinkedCall: (link: string) => boolean;
  child?: { id: string; name: string; runId: string };
}) {
  const payload = (data: unknown) => JSON.stringify(data, null, 2) ?? "Unavailable";
  let summary!: HTMLElement;
  onMount(() => {
    if (!props.expanded) return;
    const frame = requestAnimationFrame(() => {
      if (!props.focusLinkedCall(props.link)) return;
      summary.focus({ preventScroll: true });
      summary.scrollIntoView({ block: "start" });
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  return <ToolCallPattern name={props.event.name} state={props.event.ok ? "succeeded" : "failed"}
    durationMs={props.event.span.durationMs} summary={props.event.ok ? "Tool call completed." : "Tool call failed."}
    request={payload(props.event.request)} response={payload(props.event.response)} defaultOpen={props.expanded}
    summaryRef={(element) => { summary = element; }}>
    <div class="tool-detail pattern-tool-links">
      <a href={props.link}>Link to this tool call</a>
      <Show when={props.child}>{(child) =>
        <a href={sessionLink(child().runId, child().id)}>Open {child().name} subagent session</a>
      }</Show>
      <details><summary>Tool span</summary><SpanDetail span={props.event.span} /></details>
    </div>
  </ToolCallPattern>;
}

type SessionMessage = NonNullable<Session["messages"]>[number];
type ConversationEntry =
  | { kind: "message"; message: SessionMessage }
  | { kind: "tool"; event: ToolEvent };

function conversationEntries(session: Session) {
  const calls = new Map((session.toolEvents ?? []).map((event) => [event.id, event]));
  const entries = new Map<string, ConversationEntry>();
  session.messages?.forEach((message, index) => {
    const callId = message.toolCallId;
    const event = callId === undefined ? undefined : calls.get(callId);
    if (event) {
      const key = `tool:${event.id}`;
      entries.set(key, { kind: "tool", event });
    } else {
      entries.set(`message:${index}`, { kind: "message", message });
    }
  });
  for (const event of calls.values()) {
    entries.set(`tool:${event.id}`, { kind: "tool", event });
  }
  return entries;
}

export function SessionDetail(props: { run?: Run; issueId?: string | null; toolId?: string | null; session: Session }) {
  const isPlan = () => props.run?.plan?.sessionId === props.session.sessionId;
  const isSynthesis = () => props.run?.finalTurn?.sessionId === props.session.sessionId;
  const workers = () => props.run?.results ?? [];
  const worker = () => workers().find(({ result }) => result.sessionId === props.session.sessionId);
  const implementationSession = () => props.run?.implementationSessions?.find((session) => session.sessionId === props.session.sessionId);
  const role = () => implementationSession()?.profile ?? (!props.run ? "Orchestrator · Refinement" : isPlan() ? "Orchestrator · Planning" : isSynthesis() ? "Orchestrator · Synthesis" :
    `Subagent · ${worker()?.result.report.profile ?? "Review"}`);
  const entries = createMemo(() => conversationEntries(props.session));
  const [filter, setFilter] = createSignal("all");
  let focusedLink: string | undefined;
  const focusLinkedCall = (link: string) => {
    if (focusedLink === link) return false;
    focusedLink = link;
    return true;
  };
  const visibleEntries = createMemo(() =>
    Array.from(entries()).filter(([, entry]) => {
      switch (filter()) {
        case "messages": return entry.kind === "message";
        case "tools": return entry.kind === "tool";
        case "failed": return entry.kind === "tool" && !entry.event.ok;
        default: return true;
      }
    }).map(([id]) => id),
  );
  const toolEntry = (entry: ConversationEntry | undefined) => entry?.kind === "tool" ? entry.event : undefined;
  const messageEntry = (entry: ConversationEntry | undefined) => entry?.kind === "message" ? entry.message : undefined;
  const child = (event: ToolEvent) => {
    const match = workers().find(({ result }) => result.span?.parentSpanId === event.span.spanId);
    return match && props.run ? { id: match.result.sessionId, name: match.result.report.profile, runId: props.run.id } : undefined;
  };
  return <>
    <header class="page-heading">
      <a class="back-link" href={sessionLink(props.run?.id ?? null)}>‹ Sessions</a>
      <h1 tabindex={-1}>Session detail</h1>
      <p>{role()}</p>
    </header>
    <div class="session-layout">
      <section class="card conversation-card" aria-labelledby="conversation-title">
        <div class="card-header"><h2 id="conversation-title">Conversation</h2></div>
        <div class="session-detail">
          <Show when={!implementationSession() && !props.session.toolEvents}><p class="muted">This earlier record contains a summary only. Tool payloads and spans were not recorded.</p></Show>
          <Show when={props.toolId && !entries().has(`tool:${props.toolId}`)}>
            <p role="status" class="muted">This tool call is unavailable in the session.</p>
          </Show>
          <Show when={entries().size} fallback={<p class="muted">No recorded messages or tool calls.</p>}>
            <label class="session-filter">Show
              <select class="input" value={filter()} onChange={(event) => setFilter(event.currentTarget.value)}>
                <option value="all">All entries</option>
                <option value="messages">Messages</option>
                <option value="tools">Tool calls</option>
                <option value="failed">Failed tool calls</option>
              </select>
            </label>
            <ol class="session-messages">
              <For each={visibleEntries()}>{(id) => <li>
                <Show when={messageEntry(entries().get(id))}>{(message) =>
                  <><strong class="phase">{message().role}</strong>
                    <Show when={message().role !== "tool"} fallback={<p>{message().text}</p>}>
                      <Markdown source={message().text} />
                    </Show>
                  </>}
                </Show>
                <Show when={toolEntry(entries().get(id))}>{(event) =>
                  <ToolCall event={event()} child={child(event())} expanded={event().id === props.toolId} focusLinkedCall={focusLinkedCall}
                    link={sessionLink(props.run?.id ?? null, props.session.sessionId, event().id)} />}
                </Show>
              </li>}</For>
            </ol>
            <Show when={!visibleEntries().length}><p role="status" class="muted">No entries match this filter.</p></Show>
          </Show>
        </div>
      </section>
      <aside class="card session-meta" aria-label="Session information">
        <div class="card-header"><h2>Execution</h2></div>
        <div class="session-detail">
          <div class="entity-links">
            <Show when={props.run}>{(run) => <>
              <a href={runLink(run().id)}>Open run</a>
              <Show when={!isPlan() && run().plan}>{(plan) =>
                <a href={sessionLink(run().id, plan().sessionId)}>Parent orchestrator</a>
              }</Show>
            </>}</Show>
            <Show when={props.issueId}>{(issue) =>
              <a href={entityLink("issues", { issue: issue() })}>Open issue</a>
            }</Show>
            <a href={entityLink("toolCalls", { session: props.session.sessionId })}>Tool calls</a>
          </div>
          <Show when={props.session.span}>{(span) => <SpanDetail span={span()} />}</Show>
          <Show when={(isPlan() || isSynthesis()) && workers().length}>
            <h3>Subagents</h3>
            <ul class="subagent-list"><For each={workers()}>{(entry) =>
              <li><a href={sessionLink(props.run?.id ?? null, entry.result.sessionId)}>{entry.result.report.profile}</a>
                <span class="muted">{entry.workerId} · {entry.deviceId}</span></li>
            }</For></ul>
          </Show>
        </div>
      </aside>
    </div>
  </>;
}
