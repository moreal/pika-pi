import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { CodeBlock } from "./code-block";
import { CopyLink } from "./copy-link";
import { matchesPatchCitation, patchFiles, patchLines, type PatchCitation } from "./patch-files";
import { downloadText } from "./text-download";

const numberedLineLimit = 4_000;

export function ResultDiff(props: {
  source: string;
  filename: string;
  checksum?: string | null;
  requestedFile?: string;
  fileLink?: (path: string) => string;
  citation?: PatchCitation;
}) {
  const files = createMemo(() => patchFiles(props.source));
  const citationFile = createMemo(() => {
    const citation = props.citation;
    if (!citation) return -1;
    return files().findIndex((file) => (file.oldPath === citation.file || file.newPath === citation.file) &&
      patchLines(file.source).rows.some((line) => matchesPatchCitation(file, line, citation)));
  });
  const requestedIndex = () => props.requestedFile === undefined ? citationFile() : files().findIndex((file) => file.path === props.requestedFile);
  const [choice, setChoice] = createSignal<{ requested?: string; index: string }>();
  const selection = () => {
    const current = choice();
    if (current && current.requested === props.requestedFile) return current.index;
    const index = requestedIndex();
    return index >= 0 ? String(index) : files().length === 1 ? "0" : "";
  };
  const selected = () => selection() ? files()[Number(selection())] : undefined;
  const numbered = createMemo(() => {
    const file = selected();
    if (!file) return;
    const parsed = patchLines(file.source);
    if (!parsed.rows.some((line) => line.kind === "hunk")) return;
    const citation = props.citation;
    const rows = parsed.rows.map((line) => ({ ...line, cited: Boolean(citation && matchesPatchCitation(file, line, citation)) }));
    if (rows.length <= numberedLineLimit) return { ...parsed, rows, excerpt: false };
    const citedRows = rows.flatMap((line, index) => line.cited ? [index] : []);
    if (!citedRows.length) return;
    return { ...parsed, rows: rows.filter((_, index) => citedRows.some((cited) => Math.abs(index - cited) <= 15)), excerpt: true };
  });
  let preview!: HTMLDivElement;
  createEffect(() => {
    if (!numbered()?.rows.some((row) => row.cited)) return;
    queueMicrotask(() => preview?.querySelector<HTMLElement>("[data-cited]")?.focus());
  });
  const fileLink = () => {
    const file = selected();
    return file && props.fileLink?.(file.path);
  };
  return <div class="result-diff" ref={preview}>
    <div class="result-diff-actions">
      <Show when={files().length > 1}>
        <label class="field">Changed files
          <select class="input" onChange={(event) => setChoice({ requested: props.requestedFile, index: event.currentTarget.value })}>
            <option value="" selected={!selection()}>All files ({files().length})</option>
            <For each={files()}>{(file, index) => <option value={String(index())} selected={selection() === String(index())}>{file.path}</option>}</For>
          </select>
        </label>
      </Show>
      <button type="button" class="review-action" onClick={() => downloadText(props.filename, props.source, "text/x-diff")}>
        Download patch
      </button>
      <Show when={fileLink()} keyed>{(path) => <CopyLink path={path} label="Copy file link" />}</Show>
    </div>
    <Show when={props.requestedFile !== undefined && requestedIndex() < 0}>
      <p class="muted" role="status">The linked file is no longer in this patch.</p>
    </Show>
    <Show when={props.citation && citationFile() < 0}>
      <p class="muted" role="status">This citation does not match a changed line in the submitted patch.</p>
    </Show>
    <Show when={props.checksum}><p class="muted">Patch SHA-256 <code>{props.checksum}</code></p></Show>
    <Show when={numbered()} fallback={<CodeBlock source={selected()?.source ?? props.source} language="diff" label={selected()?.path} />}>
      {(diff) => <div class="patch-code">
        <div class="patch-code-header">
          <code>{selected()?.path}</code>
          <span aria-label={`${diff().additions} ${diff().additions === 1 ? "addition" : "additions"}, ${diff().deletions} ${diff().deletions === 1 ? "deletion" : "deletions"}`}>
            +{diff().additions} −{diff().deletions}
          </span>
        </div>
        <Show when={diff().excerpt}><p class="patch-code-notice muted">Showing lines around the citation.</p></Show>
        <pre tabindex={0} aria-label={`Diff for ${selected()?.path}`}><code>
          <For each={diff().rows}>{(line) => <span class="patch-code-line" data-kind={line.kind}
            data-cited={line.cited ? "" : undefined} tabindex={line.cited ? -1 : undefined}>
            <span class="patch-code-gutter">{line.oldLine}</span><span class="patch-code-gutter">{line.newLine}</span>
            <span>{line.text}</span>
          </span>}</For>
        </code></pre>
      </div>}
    </Show>
  </div>;
}
