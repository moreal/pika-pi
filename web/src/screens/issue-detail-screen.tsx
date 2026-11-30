import { Show, type JSX } from "solid-js";
import { ActionButton, Surface, Text } from "../ui";

export function IssueDetailScreen(props: {
  context?: JSX.Element;
  title: string;
  error?: string;
  retry?: () => void;
  properties?: JSX.Element;
  actions?: JSX.Element;
  navigation?: JSX.Element;
  children: JSX.Element;
}) {
  return <article class="screen-issue-detail">
    <header class="screen-issue-heading">
      {props.context}
      <Text as="h1" role="screen" tabindex={-1}>{props.title}</Text>
    </header>
    <Show when={props.error}><Surface variant="subtle" bordered padding="compact">
      <div class="ui-field-error" role="alert">{props.error} <Show when={props.retry}><ActionButton variant="tertiary" onClick={props.retry}>Retry</ActionButton></Show></div>
    </Surface></Show>
    <Show when={props.properties}><Surface as="section" variant="subtle" padding="compact" aria-label="Issue properties">{props.properties}</Surface></Show>
    <Show when={props.actions}><div class="screen-issue-actions">{props.actions}</div></Show>
    {props.navigation}
    <div class="screen-issue-content">{props.children}</div>
  </article>;
}
