import { createSignal, Show } from "solid-js";
import { budgetLink, deviceSetupLink } from "./central-routes";
import type { CentralClient } from "./central-api";
import { ModelRateFields } from "./model-rate-fields";
import { downloadText } from "./text-download";

const codexEndpoint = "https://chatgpt.com/backend-api/codex/responses";

export function ReviewWorkerSetup(props: {
  project: string;
  device?: string;
  client: CentralClient;
  onFollow: (event: MouseEvent, path: string) => void;
}) {
  const [error, setError] = createSignal("");
  const [exported, setExported] = createSignal(false);
  const [subscription, setSubscription] = createSignal(false);
  const enrollment = () => deviceSetupLink(props.project);
  const budget = () => budgetLink(props.project);
  const clearResult = () => { setError(""); setExported(false); };

  return <section class="card issue-detail" aria-labelledby="review-model-heading">
    <h2 id="review-model-heading">Review model configuration</h2>
    <p>Choose a Chat Completions or Responses model for the bundled review profiles{props.device && <> on <code>{props.device}</code></>}.</p>
    <Show when={!props.device}>
      <p class="muted">For a new host, <a href={enrollment()} onClick={(event) => props.onFollow(event, enrollment())}>register a Device</a> first.</p>
    </Show>
    <form aria-label="Review model configuration" onInput={clearResult} onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const field = (name: string) => String(fields.get(name) ?? "").trim();
      const endpoint = URL.parse(subscription() ? codexEndpoint : field("endpoint"));
      if (!endpoint || endpoint.protocol !== "https:" || !["/chat/completions", "/responses"].some((suffix) => endpoint.pathname.endsWith(suffix)) ||
        endpoint.username || endpoint.password || endpoint.href.includes("?") || endpoint.href.includes("#")) {
        setError("Enter an HTTPS endpoint ending in /chat/completions or /responses without credentials, a query or a fragment.");
        return;
      }
      const contextWindow = Number(field("contextWindow"));
      const maxTokens = Number(field("maxTokens"));
      if (endpoint.pathname.endsWith("/responses") && maxTokens < 16) {
        setError("A Responses model requires at least 16 maximum output tokens.");
        return;
      }
      if (maxTokens > contextWindow) {
        setError("Maximum output tokens must fit within the context window.");
        return;
      }
      const config = {
        endpoint: endpoint.href,
        provider: subscription() ? "openai-codex" : field("provider"),
        id: field("model"),
        version: field("version"),
        contextWindow,
        maxTokens,
        ...(subscription() ? { auth: "pi-codex", allowedProjects: [props.project] } : {}),
      };
      downloadText("review-model.json", JSON.stringify(config, null, 2) + "\n", "application/json");
      setExported(true);
    }}>
      <label class="field">Model authentication
        <select class="input" onChange={(event) => {
          setSubscription(event.currentTarget.value === "subscription");
          clearResult();
        }}>
          <option value="api-key">Provider API token</option>
          <option value="subscription">Pi sign-in with ChatGPT</option>
        </select>
      </label>
      <Show when={!subscription()} fallback={<p>Reviews submitted to <code>{props.project}</code> use the signed-in account’s subscription allowance.</p>}>
        <label class="field">Model endpoint<input class="input" name="endpoint" type="url" required
          placeholder="https://provider.example.org/v1/chat/completions" /></label>
      </Show>
      <ModelRateFields client={props.client} project={props.project} provider={subscription() ? "openai-codex" : undefined} onRateSelected={clearResult} />
      <label class="field">Context window<input class="input" name="contextWindow" type="number" required min={1} max={1_000_000_000} /></label>
      <label class="field">Maximum output tokens<input class="input" name="maxTokens" type="number" required min={1} max={1_000_000_000} /></label>
      <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
      <div><button class="review-action" type="submit">Download review model JSON</button></div>
      <Show when={exported()}><p role="status">Review model configuration ready to install on the host.</p></Show>
    </form>
    <h3>Start the workers</h3>
    <ol class="runtime-steps">
      <li>On NixOS, set <code>modelConfigFile</code> to the downloaded JSON on the Device. The enrollment module reads <code>/etc/pika-pi/review-model.json</code> by default.</li>
      <Show when={subscription()} fallback={
        <li>Save the provider token in the Device’s secret store and set <code>modelTokenFile</code> to its runtime path. In homelab, use the Device host’s <code>model_token</code> SOPS field.</li>
      }>
        <li>On the Device, run <code>sudo -u pika-pi-device pika-pi-device-subscription login /var/lib/pika-pi-device/subscription</code> and set <code>modelSubscription = true</code>. For homelab, put the downloaded model fields under <code>pikaPiDevice.model</code>.</li>
      </Show>
      <li>Use <a href={budget()} onClick={(event) => props.onFollow(event, budget())}>Model settings</a> to register the matching provider, model and rate version and set the project’s budget.</li>
      <li>Apply the model settings on the host, then run <code>sudo systemctl start pika-pi-device-model-check.service</code>. The Device reports the result under Last model check.</li>
      <li>Set <code>enrollmentOnly</code> to <code>false</code> and apply the host configuration. Check <code>systemctl status pika-pi-device</code> and confirm the workers appear below.</li>
    </ol>
    <details>
      <summary>Using a standalone Device daemon</summary>
      <p>Point <code>PIKA_DEVICE_MODEL_CONFIG_FILE</code> at the JSON. {subscription()
        ? <>Set <code>PIKA_DEVICE_SUBSCRIPTION_DIR</code> to the private sign-in directory.</>
        : <>Set <code>PIKA_DEVICE_MODEL_TOKEN_FILE</code> to the token file.</>} Enable <code>modelBroker</code> in each model-backed profile.</p>
    </details>
  </section>;
}
