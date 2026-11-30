import { createSignal, onCleanup, onMount } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { errorMessage } from "./api";
import type { CentralClient, Device } from "./central-api";

export function createProjectDevices(client: CentralClient, project: string) {
  const [snapshot, setSnapshot] = createStore<{ devices: Device[] }>({ devices: [] });
  const [loaded, setLoaded] = createSignal(false);
  const [error, setError] = createSignal("");
  let controller: AbortController | undefined;
  let timer: number | undefined;

  async function refresh() {
    window.clearTimeout(timer);
    controller?.abort();
    const request = new AbortController();
    controller = request;
    try {
      const devices = await client.devices(project, request.signal);
      if (request.signal.aborted) return;
      setSnapshot("devices", reconcile(devices));
      setLoaded(true);
      setError("");
    } catch (cause) {
      if (!request.signal.aborted) setError(errorMessage(cause, "Could not load devices and workers."));
    } finally {
      if (!request.signal.aborted) timer = window.setTimeout(refresh, 5_000);
    }
  }

  onMount(() => { void refresh(); });
  onCleanup(() => {
    controller?.abort();
    window.clearTimeout(timer);
  });
  return { devices: () => snapshot.devices, loaded, error, refresh };
}
