import { createResource, createSignal, For, Show } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import type { CentralClient, SavedIssueView } from "./central-api";
import { boardLink, projectLink } from "./central-routes";
import { issueQuery, type IssueFilters } from "./issue-triage";
import { ActionButton } from "./ui/action";

export function SavedIssueViews(props: {
  client: CentralClient;
  project: string;
  mode: SavedIssueView["mode"];
  filters: IssueFilters;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [opened, setOpened] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [announcement, setAnnouncement] = createSignal("");
  const [views, { refetch }] = createResource(opened, async () => {
    try { return { views: await props.client.savedIssueViews(props.project) }; }
    catch (cause) { return { error: errorMessage(cause, "Could not load saved views.") }; }
  });
  let nameInput!: HTMLInputElement;

  async function change(apply: () => Promise<string>) {
    if (busy()) return;
    setBusy(true);
    setError("");
    setAnnouncement("");
    try {
      setAnnouncement(await apply());
      await refetch();
    } catch (cause) {
      setError(cause instanceof RunRequestError && cause.status === 409
        ? "A saved view with this name already uses different filters or a different layout."
        : errorMessage(cause, "Could not update saved views."));
    } finally {
      setBusy(false);
    }
  }

  return <details class="saved-issue-views" onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}>
    <summary>Saved views</summary>
    <div class="saved-view-content">
      <Show when={views.loading}><p class="muted" role="status">Loading saved views…</p></Show>
      <Show when={views()?.error}>{(message) => <p class="error" role="alert">{message()}
        <button type="button" onClick={() => void refetch()}>Retry</button>
      </p>}</Show>
      <Show when={views()?.views?.length}>
        <ul aria-label="Saved issue views">
          <For each={views()?.views}>{(view) => {
            const path = (view.mode === "board" ? boardLink(props.project) : projectLink(props.project)) + issueQuery(view.filters);
            return <li>
              <a href={path} onClick={(event) => props.onFollow(event, path)}><bdi>{view.name}</bdi></a>
              <ActionButton variant="tertiary" disabled={busy()} aria-label={`Remove saved view ${view.name}`}
                onClick={() => void change(async () => {
                  await props.client.removeIssueView(props.project, view.id);
                  nameInput.focus();
                  return `Removed ${view.name}.`;
                })}>Remove</ActionButton>
            </li>;
          }}</For>
        </ul>
      </Show>
      <form class="issue-filters" aria-label="Save current view" onSubmit={(event) => {
        event.preventDefault();
        const name = nameInput.value.trim();
        if (!name) return;
        void change(async () => {
          const view = await props.client.saveIssueView(props.project, { name, mode: props.mode, filters: props.filters });
          nameInput.value = "";
          return `Saved ${view.name}.`;
        });
      }}>
        <label class="field">View name<input class="input" name="name" ref={nameInput} required maxlength={64} /></label>
        <div><button class="review-action" type="submit" disabled={busy()}>Save current view</button></div>
      </form>
      <Show when={error()}><p role="alert" class="error">{error()}</p></Show>
      <Show when={announcement()}><p class="muted" role="status">{announcement()}</p></Show>
    </div>
  </details>;
}
