import { createResource, onCleanup, Show } from "solid-js";
import type { CentralClient, ProjectExecutorPresence } from "./central-api";
import { modelCheckMessages } from "./model-check-reasons";
import { Status } from "./ui/status";

const messages: Record<ProjectExecutorPresence["state"], { label: string; detail: string }> = {
  unconfigured: { label: "Not configured", detail: "Connect a project executor before submitting implementation work." },
  awaiting_connection: { label: "Waiting for first poll", detail: "Submitted work waits until the executor connects." },
  online: { label: "Connected", detail: "Central has received a recent poll." },
  stale: { label: "No recent poll", detail: "Submitted work can queue until the executor reconnects." },
};

type PresenceResult = { project: string; presence?: ProjectExecutorPresence; unavailable: boolean };

export function createExecutorPresence(client: CentralClient, project: () => string, active = () => true) {
  const [result, { refetch }] = createResource<PresenceResult, string>(() => active() && project(), async (id, { value }) => {
    try {
      return { project: id, presence: await client.executorPresence(id), unavailable: false };
    } catch {
      return { project: id, presence: value?.project === id ? value.presence : undefined, unavailable: true };
    }
  });
  const timer = window.setInterval(() => {
    if (active() && !document.hidden && !result.loading) void refetch();
  }, 5_000);
  onCleanup(() => window.clearInterval(timer));
  return { presence: () => result()?.presence, unavailable: () => result()?.unavailable ?? false, refresh: refetch };
}

export function ExecutorStatus(props: {
  presence?: ProjectExecutorPresence;
  unavailable: boolean;
  showLastPoll?: boolean;
  showModelCheck?: boolean;
}) {
  const message = () => props.presence ? messages[props.presence.state] : undefined;
  return <div class="executor-status">
    <Show when={message()} fallback={<p class="muted">{props.unavailable ? "Executor status unavailable." : "Checking executor status…"}</p>}>{(current) => <>
      <div class="executor-status-line">
        <span data-executor-state={props.presence?.state}>
          <Status phase={props.presence?.state ?? "unconfigured"} label={current().label} />
        </span>
        <p class="muted">{props.unavailable ? "Showing the last status received from Central." : current().detail}</p>
      </div>
      <Show when={props.showLastPoll && props.presence?.lastPollAtMs}>{(lastPoll) =>
        <p class="muted">Last poll <time dateTime={new Date(lastPoll()).toISOString()}>{new Date(lastPoll()).toLocaleString()}</time></p>
      }</Show>
      <Show when={props.showModelCheck && props.presence?.state !== "unconfigured"}>
        <Show when={props.presence?.modelCheck} fallback={<p class="muted">No model check reported.</p>}>
          {(check) => <>
            <p class="muted" data-executor-model-check={check().outcome}>
              Last model check <strong>{check().outcome === "passed" ? "Passed" : "Failed"}</strong>{" · "}
              <time dateTime={new Date(check().checkedAtMs).toISOString()}>{new Date(check().checkedAtMs).toLocaleString()}</time>
            </p>
            <Show when={check().reason}>{(reason) => <p class="muted">{modelCheckMessages[reason()]}</p>}</Show>
          </>}
        </Show>
      </Show>
    </>}</Show>
  </div>;
}
