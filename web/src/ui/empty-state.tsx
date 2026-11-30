import { Show, type JSX } from "solid-js";

export function EmptyState(props: {
  title: string;
  description?: string;
  action?: JSX.Element;
  compact?: boolean;
  role?: "alert" | "status";
}) {
  return <div class="ui-empty-state empty-state" data-compact={props.compact || undefined} role={props.role}>
    <Show when={!props.compact}>
      <span class="empty-mark" aria-hidden="true"><i /><i /><i /></span>
    </Show>
    <strong>{props.title}</strong>
    <Show when={props.description}><p>{props.description}</p></Show>
    {props.action}
  </div>;
}
