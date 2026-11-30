import { createSignal, Show } from "solid-js";

type CopyState = { kind: "idle" } | { kind: "copied" } | { kind: "select"; url: string };

export function CopyLink(props: { path: string; label: string }) {
  const [state, setState] = createSignal<CopyState>({ kind: "idle" });
  const selection = () => {
    const current = state();
    return current.kind === "select" ? current.url : undefined;
  };
  let field: HTMLInputElement | undefined;

  async function copy() {
    const url = new URL(props.path, window.location.origin).href;
    try {
      await navigator.clipboard.writeText(url);
      setState({ kind: "copied" });
    } catch {
      setState({ kind: "select", url });
      field?.focus();
      field?.select();
    }
  }

  return <span class="copy-link">
    <button type="button" onClick={copy}>{props.label}</button>
    <span class="muted" role="status">{state().kind === "copied" ? "Link copied" : ""}</span>
    <Show when={selection()}>{(url) =>
      <input ref={field} class="input" readonly aria-label="Link to copy" value={url()} onFocus={(event) => event.currentTarget.select()} />
    }</Show>
  </span>;
}
