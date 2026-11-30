import { For, Show, type JSX } from "solid-js";
import type { Issue } from "../central-api";
import { Badge, Entity, Status } from "../ui";
import { issuePriorities, issueStatuses } from "../issue-triage";

type IssueRowIssue = Pick<Issue, "id" | "issue_key" | "title" | "status" | "priority" | "assigneeName" | "labels" | "duplicate_of_issue_id">;

export function IssueRow(props: {
  issue: IssueRowIssue;
  href: string;
  selected?: boolean;
  checked?: boolean;
  disabled?: boolean;
  onChecked?: (checked: boolean) => void;
  onFollow?: JSX.EventHandler<HTMLAnchorElement, MouseEvent>;
  updated?: string;
  actions?: JSX.Element;
}) {
  const status = () => props.issue.duplicate_of_issue_id ? "Duplicate" : issueStatuses[props.issue.status];
  const metadata = () => `${issuePriorities[props.issue.priority]} · ${props.issue.assigneeName ?? "Unassigned"}${props.updated ? ` · ${props.updated}` : ""}`;
  return <Entity class="pattern-issue-row" selected={props.selected}
    leading={<Show when={props.onChecked}><label class="pattern-issue-select">
      <input type="checkbox" checked={props.checked} disabled={props.disabled} aria-label={`Select ${props.issue.issue_key ?? props.issue.title}`}
        onChange={(event) => props.onChecked?.(event.currentTarget.checked)} />
    </label></Show>}
    title={<a href={props.href} title={props.issue.title} aria-current={props.selected ? "page" : undefined} onClick={props.onFollow}>
      <Show when={props.issue.issue_key}><span class="pattern-issue-key" title={props.issue.issue_key}>{props.issue.issue_key}</span></Show>
      <span>{props.issue.title}</span>
    </a>}
    description={<div class="pattern-issue-labels">
      <For each={props.issue.labels ?? []}>{(label) => <Badge>{label.name}</Badge>}</For>
    </div>}
    metadata={<span title={metadata()}>{metadata()}</span>}
    status={<Status phase={props.issue.status} label={status()} />}
    actions={props.actions} />;
}
