import { createResource, createSignal, Show } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, WorkspaceTask } from "./central-api";
import { TaskAnswerForm } from "./task-answer-form";

export function InboxTaskQuestion(props: {
  client: CentralClient;
  task: WorkspaceTask;
  onAnswered: (hadFocus: boolean) => void;
}) {
  const [opened, setOpened] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [sent, setSent] = createSignal(false);
  const [error, setError] = createSignal("");
  let panel!: HTMLDetailsElement;
  const [question, { refetch }] = createResource(opened, async () => {
    const { kind, id, project, issueId } = props.task;
    try {
      const scope = { project, issueId };
      if (kind === "review") {
        const detail = await props.client.review(id, scope);
        return { pending: detail.phase === "waiting" ? detail.question : undefined };
      }
      const detail = await props.client.implementation(id, scope);
      const waiting = detail.state === "waiting" && !detail.cancelRequested && !detail.answerPending;
      return { pending: waiting ? detail.question : undefined };
    } catch (cause) {
      return { error: errorMessage(cause, "Could not load the question.") };
    }
  });
  const pending = () => sent() ? undefined : question()?.pending;

  async function answer(questionId: string, value: string) {
    if (busy() || sent()) return false;
    const { kind, id } = props.task;
    setBusy(true);
    setError("");
    try {
      const send = kind === "review" ? props.client.answerReview : props.client.answerImplementation;
      await send(id, questionId, value);
      const hadFocus = panel.contains(document.activeElement);
      setSent(true);
      props.onAnswered(hadFocus);
      return true;
    } catch (cause) {
      setError(errorMessage(cause, "Could not send the answer."));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return <details class="inbox-task-question" ref={panel} onToggle={(event) => {
    if (event.currentTarget.open) {
      if (opened()) void refetch();
      else setOpened(true);
    }
  }}>
    <summary>Answer question</summary>
    <div class="inbox-task-question-body">
      <Show when={question.loading && !question.latest}><p role="status">Loading question…</p></Show>
      <Show when={question()?.error ?? error()}>{(message) =>
        <p class="error" role="alert">{message()} <button type="button" onClick={() => {
          setError("");
          void refetch();
        }}>Reload question</button></p>
      }</Show>
      <Show when={pending()?.id} keyed>{(id) => <>
        <strong class="central-copy">{pending()?.question}</strong>
        <p class="central-copy muted">{pending()?.reason}</p>
        <TaskAnswerForm label="Answer task question" busy={busy() || question.loading}
          kind={props.task.kind} taskId={props.task.id} questionId={id} onAnswer={(value) => answer(id, value)} />
      </>}</Show>
      <Show when={question() && !question()?.error && !question()?.pending && !sent()}>
        <p role="status">This task no longer needs an answer.</p>
      </Show>
    </div>
  </details>;
}
