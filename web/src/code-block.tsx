import { createResource, For, Show } from "solid-js";
import type { CodeLanguage } from "./syntax";

const byExtension: Record<string, CodeLanguage> = {
  nix: "nix", json: "json", rs: "rust", ts: "typescript", mts: "typescript",
  js: "javascript", mjs: "javascript", cjs: "javascript", patch: "diff", diff: "diff",
};

export function languageForFile(path: string): CodeLanguage | undefined {
  const extension = path.split(".").at(-1)?.toLowerCase();
  return extension && Object.hasOwn(byExtension, extension) ? byExtension[extension] : undefined;
}

export function CodeBlock(props: { source: string; language?: CodeLanguage; label?: string }) {
  const [tokens] = createResource(
    () => props.language && props.source.length <= 100_000 && { source: props.source, language: props.language },
    async ({ source, language }) => {
      try {
        const { tokenize } = await import("./syntax");
        return await tokenize(source, language);
      } catch {
        return undefined;
      }
    },
  );

  return (
    <div class="code-block">
      <Show when={props.label}><div class="code-label">{props.label}</div></Show>
      <pre tabIndex={0} aria-label={props.label ?? "Source code"} data-language={props.language}>
        <code><Show when={tokens()} fallback={props.source}>{(lines) =>
          <For each={lines()}>{(line, index) => <>
            <For each={line}>{(token) => <span style={{ color: token.color }}>{token.content}</span>}</For>
            {index() < lines().length - 1 ? "\n" : undefined}
          </>}</For>
        }</Show></code>
      </pre>
    </div>
  );
}
