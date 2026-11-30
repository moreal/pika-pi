import { createEffect, createMemo, For, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { CopyLink } from "./copy-link";
import type { TaskQuestion } from "./issue-reviews";
import { Markdown } from "./markdown";
import { TaskAnswerForm } from "./task-answer-form";

export type TaskQuestionTurn = {
  id: string;
  question: string | null;
  reason: string | null;
  answer: string | null;
};

export function TaskQuestionHistory(props: {
  kind: "review" | "implementation";
  taskId: string;
  history: readonly TaskQuestionTurn[];
  pending?: TaskQuestion | null;
  requested?: string;
  questionLink?: (id: string) => string;
  busy: boolean;
  canAnswer: boolean;
  answerPending?: boolean | null;
  onAnswer: (questionId: string, answer: string) => Promise<boolean>;
}) {
  let list: HTMLOListElement | undefined;
  const turns = createMemo(() => {
    const current = props.pending;
    return current && !props.history.some(({ id }) => id === current.id)
      ? [...props.history, { ...current, answer: null }]
      : props.history;
  });
  const [snapshot, setSnapshot] = createStore<{ turns: TaskQuestionTurn[] }>({ turns: [] });
  createEffect(() => setSnapshot("turns", reconcile([...turns()])));
  const target = createMemo(() => {
    const requested = props.requested;
    return requested && turns().some(({ id }) => id === requested) ? requested : undefined;
  });
  createEffect(() => {
    const selected = target();
    if (!selected) return;
    queueMicrotask(() => {
      if (target() !== selected || !list?.isConnected) return;
      const element = Array.from(list.children).find((row): row is HTMLElement =>
        row instanceof HTMLElement && row.dataset.questionId === selected);
      element?.focus();
    });
  });

  return <>
    <Show when={props.requested && !target()}>
      <p role="status" class="muted">The linked question is unavailable on this task.</p>
    </Show>
    <Show when={snapshot.turns.length}>
      <ol class="task-question-history" aria-label="Questions and answers" ref={list}>
        <For each={snapshot.turns}>{(turn) => {
          let row!: HTMLLIElement;
          async function answer(text: string) {
            const hadFocus = row.contains(document.activeElement);
            const saved = await props.onAnswer(turn.id, text);
            if (saved && hadFocus && row.isConnected && (document.activeElement === document.body || row.contains(document.activeElement))) row.focus();
            return saved;
          }
          return <li ref={row} tabindex={-1} data-question-id={turn.id} data-linked={target() === turn.id ? "" : undefined}>
            <Show when={turn.question}>{(question) => <div class="task-question-message">
              <div class="task-question-heading">
                <strong>{props.kind === "implementation" ? "Project operator" : "Review coordinator"}</strong>
                <Show when={props.questionLink?.(turn.id)}>{(path) => <CopyLink path={path()} label="Copy question link" />}</Show>
              </div>
              <Markdown source={question()} />
              <Show when={turn.reason}>{(reason) => <p class="muted">{reason()}</p>}</Show>
            </div>}</Show>
            <Show when={turn.answer}>{(response) => <div class="task-question-message task-question-answer">
              <div class="task-question-heading">
                <strong>{turn.question === null ? "Earlier answer" : "Answer"}</strong>
                <Show when={turn.question === null && props.questionLink?.(turn.id)}>{(path) => <CopyLink path={path()} label="Copy question link" />}</Show>
              </div>
              <Markdown source={response()} />
            </div>}</Show>
            <Show when={props.canAnswer && props.pending?.id === turn.id}>
              <Show when={turn.answer === null && !props.answerPending}
                fallback={<p role="status" class="muted">Answer saved. Waiting for the executor to resume.</p>}>
                <TaskAnswerForm label={`Answer ${props.kind} question`} busy={props.busy} kind={props.kind}
                  taskId={props.taskId} questionId={turn.id} onAnswer={answer} />
              </Show>
            </Show>
          </li>;
        }}</For>
      </ol>
    </Show>
  </>;
}
