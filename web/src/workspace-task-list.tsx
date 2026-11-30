import { createEffect, For, Show, type JSX } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { TaskState, WorkspaceTask } from "./central-api";
import { implementationLink, reviewLink } from "./central-routes";
import { StatusLabel } from "./data-table";

export const workspaceTaskStates: Record<TaskState, string> = {
  queued: "Queued", running: "Running", waiting: "Waiting", succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled",
};

function taskStatus(task: WorkspaceTask) {
  if (task.needsAnswer) return "Answer needed";
  if (task.cancelRequested && (task.state === "queued" || task.state === "running" || task.state === "waiting")) return "Cancelling";
  if (task.kind === "review" && task.phase === "partial") return "Partial results";
  return workspaceTaskStates[task.state];
}

export function WorkspaceTaskList(props: {
  tasks: WorkspaceTask[];
  showIssue?: boolean;
  renderQuestion?: (task: WorkspaceTask) => JSX.Element;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [snapshot, setSnapshot] = createStore({ tasks: props.tasks });
  createEffect(() => setSnapshot("tasks", reconcile(props.tasks)));
  return <ul class="work-inbox-list">
    <For each={snapshot.tasks}>{(task) => {
      const link = () => (task.kind === "review" ? reviewLink : implementationLink)(task.project, task.issueId, task.id);
      return <li>
        <a class="work-inbox-entry" href={link()} onClick={(event) => props.onFollow(event, link())}>
          <span><strong class="task-preview">{task.outcome}</strong><Show when={props.showIssue}><small>{task.projectName} / {task.issueTitle}</small></Show></span>
          <span class="work-inbox-meta">
            <span>{task.kind === "implementation" ? "Implementation" : "Review"}</span>
            <StatusLabel phase={task.needsAnswer ? "waiting" : task.state} label={taskStatus(task)} />
          </span>
        </a>
        <Show when={task.needsAnswer}>{props.renderQuestion?.(task)}</Show>
      </li>;
    }}</For>
  </ul>;
}
