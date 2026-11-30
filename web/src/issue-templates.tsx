import { createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import type { CentralClient, IssueTemplate, IssueTemplateInput } from "./central-api";
import { issueTemplatesLink, newIssueLink, projectLink } from "./central-routes";
import { DataTable, textColumn } from "./data-table";
import { isIssuePriority, isIssueStatus, issuePriorities, issueStatuses } from "./issue-triage";
import { Markdown } from "./markdown";
import { ActionButton } from "./ui/action";

type Follow = (event: MouseEvent, path: string) => void;
export type TemplateApplyMode = "fill" | "replace";

function createTemplateCatalog(client: CentralClient, project: string, includeArchived = false) {
  const [pages, setPages] = createSignal<(string | undefined)[]>([undefined]);
  const [result, { refetch }] = createResource(() => ({ after: pages().at(-1) }), async ({ after }) => {
    try {
      return { data: await client.issueTemplates(project, { after, includeArchived }) };
    } catch (cause) {
      return { error: errorMessage(cause, "Could not load issue templates.") };
    }
  });
  return {
    templates: () => result()?.data?.templates ?? [],
    error: () => result()?.error,
    loading: () => result.loading,
    hasPrevious: () => pages().length > 1,
    hasNext: () => Boolean(result()?.data?.nextCursor),
    previous: () => setPages((current) => current.slice(0, -1)),
    next: () => {
      const cursor = result()?.data?.nextCursor;
      if (cursor) setPages((current) => [...current, cursor]);
    },
    refetch,
  };
}

function TemplatePaging(props: { catalog: ReturnType<typeof createTemplateCatalog>; disabled?: boolean }) {
  return <Show when={props.catalog.hasPrevious() || props.catalog.hasNext()}>
    <div class="issue-list-actions">
      <Show when={props.catalog.hasPrevious()}>
        <button class="review-action" type="button" disabled={props.disabled || props.catalog.loading()}
          onClick={props.catalog.previous}>Previous templates</button>
      </Show>
      <Show when={props.catalog.hasNext()}>
        <button class="review-action" type="button" disabled={props.disabled || props.catalog.loading()}
          onClick={props.catalog.next}>Next templates</button>
      </Show>
    </div>
  </Show>;
}

export function IssueTemplatePicker(props: {
  client: CentralClient;
  project: string;
  hasDraft: boolean;
  disabled: boolean;
  onApply: (template: IssueTemplate, mode: TemplateApplyMode) => void;
  onFollow: Follow;
}) {
  const catalog = createTemplateCatalog(props.client, props.project);
  const [choice, setChoice] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const selection = () => catalog.templates().find(({ id }) => id === choice());
  const manage = () => issueTemplatesLink(props.project);

  function apply(mode: TemplateApplyMode) {
    const template = selection();
    if (!template || catalog.loading() || props.disabled) return;
    props.onApply(template, mode);
    setNotice(mode === "fill" ? `Filled empty fields from ${template.name}.` : `Applied ${template.name}.`);
    setChoice("");
  }

  return <div class="issue-template-picker">
    <Show when={catalog.templates().length}>
      <label class="field">Issue template
        <select class="input" value={choice()} disabled={catalog.loading() || props.disabled}
          onChange={(event) => { setChoice(event.currentTarget.value); setNotice(""); }}>
          <option value="" selected={!selection()}>Choose a template</option>
          <For each={catalog.templates()}>{(template) =>
            <option value={template.id} selected={template.id === choice()}>{template.name}</option>
          }</For>
        </select>
      </label>
      <Show when={selection()}>{(template) => <>
        <details>
          <summary>Preview template</summary>
          <Show when={template().title}><p><strong>{template().title}</strong></p></Show>
          <p class="muted">{issueStatuses[template().status]} · {issuePriorities[template().priority]}</p>
          <Show when={template().description}><Markdown source={template().description} /></Show>
          <Show when={template().criteria}><h3>Completion criteria</h3><Markdown source={template().criteria} /></Show>
        </details>
        <div class="issue-list-actions">
          <Show when={props.hasDraft} fallback={
            <button class="review-action" type="button" disabled={props.disabled || catalog.loading()}
              onClick={() => apply("replace")}>Apply template</button>
          }>
            <button class="review-action" type="button" disabled={props.disabled || catalog.loading()}
              onClick={() => apply("fill")}>Fill empty fields</button>
            <button class="review-action" type="button" disabled={props.disabled || catalog.loading()}
              onClick={() => apply("replace")}>Replace draft fields</button>
          </Show>
        </div>
      </>}</Show>
    </Show>
    <Show when={catalog.error()}>{(error) => <p class="error" role="alert">{error()}
      {" "}<button type="button" onClick={() => void catalog.refetch()}>Retry</button>
    </p>}</Show>
    <TemplatePaging catalog={catalog} disabled={props.disabled} />
    <div class="issue-list-actions">
      <a href={manage()} onClick={(event) => props.onFollow(event, manage())}>Manage templates</a>
    </div>
    <Show when={notice()}>{(message) => <p class="muted" role="status">{message()}</p>}</Show>
  </div>;
}

type TemplateEdit = { kind: "new"; id: string } | { kind: "edit"; template: IssueTemplate };

export function ProjectIssueTemplates(props: { client: CentralClient; project: string; projectName?: string; onFollow: Follow }) {
  const catalog = createTemplateCatalog(props.client, props.project, true);
  const [editor, setEditor] = createSignal<TemplateEdit>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const back = () => projectLink(props.project);
  const compose = () => newIssueLink(props.project);
  let newButton: HTMLButtonElement | undefined;
  let disposed = false;
  onCleanup(() => { disposed = true; });

  function choose(edit: TemplateEdit | undefined) {
    if (busy()) return;
    setError("");
    setNotice("");
    setEditor(edit);
    if (!edit) queueMicrotask(() => newButton?.focus());
  }

  async function mutate(save: () => Promise<IssueTemplate>, describe: (saved: IssueTemplate) => string, closeEditor = false) {
    if (busy()) return;
    setBusy(true);
    setError("");
    setNotice("");
    let restoreFocus = false;
    try {
      const saved = await save();
      if (disposed) return;
      if (closeEditor) {
        setEditor(undefined);
        restoreFocus = true;
      }
      setNotice(describe(saved));
      await catalog.refetch();
    } catch (cause) {
      if (disposed) return;
      setError(errorMessage(cause, "Could not update the issue template."));
      if (cause instanceof RunRequestError && cause.status === 409) await catalog.refetch();
    } finally {
      if (!disposed) {
        setBusy(false);
        if (restoreFocus) newButton?.focus();
      }
    }
  }

  return <>
    <header class="page-heading">
      <a class="back-link" href={back()} onClick={(event) => props.onFollow(event, back())}>‹ Issues</a>
      <h1 tabindex={-1}>Issue templates</h1>
      <p>{props.projectName ?? props.project}</p>
      <div class="issue-list-actions">
        <button ref={newButton} class="review-action" type="button" disabled={busy() || editor() !== undefined}
          onClick={() => choose({ kind: "new", id: crypto.randomUUID() })}>New template</button>
        <a href={compose()} onClick={(event) => props.onFollow(event, compose())}>New issue</a>
      </div>
    </header>
    <section class="card issue-detail" aria-label="Project issue templates" aria-busy={catalog.loading() || busy()}>
      <Show when={notice()}>{(message) => <p class="muted" role="status">{message()}</p>}</Show>
      <Show when={!editor() && error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
      <Show when={catalog.error()} fallback={
        <DataTable label="Issue templates" columns={[
          textColumn("Template"), textColumn("Default status"), textColumn("Default priority"), textColumn("Actions"),
        ]}>
          <For each={catalog.templates()} fallback={<tr><td colspan={4}>
            {catalog.loading() ? "Loading templates…" : "No templates yet."}
          </td></tr>}>{(template) => <tr>
            <th scope="row">{template.name}
              <Show when={template.archived}> <span class="muted">(Archived)</span></Show>
            </th>
            <td>{issueStatuses[template.status]}</td>
            <td>{issuePriorities[template.priority]}</td>
            <td><div class="issue-list-actions">
              <button class="review-action" type="button" disabled={busy() || Boolean(editor())}
                aria-label={`Edit ${template.name}`} onClick={() => choose({ kind: "edit", template })}>Edit</button>
              <button class="review-action" type="button" disabled={busy() || Boolean(editor())}
                aria-label={`${template.archived ? "Restore" : "Archive"} ${template.name}`}
                onClick={() => void mutate(() => props.client.setIssueTemplateArchived(props.project, template, !template.archived),
                  (saved) => `${saved.archived ? "Archived" : "Restored"} ${saved.name}.`)}>
                {template.archived ? "Restore" : "Archive"}
              </button>
            </div></td>
          </tr>}</For>
        </DataTable>
      }>{(message) => <p class="error" role="alert">{message()}
        {" "}<button type="button" onClick={() => void catalog.refetch()}>Retry</button>
      </p>}</Show>
      <TemplatePaging catalog={catalog} disabled={busy() || Boolean(editor())} />
    </section>
    <Show when={editor()} keyed>{(edit) =>
      <IssueTemplateEditor template={edit.kind === "edit" ? edit.template : undefined} busy={busy()} error={error()}
        onCancel={() => choose(undefined)} onSave={(input) => {
          const template = edit.kind === "edit" ? edit.template : undefined;
          const id = edit.kind === "new" ? edit.id : edit.template.id;
          void mutate(() => props.client.saveIssueTemplate(props.project, id, input, template?.version),
            (saved) => `Saved ${saved.name}.`, true);
        }} />
    }</Show>
  </>;
}

function IssueTemplateEditor(props: {
  template?: IssueTemplate;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onSave: (input: IssueTemplateInput) => void;
}) {
  let name: HTMLInputElement | undefined;
  onMount(() => name?.focus());
  const title = props.template ? "Edit template" : "New template";
  return <section class="card issue-detail" aria-labelledby="template-editor-title">
    <h2 id="template-editor-title">{title}</h2>
    <form aria-label={title} onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const field = (key: string) => String(data.get(key) ?? "");
      const status = field("status");
      const priority = field("priority");
      if (!isIssueStatus(status) || !isIssuePriority(priority)) return;
      props.onSave({
        name: field("name").trim(), title: field("title"), description: field("description"),
        criteria: field("criteria"), status, priority,
      });
    }}>
      <label class="field">Template name<input class="input" name="name" ref={name} required maxlength={64}
        value={props.template?.name ?? ""} readOnly={props.busy} /></label>
      <label class="field">Issue title<input class="input" name="title" maxlength={512}
        value={props.template?.title ?? ""} readOnly={props.busy} /></label>
      <label class="field">Description<textarea class="input" name="description" rows={5} maxlength={32768}
        value={props.template?.description ?? ""} readOnly={props.busy} /></label>
      <label class="field">Completion criteria<textarea class="input" name="criteria" rows={3} maxlength={16384}
        value={props.template?.criteria ?? ""} readOnly={props.busy} /></label>
      <div class="issue-triage-fields">
        <label class="field">Default status<select class="input" name="status" value={props.template?.status ?? "backlog"} disabled={props.busy}>
          <For each={Object.entries(issueStatuses)}>{([id, label]) => <option value={id}>{label}</option>}</For>
        </select></label>
        <label class="field">Default priority<select class="input" name="priority" value={props.template?.priority ?? "none"} disabled={props.busy}>
          <For each={Object.entries(issuePriorities)}>{([id, label]) => <option value={id}>{label}</option>}</For>
        </select></label>
      </div>
      <Show when={props.error}><p class="error" role="alert">{props.error}</p></Show>
      <div class="issue-list-actions">
        <ActionButton variant="primary" type="submit" disabled={props.busy}>{props.busy ? "Saving…" : "Save template"}</ActionButton>
        <ActionButton variant="tertiary" disabled={props.busy} onClick={props.onCancel}>Cancel</ActionButton>
      </div>
    </form>
  </section>;
}
