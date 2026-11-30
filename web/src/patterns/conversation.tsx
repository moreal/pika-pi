import { For, Match, Switch, type JSX } from "solid-js";
import { Text } from "../ui";
import type { ConversationEntry } from "./pattern-model";
import { ToolCall } from "./tool-call";

export function ConversationFrame(props: { label?: string; class?: string; children: JSX.Element }) {
  return <section class={props.class ? `pattern-conversation ${props.class}` : "pattern-conversation"}
    aria-label={props.label ?? "Conversation"}>{props.children}</section>;
}

export function Conversation(props: {
  entries: readonly ConversationEntry[];
  label?: string;
  renderMessage?: (message: Extract<ConversationEntry, { kind: "message" }>) => JSX.Element;
}) {
  return <ConversationFrame label={props.label}>
    <ol>
      <For each={props.entries}>{(entry) => <li data-kind={entry.kind}>
        <Switch>
          <Match when={entry.kind === "message" && entry}>{(message) =>
            <article class="pattern-message" data-role={message().role}>
              <header><Text as="strong" role="label">{message().label}</Text><Text role="meta" tone="secondary">{message().timestamp}</Text></header>
              <div class="pattern-message-content">{props.renderMessage?.(message()) ?? <p>{message().content}</p>}</div>
            </article>
          }</Match>
          <Match when={entry.kind === "tool" && entry}>{(tool) =>
            <ToolCall name={tool().name} state={tool().state} durationMs={tool().durationMs}
              summary={tool().summary} request={tool().request} response={tool().response} />
          }</Match>
        </Switch>
      </li>}</For>
    </ol>
  </ConversationFrame>;
}
