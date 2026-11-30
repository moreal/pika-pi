import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { resolveAgent } from "./config.ts";
import { createDelegationScheduler, InvalidReviewReport, parseWorkerFindings, type ChildRun } from "./delegation.ts";

type AgentProfile = Awaited<ReturnType<typeof resolveAgent>>;

function profile(agent: string, overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    agent, projectRoot: "/project", role: "orchestrator", instructions: "", skills: [],
    delegates: [], workflows: [],
    sandbox: { workspace: "none", network: "none", timeoutMs: 10_000, tools: ["read"], webOrigins: [] },
    ...overrides,
  };
}

test("a missing verification procedure prevents the entire batch from starting", async () => {
  const root = profile("lead", { delegates: ["worker"] });
  const worker = profile("worker");
  const valid = {
    agent: "worker",
    instructions: "Check the changed behavior.",
    evidence: "Return the relevant source line.",
    verification: "Compare the result to the acceptance criteria.",
  };
  let started = 0;
  const { dispatch } = createDelegationScheduler({
    resolveProfile: async () => worker,
    async runChild() {
      started++;
      return "Done.";
    },
  });
  await assert.rejects(dispatch({
    profile: root, lineage: ["lead"],
    request: { kind: "delegate", tasks: [valid, { ...valid, verification: "  " }] },
  }), /verification/);
  assert.equal(started, 0);
});

function brief(instructions: string) {
  return {
    instructions,
    evidence: "Return the inspected input and the result.",
    verification: "Verify the result against the task instructions.",
  };
}

test("delegation authorizes the entire batch before opening child sessions", async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), "pika-delegation-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const userConfig = join(cwd, "catalog.toml");
  const skillPath = join(cwd, "worker", "SKILL.md");
  await mkdir(dirname(skillPath));
  await writeFile(skillPath, "# Worker skill");
  await writeFile(userConfig, `
[sandbox]
workspace = "read-only"
timeout_ms = 20000
cpu_percent = 500
memory_bytes = 3000
tools = ["read", "bash", "webfetch"]
network = "allowlisted"
web_origins = ["https://docs.example.com", "https://api.example.com:8443"]
[skills]
worker = "worker/SKILL.md"
[agents.lead]
role = "reviewer"
delegates = ["worker"]
[agents.lead.sandbox]
workspace = "none"
timeout_ms = 5000
cpu_percent = 400
web_origins = ["https://docs.example.com"]
[agents.worker]
skills = ["worker"]
[agents.worker.sandbox]
memory_bytes = 2000
max_processes = 20
`);
  const root = await resolveAgent({ agent: "lead", cwd, userConfig });
  assert.deepEqual(root.sandbox.tools, ["read", "webfetch"]);
  const childPolicy = (await resolveAgent({ agent: "worker", cwd, userConfig })).sandbox;
  assert.deepEqual(childPolicy.tools, ["read", "bash", "webfetch"]);
  assert.deepEqual(childPolicy.webOrigins, ["https://docs.example.com", "https://api.example.com:8443"]);
  const calls: ChildRun[] = [];
  const { dispatch } = createDelegationScheduler({
    resolveProfile: (request) => resolveAgent({ ...request, userConfig }),
    async runChild(run) {
      calls.push(run);
      return run.brief.instructions;
    },
  });
  await assert.rejects(dispatch({
    profile: root, lineage: ["lead"],
    request: { kind: "delegate", tasks: [
      { agent: "worker", ...brief("Review.") },
      { agent: "worker", ...brief("Also review."), skills: ["missing"] },
    ] },
  }), /Cannot resolve .* selected skills/);
  await assert.rejects(dispatch({
    profile: root, lineage: ["lead"],
    request: { kind: "delegate", tasks: [
      { agent: "worker", ...brief("Review.") },
      { agent: "unapproved", ...brief("Also review.") },
    ] },
  }), /outside the current delegation policy/);
  for (const sandbox of [
    { workspace: "read-only" }, { timeout_ms: 5001 }, { cpu_percent: 401 },
    { memory_bytes: 2001 }, { max_processes: 21 }, { tools: ["bash"] },
    { web_origins: ["https://api.example.com:8443"] },
  ]) {
    await assert.rejects(dispatch({
      profile: root, lineage: ["lead"],
      request: { kind: "delegate", tasks: [
        { agent: "worker", ...brief("Valid task.") },
        { agent: "worker", ...brief("Also review."), sandbox },
      ] },
    }), /child agent worker sandbox.*exceeds/);
  }
  assert.deepEqual(calls, []);

  const { results } = await dispatch({
    profile: root, lineage: ["lead"], parentSessionId: "root-session",
    traceParent: { traceId: "trace", spanId: "parent" },
    request: { kind: "delegate", tasks: [
      { agent: "worker", ...brief("Review with your defaults.") },
      { agent: "worker", ...brief("Review without skills or network."), skills: [],
        sandbox: { network: "none", tools: [], memory_bytes: 1000, timeout_ms: 2000 },
      },
    ] },
  });
  assert.equal(results.length, 2);
  assert.deepEqual(calls.map(({ profile: child }) => child.skills.map(({ name }) => name)), [["worker"], []]);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.runId, results[index].runId);
    assert.equal(call.parentSessionId, "root-session");
    assert.deepEqual(call.lineage, ["lead", "worker"]);
    assert.deepEqual(call.traceParent, { traceId: "trace", spanId: "parent" });
  }
  assert.deepEqual(calls[0].profile.sandbox, {
    ...root.sandbox, resources: { cpuPercent: 400, memoryBytes: 2000, maxProcesses: 20 },
  });
  assert.deepEqual(calls[1].profile.sandbox, {
    ...root.sandbox, network: "none", webOrigins: [], tools: [], timeoutMs: 2000,
    resources: { cpuPercent: 400, memoryBytes: 1000, maxProcesses: 20 },
  });
  assert.notEqual(results[0].runId, results[1].runId);
});

test("swarm enforces coordinator and ordered slots, preserving partial results", async () => {
  let releaseFirst!: () => void;
  const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const root = profile("lead", {
    delegates: ["correctness", "tests"],
    workflows: [{
      name: "review", coordinator: "lead", workers: [
        { slot: "behavior", agent: "correctness" }, { slot: "coverage", agent: "tests" },
      ], concurrency: 2, aggregation: "ordered-results",
    }],
  });
  const observed: string[] = [];
  const { dispatch } = createDelegationScheduler({
    resolveProfile: async ({ agent }) => profile(agent),
    async runChild({ slot }) {
      observed.push(slot ?? "");
      if (slot === "behavior") {
        await first;
        return "결과".repeat(3000);
      }
      releaseFirst();
      throw new Error("private credentials and host paths");
    },
  });
  const workers = [{ slot: "behavior", ...brief("Find regressions.") }, { slot: "coverage", ...brief("Find gaps.") }];
  await assert.rejects(dispatch({
    profile: profile("lead", { ...root, role: "reviewer" }), lineage: ["lead"],
    request: { kind: "swarm", workflow: "review", workers },
  }), /Only a configured orchestrator/);
  await assert.rejects(dispatch({
    profile: root, lineage: ["lead"],
    request: { kind: "swarm", workflow: "review", workers: [workers[0], workers[0]] },
  }), /include each configured slot once/);
  await assert.rejects(dispatch({
    profile: root, lineage: ["lead"],
    request: { kind: "swarm", workflow: "review", workers: [workers[0], { ...workers[1], slot: "other" }] },
  }), /include each configured slot once/);
  await assert.rejects(dispatch({
    profile: root, lineage: ["lead"],
    request: { kind: "swarm", workflow: "missing", workers },
  }), /outside the current agent's workflows/);
  assert.deepEqual(observed, []);

  const { results } = await dispatch({
    profile: root, lineage: ["lead"],
    request: { kind: "swarm", workflow: "review", workers: [...workers].reverse() },
  });
  assert.deepEqual(observed, ["behavior", "coverage"]);
  assert.deepEqual(results.map(({ slot, agent, state }) => ({ slot, agent, state })), [
    { slot: "behavior", agent: "correctness", state: "succeeded" },
    { slot: "coverage", agent: "tests", state: "failed" },
  ]);
  const [success, failure] = results;
  assert.equal(success.state, "succeeded");
  assert.ok(Buffer.byteLength(success.reply) <= 4096);
  assert.match(success.reply, /^결과+[\s\S]*\n\[Child reply truncated\]$/);
  assert.doesNotMatch(success.reply, /\uFFFD/);
  assert.equal(failure.state, "failed");
  assert.deepEqual(failure.error, { code: "child_failed", message: "Child execution failed" });
});

test("review swarms validate reports and combine unique findings in configured order", async () => {
  const workers = ["first", "second", "malformed", "invalid"].map((slot) => ({ slot, agent: "worker" }));
  const root = profile("lead", {
    delegates: ["worker"],
    workflows: [{ name: "review", coordinator: "lead", workers, concurrency: 4, aggregation: "review-findings" }],
  });
  const common = { file: "src/project.ts", line: 2, message: "Missing check", evidence: "allowed()", severity: "warning" };
  const first = { ...common, message: "Retain first slot order." };
  const second = { ...common, message: "Retain second slot order." };
  const { dispatch } = createDelegationScheduler({
    resolveProfile: async ({ agent }) => profile(agent),
    async runChild({ slot, aggregation }) {
      assert.equal(aggregation, "review-findings");
      if (slot === "first") return JSON.stringify({ findings: [first, common] });
      if (slot === "second") return JSON.stringify({ findings: [common, second, common] });
      if (slot === "malformed") return "private child output";
      throw new InvalidReviewReport();
    },
  });
  const result = await dispatch({
    profile: root, lineage: ["lead"],
    request: {
      kind: "swarm", workflow: "review",
      workers: workers.map(({ slot }) => ({ slot, ...brief("Review.") })).reverse(),
    },
  });
  assert.deepEqual(result.findings, [first, common, second]);
  assert.deepEqual(result.results.map((item) => item.state === "failed" ? item.error.code : item.state), [
    "succeeded", "succeeded", "invalid_review_report", "invalid_review_report",
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private child output/);
  for (const malformed of [
    { findings: [{ ...common, line: 0 }] },
    { findings: [{ ...common, file: "../elsewhere.ts" }] },
    { findings: [{ ...common, severity: "critical" }] },
    { findings: [{ ...common, evidence: "  " }] },
    { findings: [{ ...common, extra: "property" }] },
    { findings: [{ ...common, message: "a".repeat(4096) }] },
  ]) assert.throws(() => parseWorkerFindings(JSON.stringify(malformed)), InvalidReviewReport);
  assert.deepEqual(parseWorkerFindings('{"findings":[]}'), []);
});

test("nested delegation fits available capacity without waiting for its own caller", async () => {
  const root = profile("lead", { delegates: ["worker"] });
  let active = 0;
  let peak = 0;
  let nestedRuns = 0;
  const { dispatch } = createDelegationScheduler({
    resolveProfile: async ({ agent }) => profile(agent, { delegates: ["leaf"] }),
    async runChild(run) {
      active++;
      peak = Math.max(active, peak);
      try {
        if (run.profile.agent === "leaf") {
          nestedRuns++;
          return "leaf";
        }
        const child = dispatch({
          profile: run.profile, lineage: run.lineage,
          request: { kind: "delegate", tasks: [{ agent: "leaf", ...brief("Work.") }] },
        });
        if (run.brief.instructions === "Full.") await assert.rejects(child, /Delegation capacity is exhausted/);
        else assert.equal((await child).results[0].state, "succeeded");
        return "worker";
      } finally {
        active--;
      }
    },
  });
  const concurrent = await dispatch({
    profile: root, lineage: ["lead"],
    request: { kind: "delegate", tasks: Array.from({ length: 8 }, () => ({ agent: "worker", ...brief("Full.") })) },
  });
  assert.equal(peak, 8);
  assert.equal(nestedRuns, 0);
  assert.ok(concurrent.results.every(({ state }) => state === "succeeded"));
  const available = await dispatch({
    profile: root, lineage: ["lead"],
    request: { kind: "delegate", tasks: [{ agent: "worker", ...brief("Room.") }] },
  });
  assert.equal(nestedRuns, 1);
  assert.equal(available.results[0].state, "succeeded");
});

test("delegation rejects another project, cycles, excessive depth, batches, and turn totals", async () => {
  const root = profile("lead", { delegates: ["lead", "worker", "other"] });
  let calls = 0;
  const { dispatch } = createDelegationScheduler({
    resolveProfile: async ({ agent }) => profile(agent, { projectRoot: agent === "other" ? "/another" : "/project" }),
    async runChild() {
      calls++;
      return "";
    },
  });
  const task = { agent: "worker", ...brief("Work.") };
  const send = (tasks: typeof task[], lineage = ["lead"]) =>
    dispatch({ profile: root, lineage, request: { kind: "delegate", tasks } });
  await assert.rejects(send([{ ...task, agent: "lead" }]), /create a cycle/);
  await assert.rejects(send([task], ["root", "previous", "parent", "other", "lead"]), /depth limit/);
  await assert.rejects(send([task, { ...task, agent: "other" }]), /outside the current project/);
  await assert.rejects(send(Array(17).fill(task)), /between 1 and 16 child tasks/);
  assert.equal(calls, 0);
  for (let round = 0; round < 4; round++) await send(Array(16).fill(task));
  await assert.rejects(send([task]), /run limit reached/);
  assert.equal(calls, 64);
});

test("cancellation reaches active children and prevents remaining invocations", async () => {
  const controller = new AbortController();
  const root = profile("lead", {
    delegates: ["worker"],
    workflows: [{
      name: "review", coordinator: "lead",
      workers: ["reviewed", "active", "queued"].map((slot) => ({ slot, agent: "worker" })),
      concurrency: 1, aggregation: "ordered-results",
    }],
  });
  let started!: () => void;
  const active = new Promise<void>((resolve) => { started = resolve; });
  const observed: string[] = [];
  const { dispatch } = createDelegationScheduler({
    resolveProfile: async ({ agent }) => profile(agent),
    async runChild({ slot, signal }) {
      observed.push(slot ?? "");
      if (slot === "reviewed") return "complete";
      assert.equal(signal, controller.signal);
      started();
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return "";
    },
  });
  const result = dispatch({
    profile: root, lineage: ["lead"], signal: controller.signal,
    request: {
      kind: "swarm", workflow: "review",
      workers: ["reviewed", "active", "queued"].map((slot) => ({ slot, ...brief("Work.") })),
    },
  });
  await active;
  controller.abort();
  assert.deepEqual((await result).results.map(({ state }) => state), ["succeeded", "cancelled", "cancelled"]);
  assert.deepEqual(observed, ["reviewed", "active"]);
});
