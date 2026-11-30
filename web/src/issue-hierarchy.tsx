import { createResource, createSignal, For, Show } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import type { CentralClient, IssueLocation } from "./central-api";
import { issueLink, newSubIssueLink } from "./central-routes";
import { issueStatuses } from "./issue-triage";
import { ActionButton } from "./ui/action";

export function IssueHierarchyPanel(props: {
  active: boolean;
  client: CentralClient;
  source: IssueLocation;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [cursor, setCursor] = createSignal("");
  const [term, setTerm] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const { project, issue } = props.source;
  const [result, { refetch }] = createResource(() => props.active ? { after: cursor() } : false,
    async ({ after }) => {
      try { return { data: await props.client.issueHierarchy(project, issue, after) }; }
      catch (cause) { return { error: errorMessage(cause, "Could not load sub-issues.") }; }
    });
  const [matches] = createResource(() => props.active && term(), async (q) => {
    try { return { data: await props.client.issues(project, { filters: { q } }) }; }
    catch (cause) { return { error: errorMessage(cause, "Could not find sub-issues.") }; }
  });
  const eligible = () => matches()?.data?.filter((candidate) => candidate.id !== issue && !candidate.parent_issue_id) ?? [];
  const newPath = newSubIssueLink(project, issue);

  async function change(parent: string, child: string, attach: boolean) {
    if (busy()) return;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      await props.client.updateSubIssue(project, parent, child, attach);
      setTerm("");
      setNotice(attach ? "Sub-issue added." : "Sub-issue removed.");
      if (cursor()) setCursor("");
      else await refetch();
    } catch (cause) {
      setError(cause instanceof RunRequestError && cause.status === 409
        ? "This link would create a cycle or the sub-issue already has a parent."
        : errorMessage(cause, "Could not change the sub-issue."));
    } finally {
      setBusy(false);
    }
  }

  return <section class="card issue-detail" aria-labelledby="sub-issues-heading">
    <div class="issue-create-heading">
      <h2 id="sub-issues-heading">Sub-issues</h2>
      <a class="review-action" href={newPath} onClick={(event) => props.onFollow(event, newPath)}>New sub-issue</a>
    </div>
    <Show when={result.loading && !result()}><p role="status" class="muted">Loading sub-issues…</p></Show>
    <Show when={result()?.error}>{(message) => <p role="alert" class="error">{message()}
      <button type="button" onClick={() => void refetch()}>Retry</button>
    </p>}</Show>
    <Show when={result()?.data}>{(data) => <>
      <Show when={data().parent}>{(parent) => {
        const path = () => issueLink(project, parent().id);
        return <div class="runtime-actions">
          <span class="muted">Parent issue</span>
          <a href={path()} onClick={(event) => props.onFollow(event, path())}>{parent().title}</a>
          <ActionButton variant="tertiary" disabled={busy()}
            onClick={() => void change(parent().id, issue, false)}>Remove parent</ActionButton>
        </div>;
      }}</Show>
      <Show when={data().total} fallback={<p class="muted">No sub-issues.</p>}>
        <p>{data().completed} of {data().total} done</p>
        <ul class="issue-relations-list" aria-label="Sub-issues">
          <For each={data().children}>{(child) => {
            const path = issueLink(project, child.id);
            return <li>
              <a href={path} onClick={(event) => props.onFollow(event, path)}><strong>{child.title}</strong><small>{child.id}</small></a>
              <span class="issue-status" data-status={child.status}>{issueStatuses[child.status]}</span>
              <ActionButton variant="tertiary" disabled={busy()} aria-label={`Remove sub-issue ${child.title}`}
                onClick={() => void change(issue, child.id, false)}>Remove</ActionButton>
            </li>;
          }}</For>
        </ul>
        <div class="issue-list-actions">
          <Show when={cursor()}><button type="button" onClick={() => setCursor("")}>First page</button></Show>
          <Show when={!result.loading && data().nextCursor}>{(after) =>
            <button type="button" onClick={() => setCursor(after())}>Next sub-issues</button>
          }</Show>
        </div>
      </Show>
    </>}</Show>
    <details>
      <summary>Add existing issue</summary>
      <form class="issue-filters" aria-label="Find sub-issues" onSubmit={(event) => {
        event.preventDefault();
        const value = new FormData(event.currentTarget).get("q");
        if (typeof value === "string") setTerm(value.trim());
      }}>
        <label class="field">Search by title or ID<input class="input" type="search" name="q" required maxlength={200} /></label>
        <div><button class="review-action" type="submit">Search</button></div>
      </form>
      <Show when={term()}>
        <Show when={matches.loading}><p role="status" class="muted">Searching…</p></Show>
        <Show when={!matches.loading && matches()?.error}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <Show when={!matches.loading && matches()?.data}>
          <Show when={eligible().length} fallback={<p class="muted" role="status">No available matches. Refine the search.</p>}>
            <ul class="issue-relations-list" aria-label="Matching sub-issues">
              <For each={eligible()}>{(candidate) => <li>
                <span><strong>{candidate.title}</strong> <small>{candidate.id}</small></span>
                <button class="review-action" type="button" disabled={busy()} aria-label={`Add sub-issue ${candidate.title}`}
                  onClick={() => void change(issue, candidate.id, true)}>Add</button>
              </li>}</For>
            </ul>
          </Show>
        </Show>
      </Show>
    </details>
    <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
    <Show when={notice()}><p class="muted" role="status">{notice()}</p></Show>
  </section>;
}
