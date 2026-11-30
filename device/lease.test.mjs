import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { LeaseInterrupted, runLease } from "./lease.mjs";

function assignment(leaseFor = 120) {
  return {
    key: { job: "a", generation: 1, device: "device", worker: "worker-1" },
    job: { profile: "review" }, lease_for_ms: leaseFor,
  };
}

function lostExecution(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

test("stops execution when Central rejects renewal", async () => {
  let started = false;
  let stopped = false;
  const receipts = [];
  await runLease({
    assignment: assignment(), sentAt: performance.now(), shutdown: new AbortController().signal,
    execute: async (_job, signal, confirmCleanup) => {
      started = true;
      try { await lostExecution(signal); }
      finally {
        await sleep(20);
        assert.equal(receipts.length, 0);
        stopped = true;
        confirmCleanup();
      }
    },
    renew: async () => 409,
    complete: async () => assert.fail("revoked work must never report a result"),
    recordCleanup: async (key) => {
      assert.ok(stopped);
      receipts.push(key);
    },
  });
  assert.equal(started, true);
  assert.equal(stopped, true);
  assert.deepEqual(receipts, [assignment().key]);
});

test("stops execution by the last known deadline during a partition", async () => {
  let stopped = false;
  const receipts = [];
  await runLease({
    assignment: assignment(), sentAt: performance.now() - 50, shutdown: new AbortController().signal,
    execute: async (_job, signal, confirmCleanup) => {
      try { await lostExecution(signal); }
      finally { stopped = true; confirmCleanup(); }
    },
    renew: async (signal) => { await sleep(5000, undefined, { signal }); },
    complete: async () => assert.fail("expired work must never report a result"),
    recordCleanup: async (key) => {
      assert.ok(stopped);
      receipts.push(key);
    },
  });
  assert.equal(stopped, true);
  assert.deepEqual(receipts, [assignment().key]);
});

test("does not acknowledge revocation when execution cannot confirm cleanup", async () => {
  let renewalRejected = false;
  await runLease({
    assignment: assignment(), sentAt: performance.now(), shutdown: new AbortController().signal,
    execute: (_job, signal) => lostExecution(signal),
    renew: async () => {
      renewalRejected = true;
      return 409;
    },
    complete: async () => assert.fail("revoked work must never report a result"),
    recordCleanup: async () => assert.fail("unconfirmed termination must never be recorded"),
  });
  assert.ok(renewalRejected);
});

test("persists proved cleanup before reporting completion", async () => {
  const report = { state: "succeeded", output: {} };
  const events = [];
  await runLease({
    assignment: assignment(), sentAt: performance.now(), shutdown: new AbortController().signal,
    execute: async (_job, _signal, confirmCleanup) => {
      confirmCleanup();
      events.push("stopped");
      return report;
    },
    renew: async () => 204,
    complete: async (result) => {
      assert.deepEqual(result, report);
      events.push("completion");
      return 409;
    },
    recordCleanup: async (key) => {
      assert.deepEqual(key, assignment().key);
      await sleep(5);
      events.push("cleanup");
    },
  });
  assert.deepEqual(events, ["stopped", "cleanup", "completion"]);
});

test("an interrupted attempt stops renewing and records only confirmed cleanup without completing", async () => {
  for (const confirmed of [true, false]) {
    const receipts = [];
    const responses = [];
    await runLease({
      assignment: assignment(), sentAt: performance.now(), shutdown: new AbortController().signal,
      execute: async (_job, _signal, confirmCleanup) => {
        if (confirmed) confirmCleanup();
        throw new LeaseInterrupted("checkpoint transport unavailable");
      },
      renew: async () => { responses.push("renew"); return 204; },
      complete: async () => { responses.push("complete"); return 204; },
      recordCleanup: async (key) => { await sleep(55); receipts.push(key); },
    });
    assert.deepEqual(responses, []);
    assert.deepEqual(receipts, confirmed ? [assignment().key] : []);
  }
});

test("retries the same completion after a lost response", async () => {
  const reports = [];
  const report = { state: "succeeded", output: { evidence: "checked" } };
  await runLease({
    assignment: assignment(1500), sentAt: performance.now(), shutdown: new AbortController().signal,
    execute: async () => report,
    renew: async () => 204,
    complete: async (value) => {
      reports.push(value);
      if (reports.length === 1) throw new Error("connection closed");
      return 204;
    },
  });
  assert.deepEqual(reports, [report, report]);
});

for (const [label, elapsed, signal] of [
  ["after its deadline", 500, new AbortController().signal],
  ["during shutdown", 0, AbortSignal.abort()],
]) {
  test(`records cleanup for a claim skipped ${label}`, async () => {
    const receipts = [];
    await runLease({
      assignment: assignment(), sentAt: performance.now() - elapsed, shutdown: signal,
      execute: async () => assert.fail("skipped claim must not start"),
      renew: async () => assert.fail("skipped claim must not renew"),
      complete: async () => assert.fail("skipped claim must not report a result"),
      recordCleanup: async (key) => { receipts.push(key); },
    });
    assert.deepEqual(receipts, [assignment().key]);
  });
}

test("persists proved teardown while shutting down an active lease", async () => {
  const shutdown = new AbortController();
  const receipts = [];
  await runLease({
    assignment: assignment(), sentAt: performance.now(), shutdown: shutdown.signal,
    execute: async (_job, signal, confirmCleanup) => {
      shutdown.abort();
      assert.ok(signal.aborted);
      await sleep(10);
      confirmCleanup();
      throw signal.reason;
    },
    renew: async () => assert.fail("shutting down must stop renewals"),
    complete: async () => assert.fail("shutting down must not report a result"),
    recordCleanup: async (key) => { receipts.push(key); },
  });
  assert.deepEqual(receipts, [assignment().key]);
});
