export const badgeTones = ["neutral", "waiting", "info", "success", "danger"] as const;
export type BadgeTone = typeof badgeTones[number];

const phaseTones: Readonly<Record<string, BadgeTone>> = {
  queued: "waiting",
  waiting: "waiting",
  todo: "waiting",
  planning: "waiting",
  delegated: "info",
  reviewed: "info",
  running: "info",
  in_progress: "info",
  claimed: "info",
  partial: "info",
  completed: "success",
  passed: "success",
  succeeded: "success",
  applied: "success",
  done: "success",
  online: "success",
  pending: "waiting",
  awaiting_connection: "waiting",
  disconnected: "danger",
  stale: "danger",
  revoked: "danger",
  failed: "danger",
  error: "danger",
  interrupted: "danger",
};

export function badgeToneForPhase(phase: string): BadgeTone {
  return phaseTones[phase] ?? "neutral";
}
