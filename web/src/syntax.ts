import { createBundledHighlighter, createSingletonShorthands } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

const languages = {
  nix: () => import("@shikijs/langs/nix"),
  json: () => import("@shikijs/langs/json"),
  rust: () => import("@shikijs/langs/rust"),
  typescript: () => import("@shikijs/langs/typescript"),
  javascript: () => import("@shikijs/langs/javascript"),
  diff: () => import("@shikijs/langs/diff"),
};

export type CodeLanguage = keyof typeof languages;
const theme = "github-dark";

const { codeToTokens } = createSingletonShorthands(createBundledHighlighter({
  engine: () => createJavaScriptRegexEngine(),
  langs: languages,
  themes: { [theme]: () => import("@shikijs/themes/github-dark") },
}));

export async function tokenize(source: string, lang: CodeLanguage) {
  return (await codeToTokens(source, { lang, theme })).tokens;
}
