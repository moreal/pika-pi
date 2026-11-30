import { createMemo, Show } from "solid-js";
import type { CentralClient, WorkspaceTaskQuery } from "./central-api";
import { deviceSetupLink, executorSetupLink, reviewWorkerSetupLink } from "./central-routes";
import { createProjectDevices } from "./project-devices-data";
import { createExecutorPresence, ExecutorStatus } from "./project-executor-status";

interface RuntimeProps {
  client: CentralClient;
  project: string;
  onFollow: (event: MouseEvent, path: string) => void;
}

function QueuedExecutor(props: RuntimeProps) {
  const executor = createExecutorPresence(props.client, () => props.project);
  const setup = () => executorSetupLink(props.project);
  return <section aria-label="Project executor status">
    <h2>Project executor</h2>
    <ExecutorStatus presence={executor.presence()} unavailable={executor.unavailable()} showLastPoll showModelCheck />
    <a href={setup()} onClick={(event) => props.onFollow(event, setup())}>Connect project executor</a>
  </section>;
}

function QueuedReviewWorkers(props: RuntimeProps) {
  const { devices, loaded, error } = createProjectDevices(props.client, props.project);
  const grants = createMemo(() => devices().filter((device) => device.status !== "revoked"));
  const summary = createMemo(() => {
    if (!loaded()) return error() ? "Review worker status unavailable." : "Checking review workers…";
    if (!grants().length) return "No Devices registered for this project.";
    if (grants().every((device) => device.status === "pending")) return "Waiting for Device enrollment.";
    const online = grants().reduce((count, device) =>
      count + device.workers.filter((worker) => worker.status === "online").length, 0);
    if (online === 0) return "No review workers online.";
    const slots = grants().reduce((count, device) => count + device.availableSlots, 0);
    return `${online} online ${online === 1 ? "worker" : "workers"} · ${slots} available ${slots === 1 ? "slot" : "slots"}`;
  });
  const setup = () => reviewWorkerSetupLink(props.project);
  const register = () => deviceSetupLink(props.project);
  return <section aria-label="Review worker status">
    <h2>Review workers</h2>
    <p role="status" class="muted">{summary()}{loaded() && error() && " Showing the last successful update."}</p>
    <div class="runtime-actions">
      <a href={setup()} onClick={(event) => props.onFollow(event, setup())}>Configure review workers</a>
      <Show when={loaded() && !error() && !grants().length}>
        <a href={register()} onClick={(event) => props.onFollow(event, register())}>Register Device</a>
      </Show>
    </div>
  </section>;
}

export function QueuedRuntime(props: RuntimeProps & { kind: WorkspaceTaskQuery["kind"] }) {
  return <div class="queued-runtime">
    <Show when={props.kind !== "review"}>
      <QueuedExecutor client={props.client} project={props.project} onFollow={props.onFollow} />
    </Show>
    <Show when={props.kind !== "implementation"}>
      <QueuedReviewWorkers client={props.client} project={props.project} onFollow={props.onFollow} />
    </Show>
  </div>;
}
