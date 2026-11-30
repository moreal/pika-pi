import type { CollectionState } from "../patterns/pattern-model";

export type SignInMethods = { oidc: boolean; token: boolean };

export function loginMethods(methods?: SignInMethods): ("oidc" | "token")[] {
  if (!methods) return [];
  return [methods.oidc ? "oidc" : undefined, methods.token ? "token" : undefined]
    .filter((method): method is "oidc" | "token" => method !== undefined);
}

export function issueCollectionState(input: {
  loading: boolean;
  rows: number;
  filtered?: boolean;
  error?: string;
  emptyLabel?: string;
}): CollectionState {
  if (input.loading && input.rows === 0) return { kind: "loading" };
  if (input.error) return { kind: "error", label: input.error, stale: input.rows > 0 };
  if (input.rows === 0) return { kind: "empty", label: input.filtered ? "No matching issues" : input.emptyLabel ?? "No issues yet" };
  return { kind: "ready" };
}

export function workerIdentity(deviceId: string, workerId: string): string {
  return `${deviceId}:${workerId}`;
}
