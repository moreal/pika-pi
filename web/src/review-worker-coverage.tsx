import { createResource, For, onCleanup, Show } from "solid-js";
import type { CentralClient } from "./central-api";
import { devicesLink, deviceSetupLink, reviewWorkerSetupLink } from "./central-routes";

export function ReviewWorkerCoverage(props: {
  client: CentralClient;
  project: string;
  workflow: string;
  sourceOnly: boolean;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const selection = () => ({ project: props.project, workflow: props.workflow, sourceOnly: props.sourceOnly });
  let request: AbortController | undefined;
  const [coverage, { refetch }] = createResource(selection, async (selected) => {
    request?.abort();
    request = new AbortController();
    try {
      const data = await props.client.reviewWorkflowCoverage(selected, request.signal);
      return { selected, data };
    } catch {
      return { selected, data: undefined };
    }
  });
  const timer = window.setInterval(() => {
    if (!document.hidden && !coverage.loading) void refetch();
  }, 5_000);
  onCleanup(() => {
    window.clearInterval(timer);
    request?.abort();
  });

  const current = () => {
    const last = coverage.latest;
    return last?.selected.project === props.project &&
      last.selected.workflow === props.workflow && last.selected.sourceOnly === props.sourceOnly ? last : undefined;
  };
  const register = () => deviceSetupLink(props.project);
  const inventory = () => devicesLink(props.project);
  const setup = () => reviewWorkerSetupLink(props.project);
  return <div class="executor-status">
    <Show when={current()} fallback={<p class="muted">Checking review workers…</p>}>{(result) =>
      <Show when={result().data} fallback={<p class="muted" role="status">Review worker status unavailable.</p>}>{(data) =>
        <Show when={data().supportedMode} fallback={
          <p class="muted" role="status">This workflow exceeds the capability limit for source-only reviews.</p>
        }>
          <Show when={data().onlineWorkers > 0} fallback={<>
            <p class="muted" role="status">No review workers online. A submitted review can queue until workers connect.</p>
            <div class="runtime-actions">
              <a href={register()} onClick={(event) => props.onFollow(event, register())}>Register a Device</a>
              <a href={setup()} onClick={(event) => props.onFollow(event, setup())}>Configure review workers</a>
            </div>
          </>}>
            <Show when={data().missing.length > 0} fallback={
              <p class="muted" role="status">Connected workers support this workflow. Reviews may queue while slots are busy.</p>
            }>
              <p class="muted" role="status">{data().missing.some((stage) => stage.modelCheckFailed)
                ? "Some stages are waiting for a Device to pass its model check."
                : "Some stages have no matching worker."}</p>
              <details>
                <summary>Missing worker requirements</summary>
                <ul>
                  <For each={data().missing}>{(requirement) =>
                    <li class="wrap-path"><strong>{requirement.stage}</strong> · <code>{requirement.profile}</code>
                      {requirement.capabilities.length > 0 && ` (${requirement.capabilities.join(", ")})`}
                      {requirement.modelCheckFailed && " · Model check failed"}
                    </li>
                  }</For>
                </ul>
              </details>
              <a href={inventory()} onClick={(event) => props.onFollow(event, inventory())}>View Devices and workers</a>
            </Show>
          </Show>
        </Show>
      }</Show>
    }</Show>
  </div>;
}
