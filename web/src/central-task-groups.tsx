import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { errorMessage } from "./api";
import type { CentralClient, Project, TaskGroup, TaskGroupTargetRequest, TaskState } from "./central-api";
import { ImplementationProgress } from "./central-implementation-history";
import { implementationLink, taskGroupLink, taskGroupsLink } from "./central-routes";
import { createTaskDetail } from "./central-task-detail";
import { DataTable, StatusLabel, textColumn } from "./data-table";
import { beginTaskRequest } from "./task-requests";

const labels: Record<TaskState, string> = {
  queued: "Queued", running: "Running", waiting: "Waiting", succeeded: "Succeeded",
  failed: "Failed", cancelled: "Cancelled",
};
const idPattern = "(?!(?:\\.|\\.\\.)$)[A-Za-z0-9_.\\-]{1,128}";
const planningLabels: Record<NonNullable<TaskGroup["planning"]>["state"], string> = {
  pending: "Planning", applied: "Plan applied", failed: "Planning failed", cancelled: "Planning cancelled",
};

function active(state?: TaskState) {
  return state === "queued" || state === "running" || state === "waiting";
}

function groupLabel(group: TaskGroup) {
  return group.planning?.state === "pending" ? planningLabels.pending : labels[group.state];
}

function heading(outcome: string) {
  const [line] = outcome.trim().split(/\r?\n/, 1);
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

type Follow = (event: MouseEvent, path: string) => void;

export function TaskGroupList(props: {
  client: CentralClient;
  projects?: Project[];
  onFollow: Follow;
  onOpen: (path: string) => void;
}) {
  const [groups, { refetch }] = createResource(async () => {
    try { return { items: await props.client.taskGroups() }; }
    catch (cause) { return { error: errorMessage(cause, "Could not load task groups.") }; }
  });
  const timer = window.setInterval(() => {
    if (!document.hidden && !groups.loading) void refetch();
  }, 5000);
  onCleanup(() => window.clearInterval(timer));

  return <>
    <header class="page-heading"><h1 tabindex={-1}>Task groups</h1></header>
    <section class="card issue-detail" aria-label="Cross-project work">
      <TaskGroupForm client={props.client} projects={props.projects} onOpen={props.onOpen} />
      <Show when={groups()?.error}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
      <Show when={groups.loading && !groups()}><p role="status">Loading task groups…</p></Show>
      <Show when={groups()?.items}>
        <ul class="central-issue-list task-group-list">
          <For each={groups()?.items} fallback={<li>No task groups.</li>}>{(group) => {
            const link = taskGroupLink(group.id);
            return <li>
              <div><a href={link} onClick={(event) => props.onFollow(event, link)}>{heading(group.outcome)}</a>
                <small>{group.targets.map((target) => target.project).join(" · ")}</small>
              </div>
              <StatusLabel phase={group.phase} label={groupLabel(group)} />
            </li>;
          }}</For>
        </ul>
      </Show>
    </section>
  </>;
}

function targetRow(id: number) {
  const [project, setProject] = createSignal("");
  return { id, project, setProject };
}

function TargetFields(props: {
  client: CentralClient;
  row: ReturnType<typeof targetRow>;
  position: number;
  projectIds: string[];
  busy: boolean;
  remove?: () => void;
}) {
  const { id, project, setProject } = props.row;
  const [issues] = createResource(() => project() || false, async (project) => {
    try { return await props.client.issues(project); }
    catch { return []; }
  });
  const issueList = `task-group-issues-${id}`;
  const prerequisites = () => props.projectIds.filter((other) => other !== project());
  return <fieldset class="task-group-target" disabled={props.busy}>
    <legend>Target {props.position}</legend>
    <label class="field">Project ID
      <input class="input" name={`project-${id}`} list="task-group-projects" required pattern={idPattern}
        onChange={(event) => setProject(event.currentTarget.value.trim())} />
    </label>
    <label class="field">Issue ID
      <input class="input" name={`issue-${id}`} list={issueList} required pattern={idPattern} />
    </label>
    <datalist id={issueList}><For each={project() && !issues.loading ? issues() : undefined}>{(issue) =>
      <option value={issue.id} label={issue.title} />
    }</For></datalist>
    <details class="task-group-instructions">
      <summary>Target instructions</summary>
      <label class="field">Target outcome
        <textarea class="input" name={`outcome-${id}`} rows={3} maxlength={16_384} />
        <small class="field-description">Leave blank to use the group outcome.</small>
      </label>
      <label class="field">Constraints
        <textarea class="input" name={`constraints-${id}`} rows={2} maxlength={16_384} />
        <small class="field-description">Enter one per line.</small>
      </label>
      <label class="field">Acceptance criteria
        <textarea class="input" name={`criteria-${id}`} rows={2} maxlength={16_384} />
        <small class="field-description">Enter one per line.</small>
      </label>
    </details>
    <Show when={project() && prerequisites().length > 0}>
      <fieldset class="task-group-prerequisites">
        <legend>Wait for these projects to succeed</legend>
        <For each={prerequisites()}>{(other) => <label>
          <input type="checkbox" name={`dependsOn-${id}`} value={other} />
          {other}
        </label>}</For>
      </fieldset>
    </Show>
    <Show when={props.remove}>{(remove) =>
      <button type="button" aria-label={`Remove target ${props.position}`} onClick={() => remove()()}>Remove</button>
    }</Show>
  </fieldset>;
}

function TaskGroupForm(props: { client: CentralClient; projects?: Project[]; onOpen: (path: string) => void }) {
  const [rows, setRows] = createSignal([targetRow(1), targetRow(2)]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const projectIds = () => [...new Set(rows().map((row) => row.project()).filter(Boolean))];
  let nextRow = 3;

  async function submit(form: FormData) {
    if (busy()) return;
    const field = (name: string) => String(form.get(name) ?? "").trim();
    const lines = (name: string) => field(name).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const outcome = field("outcome");
    const planningProject = field("planningProject");
    const targets = rows().map(({ id }): TaskGroupTargetRequest => {
      const project = field(`project-${id}`);
      const issueId = field(`issue-${id}`);
      const targetOutcome = field(`outcome-${id}`);
      const constraints = lines(`constraints-${id}`);
      const criteria = lines(`criteria-${id}`);
      const dependsOn = form.getAll(`dependsOn-${id}`).map(String);
      return {
        project,
        issueId,
        ...(targetOutcome && { outcome: targetOutcome }),
        ...(constraints.length && { constraints }),
        ...(criteria.length && { criteria }),
        ...(dependsOn.length && { dependsOn }),
      };
    });
    if (!outcome) { setError("Enter the desired outcome."); return; }
    if (new Set(targets.map((target) => target.project)).size !== targets.length) {
      setError("Choose a different project for each target.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const submission = { outcome, targets, ...(planningProject && { planningProject }) };
      const request = await beginTaskRequest({ kind: "implementation-group", ...submission });
      const group = await props.client.submitTaskGroup({ requestId: request.requestId, ...submission });
      request.acknowledge();
      props.onOpen(taskGroupLink(group.id));
    } catch (cause) {
      setError(errorMessage(cause, "Could not submit the task group."));
    } finally {
      setBusy(false);
    }
  }

  return <details class="task-group-form">
    <summary>New task group</summary>
    <form aria-label="New task group" onSubmit={(event) => {
      event.preventDefault();
      void submit(new FormData(event.currentTarget));
    }}>
      <label class="field">Desired outcome<textarea class="input" name="outcome" rows={4} required maxlength={16_384} disabled={busy()} /></label>
      <p class="field-description">Choose two to eight projects, each with a linked issue.</p>
      <datalist id="task-group-projects"><For each={props.projects}>{(project) =>
        <option value={project.id} label={project.name} />
      }</For></datalist>
      <For each={rows()}>{(row, index) => <TargetFields client={props.client} row={row} position={index() + 1}
        projectIds={projectIds()} busy={busy()}
        remove={rows().length > 2 && !busy() ? () => setRows((current) => current.filter((entry) => entry !== row)) : undefined} />}</For>
      <label class="field">Planning
        <select class="input" name="planningProject" disabled={busy()}>
          <option value="">Use target instructions</option>
          <For each={projectIds()}>{(project) => <option value={project}>Let {project} plan the group</option>}</For>
        </select>
        <small class="field-description">Choose a project to have its agent propose target outcomes and dependencies.</small>
      </label>
      <div class="task-group-actions">
        <Show when={rows().length < 8}>
          <button type="button" disabled={busy()} onClick={() => setRows((current) => [...current, targetRow(nextRow++)])}>Add target</button>
        </Show>
        <button class="review-action" type="submit" disabled={busy()}>{busy() ? "Submitting…" : "Submit task group"}</button>
      </div>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
    </form>
  </details>;
}

export function TaskGroupView(props: { client: CentralClient; id: string; onFollow: Follow }) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const detail = createTaskDetail({ selection: () => props.id, load: props.client.taskGroup, failureMessage: "Could not load the task group." });
  const timer = window.setInterval(() => {
    if (!document.hidden && !busy() && !detail.loading() &&
      (detail.unavailable() || active(detail.data()?.state))) void detail.refetch();
  }, 2500);
  onCleanup(() => window.clearInterval(timer));

  async function cancel() {
    if (busy() || detail.loading()) return;
    setBusy(true);
    setError("");
    try { detail.replace(await props.client.cancelTaskGroup(props.id)); }
    catch (cause) { setError(errorMessage(cause, "Could not cancel the task group.")); }
    finally { setBusy(false); }
  }

  return <>
    <header class="page-heading">
      <a class="back-link" href={taskGroupsLink} onClick={(event) => props.onFollow(event, taskGroupsLink)}>‹ Task groups</a>
      <h1 tabindex={-1}>{heading(detail.data()?.outcome ?? "Task group")}</h1>
    </header>
    <Show when={detail.error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
    <Show when={detail.loading() && !detail.data()}><p role="status">Loading task group…</p></Show>
    <Show when={detail.data()}>{(group) => <section class="card issue-detail" aria-label="Task group details">
      <div class="task-group-status"><p role="status"><StatusLabel phase={group().phase} label={groupLabel(group())} /></p>
        <Show when={group().cancellable}>
          <button type="button" disabled={busy() || detail.loading()} onClick={() => void cancel()}>{busy() ? "Cancelling…" : "Cancel task group"}</button>
        </Show></div>
      <Show when={group().outcome.trim() !== heading(group().outcome)}><p class="central-copy">{group().outcome}</p></Show>
      <Show when={group().planning}>{(planning) => <div class="task-group-planning">
        <p>Planning project <strong>{planning().project}</strong></p>
        <Show when={planning().state !== "pending"}>
          <p role="status">{planningLabels[planning().state]}</p>
        </Show>
        <Show when={planning().error}>{(reason) => <p class="error" role="alert">{reason()}</p>}</Show>
      </div>}</Show>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <DataTable label="Project tasks" columns={[
        textColumn("Project"), textColumn("Task"), textColumn("Prerequisites"), textColumn("Status"),
      ]}>
        <For each={group().targets}>{(target) => {
          const waiting = () => target.state === "queued" && target.dependsOn?.some((project) =>
            group().targets.find((candidate) => candidate.project === project)?.state !== "succeeded");
          const label = () => {
            if (target.cancelRequested && active(target.state)) return "Cancelling";
            if (target.phase === "planning") return "Awaiting plan";
            return waiting() ? "Waiting for prerequisites" : labels[target.state];
          };
          return <tr>
            <th scope="row">{target.project}</th>
            <td>
              <Show when={target.id} fallback={target.issueId ?? "—"}>{(taskId) =>
                <Show when={target.issueId} fallback={<code>{taskId()}</code>}>{(issueId) => {
                  const path = implementationLink(target.project, issueId(), taskId());
                  return <a href={path} onClick={(event) => props.onFollow(event, path)} aria-label={`Open implementation for ${target.project} issue ${issueId()}`}>{issueId()}</a>;
                }}</Show>
              }</Show>
              <Show when={target.outcome && target.outcome !== group().outcome ? target.outcome : undefined}>{(outcome) =>
                <p class="task-group-target-outcome central-copy">{outcome()}</p>
              }</Show>
              <Show when={target.constraints?.length || target.criteria?.length}>
                <details class="task-group-target-outcome">
                  <summary>Target instructions</summary>
                  <Show when={target.constraints?.length}>
                    <strong>Constraints</strong>
                    <ul><For each={target.constraints}>{(entry) => <li class="central-copy">{entry}</li>}</For></ul>
                  </Show>
                  <Show when={target.criteria?.length}>
                    <strong>Acceptance criteria</strong>
                    <ul><For each={target.criteria}>{(entry) => <li class="central-copy">{entry}</li>}</For></ul>
                  </Show>
                </details>
              </Show>
            </td>
            <td>{target.dependsOn?.length ? target.dependsOn.join(", ") : "—"}</td>
            <td><StatusLabel phase={target.phase} label={label()} /></td>
          </tr>;
        }}</For>
      </DataTable>
      <ImplementationProgress initiallyOpen loadPage={(cursor) => props.client.taskGroupEvents(props.id, cursor)} subject={(event) => event.project} />
    </section>}</Show>
  </>;
}
