import { For, Show, type JSX } from "solid-js";
import type { Device } from "../central-api";
import { Collection } from "../patterns/collection";
import type { CollectionState } from "../patterns/pattern-model";
import { Status } from "../ui/status";
import { DataTable, numericColumn, textColumn } from "../ui/table";
import { workerIdentity } from "./screen-model";

const deviceColumns = [
  textColumn("Device"), textColumn("State"), textColumn("Granted profiles"), numericColumn("Used"),
  numericColumn("Available"), numericColumn("Capacity"), textColumn("Actions"),
];

const workerColumns = [
  textColumn("Worker"), textColumn("Device"), textColumn("Device state"), textColumn("Contact"),
  textColumn("Project lease"), textColumn("Last seen"), textColumn("Advertised profiles"),
];

function statusLabel(status: Device["status"]): string {
  switch (status) {
    case "online": return "Online";
    case "disconnected": return "Disconnected";
    case "pending": return "Awaiting enrollment";
    case "revoked": return "Revoked";
  }
}

export function DeviceWorkerScreen(props: {
  devices: readonly Device[];
  state?: CollectionState;
  selectedDeviceId?: string;
  notices?: JSX.Element;
  registrationAction?: JSX.Element;
  workerActions?: JSX.Element;
  deviceActions?: (device: Device) => JSX.Element;
  deviceHref?: (deviceId: string) => string;
  workerHref?: (deviceId: string, workerId: string) => string;
  devicesHeadingRef?: (element: HTMLElement) => void;
}) {
  const workers = () => props.devices.flatMap((device) => device.workers
    .filter(() => !props.selectedDeviceId || device.id === props.selectedDeviceId)
    .map((worker) => ({ device, worker })));
  const workerState = (): CollectionState => {
    if (props.state?.kind === "loading" || props.state?.kind === "error") return props.state;
    if (workers().length) return { kind: "ready" };
    return { kind: "empty", label: "Workers appear when an enrolled Device starts polling Central" };
  };
  return <div class="screen-runtime-inventory">
    {props.notices}
    <Collection id="runtime-devices-heading" title="Devices" heading="h2" headingTabIndex={-1} headingRef={props.devicesHeadingRef}
      count={props.devices.length} description="Review workers run on enrolled Devices and advertise their installed profiles."
      actions={props.registrationAction} state={props.state}>
      <DataTable label="Device capacity" columns={deviceColumns} density="high" scroll="page">
        <For each={props.devices}>{(device) => <tr>
          <th class="mono wrap-path" scope="row"><Show when={props.deviceHref} fallback={device.id}>{(href) => <a href={href()(device.id)}>{device.id}</a>}</Show></th>
          <td><Status phase={device.status} label={statusLabel(device.status)} /></td>
          <td class="wrap-path">{device.profiles?.join(", ") || "—"}</td>
          <td class="numeric">{device.activeSlots}</td><td class="numeric">{device.availableSlots}</td><td class="numeric">{device.capacity}</td>
          <td><div class="runtime-actions">{props.deviceActions?.(device)}</div></td>
        </tr>}</For>
      </DataTable>
    </Collection>
    <Collection title="Workers" heading="h2" count={workers().length} description="Worker identity is scoped to its Device so repeated local IDs remain distinct."
      actions={props.workerActions} state={workerState()}>
      <DataTable label="Worker availability" columns={workerColumns} density="high" scroll="page">
        <For each={workers()}>{({ device, worker }) => <tr data-worker-key={workerIdentity(device.id, worker.id)}>
          <th class="mono wrap-path" scope="row"><Show when={props.workerHref} fallback={worker.id}>{(href) => <a href={href()(device.id, worker.id)}>{worker.id}</a>}</Show></th>
          <td class="mono wrap-path">{device.id}</td>
          <td><Status phase={device.status} label={statusLabel(device.status)} /></td>
          <td><Status phase={worker.status} label={worker.status === "online" ? "Online" : "Stale"} /></td>
          <td>{worker.active ? "Running for this project" : "No project lease"}</td>
          <td><time datetime={new Date(worker.lastSeenAtMs).toISOString()}>{new Date(worker.lastSeenAtMs).toLocaleString()}</time></td>
          <td><For each={Object.entries(worker.profileCapabilities)} fallback="None">{([profile, capabilities]) =>
            <div><strong>{profile}</strong>{capabilities.length > 0 && ` (${capabilities.join(", ")})`}</div>
          }</For></td>
        </tr>}</For>
      </DataTable>
    </Collection>
  </div>;
}
