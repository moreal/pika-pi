export type CollectionState =
  | { kind: "ready" }
  | { kind: "loading"; label?: string }
  | { kind: "empty"; label: string }
  | { kind: "error"; label: string; stale?: boolean };

export function collectionMessage(state: CollectionState): string {
  switch (state.kind) {
    case "ready": return "";
    case "loading": return state.label ?? "Loading records…";
    case "empty":
    case "error": return state.label;
  }
}

export type ToolCallState = "running" | "succeeded" | "failed";

export function toolCallSummary(tool: { name: string; state: ToolCallState; durationMs?: number }): string {
  const stateLabel = tool.state === "running" ? "Running" : tool.state === "succeeded" ? "Succeeded" : "Failed";
  const duration = tool.durationMs === undefined ? "" : ` · ${tool.durationMs.toLocaleString("en-US")} ms`;
  return `${tool.name} · ${stateLabel}${duration}`;
}

export type ConversationEntry =
  | { kind: "message"; id: string; role: "user" | "assistant" | "system"; label: string; content: string; timestamp?: string }
  | { kind: "tool"; id: string; name: string; state: ToolCallState; durationMs?: number; summary: string; request?: string; response?: string };
