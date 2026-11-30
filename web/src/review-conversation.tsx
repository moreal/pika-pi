import { createResource, onCleanup, Show } from "solid-js";
import { errorMessage } from "./api";
import { Markdown } from "./markdown";
import { Conversation } from "./patterns/conversation";
import type { ConversationEntry } from "./patterns/pattern-model";

export interface ReviewConversation {
  sessionId: string;
  transcript: {
    version: 1;
    messages: { role: "user" | "assistant"; text: string }[];
    truncated?: true;
  };
}

export interface ReviewAttemptRef {
  stage: string;
  generation: number;
}

export type LoadReviewConversation = (
  reviewId: string,
  attempt: ReviewAttemptRef,
  signal: AbortSignal,
) => Promise<ReviewConversation>;

function conversationEntries(conversation: ReviewConversation): ConversationEntry[] {
  return conversation.transcript.messages.map((message, index) => message.role === "user" ? {
    kind: "message",
    id: `review-message-${index}`,
    role: "user",
    label: "User",
    content: message.text,
  } : {
    kind: "message",
    id: `review-message-${index}`,
    role: "assistant",
    label: "Reviewer",
    content: message.text,
  });
}

export function ReviewConversationPanel(props: {
  id: string;
  heading: string;
  load: (signal: AbortSignal) => Promise<ReviewConversation>;
  close: () => void;
}) {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const [result, { refetch }] = createResource(async () => {
    try {
      return { conversation: await props.load(controller.signal) };
    } catch (cause) {
      return { error: errorMessage(cause, "Could not load the review conversation.") };
    }
  });
  const headingId = () => `${props.id}-heading`;
  return <section class="session-detail" id={props.id} aria-labelledby={headingId()}>
    <div class="status-row review-conversation-heading">
      <h4 class="central-copy" id={headingId()} tabIndex={-1}
        ref={(heading) => queueMicrotask(() => heading.focus())}>{props.heading}</h4>
      <button type="button" onClick={props.close}>Close conversation</button>
    </div>
    <Show when={result.loading}><p role="status">Loading conversation…</p></Show>
    <Show when={!result.loading && result()?.error}>{(message) => <>
      <p class="error" role="alert">{message()}</p>
      <button type="button" onClick={() => void refetch()}>Retry loading conversation</button>
    </>}</Show>
    <Show when={result()?.conversation}>{(conversation) => <>
      <dl class="metadata"><dt>Session ID</dt><dd><code>{conversation().sessionId}</code></dd></dl>
      <Show when={conversation().transcript.truncated}><p class="muted">This conversation reached its recording limit.</p></Show>
      <Conversation label={`${props.heading} conversation`} entries={conversationEntries(conversation())}
        renderMessage={(message) => <Markdown source={message.content} />} />
    </>}</Show>
  </section>;
}
