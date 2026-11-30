import { createSignal, onCleanup, Show, type JSX } from "solid-js";
import { errorMessage, RunRequestError } from "./api";
import { centralClient, type CentralClient } from "./central-api";
import { createRuntimeToken } from "./runtime-token";

export type ExecutorCredentialAction =
  | { kind: "register"; executorId: string }
  | { kind: "replace"; version: number };

export function ProjectExecutorCredential(props: {
  project: string;
  action?: ExecutorCredentialAction;
  visible: boolean;
  validExecutorId: boolean;
  grantManager?: Pick<CentralClient, "registerExecutor" | "replaceExecutorToken">;
  onRegistrationPending: (executorId?: string) => void;
  onGrantChanged: () => void;
}) {
  const [pending, setPending] = createSignal<{ action: ExecutorCredentialAction; token: string }>();
  const [credential, setCredential] = createSignal("");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const action = () => pending()?.action ?? props.action;
  const controller = new AbortController();
  onCleanup(() => controller.abort());

  const save: JSX.EventHandler<HTMLFormElement, SubmitEvent> = async (event) => {
    event.preventDefault();
    const currentAction = action();
    if (!currentAction || busy() || (currentAction.kind === "register" && !props.validExecutorId)) return;
    const field = event.currentTarget.querySelector<HTMLInputElement>("[name=adminToken]");
    const manager = props.grantManager ?? (field ? centralClient(field.value.trim()) : undefined);
    if (!manager) return;
    if (field) field.value = "";
    const previousRequest = pending();
    const request = previousRequest ?? { action: currentAction, token: "pxe_" + createRuntimeToken() };
    setPending(request);
    if (request.action.kind === "register") props.onRegistrationPending(request.action.executorId);
    setError("");
    setBusy(true);
    try {
      if (request.action.kind === "register") {
        await manager.registerExecutor(props.project, request.action.executorId, request.token, controller.signal);
      } else {
        await manager.replaceExecutorToken(props.project, request.action.version, request.token, controller.signal);
      }
      if (controller.signal.aborted) return;
      setCredential(request.token);
      setPending(undefined);
      props.onGrantChanged();
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(errorMessage(cause, "Could not save the executor credential."));
      if (cause instanceof RunRequestError &&
        ([400, 409, 412].includes(cause.status) || (cause.status === 401 && !previousRequest))) {
        setPending(undefined);
        props.onRegistrationPending();
        props.onGrantChanged();
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  if (!window.isSecureContext) return <p>Open the workspace over HTTPS to register an executor.</p>;

  const credentialForm = (kind: ExecutorCredentialAction["kind"]) =>
    <form aria-label={kind === "register" ? "Executor registration" : "Executor token replacement"} autocomplete="off" onSubmit={save}>
      <Show when={kind === "replace"}>
        <p>The previous token stops working immediately. Update the token file on the same checkout host and restart its project service and executor.</p>
      </Show>
      <Show when={!props.grantManager}>
        <label class="field">Central admin token
          <input class="input" name="adminToken" type="password" required disabled={busy()} />
          <span class="field-description">Use a Central admin token or sign in with an Authentik account in Pika Pi Device Managers.</span>
        </label>
      </Show>
      <button class="review-action" type="submit" disabled={busy() || (kind === "register" && !props.validExecutorId)}>
        {busy() ? "Saving…" : kind === "register" ? "Register executor" : "Replace token"}
      </button>
    </form>;

  return <Show when={props.visible || pending() || credential() || error()}>
    <div class="executor-setup">
      <h3>Executor credential</h3>
      <Show when={credential()} fallback={
        <Show when={action()} fallback={
          <p class="muted">Use the saved executor token on the checkout host.</p>
        }>{(current) => <Show when={current().kind === "replace"} fallback={credentialForm("register")}>
          <details>
            <summary>Replace executor token</summary>
            {credentialForm("replace")}
          </details>
        </Show>}</Show>
      }>{(token) => <>
        <p role="status">Executor credential saved. Copy the host token before leaving this page.</p>
        <label class="field">Host token
          <input class="input mono" aria-label="Host token" readOnly value={token()} onFocus={(event) => event.currentTarget.select()} />
        </label>
        <button class="review-action" type="button" onClick={() => setCredential("")}>Hide host token</button>
      </>}</Show>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
    </div>
  </Show>;
}
