import { Show, splitProps, type JSX } from "solid-js";

export type EntityProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, "class" | "title"> & {
  title: JSX.Element;
  description?: JSX.Element;
  leading?: JSX.Element;
  metadata?: JSX.Element;
  status?: JSX.Element;
  actions?: JSX.Element;
  selected?: boolean;
  class?: string;
};

export function Entity(props: EntityProps) {
  const [local, rest] = splitProps(props, [
    "title", "description", "leading", "metadata", "status", "actions", "selected", "class",
  ]);
  return <div {...rest} class={local.class ? `ui-entity ${local.class}` : "ui-entity"}
    data-selected={local.selected || undefined}>
    <Show when={local.leading}><div class="ui-entity-leading">{local.leading}</div></Show>
    <div class="ui-entity-content">
      <div class="ui-entity-title">{local.title}</div>
      <Show when={local.description}><div class="ui-entity-description">{local.description}</div></Show>
      <Show when={local.metadata}><div class="ui-entity-metadata">{local.metadata}</div></Show>
    </div>
    <Show when={local.status}><div class="ui-entity-status">{local.status}</div></Show>
    <Show when={local.actions}><div class="ui-entity-actions">{local.actions}</div></Show>
  </div>;
}

export const ListRow = Entity;
