import { createSignal, createUniqueId, onCleanup, Show, type JSX } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import { centralClient, type CentralClient, type Device } from "./central-api";
import { createRuntimeToken } from "./runtime-token";

export function DeviceEnrollmentToken(props: {
  device: Device;
  grantManager?: Pick<CentralClient, "replaceDeviceEnrollmentToken">;
  onGrantChanged: () => void;
}) {
  const id = createUniqueId();
  const controller = new AbortController();
  const [busy, setBusy] = createSignal(false);
  const [changed, setChanged] = createSignal(false);
  const [error, setError] = createSignal("");
  const [replacement, setReplacement] = createSignal("");
  let dialog!: HTMLDialogElement;
  let version: number | undefined;
  let candidate = "";
  onCleanup(() => controller.abort());

  const replace: JSX.EventHandler<HTMLFormElement, SubmitEvent> = async (event) => {
    event.preventDefault();
    if (version === undefined || busy() || changed()) return;
    const field = event.currentTarget.querySelector<HTMLInputElement>("[name=adminToken]");
    const admin = props.grantManager ?? (field ? centralClient(field.value.trim()) : undefined);
    if (!admin) return;
    if (field) field.value = "";
    candidate ||= createRuntimeToken();
    setError("");
    setBusy(true);
    try {
      await admin.replaceDeviceEnrollmentToken(
        { id: props.device.id, grantVersion: version, enrollmentToken: candidate }, controller.signal,
      );
      if (controller.signal.aborted) return;
      setReplacement(candidate);
      candidate = "";
      props.onGrantChanged();
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(errorMessage(cause, "Could not replace the enrollment token."));
      if (cause instanceof RunRequestError && cause.status === 412) {
        setChanged(true);
        props.onGrantChanged();
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return <>
    <Show when={window.isSecureContext && props.device.status === "pending" && props.device.grantVersion !== undefined}>
      <button class="review-action" type="button" aria-haspopup="dialog" aria-label={`Replace enrollment token for ${props.device.id}`}
        onClick={() => {
          version = props.device.grantVersion;
          setChanged(false);
          setError("");
          dialog.showModal();
        }}>Replace token</button>
    </Show>
    <dialog class="device-grant-dialog" aria-labelledby={`${id}-title`} ref={dialog}
      onCancel={(event) => { if (busy()) event.preventDefault(); }}
      onClose={() => { candidate = ""; setReplacement(""); dialog.querySelector("form")?.reset(); }}>
      <h3 class="wrap-path" id={`${id}-title`}>Replace enrollment token for {props.device.id}</h3>
      <Show when={replacement()} fallback={
        <form aria-label="Replace enrollment token" autocomplete="off" onSubmit={replace}>
          <p>The previous token stops working immediately. Save the replacement in the host’s enrollment token file.</p>
          <Show when={!props.grantManager}>
            <label class="field">Central admin token<input class="input" name="adminToken" type="password" required disabled={busy() || changed()} /></label>
          </Show>
          <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
          <div class="runtime-actions">
            <button class="review-action" type="button" disabled={busy()} onClick={() => dialog.close()}>Cancel</button>
            <button class="review-action" type="submit" disabled={busy() || changed()}>{busy() ? "Replacing…" : "Replace token"}</button>
          </div>
        </form>
      }>{(token) => <>
        <label class="field">Replacement enrollment token
          <input class="input mono" aria-label="Replacement enrollment token" readOnly value={token()}
            ref={(field) => queueMicrotask(() => { field.focus(); field.select(); })} />
        </label>
        <p>Save the token before closing this dialog.</p>
        <button class="review-action" type="button" onClick={() => dialog.close()}>Done</button>
      </>}</Show>
    </dialog>
  </>;
}
