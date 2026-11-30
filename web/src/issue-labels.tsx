import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, IssueLabel, IssueLocation } from "./central-api";
import { compactValues } from "./display-values";

export function IssueLabelBadges(props: { labels?: IssueLabel[] }) {
  const compact = createMemo(() => compactValues(props.labels, 3));
  return <Show when={props.labels?.length}>
    <ul class="issue-labels" aria-label="Issue labels">
      <For each={compact().visible}>{(label) => <li class="issue-label"><bdi>{label.name}</bdi></li>}</For>
      <Show when={compact().hidden}>{(hidden) =>
        <li class="issue-label issue-label-more" aria-label={`${hidden()} more labels`}>+{hidden()}</li>
      }</Show>
    </ul>
  </Show>;
}

export function IssueLabelEditor(props: {
  client: CentralClient;
  source: IssueLocation;
  attached?: IssueLabel[];
  onChanged: () => Promise<unknown>;
}) {
  const [opened, setOpened] = createSignal(false);
  const [labelId, setLabelId] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [catalog, { refetch }] = createResource(opened, async () => {
    try { return { labels: await props.client.issueLabels(props.source.project) }; }
    catch (cause) { return { error: errorMessage(cause, "Could not load project labels.") }; }
  });
  const available = () => catalog()?.labels?.filter((label) =>
    !props.attached?.some((attached) => attached.id === label.id)) ?? [];
  let summary!: HTMLElement;

  async function change(apply: () => Promise<unknown>) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      await apply();
      await props.onChanged();
    } catch (cause) {
      setError(errorMessage(cause, "Could not update issue labels."));
    } finally {
      setBusy(false);
    }
  }

  return <section class="card issue-detail" aria-labelledby="issue-labels-heading">
    <h2 id="issue-labels-heading">Labels</h2>
    <Show when={props.attached?.length} fallback={<p class="muted">No labels on this issue.</p>}>
      <ul class="issue-labels" aria-label="Assigned labels">
        <For each={props.attached}>{(label) => <li>
          <button class="issue-label" type="button" disabled={busy()} aria-label={`Remove label ${label.name}`}
            onClick={() => void change(async () => {
              await props.client.updateIssueLabel(props.source, label.id, false);
              summary.focus();
            })}><bdi>{label.name}</bdi><span aria-hidden="true">×</span></button>
        </li>}</For>
      </ul>
    </Show>
    <details onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}>
      <summary ref={summary}>Add label</summary>
      <div class="issue-label-editor">
        <Show when={catalog.loading}><p role="status" class="muted">Loading project labels…</p></Show>
        <Show when={catalog()?.error}>{(message) => <p role="alert" class="error">{message()}
          <button type="button" onClick={() => void refetch()}>Retry</button></p>}</Show>
        <Show when={available().length}>
          <form aria-label="Add existing label" class="issue-filters" onSubmit={(event) => {
            event.preventDefault();
            const id = labelId();
            if (!id) return;
            void change(async () => {
              await props.client.updateIssueLabel(props.source, id, true);
              setLabelId("");
            });
          }}>
            <label class="field">Project label<select class="input" required value={labelId()} disabled={busy()}
              onChange={(event) => setLabelId(event.currentTarget.value)}>
              <option value="">Choose a label</option>
              <For each={available()}>{(label) => <option value={label.id}>{label.name}</option>}</For>
            </select></label>
            <div><button class="review-action" type="submit" disabled={busy() || !labelId()}>Add to issue</button></div>
          </form>
        </Show>
        <form aria-label="Create label" class="issue-filters" onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const name = new FormData(form).get("name");
          if (typeof name !== "string" || !name.trim()) return;
          void change(async () => {
            const label = await props.client.createIssueLabel(props.source.project, name);
            void refetch();
            await props.client.updateIssueLabel(props.source, label.id, true);
            form.reset();
          });
        }}>
          <label class="field">New label name<input class="input" name="name" required maxlength={48} disabled={busy()} /></label>
          <div><button class="review-action" type="submit" disabled={busy()}>Create and add</button></div>
        </form>
      </div>
    </details>
    <Show when={error()}>{(message) => <p role="alert" class="error">{message()}</p>}</Show>
  </section>;
}
