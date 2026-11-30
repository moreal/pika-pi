import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Session } from "./api";
import { DataTable, numericColumn, StatusLabel, textColumn } from "./data-table";
import { CodeBlock } from "./code-block";
import { RuntimeLogo } from "./runtime-logo";
import { entityLink, runLink, sections, sessionLink, type Section } from "./routes";
import { IssueRefinement, type Draft, type Requirements } from "./issue-refinement";
import { IssueReviews } from "./issue-reviews";
import type { TableColumn } from "./ui/table-model";

export interface Issue {
  id: string; title: string; goal?: string; criteria?: string;
  latestRunId: string | null; latestRunKind?: "implementation" | null; latestRunCommitSha?: string | null; phase: string; runCount: number;
  refinements?: Draft[];
  acceptedRequirements?: Requirements & { version: number };
  requirementVersions?: (Requirements & { version: number })[];
}

export interface Inventory {
  project: string;
  issues: Issue[];
  runs: { id: string; issueId: string; prompt: string; phase: string; revision: string; kind?: "implementation" | null; commitSha?: string | null }[];
  devices: { id: string; latestRunId: string }[];
  profiles: {
    id: string; role: string; storePath: string; skills: string[]; tools: string[];
    description: string; definitionPath: string; definitionSource: string;
    nodeVersion: string; piSdkVersion: string; system: string;
    sessionTools?: string[]; reviewTools?: string[];
    flakeSource: string; flakeLockSource: string; closure: string[];
  }[];
  toolCalls: { id: string; toolId: string; sessionId: string; runId: string | null; issueId: string | null;
    profile: string; name: string; ok: boolean; durationMs: number }[];
  sessions: { id: string; runId: string | null; issueId?: string | null; execution?: Session; profile: string; stage: string; deviceId: string | null; workerId: string | null; messageCount: number | null }[];
  workers: { key: string; id: string; deviceId: string; profile: string; attemptId: string; latestRunId: string }[];
}

const columns: Record<Section, readonly TableColumn[]> = {
  issues: [textColumn("Issue"), textColumn("Latest status"), numericColumn("Runs"), textColumn("Actions")],
  runs: [textColumn("Run"), textColumn("Review prompt"), textColumn("Revision"), textColumn("Status")],
  devices: [textColumn("Device"), numericColumn("Observed workers"), textColumn("Latest run")],
  workers: [textColumn("Worker"), textColumn("Device"), textColumn("Profile"), textColumn("Latest attempt"), textColumn("Latest run")],
  profiles: [textColumn("Profile"), textColumn("Role"), textColumn("Skills"), textColumn("Tools"), textColumn("Nix environment")],
  sessions: [textColumn("Session"), textColumn("Stage"), textColumn("Profile"), textColumn("Worker"), numericColumn("Messages"), textColumn("Source")],
  agents: [textColumn("Agent"), textColumn("Role"), numericColumn("Recorded sessions")],
  toolCalls: [textColumn("Tool"), textColumn("Agent"), textColumn("Status"), numericColumn("Duration"), textColumn("Session")],
};

export function InventoryPanel(props: {
  section: Section;
  inventory: Inventory | undefined;
  error: string;
  query: URLSearchParams;
  followUp: (issue: Issue) => void;
  updateIssue: (issue: Issue) => void;
}) {
  const filter = (key: string) => props.query.get(key);
  const selectedIssue = () => props.inventory?.issues.find(({ id }) => id === filter("issue"));
  const selectedProfile = () => props.inventory?.profiles.find(({ id }) => id === filter("profile"));
  const selection = () => ["issue", "device", "worker", "profile", "run", "session"].filter((key) => filter(key));
  const agents = () => Array.from(new Set([
    ...(props.inventory?.profiles.map((profile) => profile.id) ?? []),
    ...(props.inventory?.sessions.map((session) => session.profile) ?? []),
  ]));
  const [search, setSearch] = createSignal("");
  const [issueStatus, setIssueStatus] = createSignal("");
  const issueStatuses = () => [...new Set(props.inventory?.issues.map((issue) => issue.phase))];
  createEffect(() => {
    props.section;
    setSearch("");
    setIssueStatus("");
  });
  const visible = createMemo(() => {
    const inventory = props.inventory;
    if (!inventory) return undefined;
    const terms = search().trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (...fields: (string | null)[]) => {
      const text = fields.join(" ").toLowerCase();
      return terms.every((term) => text.includes(term));
    };
    const scoped = (key: string, value: string | null) => !filter(key) || filter(key) === value;
    return {
      issues: inventory.issues.filter((issue) => (!issueStatus() || issue.phase === issueStatus()) && matches(issue.id, issue.title, issue.goal ?? "", issue.phase)),
      runs: inventory.runs.filter((run) => scoped("issue", run.issueId) && matches(run.id, run.prompt, run.revision, run.phase)),
      devices: inventory.devices.filter((device) => scoped("device", device.id) && matches(device.id)),
      profiles: inventory.profiles.filter((profile) =>
        scoped("profile", profile.id) && matches(profile.id, profile.role, profile.description, ...profile.skills)),
      agents: agents().filter((agent) => scoped("profile", agent) && matches(agent)),
      toolCalls: inventory.toolCalls.filter((call) =>
        scoped("session", call.sessionId) && scoped("profile", call.profile) &&
        matches(call.name, call.profile, call.sessionId, call.ok ? "succeeded" : "failed")),
      sessions: inventory.sessions.filter((session) =>
        scoped("run", session.runId) && scoped("issue", session.issueId ?? null) && scoped("profile", session.profile) &&
        scoped("worker", session.workerId) && scoped("device", session.deviceId) &&
        matches(session.id, session.stage, session.profile, session.workerId, session.runId)),
      workers: inventory.workers.filter((worker) =>
        scoped("device", worker.deviceId) && scoped("worker", worker.id) && scoped("profile", worker.profile) &&
        matches(worker.id, worker.deviceId, worker.profile, worker.attemptId)),
    };
  });
  let detailElement: HTMLElement | undefined;
  let focusedDetail = "";
  createEffect(() => {
    const selected = selectedProfile()?.id ?? "";
    if (selected && focusedDetail !== selected && window.location.hash === "#record-detail") {
      focusedDetail = selected;
      queueMicrotask(() => {
        detailElement?.scrollIntoView({ block: "start" });
        detailElement?.focus({ preventScroll: true });
      });
    }
  });
  return (
    <Show when={props.section === "issues" && filter("issue")} fallback={
    <div class="inventory-view">
      <header class="page-heading inventory-heading">
        <h1 id="inventory-title" tabindex={-1}>{sections[props.section]}</h1>
        <Show when={props.section === "issues"}>
          <a class="primary-link" href="/issues/new">New issue</a>
        </Show>
        <Show when={props.section === "runs"}>
          <a class="primary-link" href="/runs/new">Review patch</a>
        </Show>
        <Show when={props.section === "workers" || props.section === "devices"}>
          <p>Observed in saved worker results. Connection status is unavailable.</p>
        </Show>
      </header>
      <section class="card inventory" aria-labelledby="inventory-title">
      <div class="table-toolbar">
        <label class="table-search">
          <span class="visually-hidden">Search {sections[props.section].toLowerCase()}</span>
          <input type="search" value={search()} onInput={(event) => setSearch(event.currentTarget.value)}
            placeholder={`Search ${sections[props.section].toLowerCase()}…`} />
        </label>
        <Show when={props.section === "issues" && issueStatuses().length}>
          <label class="issue-status-filter">
            <span class="visually-hidden">Filter by status</span>
            <select value={issueStatus()} onChange={(event) => setIssueStatus(event.currentTarget.value)}>
              <option value="">All statuses</option>
              <For each={issueStatuses()}>{(status) => <option value={status}>
                {status === "error" ? "Failed" : status.charAt(0).toUpperCase() + status.slice(1)}
              </option>}</For>
            </select>
          </label>
        </Show>
        <Show when={visible()}>{(rows) =>
          <span class="record-count" aria-live="polite">{rows()[props.section].length} {rows()[props.section].length === 1 ? "record" : "records"}</span>
        }</Show>
      </div>
      <Show when={selection().length > 0}>
        <div class="context-bar">
          <a href={entityLink(props.section)}>All {sections[props.section].toLowerCase()}</a>
          <For each={selection()}>{(key) => <span class="context-chip">{key} <code>{filter(key)}</code></span>}</For>
        </div>
      </Show>
      <Show when={props.error}><p class="inventory-message error" role="alert">{props.error}</p></Show>
      <Show when={props.inventory} fallback={
        <DataTable label={sections[props.section]} columns={columns[props.section]}>
          <tr><td colSpan={columns[props.section].length} aria-live="polite">
            {props.error ? "Records unavailable." : "Loading records…"}
          </td></tr>
        </DataTable>
      }>
        {(inventory) => (
          <>
            <Show when={(props.section === "agents" ? agents() : inventory()[props.section]).length} fallback={<DataTable label={sections[props.section]} columns={columns[props.section]}>
              <tr><td colSpan={columns[props.section].length}>No records yet.</td></tr>
            </DataTable>}>
              <Show when={props.section === "issues"}>
                <DataTable label={sections[props.section]} columns={columns[props.section]} density="high">
                  <For each={visible()?.issues} fallback={<tr><td colSpan={4}>No matching issues.</td></tr>}>{(issue) =>
                    <tr><th scope="row"><a href={entityLink("issues", { issue: issue.id })}>{issue.title}</a></th><td><StatusLabel phase={issue.phase} kind={issue.latestRunKind} commitSha={issue.latestRunCommitSha} /></td><td class="numeric"><a href={entityLink("runs", { issue: issue.id })}>{issue.runCount}</a></td>
                      <td class="inventory-actions">
                        <Show when={issue.latestRunId}>{(id) => <a href={runLink(id())}>Latest run</a>}</Show>
                        <button type="button" onClick={() => props.followUp(issue)}>Run issue</button></td></tr>
                  }</For>
                </DataTable>
              </Show>
              <Show when={props.section === "runs"}>
                <DataTable label={sections[props.section]} columns={columns[props.section]}>
                  <For each={visible()?.runs} fallback={<tr><td colSpan={4}>No matching runs.</td></tr>}>{(run) =>
                    <tr><th scope="row"><a class="mono" href={runLink(run.id)}>{run.id}</a></th>
                      <td>{run.prompt}<div class="entity-links"><a href={sessionLink(run.id)}>Sessions</a></div></td><td class="mono">{run.revision || "Unspecified"}</td><td><StatusLabel phase={run.phase} kind={run.kind} commitSha={run.commitSha} /></td></tr>
                  }</For>
                </DataTable>
              </Show>
              <Show when={props.section === "devices"}>
                <DataTable label={sections[props.section]} columns={columns[props.section]} density="high">
                  <For each={visible()?.devices} fallback={<tr><td colSpan={3}>No matching devices.</td></tr>}>{(device) =>
                    <tr><th scope="row" class="mono">{device.id}</th>
                      <td class="numeric"><a href={entityLink("workers", { device: device.id })}>{inventory().workers.filter((worker) => worker.deviceId === device.id).length} workers</a></td>
                      <td><a class="mono" href={runLink(device.latestRunId)}>{device.latestRunId}</a></td></tr>
                  }</For>
                </DataTable>
              </Show>
              <Show when={props.section === "profiles"}>
                <DataTable label={sections[props.section]} columns={columns[props.section]}>
                  <For each={visible()?.profiles} fallback={<tr><td colSpan={5}>No matching profiles.</td></tr>}>{(profile) =>
                    <tr data-selected={filter("profile") === profile.id}><th scope="row" class="mono"><a aria-current={filter("profile") === profile.id ? "true" : undefined} href={entityLink("profiles", { profile: profile.id }) + "#record-detail"}>{profile.id}</a></th><td>{profile.role}</td>
                      <td>{profile.skills.join(", ")}</td><td>{profile.tools.join(", ")}</td>
                      <td class="mono wrap-path">{profile.storePath}</td></tr>
                  }</For>
                </DataTable>
              </Show>
              <Show when={props.section === "sessions"}>
                <DataTable label={sections[props.section]} columns={columns[props.section]} density="high">
                  <For each={visible()?.sessions} fallback={<tr><td colSpan={6}>No matching sessions.</td></tr>}>{(session) =>
                    <tr data-selected={filter("session") === session.id}><th scope="row" class="mono"><a aria-current={filter("session") === session.id ? "true" : undefined}
                      href={sessionLink(session.runId, session.id)}>{session.id}</a></th>
                      <td>{session.stage}</td><td><a href={entityLink("profiles", { profile: session.profile })}>{session.profile}</a></td>
                      <td><Show when={session.workerId && session.deviceId} fallback="—">
                        <a href={entityLink("workers", { worker: session.workerId!, device: session.deviceId! })}>{session.workerId}</a>
                      </Show></td>
                      <td class="numeric">{session.messageCount ?? "Unavailable"}</td>
                      <td><Show when={session.runId} fallback={
                        <Show when={session.issueId} fallback="Issue preview">{(id) =>
                          <a href={entityLink("issues", { issue: id() })}>Issue</a>
                        }</Show>
                      }>{(id) => <a class="mono" href={runLink(id())}>{id()}</a>}</Show></td></tr>
                  }</For>
                </DataTable>
              </Show>
              <Show when={props.section === "agents"}>
                <DataTable label="Agents" columns={columns.agents} density="high">
                  <For each={visible()?.agents} fallback={<tr><td colSpan={3}>No matching agents.</td></tr>}>{(agent) =>
                    <tr><th scope="row"><a href={entityLink("profiles", { profile: agent }) + "#record-detail"}>{agent}</a></th>
                      <td>{inventory().profiles.find(({ id }) => id === agent)?.role ?? agent}</td>
                      <td class="numeric"><a href={entityLink("sessions", { profile: agent })}>
                        {inventory().sessions.filter(({ profile }) => profile === agent).length}
                      </a></td></tr>
                  }</For>
                </DataTable>
              </Show>
              <Show when={props.section === "toolCalls"}>
                <DataTable label="Tool calls" columns={columns.toolCalls} density="high">
                  <For each={visible()?.toolCalls} fallback={<tr><td colSpan={5}>No matching tool calls.</td></tr>}>{(call) =>
                    <tr><th scope="row"><a href={sessionLink(call.runId, call.sessionId, call.toolId)}>{call.name}</a></th>
                      <td><a href={entityLink("agents", { profile: call.profile })}>{call.profile}</a></td>
                      <td>{call.ok ? "Succeeded" : "Failed"}</td>
                      <td class="numeric">{call.durationMs.toLocaleString(undefined, { maximumFractionDigits: 2 })} ms</td>
                      <td><a class="mono" href={sessionLink(call.runId, call.sessionId)}>{call.sessionId}</a></td></tr>
                  }</For>
                </DataTable>
              </Show>
              <Show when={props.section === "workers"}>
                <DataTable label={sections[props.section]} columns={columns[props.section]}>
                  <For each={visible()?.workers} fallback={<tr><td colSpan={5}>No matching workers.</td></tr>}>{(worker) =>
                    <tr><th scope="row" class="mono">{worker.id}<div class="entity-links">
                      <a href={entityLink("sessions", { worker: worker.id, device: worker.deviceId })}>Sessions</a>
                      </div></th><td class="mono"><a href={entityLink("devices", { device: worker.deviceId })}>{worker.deviceId}</a></td>
                      <td class="phase"><a href={entityLink("profiles", { profile: worker.profile })}>{worker.profile}</a></td><td class="mono">{worker.attemptId}</td>
                      <td><a class="mono" href={runLink(worker.latestRunId)}>{worker.latestRunId}</a></td></tr>
                  }</For>
                </DataTable>
              </Show>
            </Show>
          </>
        )}
      </Show>
      <Show when={props.section === "profiles" && selectedProfile()}>
        {(profile) => <section class="session-detail" id="record-detail" ref={(element) => { detailElement = element; }} tabIndex={-1} aria-label="Profile definition">
          <h3>{profile().id}</h3>
          <p>{profile().description}</p>
          <dl class="profile-runtime">
            <div><dt><RuntimeLogo name="Platform" value={profile().system} />Platform</dt><dd>{profile().system}</dd></div>
            <div><dt><RuntimeLogo name="Node.js" />Node.js</dt><dd>{profile().nodeVersion}</dd></div>
            <div><dt><RuntimeLogo name="Pi SDK" />Pi SDK</dt><dd>{profile().piSdkVersion}</dd></div>
          </dl>
          <div class="entity-links">
            <a href={entityLink("workers", { profile: profile().id })}>Workers using this profile</a>
            <a href={entityLink("sessions", { profile: profile().id })}>Sessions using this profile</a>
          </div>
          <section class="role-settings" aria-labelledby="role-settings-heading">
            <h4 id="role-settings-heading">Role settings</h4>
            <dl>
              <div><dt>Role</dt><dd>{profile().role}</dd></div>
              <For each={[
                { label: "Skills", items: profile().skills },
                { label: profile().sessionTools ? "Session tools" : "Tools", items: profile().sessionTools ?? profile().tools },
                ...(profile().reviewTools ? [{ label: "Workflow tools", items: profile().reviewTools! }] : []),
              ]}>{({ label, items }) => <div>
                <dt>{label}</dt>
                <dd>
                  <Show when={items.length} fallback="None configured">
                    <ul class="role-items"><For each={items}>{(item) => <li>{item}</li>}</For></ul>
                  </Show>
                </dd>
              </div>}</For>
            </dl>
          </section>
          <CodeBlock source={profile().definitionSource} language="nix" label={profile().definitionPath} />
          <details class="profile-source">
            <summary>Shared flake <code>flake.nix</code></summary>
            <CodeBlock source={profile().flakeSource} language="nix" label="flake.nix" />
          </details>
          <details class="profile-source">
            <summary>Pinned flake inputs <code>flake.lock</code></summary>
            <CodeBlock source={profile().flakeLockSource} language="json" label="flake.lock" />
          </details>
          <details class="profile-source">
            <summary>Built Nix closure ({profile().closure?.length ?? 0} store paths)</summary>
            <CodeBlock source={profile().closure?.join("\n") ?? ""} label="Nix store paths" />
          </details>
        </section>}
      </Show>
      </section>
    </div>
    }>
      <Show when={selectedIssue()} fallback={
        <header class="page-heading">
          <a class="back-link" href={entityLink("issues")}>‹ Issues</a>
          <h1 tabindex={-1}>Issue</h1>
          <p role="status">{props.error || (props.inventory ? "Issue unavailable." : "Loading issue…")}</p>
        </header>
      }>{(issue) => <>
        <header class="page-heading">
          <a class="back-link" href={entityLink("issues")}>‹ Issues</a>
          <h1 tabindex={-1}>{issue().title}</h1>
        </header>
        <div class="issue-layout">
          <section class="card issue-detail" aria-labelledby="issue-description">
            <h2 id="issue-description">Description</h2>
            <Show when={issue().goal}><p>{issue().goal}</p></Show>
            <Show when={issue().criteria}>
              <h3>Completion criteria</h3><p>{issue().criteria}</p>
            </Show>
            <IssueRefinement issue={issue()} onUpdate={props.updateIssue} />
          </section>
          <aside class="card issue-detail" aria-labelledby="issue-properties">
            <h2 id="issue-properties">Properties</h2>
            <dl class="issue-properties">
              <div><dt>Status</dt><dd><StatusLabel phase={issue().phase} kind={issue().latestRunKind} commitSha={issue().latestRunCommitSha} /></dd></div>
              <div><dt>Review runs</dt><dd>{issue().runCount}</dd></div>
            </dl>
            <button class="review-action" type="button" onClick={() => props.followUp(issue())}>Run issue</button>
            <div class="entity-links">
              <Show when={issue().latestRunId}>{(id) => <a href={runLink(id())}>Latest run</a>}</Show>
              <a href={entityLink("runs", { issue: issue().id })}>Run history</a>
              <a href={entityLink("sessions", { issue: issue().id })}>Issue sessions</a>
            </div>
          </aside>
        </div>
        <Show when={issue().id} keyed>{(id) => <IssueReviews issueId={id} />}</Show>
      </>}</Show>
    </Show>
  );
}
