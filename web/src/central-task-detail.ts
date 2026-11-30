import { createResource, type Accessor } from "solid-js";
import { errorMessage, RunRequestError } from "./api";

type TaskLoad<T> = { id: string } & (
  | { kind: "loaded"; data: T }
  | { kind: "unavailable"; message: string; data: T | undefined }
  | { kind: "rejected"; message: string }
);

function isTemporary(cause: unknown) {
  if (cause instanceof RunRequestError) return cause.status === 408 || cause.status === 429 || cause.status >= 500;
  return cause instanceof TypeError || cause instanceof DOMException && cause.name === "TimeoutError";
}

export function createTaskDetail<T extends { id: string }>(options: {
  selection: Accessor<string | undefined>;
  load: (id: string) => Promise<T>;
  failureMessage: string;
}) {
  const [result, { refetch, mutate }] = createResource(options.selection, async (id, { value }): Promise<TaskLoad<T>> => {
    try {
      const data = await options.load(id);
      if (data.id !== id) throw new Error("Central returned a different task.");
      return { kind: "loaded", id, data };
    } catch (cause) {
      const message = errorMessage(cause, options.failureMessage);
      if (!isTemporary(cause)) return { kind: "rejected", id, message };
      const previous = value?.id === id && value.kind !== "rejected" ? value.data : undefined;
      return { kind: "unavailable", id, message, data: previous };
    }
  });
  const current = () => {
    const value = result();
    return value?.id === options.selection() ? value : undefined;
  };
  return {
    data: () => {
      const value = current();
      return value?.kind === "rejected" ? undefined : value?.data;
    },
    error: () => {
      const value = current();
      return value?.kind === "loaded" ? undefined : value?.message;
    },
    loading: () => result.loading,
    unavailable: () => current()?.kind === "unavailable",
    refetch,
    replace(data: T) {
      if (data.id === options.selection()) mutate({ kind: "loaded", id: data.id, data });
    },
  };
}
