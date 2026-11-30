import type { JSX } from "solid-js";
import { Collection } from "../patterns";
import type { CollectionState } from "../patterns/pattern-model";

export function IssueCollectionScreen(props: {
  title: string;
  count?: number;
  description?: string;
  actions?: JSX.Element;
  navigation?: JSX.Element;
  toolbar?: JSX.Element;
  state?: CollectionState;
  stateAction?: JSX.Element;
  footer?: JSX.Element;
  children: JSX.Element;
}) {
  return <div class="screen-issue-collection">
    <Collection title={props.title} count={props.count} description={props.description} actions={props.actions}
      toolbar={<>{props.navigation}{props.toolbar}</>} state={props.state} emptyAction={props.stateAction}>
      {props.children}
    </Collection>
    {props.footer}
  </div>;
}
