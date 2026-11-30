import { createContext, createMemo, createSignal, createUniqueId, Show, useContext } from "solid-js";
import type { AnswerSubmission, WorkspaceDrafts } from "./task-drafts";

const TaskAnswerDrafts = createContext<WorkspaceDrafts["answer"]>();
export const TaskAnswerDraftProvider = TaskAnswerDrafts.Provider;

export function TaskAnswerForm(props: {
  label: string;
  kind: "implementation" | "review";
  taskId: string;
  questionId: string;
  busy: boolean;
  onAnswer: (answer: string) => Promise<boolean>;
}) {
  const shared = useContext(TaskAnswerDrafts);
  const [local, setLocal] = createSignal("");
  const [localSubmission, setLocalSubmission] = createSignal<AnswerSubmission>();
  const key = () => JSON.stringify([props.kind, props.taskId, props.questionId]);
  const value = () => shared ? shared.draft.get(key()) ?? "" : local();
  const submission = () => shared ? shared.submission.get(key()) : localSubmission();
  const busy = () => props.busy || submission() !== undefined;
  const errorId = createUniqueId();
  const tooLong = createMemo(() => new TextEncoder().encode(value()).length > 4096);

  function updateSubmission(key: string, state: AnswerSubmission | undefined) {
    if (shared) shared.submission.set(key, state);
    else setLocalSubmission(state);
  }

  function edit(next: string) {
    if (busy()) return;
    if (shared) shared.draft.set(key(), next || undefined);
    else setLocal(next);
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const answer = value();
    if (busy() || !answer.trim() || tooLong()) return;
    const draftKey = key();
    updateSubmission(draftKey, "sending");
    let sent = false;
    try {
      sent = await props.onAnswer(answer);
      if (sent) {
        if (shared) shared.draft.set(draftKey, undefined);
        else setLocal("");
      }
    } finally {
      updateSubmission(draftKey, sent ? "sent" : undefined);
    }
  }

  return <Show when={submission() !== "sent"} fallback={<p class="muted" role="status">Answer sent.</p>}>
    <form aria-label={props.label} onSubmit={submit}>
      <label class="field">Your answer<textarea name="answer" class="input" required rows={3} maxlength={4096}
        readOnly={busy()} value={value()} aria-invalid={tooLong() || undefined} aria-describedby={tooLong() ? errorId : undefined}
        onInput={(event) => edit(event.currentTarget.value)} onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} /></label>
      <Show when={tooLong()}><p class="error" id={errorId} role="alert">The answer exceeds 4 KiB.</p></Show>
      <button class="review-action" type="submit" disabled={busy() || !value().trim() || tooLong()}
        aria-keyshortcuts="Control+Enter Meta+Enter">{submission() === "sending" ? "Sending…" : "Send answer"}</button>
    </form>
  </Show>;
}
