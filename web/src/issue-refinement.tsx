import { sessionLink } from "./routes";
import { createMemo, createSignal, For, Show } from "solid-js";
import { TextField } from "@kobalte/core/text-field";
import { errorMessage } from "./api";
import type { Issue } from "./inventory";

export interface Requirements {
  goal: string;
  scope: string;
  criteria: string;
  questions: string;
}

export interface Draft {
  id: number;
  baseVersion: number;
  proposal: Requirements;
  sessionId?: string;
}

const fields = [
  ["goal", "Goal"],
  ["scope", "Scope"],
  ["criteria", "Completion criteria"],
  ["questions", "Open questions"],
] as const;

export function IssueRefinement(props: { issue: Issue; onUpdate: (issue: Issue) => void }) {
  const [open, setOpen] = createSignal(false);
  const [context, setContext] = createSignal("");
  const [selected, setSelected] = createSignal<number>();
  const [changes, setChanges] = createSignal<Partial<Requirements>>({});
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const version = () => props.issue.acceptedRequirements?.version ?? 1;
  const draft = createMemo(() => props.issue.refinements?.find(({ id }) => id === selected()) ?? props.issue.refinements?.at(-1));
  const value = (field: keyof Requirements) => changes()[field] ?? draft()?.proposal[field] ?? "";

  async function update(adopt: boolean) {
    if (busy()) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(adopt ? "/api/issue-requirements" : "/api/issue-refinements", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(adopt
          ? { issueId: props.issue.id, draftId: draft()?.id, ...Object.fromEntries(fields.map(([field]) => [field, value(field)])) }
          : { issueId: props.issue.id, context: context() }),
      });
      const issue: Issue = await response.json();
      if (!response.ok) throw new Error(errorMessage(issue && "error" in issue ? issue.error : null, "Could not save requirements."));
      props.onUpdate(issue);
      setChanges({});
      if (adopt) {
        setNotice(`Requirements v${issue.acceptedRequirements?.version} adopted.`);
      } else {
        setSelected(issue.refinements?.at(-1)?.id);
        setNotice("Draft ready to review.");
      }
    } catch (failure) {
      setError(errorMessage(failure, "Could not save requirements."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class="requirements-panel" aria-label="Requirements">
      <h3>Requirements · v{version()}</h3>
      <Show when={props.issue.acceptedRequirements}>
        {(requirements) => <dl class="requirement-fields">
          <For each={fields}>{([field, label]) => <Show when={requirements()[field]}>
            <div><dt>{label}</dt><dd>{requirements()[field]}</dd></div>
          </Show>}</For>
        </dl>}
      </Show>
      <Show when={(props.issue.requirementVersions?.length ?? 0) > 1}>
        <details class="profile-source"><summary>Previous accepted versions</summary>
          <For each={props.issue.requirementVersions?.slice(0, -1)}>{(entry) =>
            <details class="profile-source"><summary>Requirements v{entry.version}</summary>
              <dl class="requirement-fields">
                <For each={fields}>{([field, label]) => <div><dt>{label}</dt><dd>{entry[field]}</dd></div>}</For>
              </dl>
            </details>
          }</For>
        </details>
      </Show>
      <button class="review-action" type="button" aria-expanded={open()} onClick={() => setOpen(!open())}>
        {open() ? "Hide refinement" : "Refine issue"}
      </button>
      <Show when={open()}>
        <div class="refinement-editor">
          <p class="muted">The refinement tool drafts from the issue and context you provide using a deterministic Pi model. It has no repository access.</p>
          <TextField class="field" value={context()} onChange={setContext} disabled={busy()}>
            <TextField.Label>Context (optional)</TextField.Label>
            <TextField.TextArea class="input" rows={3} placeholder="Relevant behavior, constraints, or examples" />
          </TextField>
          <div><button class="review-action" type="button" disabled={busy()} onClick={() => void update(false)}>Generate draft</button></div>
          <Show when={draft()}>{(current) =>
            <div class="refinement-editor">
              <label class="field">Draft
                <select class="input" value={String(current().id)} onChange={(event) => {
                  setSelected(Number(event.currentTarget.value));
                  setChanges({});
                }}>
                  <For each={props.issue.refinements}>{(entry) => <option value={entry.id}>Draft {entry.id} · based on v{entry.baseVersion}</option>}</For>
                </select>
              </label>
              <Show when={current().sessionId}>{(id) =>
                <a href={sessionLink(null, id())}>View refinement session</a>
              }</Show>
              <For each={fields}>{([field, label]) =>
                <TextField class="field" value={value(field)} disabled={busy()} onChange={(text) => setChanges((previous) => ({ ...previous, [field]: text }))}>
                  <TextField.Label>{label}</TextField.Label>
                  <TextField.TextArea class="input" rows={3} />
                </TextField>
              }</For>
              <div><button class="review-action" type="button"
                disabled={busy() || current().baseVersion !== version()} onClick={() => void update(true)}>Adopt requirements</button></div>
            </div>
          }</Show>
          <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
          <span class="muted" role="status">{busy() ? "Working…" : notice()}</span>
        </div>
      </Show>
    </section>
  );
}
