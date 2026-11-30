import { createEffect, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, WorkspaceActor, WorkspaceNotification } from "./central-api";
import { allNotificationsLink, implementationLink, issueActivityEventLink, issueLink, issueSectionLink, notificationsLink, reviewLink, taskQuestionLink } from "./central-routes";

const states: Record<string, string> = {
  waiting: "Waiting",
  needs_answer: "Answer needed",
  completed: "Completed",
  partial: "Partial results",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
};

function label(notification: WorkspaceNotification) {
  switch (notification.kind) {
    case "comment": return notification.mentioned ? "Mentioned you" : "New comment";
    case "edited": return "Issue updated";
    case "unblocked": return "Issue unblocked";
    case "assignment": return "Assigned to you";
    case "review": return `Review · ${states[notification.state] ?? notification.state}`;
    case "implementation": return `Implementation · ${states[notification.state] ?? notification.state}`;
  }
}

function destination(notification: WorkspaceNotification) {
  switch (notification.kind) {
    case "review":
    case "implementation": {
      const path = (notification.kind === "review" ? reviewLink : implementationLink)(notification.projectId, notification.issueId, notification.taskId);
      return notification.questionId ? taskQuestionLink(path, notification.questionId) : path;
    }
    case "comment": return notification.activityId
      ? issueActivityEventLink(notification.projectId, notification.issueId, notification.activityId)
      : issueSectionLink(notification.projectId, notification.issueId, "activity");
    default: return issueLink(notification.projectId, notification.issueId);
  }
}

export function WorkspaceNotifications(props: {
  mode: "unread" | "all";
  client: CentralClient;
  actor?: WorkspaceActor;
  profileLoading: boolean;
  notificationRevision: number;
  onFollow: (event: MouseEvent, path: string) => void;
  onOpen: (path: string) => void;
  onRead: () => void;
}) {
  const [after, setAfter] = createSignal(new URLSearchParams(location.search).get("after") ?? "");
  const [marking, setMarking] = createSignal(false);
  const [markError, setMarkError] = createSignal("");
  const [markNotice, setMarkNotice] = createSignal("");
  let heading: HTMLHeadingElement | undefined;
  let mounted = true;
  const unread = () => props.mode === "unread";
  const [result, { refetch }] = createResource(() => props.actor?.kind === "account" ? { unread: unread(), after: after() } : false,
    async (query) => {
      try { return { after: query.after, page: await props.client.notifications(query) }; }
      catch (cause) { return { after: query.after, error: errorMessage(cause, "Could not load notifications.") }; }
    });
  const current = () => result()?.after === after() ? result() : undefined;
  const canRefresh = () => !document.hidden && !marking() && !after() && props.actor?.kind === "account";
  createEffect(on(() => props.notificationRevision, () => {
    if (canRefresh()) void refetch();
  }, { defer: true }));
  const timer = window.setInterval(() => {
    if (canRefresh() && !result.loading) void refetch();
  }, 6_000);
  onCleanup(() => {
    mounted = false;
    window.clearInterval(timer);
  });

  function changePage(cursor = "") {
    const path = unread() ? notificationsLink : allNotificationsLink;
    history.replaceState(history.state, "", cursor ? `${path}?${new URLSearchParams({ after: cursor })}` : path);
    setAfter(cursor);
  }

  async function updateRead(send: () => Promise<string>, path?: string) {
    if (marking()) return;
    const focused = document.activeElement;
    setMarking(true);
    setMarkError("");
    setMarkNotice("");
    try {
      const notice = await send();
      if (!mounted) return;
      props.onRead();
      if (path) {
        props.onOpen(path);
        return;
      }
      setMarkNotice(notice);
      const updated = await refetch();
      if (!mounted) return;
      if (unread() && updated?.page?.notifications.length === 0 && after()) changePage();
      if (focused && !focused.isConnected && document.activeElement === document.body) heading?.focus();
    } catch (cause) {
      if (mounted) setMarkError(errorMessage(cause, "Could not update the notifications."));
    } finally {
      if (mounted) setMarking(false);
    }
  }

  function markOne(notification: WorkspaceNotification, path?: string) {
    return updateRead(async () => {
      await props.client.setNotificationRead(notification.id, !notification.read);
      return notification.read ? "Notification marked as unread." : "Notification marked as read.";
    }, path);
  }

  function markAll(id: string) {
    return updateRead(async () => {
      const updated = await props.client.markNotificationsReadThrough(id);
      if (!updated) return "No notifications to mark as read.";
      return `${updated} ${updated === 1 ? "notification" : "notifications"} marked as read.`;
    });
  }

  function open(event: MouseEvent, notification: WorkspaceNotification, path: string) {
    if (marking() || notification.read || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
      props.onFollow(event, path);
      return;
    }
    event.preventDefault();
    void markOne(notification, path);
  }

  return <>
    <header class="page-heading"><h1 ref={heading} tabindex={-1}>Notifications</h1></header>
    <nav class="work-inbox-nav" aria-label="Notification views">
      <a href={notificationsLink} aria-current={unread() ? "page" : undefined}
        onClick={(event) => props.onFollow(event, notificationsLink)}>Unread</a>
      <a href={allNotificationsLink} aria-current={unread() ? undefined : "page"}
        onClick={(event) => props.onFollow(event, allNotificationsLink)}>All notifications</a>
    </nav>
    <section class="card issue-detail work-inbox" aria-label="Issue notifications">
      <Show when={props.actor?.kind === "account"} fallback={
        <p class="muted">{props.profileLoading ? "Checking your account…" : "Sign in with Authentik to follow issues and receive notifications."}</p>
      }>
        <Show when={markError()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <span class="visually-hidden" role="status">{markNotice()}</span>
        <Show when={current()?.error}>{(message) => <p class="error" role="alert">{message()}
          <button type="button" onClick={() => void refetch()}>Retry</button>
        </p>}</Show>
        <Show when={!current() && result.loading}><p class="muted" role="status">Loading notifications…</p></Show>
        <Show when={current()?.page}>{(page) => <>
          <Show when={unread() && !after() && page().notifications[0]}>{(latest) =>
            <div class="issue-list-actions">
              <button type="button" disabled={marking()} onClick={() => void markAll(latest().id)}>Mark all as read</button>
            </div>
          }</Show>
          <ul class="work-inbox-list">
            <For each={page().notifications} fallback={<li class="notification-empty muted">
              {unread() ? "You have no unread notifications." : "You have no notifications yet."}
            </li>}>{(notification) => {
              const path = destination(notification);
              return <li class="notification-row">
                <a class="work-inbox-entry" href={path} onClick={(event) => open(event, notification, path)}>
                  <span><strong>{notification.issueTitle}</strong>
                    <small>{notification.projectName} / {notification.issueId}</small></span>
                  <span class="notification-details">
                    <span>{label(notification)}{notification.actorName && <> · <bdi>{notification.actorName}</bdi></>}</span>
                    <time datetime={notification.createdAt}>{new Date(notification.createdAt).toLocaleString()}</time>
                  </span>
                </a>
                <button class="review-action" type="button" disabled={marking()}
                  aria-label={`Mark notification for ${notification.issueTitle} as ${notification.read ? "unread" : "read"}`}
                  onClick={() => void markOne(notification)}>{notification.read ? "Mark unread" : "Mark read"}</button>
              </li>;
            }}</For>
          </ul>
          <div class="issue-list-actions">
            <Show when={after()}><button type="button" onClick={() => changePage()}>First page</button></Show>
            <Show when={page().nextCursor}>{(cursor) =>
              <button type="button" onClick={() => changePage(cursor())}>Older notifications</button>
            }</Show>
          </div>
        </>}</Show>
      </Show>
    </section>
  </>;
}
