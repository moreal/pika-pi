import { createEffect, createSignal, onCleanup } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient } from "./central-api";

type SearchState<T> = { kind: "idle" | "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; result: T };

export function createSearch<T, Query = string>(load: (term: Query, signal: AbortSignal) => Promise<T>, query: () => Query | undefined) {
  const [attempt, setAttempt] = createSignal(0);
  const [state, setState] = createSignal<SearchState<T>>({ kind: "idle" });

  createEffect(() => {
    attempt();
    const term = query();
    if (term === undefined) {
      setState({ kind: "idle" });
      return;
    }
    const controller = new AbortController();
    setState({ kind: "loading" });
    const timer = window.setTimeout(async () => {
      try {
        const result = await load(term, controller.signal);
        if (!controller.signal.aborted) setState({ kind: "ready", result });
      } catch (cause) {
        if (!controller.signal.aborted) setState({ kind: "error", message: errorMessage(cause, "Search is unavailable.") });
      }
    }, 200);
    onCleanup(() => { window.clearTimeout(timer); controller.abort(); });
  });

  return {
    state,
    retry: () => setAttempt((current) => current + 1),
    found: () => { const current = state(); return current.kind === "ready" ? current.result : undefined; },
    error: () => { const current = state(); return current.kind === "error" ? current.message : undefined; },
  };
}

export function createWorkspaceSearch(load: CentralClient["searchWorkspace"], query: () => string,
  kind: () => Parameters<CentralClient["searchWorkspace"]>[2] = () => undefined,
  project: () => string | undefined = () => undefined) {
  return createSearch(({ term, kind, project }, signal) => load(term, signal, kind, project), () => {
    const term = query().trim();
    return term ? { term, kind: kind(), project: project() } : undefined;
  });
}
