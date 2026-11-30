import { createSignal, onCleanup, Show, type JSX } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import { centralClient, type CentralClient, type Device } from "./central-api";
import { ActionButton } from "./ui/action";
import { Dialog } from "./ui/dialog";
import { Field } from "./ui/field";
import { Input } from "./ui/input";

export function DeviceRevocation(props: {
  device: Device;
  grantManager?: Pick<CentralClient, "revokeDevice">;
  onRevoked: (id: string) => void;
  onGrantChanged: () => void;
}) {
  const [selectedVersion, setSelectedVersion] = createSignal<number>();
  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [changed, setChanged] = createSignal(false);
  const controller = new AbortController();
  const grantChanged = () => changed() || props.device.grantVersion !== selectedVersion() || props.device.status === "revoked";

  onCleanup(() => controller.abort());

  function changeOpen(next: boolean) {
    if (!next && busy()) return;
    if (next) {
      setSelectedVersion(props.device.grantVersion);
      setChanged(false);
      setError("");
    }
    setOpen(next);
    if (!next) {
      setError("");
      setChanged(false);
    }
  }

  const revoke: JSX.EventHandler<HTMLFormElement, SubmitEvent> = async (event) => {
    event.preventDefault();
    const grantVersion = selectedVersion();
    if (busy() || grantChanged() || grantVersion === undefined) return;
    const token = event.currentTarget.querySelector<HTMLInputElement>("[name=adminToken]");
    const admin = props.grantManager ?? (token ? centralClient(token.value.trim()) : undefined);
    if (!admin) return;
    if (token) token.value = "";
    const device = { id: props.device.id, grantVersion };
    setError("");
    setBusy(true);
    try {
      await admin.revokeDevice(device, controller.signal);
      if (controller.signal.aborted) return;
      setOpen(false);
      props.onRevoked(device.id);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof RunRequestError && cause.status === 412) {
        setChanged(true);
        props.onGrantChanged();
      } else {
        setError(errorMessage(cause, "Could not revoke the Device."));
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return <Dialog open={open()} onOpenChange={changeOpen}>
    <Show when={props.device.grantVersion !== undefined && props.device.status !== "revoked"}>
      <Dialog.Trigger class="ui-action" data-variant="tertiary" data-size="medium"
        aria-label={`Revoke ${props.device.id}`}>Revoke</Dialog.Trigger>
    </Show>
    <Dialog.Content class="device-grant-dialog">
      <Dialog.Title class="wrap-path">Revoke {props.device.id}</Dialog.Title>
      <Dialog.Description>
        This disables enrollment and disconnects the Device from every project it serves. Active jobs return to the queue if retries remain.
      </Dialog.Description>
      <Show when={props.device.activeSlots > 0}>
        <p role="status">{props.device.activeSlots} active {props.device.activeSlots === 1 ? "job" : "jobs"} on this Device.</p>
      </Show>
      <form onSubmit={revoke} autocomplete="off">
        <Show when={!props.grantManager}>
          <Field>
            <Field.Label>Central admin token</Field.Label>
            <Input name="adminToken" type="password" required disabled={busy() || grantChanged()} />
          </Field>
        </Show>
        <Show when={grantChanged()}><p class="error" role="alert">The Device grant changed. Close this dialog to see its current status.</p></Show>
        <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <div class="runtime-actions">
          <ActionButton variant="tertiary" disabled={busy()} onClick={() => changeOpen(false)}>Cancel</ActionButton>
          <ActionButton variant="danger" type="submit" disabled={grantChanged()} busy={busy()} busyLabel="Revoking…">Revoke Device</ActionButton>
        </div>
      </form>
    </Dialog.Content>
  </Dialog>;
}
