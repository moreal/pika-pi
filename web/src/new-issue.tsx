import { TextField } from "@kobalte/core/text-field";
import { createSignal, For, Show } from "solid-js";
import { errorMessage } from "./api";
import { entityLink, sessionLink } from "./routes";
import type { Requirements } from "./issue-refinement";

const fields = [
  ["goal", "Refined goal"],
  ["scope", "Scope"],
  ["criteria", "Completion criteria"],
  ["questions", "Open questions"],
] as const;

export function NewIssue(props: { onCreated: (id: string) => void }) {
  const [busy, setBusy] = createSignal<"preview" | "save">();
  const [error, setError] = createSignal("");
  const [preview, setPreview] = createSignal<{ id: string; title: string; sessionId: string; requirements: Requirements }>();

  async function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    if (busy()) return;
    const values = new FormData(event.currentTarget);
    const issue = { request: String(values.get("request") ?? "").trim() };
    if (!issue.request) {
      setError("Describe what you want done.");
      return;
    }
    const action = event.submitter?.getAttribute("value");
    const current = preview();
    const generating = action === "preview";
    const refining = action === "refined" && current;
    setBusy(generating ? "preview" : "save");
    setError("");
    try {
      const response = await fetch(generating ? "/api/issue-previews" : "/api/issues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(refining
          ? { ...issue, previewId: current.id, requirements: current.requirements }
          : issue),
      });
      const result = await response.json();
      if (!response.ok || typeof result?.id !== "string") {
        throw new Error(errorMessage(result?.error, generating ? "Could not generate a draft." : "Could not create the issue."));
      }
      if (generating) {
        setPreview({ id: result.id, title: result.title, sessionId: result.sessionId, requirements: result.proposal });
        queueMicrotask(() => document.getElementById("new-issue-draft")?.focus());
      } else {
        props.onCreated(result.id);
      }
    } catch (failure) {
      setError(errorMessage(failure, "Could not complete this action."));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <>
      <header class="page-heading">
        <a class="back-link" href={entityLink("issues")}>‹ Issues</a>
        <h1 tabindex={-1}>New issue</h1>
        <p>Describe the outcome you want. Refine the requirements here if you need a more detailed draft.</p>
      </header>
      <section class="card review-form" aria-label="Issue creation">
        <form onSubmit={submit}>
          <TextField class="field" name="request" required onChange={() => setPreview(undefined)}>
            <TextField.Label>What would you like done?</TextField.Label>
            <TextField.TextArea class="input" rows={7} readOnly={!!busy()} />
          </TextField>
          <Show when={preview()}>
            {(draft) => <section class="refinement-editor" aria-labelledby="new-issue-draft">
              <h2 id="new-issue-draft" tabindex={-1}>Refined requirements</h2>
              <p><strong>Generated title</strong> · {draft().title}</p>
              <p class="muted">Review and edit this Pi draft before saving it with the original request.</p>
              <a href={sessionLink(null, draft().sessionId)} target="_blank" rel="noopener">View refinement session (opens in a new tab)</a>
              <For each={fields}>{([field, label]) =>
                <TextField class="field" value={draft().requirements[field]} disabled={!!busy()}
                  onChange={(text) => setPreview((previous) => previous && ({
                    ...previous, requirements: { ...previous.requirements, [field]: text },
                  }))}>
                  <TextField.Label>{label}</TextField.Label>
                  <TextField.TextArea class="input" rows={3} />
                </TextField>
              }</For>
            </section>}
          </Show>
          <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
          <div class="form-footer issue-create-actions">
            <button class="secondary-submit" type="submit" value="preview" disabled={!!busy()}>
              {busy() === "preview" ? "Refining…" : preview() ? "Generate again" : "Refine requirements"}
            </button>
            <Show when={preview()}>
              <button class="secondary-submit" type="submit" value="original" disabled={!!busy()}>Create as written</button>
            </Show>
            <button type="submit" value={preview() ? "refined" : "original"} disabled={!!busy()}>
              {busy() === "save" ? "Creating…" : preview() ? "Create refined issue" : "Create issue"}
            </button>
          </div>
        </form>
      </section>
    </>
  );
}
