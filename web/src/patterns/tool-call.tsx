import { Show, type JSX } from "solid-js";
import { Status, Text } from "../ui";
import { toolCallSummary, type ToolCallState } from "./pattern-model";

export function ToolCall(props: {
  name: string;
  state: ToolCallState;
  durationMs?: number;
  summary: string;
  request?: string;
  response?: string;
  defaultOpen?: boolean;
  summaryRef?: (element: HTMLElement) => void;
  children?: JSX.Element;
}) {
  const phase = () => props.state === "succeeded" ? "completed" : props.state === "failed" ? "failed" : "running";
  return <details class="pattern-tool-call" open={props.defaultOpen}>
    <summary ref={(element) => props.summaryRef?.(element)}>
      <span class="pattern-tool-call-title"><Text as="strong" role="label">{props.name}</Text><Status phase={phase()} label={props.state} /></span>
      <Text role="meta" tone="secondary">{toolCallSummary(props)}</Text>
    </summary>
    <div class="pattern-tool-call-body">
      <Text>{props.summary}</Text>
      <Show when={props.request}><section aria-label="Tool request"><Text as="h4" role="label">Request</Text><pre tabindex={0}><code>{props.request}</code></pre></section></Show>
      <Show when={props.response}><section aria-label="Tool response"><Text as="h4" role="label">Response</Text><pre tabindex={0}><code>{props.response}</code></pre></section></Show>
      {props.children}
    </div>
  </details>;
}
