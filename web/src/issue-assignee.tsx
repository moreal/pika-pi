import { createSignal, createUniqueId, For, onCleanup, Show, type JSX } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import type { CentralClient, IssueAssignment, IssueLocation } from "./central-api";
import { createSearch } from "./workspace-search-data";

export function IssueAssignee(props: {
  client: CentralClient;
  source: IssueLocation;
  assignment: IssueAssignment;
  refresh: () => Promise<unknown>;
}) {
  const name = () => props.assignment.assigneeName ?? "Unassigned";
  return <Show when={props.assignment.canAssign && props.assignment.version !== undefined} fallback={<bdi>{name()}</bdi>}>
    <AssigneePicker client={props.client} label={`Change assignee: ${name()}`} title="Change assignee"
      selectedId={props.assignment.assigneeId} unassignLabel={props.assignment.assigneeName !== null ? "Unassign issue" : undefined}
      choose={async (memberId) => {
        const version = props.assignment.version;
        if (version === undefined || (memberId !== null && memberId === props.assignment.assigneeId)) return;
        try {
          const assignment = await props.client.assignIssue(props.source, version, memberId);
          await props.refresh();
          return assignment.assigneeName === null ? "Issue unassigned." : `Assigned to ${assignment.assigneeName}.`;
        } catch (cause) {
          if (cause instanceof RunRequestError && cause.status === 409) {
            await props.refresh();
            throw new Error("The assignee changed. Check the current assignee and try again.");
          }
          throw cause;
        }
      }}><bdi>{name()}</bdi></AssigneePicker>
  </Show>;
}

export function AssigneePicker(props: {
  client: CentralClient;
  label: string;
  title: string;
  selectedId?: string | null;
  unassignLabel?: string;
  disabled?: boolean;
  children: JSX.Element;
  onOpen?: () => void;
  onClose?: () => void;
  onSaved?: () => void;
  choose: (memberId: string | null) => Promise<string | void>;
}) {
  const [open, setOpen] = createSignal(false);
  const [term, setTerm] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const title = createUniqueId();
  const search = createSearch(props.client.workspaceMembers, () => open() ? term().trim() : undefined);
  let dialog: HTMLDialogElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  let input: HTMLInputElement | undefined;
  let disposed = false;
  onCleanup(() => { disposed = true; });

  function show() {
    props.onOpen?.();
    setTerm("");
    setError("");
    setOpen(true);
    dialog?.showModal();
    input?.focus();
  }

  async function choose(memberId: string | null) {
    if (saving()) return;
    setError("");
    setNotice("");
    setSaving(true);
    try {
      const message = await props.choose(memberId);
      if (disposed) return;
      setNotice(message ?? "");
      dialog?.close();
      props.onSaved?.();
    } catch (cause) {
      if (disposed) return;
      setError(errorMessage(cause, "Could not change the assignee."));
    } finally {
      if (!disposed) setSaving(false);
    }
  }

  return <>
    <button type="button" ref={trigger} class="review-action" aria-haspopup="dialog" aria-expanded={open()}
      aria-label={props.label} disabled={props.disabled} onClick={show}>{props.children}</button>
    <span class="visually-hidden" role="status">{notice()}</span>
    <dialog ref={dialog} class="workspace-search-dialog" aria-labelledby={title}
      onCancel={(event) => { if (saving()) event.preventDefault(); }}
      onClose={() => { setOpen(false); trigger?.focus(); props.onClose?.(); }}>
      <div class="workspace-search-header">
        <h2 id={title}>{props.title}</h2>
        <button type="button" disabled={saving()} onClick={() => dialog?.close()}>Close</button>
      </div>
      <label class="field">Search teammates
        <input ref={input} type="search" class="input" value={term()} maxLength={200} disabled={saving()}
          onInput={(event) => setTerm(event.currentTarget.value)} />
      </label>
      <div class="workspace-search-options workspace-picker-options">
        <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <Show when={props.unassignLabel}>{(label) =>
          <button type="button" disabled={saving()} onClick={() => void choose(null)}>{label()}</button>
        }</Show>
        <Show when={search.state().kind === "loading"}><p class="muted" role="status">Loading teammates…</p></Show>
        <Show when={search.error()}>{(message) => <div class="issue-list-actions">
          <p class="error" role="alert">{message()}</p><button type="button" onClick={search.retry}>Retry</button>
        </div>}</Show>
        <Show when={search.found()}>{(members) =>
          <Show when={members().length} fallback={<p class="muted" role="status">No matching teammates.</p>}>
            <ul class="workspace-search-results" aria-label="Teammates">
              <For each={members()}>{(member) => <li>
                <button type="button" disabled={saving()} aria-pressed={props.selectedId === undefined ? undefined : member.id === props.selectedId}
                  onClick={() => void choose(member.id)}>
                  <strong><bdi>{member.name}</bdi></strong>
                  <Show when={member.handle || member.isMe}>
                    <small>{member.handle && <bdi>{member.handle}</bdi>}{member.handle && member.isMe && " · "}{member.isMe && "You"}</small>
                  </Show>
                </button>
              </li>}</For>
            </ul>
          </Show>
        }</Show>
      </div>
    </dialog>
  </>;
}
