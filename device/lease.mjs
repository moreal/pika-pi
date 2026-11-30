import { setTimeout as sleep } from "node:timers/promises";

const retryable = (status) => status === 408 || status === 429 || status >= 500;

export class LeaseInterrupted extends Error {}

function isLeaseIdentifier(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 128
    && !/[^a-zA-Z0-9_.-]/.test(value) && value !== "." && value !== "..";
}

export function parseLeaseKey(value, device) {
  const { job, generation, device: assignedDevice, worker } = value ?? {};
  if (assignedDevice !== device || !isLeaseIdentifier(job) || !isLeaseIdentifier(worker)
      || !Number.isInteger(generation) || generation < 1 || generation > 0x7fff_ffff) return undefined;
  return { job, generation, device, worker };
}

export async function runLease({ assignment, sentAt, shutdown, execute, renew, complete, recordCleanup }) {
  const ttl = assignment.lease_for_ms;
  let deadline = sentAt + ttl;
  if (shutdown.aborted || performance.now() >= deadline) {
    await recordCleanup(assignment.key);
    return;
  }

  const lifetime = new AbortController();
  const permission = new AbortController();
  const execution = AbortSignal.any([shutdown, lifetime.signal, permission.signal]);
  let cleanupConfirmed = false;
  let watchdog;
  function scheduleDeadline() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => lifetime.abort(), Math.max(0, Math.ceil(deadline - performance.now())));
  }
  scheduleDeadline();
  let heartbeat;
  try {
    heartbeat = (async () => {
      let interval = Math.max(1, Math.floor(ttl / 3));
      while (!execution.aborted) {
        await sleep(interval, undefined, { signal: execution });
        const started = performance.now();
        let status;
        try { status = await renew(execution); }
        catch { status = 503; }
        if (execution.aborted) return;
        if (performance.now() >= deadline) {
          lifetime.abort();
          return;
        }
        if (status === 204) {
          deadline = started + ttl;
          scheduleDeadline();
          interval = Math.max(1, Math.floor(ttl / 3));
        } else if (retryable(status)) {
          interval = Math.min(250, Math.max(1, Math.floor(ttl / 6)));
        } else {
          permission.abort(status);
        }
      }
    })().catch((error) => {
      if (!execution.aborted) {
        permission.abort();
        throw error;
      }
    });

    let result;
    try { result = await execute(assignment.job, execution, () => { cleanupConfirmed = true; }); }
    catch (error) {
      if (error instanceof LeaseInterrupted) lifetime.abort();
      if (execution.aborted) return;
      throw error;
    } finally {
      if (cleanupConfirmed) await recordCleanup(assignment.key);
    }
    while (!execution.aborted && performance.now() < deadline) {
      let status;
      try { status = await complete(result, execution); }
      catch { status = 503; }
      if (status === 409) permission.abort(status);
      if (!retryable(status) || execution.aborted) return;
      try { await sleep(250, undefined, { signal: execution }); }
      catch (error) { if (!execution.aborted) throw error; }
    }
  } finally {
    clearTimeout(watchdog);
    lifetime.abort();
    await heartbeat;
  }
}
