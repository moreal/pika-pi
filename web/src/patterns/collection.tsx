import { createUniqueId, For, Match, Show, Switch, type JSX } from "solid-js";
import { EmptyState, Skeleton, Text } from "../ui";
import { collectionMessage, type CollectionState } from "./pattern-model";

export function Collection(props: {
  title: string;
  id?: string;
  heading?: "h1" | "h2";
  headingRef?: (element: HTMLElement) => void;
  headingTabIndex?: 0 | -1;
  count?: number;
  description?: string;
  actions?: JSX.Element;
  toolbar?: JSX.Element;
  state?: CollectionState;
  emptyAction?: JSX.Element;
  children: JSX.Element;
}) {
  const headingId = props.id ?? `collection-${createUniqueId()}`;
  const state = () => props.state ?? { kind: "ready" as const };
  const staleError = () => {
    const current = state();
    return current.kind === "error" && current.stale === true;
  };
  const fatalError = () => {
    const current = state();
    return current.kind === "error" && current.stale !== true;
  };
  return <section class="pattern-collection" aria-labelledby={headingId}>
    <header class="pattern-collection-heading">
      <div>
        <div class="pattern-collection-title-row">
          <Text as={props.heading ?? "h1"} role={props.heading === "h2" ? "section" : "screen"} id={headingId}
            ref={(element) => props.headingRef?.(element)} tabindex={props.headingTabIndex}>{props.title}</Text>
          <Show when={props.count !== undefined}><span class="pattern-collection-count">{props.count?.toLocaleString()}</span></Show>
        </div>
        <Show when={props.description}><Text tone="secondary">{props.description}</Text></Show>
      </div>
      <Show when={props.actions}><div class="pattern-collection-actions">{props.actions}</div></Show>
    </header>
    {props.toolbar}
    <Show when={staleError()}>
      <p class="pattern-inline-error" role="alert">{collectionMessage(state())}</p>
    </Show>
    <Switch>
      <Match when={state().kind === "loading"}>
        <div class="pattern-collection-loading" role="status">
          <span class="visually-hidden">{collectionMessage(state())}</span>
          <For each={[0, 1, 2, 3, 4]}>{() => <Skeleton shape="block" />}</For>
        </div>
      </Match>
      <Match when={state().kind === "empty"}>
        <EmptyState title={collectionMessage(state())} action={props.emptyAction} />
      </Match>
      <Match when={fatalError()}>
        <EmptyState role="alert" title="Couldn’t load this collection" description={collectionMessage(state())} action={props.emptyAction} />
      </Match>
      <Match when={state().kind === "ready" || staleError()}>
        <div class="pattern-collection-content">{props.children}</div>
      </Match>
    </Switch>
  </section>;
}
