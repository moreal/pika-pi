import { batch, createEffect, createSignal, onCleanup } from "solid-js";
import type { CentralClient, TaskUpdateScope } from "./central-api";

export function createTaskUpdates(client: CentralClient, location: () => TaskUpdateScope) {
  const [tasks, setTasks] = createSignal(0);
  const [notifications, setNotifications] = createSignal(0);

  createEffect(() => {
    const scope = location();
    let connection: AbortController | undefined;
    let retry: number | undefined;
    function connect() {
      if (document.hidden || connection) return;
      const controller = new AbortController();
      connection = controller;
      void client.watchTaskUpdates(scope, (update) => {
        if (controller.signal.aborted) return;
        batch(() => {
          if (update !== "notifications") setTasks((previous) => previous + 1);
          if (update !== "tasks") setNotifications((previous) => previous + 1);
        });
      }, controller.signal).catch(() => true).then((reconnect) => {
        if (controller.signal.aborted) return;
        connection = undefined;
        if (reconnect) retry = window.setTimeout(connect, 2000);
      });
    }
    function stop() {
      window.clearTimeout(retry);
      connection?.abort();
      connection = undefined;
    }
    function visibilityChanged() {
      if (document.hidden) stop();
      else connect();
    }
    document.addEventListener("visibilitychange", visibilityChanged);
    connect();
    onCleanup(() => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      stop();
    });
  });

  return { tasks, notifications };
}
