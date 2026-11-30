import { Show, type JSX } from "solid-js";
import type { ImplementationDetail } from "./central-api";
import { Markdown } from "./markdown";
import { ConversationFrame } from "./patterns/conversation";
import { ReviewTimeline, type ImplementationRepair, type ImplementationReviewRound } from "./patterns/review-timeline";
import { TaskQuestionHistory } from "./task-question-history";

export function ImplementationConversation(props: {
  task: ImplementationDetail;
  canAnswer: boolean;
  busy: boolean;
  requestedQuestion?: string;
  activity: JSX.Element;
  result: JSX.Element;
  questionLink: (id: string) => string;
  onAnswer: (questionId: string, answer: string) => Promise<boolean>;
}) {
  const reviewState = () => props.task as ImplementationDetail & {
    implementationReviewRounds?: ImplementationReviewRound[];
    implementationRepair?: ImplementationRepair | null;
  };
  return <ConversationFrame class="implementation-conversation" label="Implementation conversation">
    <h3 id="implementation-conversation-title" tabIndex={-1}
      ref={(heading) => queueMicrotask(() => { if (!props.requestedQuestion) heading.focus(); })}>Conversation</h3>
    <div class="task-question-message task-question-answer"><strong>Task request</strong><Markdown source={props.task.outcome} /></div>
    <TaskQuestionHistory kind="implementation" taskId={props.task.id} history={props.task.clarifications ?? []}
      pending={props.task.question} requested={props.requestedQuestion} questionLink={props.questionLink} busy={props.busy}
      canAnswer={props.canAnswer} answerPending={props.task.answerPending} onAnswer={props.onAnswer} />
    <Show when={reviewState().implementationReviewRounds?.length ? reviewState().implementationReviewRounds : undefined}>{(rounds) =>
      <ReviewTimeline heading="h4" rounds={rounds()} repair={reviewState().implementationRepair} />
    }</Show>
    {props.activity}
    {props.result}
  </ConversationFrame>;
}
