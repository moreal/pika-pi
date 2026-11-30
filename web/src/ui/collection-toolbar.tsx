import { createMemo, For, Show, type JSX } from "solid-js";
import { collectionFilterSummary } from "./collection-toolbar-model";

export function CollectionToolbar(props: {
  label: string;
  activeFilters: readonly string[];
  primary: JSX.Element;
  filters: JSX.Element;
  actions: JSX.Element;
  onSubmit: JSX.EventHandler<HTMLFormElement, SubmitEvent>;
}) {
  let disclosure!: HTMLDetailsElement;
  const summary = createMemo(() => collectionFilterSummary(props.activeFilters));
  return <form class="collection-toolbar" aria-label={props.label} onSubmit={(event) => {
    props.onSubmit(event);
    if (event.defaultPrevented) disclosure.removeAttribute("open");
  }}>
    <div class="collection-toolbar-main">
      <div class="collection-toolbar-primary">{props.primary}</div>
      <details class="collection-filter-disclosure" ref={disclosure}>
        <summary class="ui-action" data-variant="tertiary" data-size="medium">{summary().buttonLabel}</summary>
        <div class="collection-filter-panel">
          <div class="collection-filter-grid">{props.filters}</div>
          <div class="collection-filter-actions">{props.actions}</div>
        </div>
      </details>
    </div>
    <Show when={summary().visible.length}>
      <div class="collection-active-filters" aria-label="Active filters">
        <For each={summary().visible}>{(filter) =>
          <span class="collection-filter-chip" title={filter}>{filter}</span>
        }</For>
        <Show when={summary().hidden}>{(hidden) =>
          <span class="collection-filter-chip" aria-label={`${hidden()} more active filters`}>+{hidden()}</span>
        }</Show>
      </div>
    </Show>
  </form>;
}
