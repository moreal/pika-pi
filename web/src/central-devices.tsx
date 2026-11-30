import { createSignal, For, Show } from "solid-js";
import type { CentralClient, Device, Project } from "./central-api";
import { deviceSetupLink, devicesLink, executorSetupLink, queuedWorkFor, reviewWorkerSetupLink, runtimeLink, type RuntimeSetup } from "./central-routes";
import { DeviceEnrollmentToken } from "./device-enrollment-token";
import { bundledReviewProfiles, DeviceRegistration, downloadDeviceModule } from "./device-registration";
import { DeviceRevocation } from "./device-revocation";
import { modelCheckMessages } from "./model-check-reasons";
import { createProjectDevices } from "./project-devices-data";
import { ProjectExecutorSetup } from "./project-executor-setup";
import { createExecutorPresence, ExecutorStatus } from "./project-executor-status";
import { ReviewWorkerSetup } from "./review-worker-setup";
import { DeviceWorkerScreen } from "./screens/device-worker-screen";
import { issueCollectionState } from "./screens/screen-model";
import { ActionButton, ActionLink } from "./ui/action";

type Follow = (event: MouseEvent, path: string) => void;
const setupTitles: Record<RuntimeSetup, string> = {
  register: "Register Device",
  executor: "Connect project executor",
  "review-workers": "Configure review workers",
};

export function RuntimeProjects(props: {
  projects?: Project[];
  error?: string;
  paged: boolean;
  onFirst: () => void;
  onNext: () => void;
  onFollow: Follow;
}) {
  return <>
    <header class="page-heading">
      <h1 tabindex={-1}>Devices and workers</h1>
      <p>Connect a project executor to implement issues. Register a Device to run review workers.</p>
    </header>
    <section class="card issue-detail" aria-labelledby="runtime-projects">
      <h2 id="runtime-projects">Projects</h2>
      <Show when={props.error}><p role="alert" class="error">{props.error}</p></Show>
      <ul class="runtime-projects">
        <For each={props.projects} fallback={<li>{props.projects ? "No projects yet." : props.error ? "Projects unavailable." : "Loading projects…"}</li>}>
          {(project) => <li>
            <a href={devicesLink(project.id)} onClick={(event) => props.onFollow(event, devicesLink(project.id))}>{project.name}</a>
            <div class="runtime-actions" role="group" aria-label={`Setup for ${project.name}`}>
              <RuntimeSetupLinks project={project.id} onFollow={props.onFollow} />
            </div>
          </li>}
        </For>
      </ul>
      <div class="runtime-actions">
        <Show when={props.paged}><ActionButton variant="tertiary" onClick={props.onFirst}>First page</ActionButton></Show>
        <Show when={props.projects?.length === 100}>
          <ActionButton variant="tertiary" onClick={props.onNext}>Next projects</ActionButton>
        </Show>
      </div>
    </section>
  </>;
}

function RuntimeSetupLinks(props: { project: string; onFollow: Follow }) {
  const register = () => deviceSetupLink(props.project);
  const executor = () => executorSetupLink(props.project);
  const workers = () => reviewWorkerSetupLink(props.project);
  return <>
    <a class="review-action" href={executor()} onClick={(event) => props.onFollow(event, executor())}>{setupTitles.executor}</a>
    <a href={register()} onClick={(event) => props.onFollow(event, register())}>{setupTitles.register}</a>
    <a href={workers()} onClick={(event) => props.onFollow(event, workers())}>{setupTitles["review-workers"]}</a>
  </>;
}

function reviewConnectionStatus(device: Device): string {
  if (device.status === "pending") return "Waiting for the host to enroll. Apply the Device configuration with its enrollment token.";
  if (device.status === "revoked") return "Device access has been revoked.";
  const expected = device.profiles?.filter((profile) => bundledReviewProfiles.has(profile)) ?? [];
  if (expected.length === 0) return "This Device has no bundled review profiles.";
  const online = device.workers.filter((worker) => worker.status === "online");
  if (online.length === 0) {
    if (device.setup?.runtime?.mode === "enrollment_only") return "Device enrolled in enrollment-only mode. Start workers after a successful model check.";
    return device.workers.length ? "Review workers are offline. Check the Device service on the host."
      : "Device enrolled. Start the review workers on the host to connect them.";
  }
  const missing = expected.filter((profile) => !online.some((worker) => Object.hasOwn(worker.profileCapabilities, profile)));
  if (missing.length) return `Waiting for online workers to advertise ${missing.join(", ")}.`;
  return `All granted bundled review profiles are online. ${device.availableSlots} of ${device.capacity} Device slots available.`;
}

export function DeviceInventory(props: {
  project: string;
  client: CentralClient;
  canManageDeviceGrants: boolean;
  setup?: RuntimeSetup;
  setupDevice?: string;
  onFollow: Follow;
}) {
  const executor = createExecutorPresence(props.client, () => props.project);
  const { devices, loaded, error, refresh } = createProjectDevices(props.client, props.project);
  const [revoked, setRevoked] = createSignal("");
  const [checking, setChecking] = createSignal(false);
  let devicesHeading!: HTMLElement;

  const inventory = () => devicesLink(props.project);
  const selected = () => devices().find(({ id }) => id === props.setupDevice);
  const selectedIsUsable = () => {
    const device = selected();
    return device && device.status !== "revoked" && device.profiles?.some((profile) => bundledReviewProfiles.has(profile));
  };
  const connectionStatus = () => {
    if (checking()) return "Checking connection with Central…";
    if (error()) return "Could not check the Device connection.";
    const device = selected();
    if (device) return reviewConnectionStatus(device);
    return loaded() ? "This Device is not registered for this project." : "Checking Device enrollment…";
  };
  const newDevice = () => deviceSetupLink(props.project);
  const reviewSetup = (id?: string) => reviewWorkerSetupLink(props.project, id);
  const reviewQueue = () => queuedWorkFor(props.project, "review");
  const implementationQueue = () => queuedWorkFor(props.project, "implementation");
  async function checkConnection() {
    setChecking(true);
    try {
      await refresh();
    } finally {
      setChecking(false);
    }
  }
  const runtimeState = () => issueCollectionState({
    loading: !loaded(),
    rows: devices().length,
    error: error(),
    emptyLabel: "No Devices registered for this project",
  });
  const deviceActions = (device: Device) => <>
    <Show when={!error() && device.status !== "revoked" && device.id !== props.setupDevice
      && device.profiles?.some((profile) => bundledReviewProfiles.has(profile))}>
      <a href={reviewSetup(device.id)} aria-label={`Configure review workers on ${device.id}`}
        onClick={(event) => props.onFollow(event, reviewSetup(device.id))}>Configure review workers</a>
    </Show>
    <Show when={!error() && device.status !== "revoked" && device.profiles}>{(profiles) =>
      <ActionButton variant="tertiary" aria-label={`Download NixOS module for ${device.id}`}
        onClick={() => downloadDeviceModule({ id: device.id, capacity: device.capacity, profiles: profiles() })}>
        Download NixOS module
      </ActionButton>
    }</Show>
    <Show when={props.setup !== "register"}>
      <DeviceEnrollmentToken device={device}
        grantManager={props.canManageDeviceGrants ? props.client : undefined}
        onGrantChanged={() => { void refresh(); }} />
    </Show>
    <DeviceRevocation device={device}
      grantManager={props.canManageDeviceGrants ? props.client : undefined}
      onGrantChanged={() => { void refresh(); }}
      onRevoked={(id) => {
        setRevoked(id);
        devicesHeading.focus();
        void refresh();
      }} />
  </>;
  return <>
    <header class="page-heading runtime-heading">
      <a href={runtimeLink} onClick={(event) => props.onFollow(event, runtimeLink)}>All projects</a>
      <h1 tabindex={-1}>{props.setup ? setupTitles[props.setup] : "Devices and workers"}</h1>
      <p>{props.project}</p>
      <Show when={props.setup} fallback={
        <div class="runtime-actions">
          <RuntimeSetupLinks project={props.project} onFollow={props.onFollow} />
        </div>
      }>
        <a href={inventory()} onClick={(event) => props.onFollow(event, inventory())}>Back to Devices and workers</a>
      </Show>
    </header>
    <Show when={props.setup === "register"}>
      <section class="card issue-detail" aria-label="Device registration">
        <DeviceRegistration project={props.project}
          grantManager={props.canManageDeviceGrants ? props.client : undefined}
          device={(id) => devices().find((device) => device.id === id)}
          inventoryUnavailable={Boolean(error())}
          onRegistered={() => { void refresh(); }} onFollow={props.onFollow} />
      </section>
    </Show>
    <Show when={props.setup === "review-workers"}>
      <Show when={props.setupDevice}>
        <section class="card issue-detail" aria-labelledby="setup-device-heading">
          <h2 id="setup-device-heading">{props.setupDevice}</h2>
          <p role="status">{connectionStatus()}</p>
          <ActionButton variant="tertiary" busy={checking()} busyLabel="Checking connection…" onClick={checkConnection}>Check connection</ActionButton>
          <Show when={selected()}>{(device) => <>
            <Show when={device().status === "online" || device().status === "disconnected"}>
              <dl class="issue-properties" aria-label="Device setup status">
                <div><dt>Last reported mode</dt><dd>
                  <Show when={device().setup?.runtime} fallback="Awaiting host report">{(runtime) => <>
                    {runtime().mode === "enrollment_only" ? "Enrollment only" : "Workers enabled"}{" · "}
                    <time dateTime={new Date(runtime().reportedAtMs).toISOString()}>{new Date(runtime().reportedAtMs).toLocaleString()}</time>
                  </>}</Show>
                </dd></div>
                <div><dt>Last model check</dt><dd>
                  <Show when={device().setup?.provider} fallback="Awaiting host report">{(provider) => <>
                    <strong>{provider().outcome === "passed" ? "Passed" : "Failed"}</strong>{" · "}
                    <time dateTime={new Date(provider().checkedAtMs).toISOString()}>{new Date(provider().checkedAtMs).toLocaleString()}</time>
                  </>}</Show>
                </dd></div>
              </dl>
              <Show when={device().setup?.provider?.outcome === "failed"}>
                <Show when={device().setup?.provider?.reason}
                  fallback={<p class="muted">Run <code>journalctl -u pika-pi-device-model-check</code> on this Device to see the failure reason.</p>}>
                  {(reason) => <p class="muted">{modelCheckMessages[reason()]}</p>}
                </Show>
              </Show>
            </Show>
            <Show when={device().status === "revoked"}>
              <p><a href={newDevice()} onClick={(event) => props.onFollow(event, newDevice())}>Register a Device</a> to start workers.</p>
            </Show>
          </>}</Show>
        </section>
      </Show>
      <Show when={props.setupDevice ?? true} keyed>{(target) =>
        <Show when={target === true || selectedIsUsable()}>
          <ReviewWorkerSetup project={props.project} device={target === true ? undefined : target}
            client={props.client} onFollow={props.onFollow} />
        </Show>
      }</Show>
    </Show>
    <section class="card issue-detail" aria-labelledby="executor-heading">
      <h2 id="executor-heading">Project executor</h2>
      <p class="muted">Runs implementation tasks in the project’s Git checkout.</p>
      <ExecutorStatus presence={executor.presence()} unavailable={executor.unavailable()} showLastPoll showModelCheck />
      <a href={implementationQueue()} onClick={(event) => props.onFollow(event, implementationQueue())}>View queued implementations</a>
      <Show when={props.setup === "executor"}>
        <ProjectExecutorSetup project={props.project} centralUrl={window.location.origin} client={props.client}
          presence={executor.presence()} canManageGrants={props.canManageDeviceGrants}
          onGrantChanged={() => { void executor.refresh(); }} onFollow={props.onFollow} />
      </Show>
    </section>
    <DeviceWorkerScreen devices={devices()} selectedDeviceId={props.setupDevice} state={runtimeState()}
      devicesHeadingRef={(element) => { devicesHeading = element; }}
      notices={<Show when={revoked()}>{(id) => <p role="status">Revoked <code>{id()}</code>.</p>}</Show>}
      registrationAction={<Show when={loaded() && !error() && props.setup !== "register"}>
        <ActionLink variant="primary" href={newDevice()} onClick={(event) => props.onFollow(event, newDevice())}>Register Device</ActionLink>
      </Show>}
      workerActions={<div class="runtime-actions">
        <Show when={props.setup !== "review-workers" && loaded() && !devices().some((device) => device.workers.some((worker) => worker.status === "online"))}>
          <a href={reviewWorkerSetupLink(props.project)} onClick={(event) => props.onFollow(event, reviewWorkerSetupLink(props.project))}>Configure review workers</a>
        </Show>
        <a href={reviewQueue()} onClick={(event) => props.onFollow(event, reviewQueue())}>View queued reviews</a>
      </div>}
      deviceActions={deviceActions} />
  </>;
}
