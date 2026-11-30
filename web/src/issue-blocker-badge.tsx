import { Show } from "solid-js";
import { formatCount } from "./display-values";

export function IssueBlockerBadge(props: { count: number }) {
  return <Show when={props.count > 0}>
    <span class="issue-blocker-badge">{formatCount(props.count)} {props.count === 1 ? "blocker" : "blockers"}</span>
  </Show>;
}
