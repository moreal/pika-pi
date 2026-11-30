import { createEffect, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { errorMessage, RunRequestError } from "./api";
import type { CentralClient, Issue } from "./central-api";
import { issueLink } from "./central-routes";
import { IssueBlockerBadge } from "./issue-blocker-badge";
import { IssueLabelBadges } from "./issue-labels";
import { IssueDueDate } from "./issue-due-date";
import { isIssueStatus, issuePriorities, issueStatuses, type IssueFilters, type IssueStatus } from "./issue-triage";
import { refreshWhenVisible } from "./visible-refresh";

const statuses = Object.keys(issueStatuses).filter(isIssueStatus);

export function IssueBoard(props: {
  client: CentralClient;
  project: string;
  filters: IssueFilters;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [dragging, setDragging] = createSignal<Issue>();
  const [destination, setDestination] = createSignal<IssueStatus>();
  const [saving, setSaving] = createSignal<string>();
  const [announcement, setAnnouncement] = createSignal("");
  const [failure, setFailure] = createSignal("");
  const [revision, setRevision] = createSignal(0);
  let board: HTMLDivElement | undefined;
  let mounted = true;
  onCleanup(() => { mounted = false; });

  function endDrag() {
    setDragging(undefined);
    setDestination(undefined);
  }

  async function move(issue: Issue, status: IssueStatus) {
    if (saving() || issue.status === status || issue.duplicate_of_issue_id) return;
    setSaving(issue.id);
    setFailure("");
    setAnnouncement("");
    let focus = issue.status;
    try {
      const updated = await props.client.saveIssue(props.project, issue.id, {
        title: issue.title, description: issue.description, criteria: issue.criteria, priority: issue.priority, status,
      }, issue.version);
      if (!mounted) return;
      focus = props.filters.status ?? updated.status;
      setAnnouncement(`${updated.title} moved to ${issueStatuses[updated.status]}.`);
    } catch (cause) {
      if (!mounted) return;
      setFailure(cause instanceof RunRequestError && cause.status === 409
        ? "The issue changed while the board was open. The board refreshed. Try the move again."
        : errorMessage(cause, "Could not move the issue."));
    } finally {
      if (mounted) {
        setSaving(undefined);
        setRevision((value) => value + 1);
        board?.querySelector<HTMLElement>(`[data-board-status="${focus}"] h3`)?.focus();
      }
    }
  }

  return <>
    <p class="issue-board-announcement" role="status">{announcement()}</p>
    <Show when={failure()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <div class="issue-board" ref={board} role="region" aria-label="Issue board" tabindex={0}>
      <For each={statuses.filter((status) => !props.filters.status || props.filters.status === status)}>{(status) =>
        <BoardColumn client={props.client} project={props.project} filters={props.filters} status={status} revision={revision()}
          highlighted={destination() === status} dragging={Boolean(dragging())} saving={saving()} onFollow={props.onFollow} onMove={move}
          onDragStart={(issue) => setDragging({ ...issue })} onDragEnd={endDrag}
          onDragOver={(event) => {
            if (!dragging() || dragging()?.status === status || saving()) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
            setDestination(status);
          }}
          onDragLeave={(event) => {
            const target = event.relatedTarget;
            if (!(target instanceof Node && event.currentTarget.contains(target)) && destination() === status) {
              setDestination(undefined);
            }
          }}
          onDrop={(event) => {
            const issue = dragging();
            if (!issue) return;
            event.preventDefault();
            endDrag();
            void move(issue, status);
          }} />
      }</For>
    </div>
  </>;
}

function BoardColumn(props: {
  client: CentralClient;
  project: string;
  filters: IssueFilters;
  status: IssueStatus;
  revision: number;
  highlighted: boolean;
  dragging: boolean;
  saving?: string;
  onFollow: (event: MouseEvent, path: string) => void;
  onMove: (issue: Issue, status: IssueStatus) => Promise<void>;
  onDragStart: (issue: Issue) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent & { currentTarget: HTMLElement }) => void;
  onDragLeave: (event: DragEvent & { currentTarget: HTMLElement }) => void;
  onDrop: (event: DragEvent & { currentTarget: HTMLElement }) => void;
}) {
  const [cursor, setCursor] = createSignal("");
  type IssuePage = { after: string; issues?: Awaited<ReturnType<CentralClient["issues"]>>; error?: string };
  const [page, { refetch }] = createResource<IssuePage, { after: string; revision: number }>(() => ({ after: cursor(), revision: props.revision }),
    async ({ after }, { value }) => {
      const previous = value?.after === after ? value : undefined;
      try {
        const issues = await props.client.issues(props.project, { after, filters: { ...props.filters, status: props.status } });
        return props.dragging && previous ? previous : { after, issues };
      } catch (cause) {
        return { after, issues: previous?.issues, error: errorMessage(cause, "Could not load this column.") };
      }
    });
  const visible = () => page()?.after === cursor() ? page() : undefined;
  const [rows, setRows] = createStore<{ issues: Awaited<ReturnType<CentralClient["issues"]>> }>({ issues: [] });
  createEffect(() => setRows("issues", reconcile(visible()?.issues ?? [], { key: "id" })));
  refreshWhenVisible(() => void refetch(), () => !page.loading && !cursor() && !props.dragging && !props.saving);
  const heading = `issue-board-${props.status}`;

  return <section class="issue-board-column" data-board-status={props.status} classList={{ "is-drop-target": props.highlighted }}
    aria-labelledby={heading} aria-busy={page.loading && !visible()?.issues} onDragOver={props.onDragOver} onDragLeave={props.onDragLeave} onDrop={props.onDrop}>
    <h3 id={heading} tabindex={-1}><span class="issue-status" data-status={props.status}>{issueStatuses[props.status]}</span></h3>
    <Show when={visible()?.error}>{(error) =>
      <div><p class="error" role="alert">{error()}</p><button type="button" onClick={() => void refetch()}>Retry</button></div>
    }</Show>
      <Show when={rows.issues.length} fallback={<Show when={!visible()?.error}>
        <p class="muted">{page.loading && !visible()?.issues ? "Loading issues…" : "No issues"}</p>
      </Show>}>
        <ul class="issue-board-cards">
          <For each={rows.issues}>{(issue) => {
            const path = issueLink(props.project, issue.id);
            return <li class="issue-board-card" draggable={props.saving === undefined && !issue.duplicate_of_issue_id}
              onDragStart={(event) => {
                if (event.dataTransfer) {
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", issue.id);
                }
                props.onDragStart(issue);
              }}
              onDragEnd={props.onDragEnd}>
              <div class="issue-board-meta">
                <small class="mono">{issue.issue_key ?? issue.id}</small><span class="issue-priority" data-priority={issue.priority}>{issuePriorities[issue.priority]}</span>
              </div>
              <a href={path} draggable={false} onClick={(event) => props.onFollow(event, path)}>{issue.title}</a>
              <IssueBlockerBadge count={issue.openBlockerCount} />
              <IssueLabelBadges labels={issue.labels} />
              <IssueDueDate issue={issue} />
              <Show when={issue.assigneeName}>{(name) => <bdi class="issue-board-assignee">{name()}</bdi>}</Show>
              <Show when={issue.duplicate_of_issue_id} fallback={
                <select aria-label={`Change status for ${issue.title}`} class="input" value={issue.status} disabled={Boolean(props.saving)}
                  onChange={(event) => {
                    const status = event.currentTarget.value;
                    event.currentTarget.value = issue.status;
                    if (isIssueStatus(status)) void props.onMove(issue, status);
                  }}>
                  <For each={statuses}>{(status) => <option value={status}>{issueStatuses[status]}</option>}</For>
                </select>
              }>
                <span class="issue-status" data-status={issue.status}>Duplicate</span>
              </Show>
            </li>;
          }}</For>
        </ul>
      </Show>
      <div class="issue-list-actions">
        <Show when={cursor()}><button type="button" onClick={() => setCursor("")}>First page</button></Show>
        <Show when={rows.issues.length === 100 && rows.issues.at(-1)?.id}>{(next) =>
          <button type="button" onClick={() => setCursor(next())}>Next issues</button>
        }</Show>
      </div>
  </section>;
}
