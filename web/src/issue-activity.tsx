import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { TextField } from "@kobalte/core/text-field";
import { errorMessage, RunRequestError } from "./api";
import { Markdown } from "./markdown";
import { CopyLink } from "./copy-link";
import { CommentMentions } from "./comment-mentions";
import { dueDateText } from "./issue-due-date";
import { workspaceActorLabel, type CentralClient, type IssueActivityEvent, type IssueActivityQuery, type ProjectActivityEvent } from "./central-api";
import { implementationLink, issueActivityEventLink, issueLink, issueSectionLink, reviewLink } from "./central-routes";
import { issueRelationLabels } from "./issue-relations";
import { issuePriorities, issueStatuses } from "./issue-triage";
import { labels as reviewPhases } from "./issue-reviews";
import type { CommentMention, WorkspaceDrafts } from "./task-drafts";

type ActivityResult = {
  query: IssueActivityQuery;
  page?: Awaited<ReturnType<CentralClient["issueActivity"]>>;
  error: string;
};

const activityFilters = [
  { kind: undefined, label: "All activity", empty: "No activity yet." },
  { kind: "comment", label: "Comments", empty: "No comments yet." },
  { kind: "relation", label: "Links", empty: "No relationship changes yet." },
  { kind: "work", label: "Work", empty: "No implementation or review activity yet." },
] satisfies { kind: IssueActivityQuery["kind"]; label: string; empty: string }[];

function editSummary(changes: Extract<IssueActivityEvent, { kind: "edited" }>["changes"]) {
  return [
    changes.status && `Status changed from ${issueStatuses[changes.status.from]} to ${issueStatuses[changes.status.to]}`,
    changes.priority && `Priority changed from ${issuePriorities[changes.priority.from]} to ${issuePriorities[changes.priority.to]}`,
    changes.dueDate && (changes.dueDate.to
      ? changes.dueDate.from
        ? `Due date changed from ${dueDateText(changes.dueDate.from)} to ${dueDateText(changes.dueDate.to)}`
        : `Due date set to ${dueDateText(changes.dueDate.to)}`
      : "Due date removed"),
    changes.title && "Title updated",
    changes.description && "Description updated",
    changes.criteria && "Completion criteria updated",
    changes.archived === undefined ? undefined : changes.archived ? "Issue archived" : "Issue restored",
  ].filter(Boolean).join(" · ");
}

export function activityLabel(event: IssueActivityEvent | ProjectActivityEvent): string {
  switch (event.kind) {
    case "created": return "Issue created";
    case "edited": return editSummary(event.changes);
    case "comment": return event.editedAt ? "Comment · edited" : "Comment";
    case "assignment": return event.assigneeName
      ? event.assigned ? `Assigned to ${event.assigneeName}` : `Unassigned ${event.assigneeName}`
      : event.assigned ? "Assigned issue to self" : "Unassigned issue from self";
    case "relation": return `${event.added ? "Linked issue" : "Unlinked issue"} · ${issueRelationLabels[event.relationship]}`;
    case "review": return `Review · ${reviewPhases[event.phase] ?? event.phase}`;
    case "implementation": {
      const status = event.action === "answer_accepted" ? "Answer submitted"
        : event.action === "cancellation_requested" ? "Cancellation requested"
        : event.action === "implementation_attempt" ? "Attempt started"
        : event.phase === "reviewed" ? "Ready to apply"
        : ({ queued: "Queued", running: "Running", waiting: "Waiting", succeeded: "Succeeded",
            failed: "Failed", cancelled: "Cancelled" } satisfies Record<typeof event.state, string>)[event.state];
      return `Implementation · ${status}`;
    }
  }
}

function IssueComment(props: {
  comment: Extract<IssueActivityEvent, { kind: "comment" }>;
  save: (revision: number, body: string) => Promise<unknown>;
  refresh: () => Promise<unknown>;
}) {
  const [edit, setEdit] = createSignal<{ revision: number; body: string }>();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  let editButton: HTMLButtonElement | undefined;
  let input: HTMLTextAreaElement | undefined;
  const close = () => {
    setEdit(undefined);
    setError("");
    queueMicrotask(() => editButton?.focus());
  };
  async function save(event: SubmitEvent) {
    event.preventDefault();
    const draft = edit();
    if (!draft?.body.trim() || saving()) return;
    setSaving(true);
    setError("");
    try {
      await props.save(draft.revision, draft.body.trim());
      await props.refresh();
      close();
    } catch (cause) {
      if (cause instanceof RunRequestError && cause.status === 409) {
        setError("This comment changed in another session. Your draft is still here. Cancel to see the latest version.");
        await props.refresh();
      } else {
        setError(errorMessage(cause, "Could not save the comment."));
      }
    } finally {
      setSaving(false);
    }
  }

  return <Show when={edit()} fallback={<>
    <Markdown source={props.comment.body} />
    <Show when={props.comment.mentions?.length}>
      <div class="comment-mentioned muted"><For each={props.comment.mentions}>{(name) => <bdi>@{name}</bdi>}</For></div>
    </Show>
    <Show when={props.comment.canEdit}>
      <div><button ref={editButton} class="review-action" type="button" onClick={() => {
        setEdit({ revision: props.comment.revision, body: props.comment.body });
        queueMicrotask(() => input?.focus());
      }}>Edit comment</button></div>
    </Show>
  </>}>{(draft) =>
    <form aria-label="Edit comment" onSubmit={save}>
      <TextField class="field" required disabled={saving()} value={draft().body}
        onChange={(body) => setEdit((current) => current && { ...current, body })}>
        <TextField.Label>Comment text</TextField.Label>
        <TextField.TextArea ref={input} class="input" rows={3} maxlength={16_384} />
      </TextField>
      <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
      <div class="issue-list-actions">
        <button class="review-action" type="submit" disabled={saving() || !draft().body.trim()}>Save comment</button>
        <button type="button" onClick={close} disabled={saving()}>Cancel</button>
      </div>
    </form>
  }</Show>;
}

export function IssueActivity(props: {
  active: boolean;
  taskRevision: number;
  client: CentralClient;
  project: string;
  issue: string;
  issueVersion: number;
  assignmentVersion?: number;
  canMention: boolean;
  drafts: WorkspaceDrafts["comment"];
  search: string;
  onFollow: (event: MouseEvent, path: string) => void;
  onNavigate: (path: string) => void;
}) {
  const filter = createMemo(() => {
    const kind = new URLSearchParams(props.search).get("kind");
    return activityFilters.find((filter) => filter.kind === kind) ?? activityFilters[0];
  });
  const query = createMemo<IssueActivityQuery>(() => {
    const params = new URLSearchParams(props.search);
    const at = params.get("at") || undefined;
    return { kind: filter().kind, at, before: at ? undefined : params.get("before") || undefined };
  });
  function activityUrl({ kind, at, before }: IssueActivityQuery) {
    const params = new URLSearchParams();
    if (kind) params.set("kind", kind);
    if (at) params.set("at", at);
    if (before) params.set("before", before);
    return issueSectionLink(props.project, props.issue, "activity") + (params.size ? `?${params}` : "");
  }
  const draftKey = issueLink(props.project, props.issue);
  const draft = createMemo(() => props.drafts.get(draftKey));
  const body = () => draft()?.body ?? "";
  const mentions = () => draft()?.mentions ?? [];
  const posting = () => draft()?.kind === "posting";
  const postError = () => {
    const current = draft();
    return current?.kind === "failed" ? current.message : undefined;
  };
  let mounted = true;
  let heading: HTMLHeadingElement | undefined;
  const [activity, { refetch }] = createResource<ActivityResult, { query: IssueActivityQuery; version: number; assignmentVersion?: number }>(
    () => props.active && ({ query: query(), version: props.issueVersion, assignmentVersion: props.assignmentVersion }),
    async ({ query }, { value }) => {
      try {
        const page = await props.client.issueActivity(props.project, props.issue, query);
        return { query, page, error: "" };
      } catch (cause) {
        return { query, page: value?.query === query ? value.page : undefined, error: errorMessage(cause, "Could not load activity.") };
      }
    });
  const current = () => activity()?.query === query() ? activity() : undefined;
  const [snapshot, setSnapshot] = createStore<{ events: IssueActivityEvent[] }>({ events: [] });
  createEffect(() => setSnapshot("events", reconcile(current()?.page?.events ?? [])));
  createEffect(() => {
    const pending = draft();
    if (pending && pending.kind !== "posting" &&
        snapshot.events.some((event) => event.kind === "comment" && event.commentId === pending.id)) {
      props.drafts.set(draftKey, undefined);
    }
  });
  createEffect<string | undefined>((focused) => {
    const id = props.active ? query().at : undefined;
    if (!id || !snapshot.events.some((event) => event.id === id)) return undefined;
    if (id !== focused) queueMicrotask(() => {
      if (props.active && query().at === id) document.getElementById(`activity-${id}`)?.focus();
    });
    return id;
  });
  const refreshLatest = () => {
    if (props.active && !document.hidden && !query().before && !query().at) void refetch();
  };
  const refreshRecent = () => { if (!activity.loading) refreshLatest(); };
  createEffect(on(() => props.taskRevision, refreshLatest, { defer: true }));
  const timer = window.setInterval(refreshRecent, 5_000);
  document.addEventListener("visibilitychange", refreshRecent);
  createEffect(on(draft, (current, previous) => {
    if (!current && previous?.kind === "posting" && props.active && !query().before && !query().at) void refetch();
  }));
  onCleanup(() => {
    mounted = false;
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", refreshRecent);
  });

  function updateDraft(body: string, mentions: CommentMention[]) {
    if (posting()) return;
    props.drafts.set(draftKey, body || mentions.length ? { kind: "draft", id: crypto.randomUUID(), body, mentions } : undefined);
  }

  async function postComment(event: SubmitEvent) {
    event.preventDefault();
    const current = draft();
    if (!current || current.kind === "posting" || !current.body.trim()) return;
    const { id, body, mentions } = current;
    props.drafts.set(draftKey, { id, body, mentions, kind: "posting" });
    try {
      await props.client.comment(props.project, props.issue, id, body.trim(), mentions.map((member) => member.id));
    } catch (cause) {
      props.drafts.set(draftKey, { id, body, mentions, kind: "failed", message: errorMessage(cause, "Could not post your comment.") });
      return;
    }
    props.drafts.set(draftKey, undefined);
    if (mounted && props.active) {
      const { kind, before, at } = query();
      if (before || at || kind === "relation" || kind === "work") {
        props.onNavigate(activityUrl({ kind: kind === "comment" ? kind : undefined }));
      }
    }
  }

  function changePage(before?: string) {
    props.onNavigate(activityUrl({ kind: query().kind, before }));
    queueMicrotask(() => heading?.focus());
  }

  return <section class="card issue-detail issue-activity" aria-labelledby="discussion">
    <div class="issue-activity-heading">
      <h2 id="discussion" ref={heading} tabindex={-1}>Activity</h2>
      <div class="issue-view-tabs" role="group" aria-label="Filter activity">
        <For each={activityFilters}>{({ kind, label }) =>
          <button type="button" aria-pressed={query().kind === kind}
            onClick={() => props.onNavigate(activityUrl({ kind }))}>{label}</button>
        }</For>
      </div>
    </div>
    <form aria-label="Post comment" onSubmit={postComment}>
      <TextField class="field" required disabled={posting()} value={body()} onChange={(value) => {
        if (value !== body()) updateDraft(value, mentions());
      }}>
        <TextField.Label>Comment</TextField.Label>
        <TextField.TextArea class="input" rows={2} maxlength={16384} onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} />
      </TextField>
      <Show when={props.canMention}>
        <CommentMentions client={props.client} disabled={posting()} selected={mentions()}
          onChange={(members) => updateDraft(body(), members)} />
      </Show>
      <Show when={postError()}>{(error) => <p class="error" role="alert">{error()}</p>}</Show>
      <button class="review-action" type="submit" aria-keyshortcuts="Control+Enter Meta+Enter"
        disabled={posting() || !body().trim()}>{posting() ? "Posting…" : "Post comment"}</button>
    </form>
    <Show when={current()?.error}>{(message) =>
      <p class="error" role="alert">{message()} <button type="button" onClick={() => void refetch()}>Retry</button></p>
    }</Show>
    <Show when={!current() && activity.loading}><p class="muted" role="status">Loading activity…</p></Show>
    <Show when={current()?.page}>
      <ol class="issue-activity-list" aria-label="Issue activity" tabindex={0}>
        <For each={snapshot.events} fallback={<li class="muted">{filter().empty}</li>}>{(event) => {
          const link = event.kind === "review" ? { path: reviewLink(props.project, props.issue, event.taskId), title: event.outcome }
            : event.kind === "implementation" ? { path: implementationLink(props.project, props.issue, event.taskId), title: event.outcome }
            : event.kind === "relation" ? { path: issueLink(event.target.project, event.target.issue), title: event.target.title }
            : undefined;
          const permalink = () => event.kind === "comment"
            ? issueActivityEventLink(props.project, props.issue, event.id)
            : activityUrl({ kind: query().kind, at: event.id });
          return <li data-activity-kind={event.kind} id={`activity-${event.id}`} tabindex={-1}
            classList={{ "issue-activity-linked": query().at === event.id }}>
            <div class="issue-activity-entry">
              <div class="issue-activity-byline">
                <span>{activityLabel(event)}</span>
                {"author" in event && event.author && <bdi class="issue-activity-author">{workspaceActorLabel(event.author)}</bdi>}
              </div>
              <div class="issue-activity-entry-actions">
                <a href={permalink()} onClick={(click) => props.onFollow(click, permalink())}
                  aria-label={`Link to ${activityLabel(event)} at ${new Date(event.at).toLocaleString()}`}>
                  <time datetime={event.at}>{new Date(event.at).toLocaleString()}</time>
                </a>
                {event.kind === "comment" && <CopyLink path={permalink()} label="Copy comment link" />}
              </div>
            </div>
            {event.kind === "comment" && <IssueComment comment={event}
              save={(revision, body) => props.client.editComment(props.project, props.issue, event.commentId, revision, body)}
              refresh={async () => { await refetch(); }} />}
            {link &&
              <a class="issue-activity-task" href={link.path} onClick={(event) => props.onFollow(event, link.path)}>{link.title}</a>}
          </li>;
        }}</For>
      </ol>
    </Show>
    <div class="issue-list-actions">
      <Show when={query().before || query().at}><button type="button" onClick={() => changePage()}>Recent activity</button></Show>
      <Show when={current()?.page?.nextCursor}>{(cursor) =>
        <button type="button" disabled={activity.loading} onClick={() => changePage(cursor())}>Older activity</button>
      }</Show>
    </div>
  </section>;
}
