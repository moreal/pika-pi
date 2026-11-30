import { createSignal, onCleanup, Show, type JSX } from "solid-js";
import { errorMessage } from "./api";
import { centralClient, type CentralClient, type Device } from "./central-api";
import { executorSetupLink, reviewWorkerSetupLink } from "./central-routes";
import { CodeBlock } from "./code-block";
import { downloadNixModule, nixString } from "./nixos-download";
import { createRuntimeToken } from "./runtime-token";
import { ActionButton } from "./ui/action";
import { Field } from "./ui/field";
import { Input } from "./ui/input";

const idPattern = "[A-Za-z0-9_\\-][A-Za-z0-9_.\\-]{0,127}";
const profileId = new RegExp(`^${idPattern}$`);
export const bundledReviewProfiles: ReadonlySet<string> = new Set(["orchestrator", "correctness", "tests"]);
type DeviceGrant = Parameters<ReturnType<typeof centralClient>["registerDevice"]>[0];
type RegisteredDevice = Omit<DeviceGrant, "enrollmentToken">;

export function downloadDeviceModule(grant: Pick<RegisteredDevice, "id" | "capacity" | "profiles">, enrollmentOnly = false) {
  const profiles = grant.profiles.filter((profile) => bundledReviewProfiles.has(profile));
  const module = `{
  services.pika-pi.device = {
    enable = true;
    centralUrl = ${nixString(window.location.origin)};
    deviceId = ${nixString(grant.id)};
    capacity = ${grant.capacity};
    enrollmentTokenFile = "/run/secrets/pika-pi-enrollment-token";
${enrollmentOnly ? "    enrollmentOnly = true;\n" : ""}${profiles.length ? `    piReviewProfiles = [ ${profiles.map((profile) => JSON.stringify(profile)).join(" ")} ];
    modelConfigFile = "/etc/pika-pi/review-model.json";
    modelTokenFile = "/run/secrets/pika-pi-model-token";
` : ""}  };
}
`;
  downloadNixModule(`pika-pi-device-${grant.id}${enrollmentOnly ? "-enroll" : ""}.nix`, module);
}

export function DeviceRegistration(props: {
  project: string;
  grantManager?: Pick<CentralClient, "registerDevice">;
  device: (id: string) => Device | undefined;
  inventoryUnavailable: boolean;
  onRegistered: () => void;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [registered, setRegistered] = createSignal<RegisteredDevice>();
  const [token, setToken] = createSignal("");
  const controller = new AbortController();
  const executor = () => executorSetupLink(props.project);
  let pending: { id: string; token: string } | undefined;
  onCleanup(() => controller.abort());

  const register: JSX.EventHandler<HTMLFormElement, SubmitEvent> = async (event) => {
    event.preventDefault();
    if (busy()) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const id = String(data.get("deviceId") ?? "").trim();
    const profiles = String(data.get("profiles") ?? "").split(/[\s,]+/).filter(Boolean);
    if (profiles.length === 0 || profiles.length > 128 || profiles.some((profile) => !profileId.test(profile))) {
      setError("Enter 1–128 profile IDs separated by commas or spaces.");
      return;
    }
    const adminToken = form.querySelector<HTMLInputElement>("[name=adminToken]");
    const admin = props.grantManager ?? (adminToken ? centralClient(adminToken.value.trim()) : undefined);
    if (!admin) return;
    if (adminToken) adminToken.value = "";
    if (pending?.id !== id) {
      pending = { id, token: createRuntimeToken() };
    }
    const grant = { id, project: props.project, profiles: [...new Set(profiles)], capacity: Number(data.get("capacity")) };
    setBusy(true);
    setError("");
    try {
      await admin.registerDevice({ ...grant, enrollmentToken: pending.token }, controller.signal);
      if (controller.signal.aborted) return;
      setToken(pending.token);
      setRegistered(grant);
      pending = undefined;
      props.onRegistered();
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause, "Could not register the Device."));
    } finally {
      setBusy(false);
    }
  };

  if (!window.isSecureContext) return <p class="muted">Open the workspace over HTTPS to register a Device.</p>;

  return <div class="device-registration">
    <Show when={registered()} keyed fallback={
      <form onSubmit={register} autocomplete="off">
        <p class="muted">Register a trusted macOS or Linux host to run jobs for {props.project}. For implementation tasks, <a
          href={executor()} onClick={(event) => props.onFollow(event, executor())}>connect a project executor</a>.</p>
        <Field>
          <Field.Label>Device ID</Field.Label>
          <Input name="deviceId" required pattern={idPattern} />
          <Field.Description>Use the ID configured on the host. NixOS uses its hostname by default.</Field.Description>
        </Field>
        <Field>
          <Field.Label>Profiles</Field.Label>
          <Input name="profiles" required value={[...bundledReviewProfiles].join(", ")} />
          <Field.Description>Use the profiles installed on the Device, separated by commas.</Field.Description>
        </Field>
        <Field>
          <Field.Label>Concurrent slots</Field.Label>
          <Input name="capacity" type="number" required min={1} max={256} value={1} />
        </Field>
        <Show when={!props.grantManager}>
          <Field>
            <Field.Label>Central admin token</Field.Label>
            <Input name="adminToken" required type="password" />
            <Field.Description>Use the deployment administrator’s API token or sign in with an Authentik account in Pika Pi Device Managers.</Field.Description>
          </Field>
        </Show>
        <Show when={error()}>{(message) => <p class="error" role="alert">{message()}</p>}</Show>
        <div><ActionButton variant="primary" type="submit" busy={busy()} busyLabel="Registering…">Register Device</ActionButton></div>
      </form>
    }>{(grant) => {
      const device = () => props.device(grant.id);
      const online = () => device()?.workers.filter((worker) => worker.status === "online").length ?? 0;
      const customProfiles = grant.profiles.filter((profile) => !bundledReviewProfiles.has(profile));
      const usesModel = customProfiles.length < grant.profiles.length;
      const workerSetup = reviewWorkerSetupLink(props.project, grant.id);
      const connection = () => {
        if (props.inventoryUnavailable) return "Connection status unavailable";
        switch (device()?.status) {
          case "revoked": return "Grant revoked";
          case "online": return `${online()} ${online() === 1 ? "worker" : "workers"} online`;
          case "disconnected": return device()?.workers.length ? "No workers online" : "Enrolled, waiting for a worker to poll";
          default: return "Waiting for the Device to enroll";
        }
      };
      return <div class="device-registration-result">
        <p role="status"><strong>Device registered.</strong> {grant.id} · {connection()}</p>
        <Show when={token()}>
          <Field>
            <Field.Label>Enrollment token</Field.Label>
            <Input class="mono" aria-label="Enrollment token" readOnly value={token()}
              onFocus={(event: FocusEvent & { currentTarget: HTMLInputElement }) => event.currentTarget.select()} />
            <Field.Description>Save this token before leaving this page.</Field.Description>
          </Field>
        </Show>
        <h2>Connect the Device</h2>
        <ol class="runtime-steps">
          <li>Save the enrollment token in the host’s secret store. The homelab SOPS field is <code>enrollment_token</code>.</li>
          <li>On NixOS, import <code>inputs.pika-pi.nixosModules.device</code> and the downloaded module. Set <code>enrollmentTokenFile</code> to the path managed by your secret store.</li>
          <li>To enroll before configuring workers, set <code>services.pika-pi.device.enrollmentOnly = true</code>. Disable it when the worker profiles are ready.</li>
          <Show when={usesModel}>
            <li><a href={workerSetup}
              onClick={(event) => props.onFollow(event, workerSetup)}>Configure review workers</a> after saving the enrollment token.</li>
          </Show>
          <Show when={customProfiles.length}>
            <li>Configure custom runners for <code>{customProfiles.join(", ")}</code> under <code>services.pika-pi.device.profiles</code>.</li>
          </Show>
          <li>Apply the host configuration and check <code>systemctl status pika-pi-device</code>. This page updates when the Device enrolls and when workers start polling.</li>
        </ol>
        <details>
          <summary>Using an existing Device daemon</summary>
          <p>Install <code>pika-pi-device</code> from the flake’s <code>device</code> package. Save the token at the file path below and run the command as the account that will run the workers.</p>
          <CodeBlock label="Enroll a standalone Device" source={[
            `export PIKA_CENTRAL_URL='${window.location.origin}'`,
            `export PIKA_DEVICE_ID='${grant.id}'`,
            `export PIKA_DEVICE_CAPACITY=${grant.capacity}`,
            'export STATE_DIRECTORY="$HOME/.local/state/pika-pi-device/$PIKA_DEVICE_ID"',
            'export PIKA_ENROLLMENT_TOKEN_FILE="$HOME/.config/pika-pi/enrollment-token"',
            "pika-pi-device --enroll-only",
          ].join("\n")} />
          <p>Keep the same state directory. Set <code>PIKA_DEVICE_PROFILES_FILE</code> to the absolute path to the configuration for <code>{grant.profiles.join(", ")}</code>, then run <code>pika-pi-device</code> without <code>--enroll-only</code>.</p>
        </details>
        <div class="runtime-actions">
          <ActionButton variant="secondary" onClick={() => downloadDeviceModule(grant)}>Download NixOS module</ActionButton>
          <ActionButton variant="secondary" onClick={() => downloadDeviceModule(grant, true)}>Download enrollment-only module</ActionButton>
          <Show when={token()}><ActionButton variant="tertiary" onClick={() => setToken("")}>Hide token</ActionButton></Show>
          <ActionButton variant="tertiary" onClick={() => { setToken(""); setRegistered(undefined); }}>Register another Device</ActionButton>
        </div>
      </div>;
    }}</Show>
  </div>;
}
