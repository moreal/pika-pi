import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, MyIssuesQuery, WorkspaceActor } from "./central-api";
import { issueLink, myIssuesLink } from "./central-routes";
import { IssueBlockerBadge } from "./issue-blocker-badge";
import { IssueDependencyFilter } from "./issue-dependency-filter";
import { issueBlockedFilter, issuePriorities, issueStatuses } from "./issue-triage";

export function MyIssues(props: {
  client: CentralClient;
  actor?: WorkspaceActor;
  profileLoading: boolean;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const initial = new URLSearchParams(location.search);
  const [query, setQuery] = createSignal<MyIssuesQuery>({
    includeClosed: initial.get("include_closed") === "true",
    after: initial.get("after") || undefined,
    blocked: issueBlockedFilter(initial.get("blocked")),
  });
  const [result, { refetch }] = createResource(() => props.actor?.kind === "account" ? query() : false, async (query) => {
    try { return { query, page: await props.client.myIssues(query) }; }
    catch (cause) { return { query, error: errorMessage(cause, "Could not load your issues.") }; }
  });
  const current = () => result()?.query === query() ? result() : undefined;

  function refreshRecent() {
    if (props.actor?.kind === "account" && !document.hidden && !result.loading && !query().after) void refetch();
  }
  const timer = window.setInterval(refreshRecent, 6_000);
  document.addEventListener("visibilitychange", refreshRecent);
  onCleanup(() => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", refreshRecent);
  });

  function change(next: MyIssuesQuery) {
    const params = new URLSearchParams();
    if (next.includeClosed) params.set("include_closed", "true");
    if (next.blocked !== undefined) params.set("blocked", String(next.blocked));
    if (next.after) params.set("after", next.after);
    history.replaceState(history.state, "", params.size ? `${myIssuesLink}?${params}` : myIssuesLink);
    setQuery(next);
  }

  return <>
    <header class="page-heading"><h1 tabindex={-1}>My issues</h1></header>
    <section class="card issue-detail work-inbox" aria-label="Assigned issues">
      <Show when={props.actor?.kind === "account"} fallback={
        <p class="muted">{props.profileLoading ? "Checking your account…" : "Sign in with Authentik to see the issues assigned to you."}</p>
      }>
        <div class="my-issues-filters">
          <IssueDependencyFilter blocked={query().blocked} onChange={(blocked) => change({ ...query(), blocked, after: undefined })} />
          <label class="my-issues-filter">
            <input type="checkbox" checked={query().includeClosed}
              onChange={(event) => change({ ...query(), includeClosed: event.currentTarget.checked, after: undefined })} />
            Include done and canceled issues
          </label>
        </div>
        <Show when={current()?.error}>{(message) =>
          <p class="error" role="alert">{message()} <button type="button" onClick={() => void refetch()}>Retry</button></p>
        }</Show>
        <Show when={!current() && result.loading}><p class="muted" role="status">Loading issues…</p></Show>
        <Show when={current()?.page}>{(page) => <>
          <ul class="work-inbox-list">
            <For each={page().issues} fallback={<li class="my-issues-empty muted">
              {query().blocked !== undefined ? "No assigned issues match this filter."
                : query().includeClosed ? "You have no assigned issues." : "You have no open assigned issues."}
            </li>}>{(issue) => {
              const path = issueLink(issue.projectId, issue.id);
              return <li><a href={path} class="work-inbox-entry" onClick={(event) => props.onFollow(event, path)}>
                <span><strong>{issue.title}</strong><small>{issue.projectName} / {issue.issue_key ?? issue.id}</small></span>
                <span class="work-inbox-meta">
                  <IssueBlockerBadge count={issue.openBlockerCount} />
                  <span class="issue-priority" data-priority={issue.priority}>{issuePriorities[issue.priority]}</span>
                  <span class="issue-status" data-status={issue.status}>{issueStatuses[issue.status]}</span>
                </span>
              </a></li>;
            }}</For>
          </ul>
          <div class="issue-list-actions">
            <Show when={query().after}><button type="button" onClick={() => change({ ...query(), after: undefined })}>First page</button></Show>
            <Show when={page().nextCursor}>{(after) =>
              <button type="button" onClick={() => change({ ...query(), after: after() })}>Next issues</button>
            }</Show>
          </div>
        </>}</Show>
      </Show>
    </section>
  </>;
}
