import { createEffect, createMemo, createResource, For, Show, type JSX } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { errorMessage } from "./api";
import { workspaceActorLabel, type CentralClient, type ProjectActivityEvent, type ProjectActivityQuery } from "./central-api";
import { implementationLink, issueActivityEventLink, projectActivityLink, reviewLink } from "./central-routes";
import { activityLabel } from "./issue-activity";
import { refreshWhenVisible } from "./visible-refresh";

const activityFilters = [
  { kind: undefined, label: "All activity", empty: "No project activity yet." },
  { kind: "comment", label: "Comments", empty: "No comments yet." },
  { kind: "work", label: "Work", empty: "No implementation or review activity yet." },
] satisfies { kind: ProjectActivityQuery["kind"]; label: string; empty: string }[];

export function ProjectActivity(props: {
  client: CentralClient;
  project: string;
  search: string;
  navigation: JSX.Element;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [project] = createResource(async () => {
    try { return await props.client.project(props.project); }
    catch { return undefined; }
  });
  const query = createMemo<ProjectActivityQuery>(() => {
    const params = new URLSearchParams(props.search);
    const filter = params.get("kind");
    return { kind: activityFilters.find(({ kind }) => kind === filter)?.kind, before: params.get("before") || undefined };
  });
  const empty = () => (activityFilters.find(({ kind }) => kind === query().kind) ?? activityFilters[0]).empty;
  type Page = Awaited<ReturnType<CentralClient["projectActivity"]>>;
  type Result = { query: ProjectActivityQuery; page?: Page; error?: string };
  const [result, { refetch }] = createResource<Result, ProjectActivityQuery>(query, async (query, { value }) => {
    try { return { query, page: await props.client.projectActivity(props.project, query) }; }
    catch (cause) {
      return { query, page: value?.query === query ? value.page : undefined, error: errorMessage(cause, "Could not load project activity.") };
    }
  });
  const current = () => result()?.query === query() ? result() : undefined;
  const [snapshot, setSnapshot] = createStore<{ events: (ProjectActivityEvent & { key: string })[] }>({ events: [] });
  createEffect(() => {
    const events = current()?.page?.events ?? [];
    setSnapshot("events", reconcile(events.map((event) => ({ ...event, key: `${event.issueId}/${event.id}` })), { key: "key" }));
  });
  refreshWhenVisible(() => void refetch(), () => !result.loading && !query().before);

  function path(kind?: ProjectActivityQuery["kind"], before?: string) {
    const params = new URLSearchParams();
    if (kind) params.set("kind", kind);
    if (before) params.set("before", before);
    return projectActivityLink(props.project) + (params.size ? `?${params}` : "");
  }

  return <>
    <header class="page-heading"><h1 tabindex={-1}>{project()?.name ?? props.project}</h1></header>
    <section class="card issue-detail" aria-labelledby="project-activity-title">
      <h2 id="project-activity-title">Project activity</h2>
      {props.navigation}
      <nav class="issue-view-tabs" aria-label="Activity filter">
        <For each={activityFilters}>{(filter) =>
          <a href={path(filter.kind)} aria-current={query().kind === filter.kind ? "page" : undefined}
            onClick={(event) => props.onFollow(event, path(filter.kind))}>{filter.label}</a>
        }</For>
      </nav>
      <Show when={current()?.error}>{(message) =>
        <p class="error" role="alert">{message()} <button type="button" onClick={() => void refetch()}>Retry</button></p>
      }</Show>
      <Show when={!current() && result.loading}><p class="muted" role="status">Loading activity…</p></Show>
      <Show when={current()?.page}>
        <ol class="issue-activity-list project-activity-list" aria-label="Project activity">
          <For each={snapshot.events} fallback={<li class="muted">{empty()}</li>}>{(event) => {
            const destination = () => issueActivityEventLink(props.project, event.issueId, event.id);
            const task = () => event.kind === "implementation" || event.kind === "review" ? {
              path: (event.kind === "review" ? reviewLink : implementationLink)(props.project, event.issueId, event.taskId),
              outcome: event.outcome,
            } : undefined;
            return <li>
              <div class="issue-activity-entry">
                <a href={destination()} aria-label={`${event.issueKey} ${event.issueTitle}, ${activityLabel(event)}`}
                  onClick={(click) => props.onFollow(click, destination())}>
                  <code>{event.issueKey}</code> {event.issueTitle}
                </a>
                <time datetime={event.at}>{new Date(event.at).toLocaleString()}</time>
              </div>
              <div class="issue-activity-byline">
                <span>{activityLabel(event)}</span>
                {"author" in event && event.author && <bdi class="issue-activity-author">{workspaceActorLabel(event.author)}</bdi>}
              </div>
              <Show when={task()}>{(link) => <a class="issue-activity-task" href={link().path}
                onClick={(click) => props.onFollow(click, link().path)}>{link().outcome}</a>}</Show>
              <Show when={event.kind === "comment" && event.excerpt}>
                {(excerpt) => <p class="workspace-comment-excerpt">{excerpt()}</p>}
              </Show>
            </li>;
          }}</For>
        </ol>
      </Show>
      <div class="issue-list-actions">
        <Show when={query().before}>
          <a href={path(query().kind)} onClick={(event) => props.onFollow(event, path(query().kind))}>Recent activity</a>
        </Show>
        <Show when={current()?.page?.nextCursor}>{(cursor) => {
          const older = () => path(query().kind, cursor());
          return <a href={older()} onClick={(event) => props.onFollow(event, older())}>Older activity</a>;
        }}</Show>
      </div>
    </section>
  </>;
}
