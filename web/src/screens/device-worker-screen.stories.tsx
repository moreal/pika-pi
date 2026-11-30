import { expect, fn, screen, waitFor } from "storybook/test";
import preview from "../../.storybook/preview";
import type { CentralClient, Device } from "../central-api";
import { DeviceRevocation } from "../device-revocation";
import { catalogDevice } from "../fixtures/catalog";
import { ExecutorStatus } from "../project-executor-status";
import { ActionLink } from "../ui";
import { DeviceWorkerScreen } from "./device-worker-screen";

const repeatedWorkerDevice = {
  ...catalogDevice,
  id: "device-build-host-with-an-intentionally-long-identity-that-must-wrap-without-expanding-the-page",
  status: "disconnected",
  activeSlots: 0,
  availableSlots: 4,
  workers: [{
    ...catalogDevice.workers[0],
    id: "worker-01",
    status: "stale",
    active: false,
    profileCapabilities: { tests: ["sandbox", "coverage-with-a-long-capability-name"] },
  }],
} satisfies Device;

const devices = [catalogDevice, repeatedWorkerDevice] satisfies readonly Device[];
const grantManager = {
  revokeDevice: async () => undefined,
} satisfies Pick<CentralClient, "revokeDevice">;
const busyGrantManager = {
  revokeDevice: async () => new Promise<never>(() => undefined),
} satisfies Pick<CentralClient, "revokeDevice">;

const meta = preview.meta({ title: "Screens/Devices and workers" });

const renderPopulated = () => <DeviceWorkerScreen devices={devices}
  registrationAction={<ActionLink variant="primary" href="#register">Register Device</ActionLink>}
  workerActions={<ActionLink variant="tertiary" href="#configure">Configure review workers</ActionLink>}
  deviceHref={(deviceId) => `#device-${deviceId}`}
  workerHref={(deviceId, workerId) => `#worker-${deviceId}-${workerId}`}
  deviceActions={(device) => <a href={`#configure-${device.id}`}>Configure</a>} />;

export const PopulatedRepeatedWorkerIds = meta.story({
  render: renderPopulated,
  play: async ({ canvasElement }) => {
    const keys = [...canvasElement.querySelectorAll<HTMLElement>("[data-worker-key]")]
      .map((row) => row.dataset.workerKey);
    await expect(keys).toEqual([
      "device-studio-mac-mini:worker-01",
      "device-studio-mac-mini:worker-02",
      `${repeatedWorkerDevice.id}:worker-01`,
    ]);
  },
});

export const Loading = meta.story({
  render: () => <DeviceWorkerScreen devices={[]} state={{ kind: "loading", label: "Loading Devices and workers…" }} />,
});

export const Empty = meta.story({
  render: () => <DeviceWorkerScreen devices={[]} state={{ kind: "empty", label: "No Devices registered for this project" }}
    registrationAction={<ActionLink variant="primary" href="#register">Register Device</ActionLink>} />,
});

export const Error = meta.story({
  render: () => <DeviceWorkerScreen devices={[]} state={{ kind: "error", label: "Central could not load the runtime inventory." }} />,
});

export const Mobile320Long = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: renderPopulated,
});

export const Desktop1440DarkReducedMotion = meta.story({
  globals: { viewport: { value: "desktop1440", isRotated: false }, theme: "dark", motion: "reduce" },
  render: renderPopulated,
});

export const ProjectExecutorStates = meta.story({
  render: () => <div class="catalog-grid">
    <ExecutorStatus presence={{ state: "unconfigured", lastPollAtMs: null }} unavailable={false} />
    <ExecutorStatus presence={{ state: "awaiting_connection", lastPollAtMs: null }} unavailable={false} />
    <ExecutorStatus presence={{ state: "online", lastPollAtMs: 1_796_449_200_000,
      modelCheck: { outcome: "passed", checkedAtMs: 1_796_449_180_000 } }} unavailable={false} showLastPoll showModelCheck />
    <ExecutorStatus presence={{ state: "stale", lastPollAtMs: 1_796_448_000_000,
      modelCheck: { outcome: "failed", reason: "access_denied", checkedAtMs: 1_796_448_000_000 } }} unavailable showLastPoll showModelCheck />
  </div>,
});

export const RevocationDialogKeyboard = meta.story({
  render: () => <DeviceRevocation device={catalogDevice} grantManager={grantManager}
    onRevoked={fn()} onGrantChanged={fn()} />,
  play: async ({ canvas, userEvent }) => {
    const trigger = canvas.getByRole("button", { name: `Revoke ${catalogDevice.id}` });
    await userEvent.click(trigger);
    const name = `Revoke ${catalogDevice.id}`;
    const dialog = screen.getByRole("dialog", { name });
    await waitFor(() => expect(dialog).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await expect(screen.queryByRole("dialog", { name, hidden: true })).not.toBeNull();
    await waitFor(() => expect(screen.queryByRole("dialog", { name, hidden: true })).toBeNull());
    await expect(trigger).toHaveFocus();
    await expect(trigger.closest('[aria-hidden="true"]')).toBeNull();
  },
});

export const RevocationBusyLocksDialog = meta.story({
  render: () => <DeviceRevocation device={catalogDevice} grantManager={busyGrantManager}
    onRevoked={fn()} onGrantChanged={fn()} />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: `Revoke ${catalogDevice.id}` }));
    const dialog = screen.getByRole("dialog", { name: `Revoke ${catalogDevice.id}` });
    const revoke = screen.getByRole("button", { name: "Revoke Device" });
    await userEvent.click(revoke);
    await expect(revoke).toHaveAttribute("aria-busy", "true");
    await userEvent.keyboard("{Escape}");
    await expect(dialog).toBeVisible();
  },
});
