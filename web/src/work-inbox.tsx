import { createEffect, createMemo, createResource, createSignal, For, on, Show } from "solid-js";
import { errorMessage } from "./api";
import { taskStates, type CentralClient, type Project, type TaskPage, type WorkspaceTask, type WorkspaceTaskQuery } from "./central-api";
import { workViews, type WorkView } from "./central-routes";
import { InboxTaskQuestion } from "./inbox-task-question";
import { ProjectSearch } from "./project-search";
import { QueuedRuntime } from "./queued-runtime";
import { refreshWhenVisible } from "./visible-refresh";
import { WorkspaceTaskList, workspaceTaskStates } from "./workspace-task-list";
import { ActionButton } from "./ui/action";
import { CollectionToolbar } from "./ui/collection-toolbar";
import { EmptyState } from "./ui/empty-state";

function taskKind(value: FormDataEntryValue | null): WorkspaceTaskQuery["kind"] {
  return value === "review" || value === "implementation" ? value : undefined;
}

function queryFromSearch(search: string, mode: WorkView): WorkspaceTaskQuery {
  const params = new URLSearchParams(search);
  return {
    project: params.get("project") || undefined,
    state: mode === "all" ? taskStates.find((state) => state === params.get("state")) : undefined,
    kind: taskKind(params.get("kind")),
    assignee: params.get("assignee") === "me" ? "me" : undefined,
    after: params.get("after") || undefined,
  };
}

function queryString(query: WorkspaceTaskQuery) {
  const params = new URLSearchParams();
  if (query.project) params.set("project", query.project);
  if (query.state) params.set("state", query.state);
  if (query.kind) params.set("kind", query.kind);
  if (query.assignee) params.set("assignee", query.assignee);
  if (query.after) params.set("after", query.after);
  return params.size ? `?${params}` : "";
}

type Loaded = { key: string; page?: TaskPage<WorkspaceTask>; error?: string };

const views = [
  { id: "attention", label: "Needs an answer" },
  { id: "queued", label: "Queued" },
  { id: "all", label: "All tasks" },
] satisfies { id: WorkView; label: string }[];

export function WorkInbox(props: {
  mode: WorkView;
  search: string;
  client: CentralClient;
  personalAccount: boolean;
  taskRevision: number;
  projects?: Project[];
  onFollow: (event: MouseEvent, path: string) => void;
  onFilterChange: (path: string) => void;
  onAnswered: () => void;
}) {
  const [answered, setAnswered] = createSignal("");
  let heading!: HTMLHeadingElement;
  const attention = () => props.mode === "attention";
  const queued = () => props.mode === "queued";
  const query = createMemo(() => queryFromSearch(props.search, props.mode));
  const appliedProject = createMemo(() => query().project);
  const [projectId, setProjectId] = createSignal(appliedProject() ?? "");
  const [picked, setPicked] = createSignal<Project>();
  const [pickerOpen, setPickerOpen] = createSignal(false);
  let projectDialog!: HTMLDialogElement;
  let projectTrigger!: HTMLButtonElement;
  createEffect(on(appliedProject, (id) => setProjectId(id ?? "")));
  const knownProject = () => picked()?.id === projectId() ? picked() : props.projects?.find(({ id }) => id === projectId());
  const [resolvedProject] = createResource(() => !knownProject() && projectId(), async (id) => {
    try { return await props.client.project(id); }
    catch { return undefined; }
  });
  const projectName = () => knownProject()?.name ??
    (resolvedProject()?.id === projectId() ? resolvedProject()?.name : undefined) ?? (projectId() || "All projects");

  function chooseProject(project?: Project) {
    setPicked(project);
    setProjectId(project?.id ?? "");
    projectDialog.close();
  }

  function openProjectPicker() {
    setPickerOpen(true);
    projectDialog.showModal();
    queueMicrotask(() => {
      if (projectDialog.open) projectDialog.querySelector<HTMLInputElement>("input[type=search]")?.focus();
    });
  }
  const key = createMemo(() => queryString(query()));
  const [result, { refetch }] = createResource<Loaded, string>(key, async (requested, { value }) => {
    try {
      const filters = query();
      const page = await props.client.workspaceTasks(queued() ? { ...filters, state: "queued" } : filters, attention());
      return { key: requested, page };
    }
    catch (cause) {
      return { key: requested, page: value?.key === requested ? value.page : undefined, error: errorMessage(cause, "Could not load work.") };
    }
  });
  const current = () => result()?.key === key() ? result() : undefined;
  createEffect(on(() => props.taskRevision, () => { void refetch(); }, { defer: true }));
  refreshWhenVisible(() => { void refetch(); }, () => !result.loading);

  function change(next: WorkspaceTaskQuery) {
    setAnswered("");
    props.onFilterChange(workViews[props.mode] + queryString(next));
  }
  const activeFilters = () => {
    const filters = query();
    return [
      ...(filters.project ? [`Project: ${projectName()}`] : []),
      ...(filters.kind ? [`Task type: ${filters.kind === "implementation" ? "Implementation" : "Review"}`] : []),
      ...(filters.assignee ? ["Issue assignee: Assigned to me"] : []),
      ...(filters.state ? [`Status: ${workspaceTaskStates[filters.state]}`] : []),
    ];
  };
  const clearFilters = () => {
    setPicked(undefined);
    setProjectId("");
    change({});
  };

  const alternate = (view: WorkView) => {
    const { project, kind, assignee } = query();
    return workViews[view] + queryString({ project, kind, assignee });
  };
  return <>
    <header class="page-heading"><h1 tabindex={-1} ref={heading}>Work inbox</h1></header>
    <nav class="work-inbox-nav" aria-label="Work views">
      <For each={views}>{(view) => <a href={alternate(view.id)} aria-current={props.mode === view.id ? "page" : undefined}
        onClick={(event) => props.onFollow(event, alternate(view.id))}>{view.label}</a>}</For>
    </nav>
    <section class="card issue-detail work-inbox" aria-label={attention() ? "Tasks needing an answer" : queued() ? "Queued tasks" : "Workspace tasks"}>
      <CollectionToolbar label="Filter work" activeFilters={activeFilters()} onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const project = form.get("project");
          const state = form.get("state");
          change({ project: typeof project === "string" ? project.trim() || undefined : undefined,
            state: props.mode === "all" ? taskStates.find((entry) => entry === state) : undefined, kind: taskKind(form.get("kind")),
            assignee: props.personalAccount && form.get("assignee") === "me" ? "me" : undefined });
        }}
        primary={<div class="field">
          <label for="work-project-trigger">Project</label>
          <button type="button" id="work-project-trigger" class="input work-project-trigger" ref={projectTrigger}
            aria-haspopup="dialog" aria-label={`Project: ${projectName()}`} onClick={openProjectPicker}>{projectName()}</button>
          <input name="project" type="hidden" value={projectId()} />
        </div>}
        filters={<>
          <label class="field">Task type<select class="input" name="kind" value={query().kind ?? ""}>
            <option value="">All types</option>
            <option value="implementation">Implementation</option>
            <option value="review">Review</option>
          </select></label>
          <Show when={props.personalAccount || query().assignee}>
            <label class="field">Issue assignee<select class="input" name="assignee" value={query().assignee ?? ""}>
              <option value="">All assignments</option>
              <option value="me" disabled={!props.personalAccount}>Assigned to me</option>
            </select></label>
          </Show>
          <Show when={props.mode === "all"}>
            <label class="field">Status<select class="input" name="state" value={query().state ?? ""}>
              <option value="">All states</option>
              <For each={taskStates}>{(state) => <option value={state}>{workspaceTaskStates[state]}</option>}</For>
            </select></label>
          </Show>
        </>}
        actions={<>
          <ActionButton variant="primary" type="submit">Apply filters</ActionButton>
          <Show when={activeFilters().length}>
            <ActionButton variant="tertiary" type="button" onClick={clearFilters}>Clear all</ActionButton>
          </Show>
        </>} />
      <dialog class="workspace-search-dialog project-filter-dialog" aria-labelledby="work-project-title" ref={projectDialog}
        onClose={() => { setPickerOpen(false); projectTrigger.focus(); }}>
        <div class="workspace-search-header">
          <h2 id="work-project-title">Filter by project</h2>
          <button type="button" onClick={() => projectDialog.close()}>Close</button>
        </div>
        <div class="workspace-search-options workspace-picker-options">
          <Show when={pickerOpen()}>
            <button type="button" class="review-action" onClick={() => chooseProject()}>All projects</button>
            <ProjectSearch client={props.client} projects={props.projects} onFirst={chooseProject}
              renderChoice={(project) => <button type="button" onClick={() => chooseProject(project)}>
                <span><strong>{project.name}</strong><small>{project.id}</small></span>
              </button>} />
          </Show>
        </div>
      </dialog>
      <Show when={queued() && !query().assignee && query().project} keyed>{(project) =>
        <QueuedRuntime client={props.client} project={project} kind={query().kind} onFollow={props.onFollow} />
      }</Show>
      <Show when={current()?.error}>{(error) => <p class="error" role="alert">{error()} <button type="button" onClick={() => void refetch()}>Retry</button></p>}</Show>
      <p class="work-inbox-feedback" role="status">{answered()}</p>
      <Show when={!current()?.page && result.loading}><p role="status" class="muted">Loading work…</p></Show>
      <Show when={current()?.page}>{(page) => <>
        <Show when={page().tasks.length > 0} fallback={<EmptyState compact title={attention() && query().assignee ? "No tasks on your assigned issues need an answer." : attention() ? "No tasks need an answer." :
          queued() ? "No queued tasks match these filters." : "No tasks match these filters."} />}>
          <WorkspaceTaskList tasks={page().tasks} showIssue onFollow={props.onFollow}
            renderQuestion={attention() ? (task) => <InboxTaskQuestion client={props.client} task={task}
              onAnswered={(hadFocus) => {
                if (hadFocus) heading.focus();
                setAnswered("Answer sent for “" + task.outcome + "”.");
                props.onAnswered();
                void refetch();
              }} /> : undefined} />
        </Show>
        <div class="issue-list-actions">
          <Show when={query().after}><button type="button" onClick={() => change({ ...query(), after: undefined })}>First page</button></Show>
          <Show when={page().nextCursor}>{(cursor) =>
            <button type="button" onClick={() => change({ ...query(), after: cursor() })}>Older tasks</button>
          }</Show>
        </div>
      </>}</Show>
    </section>
  </>;
}
