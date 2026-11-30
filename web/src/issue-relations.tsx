import { createEffect, createResource, createSignal, For, Show } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import type { CentralClient, EditableIssueRelationKind, IssueLocation, IssueRelationKind } from "./central-api";
import { issueLink } from "./central-routes";
import { issueStatuses } from "./issue-triage";
import { createWorkspaceSearch } from "./workspace-search-data";

export const issueRelationLabels = {
  blocked_by: "Blocked by",
  blocks: "Blocks",
  related: "Related to",
  duplicate_of: "Duplicate of",
  has_duplicate: "Duplicates",
} satisfies Record<IssueRelationKind, string>;

type LinkChoice = EditableIssueRelationKind | "duplicate_of";
const relationKinds: IssueRelationKind[] = ["duplicate_of", "has_duplicate", "blocked_by", "blocks", "related"];
const editableKinds: EditableIssueRelationKind[] = ["blocked_by", "blocks", "related"];

export function IssueRelations(props: {
  active: boolean;
  client: CentralClient;
  source: IssueLocation;
  version: number;
  duplicate: boolean;
  onDuplicateChanged: () => Promise<void>;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [term, setTerm] = createSignal("");
  const [open, setOpen] = createSignal(false);
  const [kind, setKind] = createSignal<LinkChoice>("related");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  let searchInput: HTMLInputElement | undefined;
  let duplicateButton: HTMLButtonElement | undefined;
  const [links, { refetch }] = createResource(() => props.active && props.source, async (source) => {
    try {
      return { data: await props.client.issueRelations(source) };
    } catch (cause) {
      return { error: errorMessage(cause, "Could not load linked issues.") };
    }
  });
  const search = createWorkspaceSearch(props.client.searchWorkspace, () => props.active && open() ? term() : "", () => "issue");
  const canChooseOriginal = () => links()?.data !== undefined &&
    !links()?.data?.some((link) => link.kind === "has_duplicate");
  const choices = (): LinkChoice[] => canChooseOriginal() ? [...editableKinds, "duplicate_of"] : editableKinds;
  createEffect(() => {
    if (kind() === "duplicate_of" && !canChooseOriginal()) {
      setKind("related");
      setTerm("");
      setOpen(false);
    }
  });

  const eligible = () => search.found()?.results.filter((hit) => hit.kind === "issue").filter((hit) =>
    !(hit.projectId === props.source.project && hit.id === props.source.issue) &&
    !links()?.data?.some((link) => link.project === hit.projectId && link.issue === hit.id && link.kind === kind()),
  ) ?? [];

  function chooseDuplicate() {
    setKind("duplicate_of");
    setTerm("");
    setOpen(true);
    queueMicrotask(() => searchInput?.focus());
  }

  async function change(method: "PUT" | "DELETE", target: IssueLocation, relationship: LinkChoice, title: string) {
    if (busy()) return;
    setError("");
    setNotice("");
    setBusy(true);
    let duplicateChanged = false;
    try {
      if (relationship === "duplicate_of") {
        if (method === "PUT") {
          await props.client.markIssueDuplicate(props.source, target, props.version);
          setNotice(props.duplicate ? `Original changed to ${title}.` : `Marked as a duplicate of ${title}.`);
        } else {
          await props.client.clearIssueDuplicate(props.source, props.version);
          setNotice("Removed duplicate status.");
        }
        setKind("related");
        setOpen(false);
        await props.onDuplicateChanged();
      } else {
        await props.client.updateIssueRelation({ source: props.source, target, kind: relationship, method });
        setNotice(`${method === "PUT" ? "Linked" : "Unlinked"} ${title}.`);
      }
      if (method === "PUT") setTerm("");
      await refetch();
      duplicateChanged = relationship === "duplicate_of";
    } catch (cause) {
      setError(errorMessage(cause, "Could not update linked issues."));
      if (relationship === "duplicate_of" && cause instanceof RunRequestError && cause.status === 409) {
        await props.onDuplicateChanged();
        await refetch();
      }
    } finally {
      setBusy(false);
      if (duplicateChanged && props.active) duplicateButton?.focus();
    }
  }

  return <section class="card issue-detail" aria-labelledby="issue-relations-title">
    <h2 id="issue-relations-title">Issue relationships</h2>
    <Show when={links.loading && !links()}><p class="muted" role="status">Loading linked issues…</p></Show>
    <Show when={links()?.error}>{(message) =>
      <p class="error" role="alert">{message()} <button type="button" onClick={() => void refetch()}>Retry</button></p>
    }</Show>
    <Show when={links()?.data}>{(entries) =>
      <Show when={entries().length > 0} fallback={<p class="muted">No linked issues.</p>}>
        <For each={relationKinds}>{(relationship) =>
          <Show when={entries().some((link) => link.kind === relationship)}>
            <h3>{issueRelationLabels[relationship]}</h3>
            <ul class="issue-relations-list" aria-label={issueRelationLabels[relationship]}>
              <For each={entries().filter((link) => link.kind === relationship)}>{(link) => {
                const path = () => issueLink(link.project, link.issue);
                return <li>
                  <a href={path()} onClick={(event) => props.onFollow(event, path())}>
                    <strong>{link.title}</strong>
                    <small>{link.project} / {link.issue}</small>
                  </a>
                  <span class="issue-status" data-status={link.status}>{issueStatuses[link.status]}</span>
                  <Show when={link.kind !== "has_duplicate" && link.kind}>{(action) =>
                    <button class="review-action" type="button" disabled={busy()}
                      aria-label={action() === "duplicate_of" ? "Remove duplicate status" : `Unlink ${issueRelationLabels[relationship].toLowerCase()} ${link.title}`}
                      onClick={() => void change("DELETE", link, action(), link.title)}>
                      {action() === "duplicate_of" ? "Remove duplicate status" : "Unlink"}
                    </button>
                  }</Show>
                </li>;
              }}</For>
            </ul>
          </Show>
        }</For>
      </Show>
    }</Show>
    <p class="error" role="alert" hidden={!error()}>{error()}</p>
    <p role="status" hidden={!notice()}>{notice()}</p>
    <Show when={canChooseOriginal()}>
      <button ref={duplicateButton} class="review-action" type="button" disabled={busy()} onClick={chooseDuplicate}>
        {props.duplicate ? "Change original" : "Mark as duplicate"}
      </button>
    </Show>
    <details open={open()} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Link issue</summary>
      <div class="issue-relation-picker">
        <label class="field">Relationship
          <select class="input" onChange={(event) => {
            const choice = choices().find((entry) => entry === event.currentTarget.value);
            if (choice) setKind(choice);
          }}>
            <For each={choices()}>{(relationship) =>
              <option value={relationship} selected={relationship === kind()}>{issueRelationLabels[relationship]}</option>
            }</For>
          </select>
        </label>
        <label class="field">Find an issue
          <input ref={searchInput} class="input" type="search" maxlength={200} value={term()} onInput={(event) => setTerm(event.currentTarget.value)} />
        </label>
        <Show when={kind() === "duplicate_of" && !props.duplicate}>
          <p class="muted">Selecting an original closes this issue as a duplicate.</p>
        </Show>
        <Show when={search.state().kind === "loading"}><p role="status" class="muted">Searching…</p></Show>
        <Show when={search.error()}>{(message) =>
          <p class="error" role="alert">{message()} <button type="button" onClick={search.retry}>Retry</button></p>
        }</Show>
        <Show when={search.found()}>{(page) =>
          <Show when={eligible().length > 0} fallback={<p class="muted" role="status">No available matches. Refine the search.</p>}>
            <ul class="issue-relations-list" aria-label="Matching issues">
              <For each={eligible()}>{(hit) =>
                <li><button type="button" class="review-action" disabled={busy()}
                  aria-label={kind() === "duplicate_of"
                    ? `${props.duplicate ? "Change original to" : "Mark as duplicate of"} ${hit.title}`
                    : `Link ${hit.title}`}
                  onClick={() => void change("PUT", { project: hit.projectId, issue: hit.id }, kind(), hit.title)}>
                  <strong>{hit.title}</strong>
                  <small>{hit.projectName} / {hit.id}</small>
                </button></li>
              }</For>
            </ul>
            <Show when={page().hasMore}><p class="muted">Refine the search to see other issues.</p></Show>
          </Show>
        }</Show>
      </div>
    </details>
  </section>;
}
