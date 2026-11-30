import { createResource, onCleanup, onMount, Show } from "solid-js";
import { errorMessage } from "./api";
import type { PatchCitation } from "./patch-files";
import { Diff } from "./patterns/diff";

export function ReviewPatchDialog(props: {
  id: string;
  citation?: PatchCitation;
  load: (id: string, signal: AbortSignal) => Promise<string>;
  onClose: () => void;
}) {
  let dialog!: HTMLDialogElement;
  let pending: AbortController | undefined;
  const [patch, { refetch }] = createResource(async () => {
    pending?.abort();
    pending = new AbortController();
    try { return { source: await props.load(props.id, pending.signal) }; }
    catch (cause) { return { error: errorMessage(cause, "Could not load the submitted patch.") }; }
  });
  onMount(() => dialog.showModal());
  onCleanup(() => pending?.abort());

  return <dialog class="review-patch-dialog" aria-labelledby="review-patch-title" ref={dialog} onClose={props.onClose}>
    <header class="issue-create-heading">
      <h4 id="review-patch-title">Submitted patch</h4>
      <button type="button" onClick={() => dialog.close()}>Close</button>
    </header>
    <Show when={patch.loading}><p class="muted" role="status">Loading patch…</p></Show>
    <Show when={!patch.loading && patch()?.error}>{(message) =>
      <p role="alert" class="error">{message()} <button type="button" onClick={() => void refetch()}>Retry</button></p>
    }</Show>
    <Show when={patch()?.source}>{(source) =>
      <Diff source={source()} filename={`${props.id}.patch`} citation={props.citation} />
    }</Show>
  </dialog>;
}
