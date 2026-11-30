import { randomUUID } from "node:crypto";
import { intersectSandbox, narrowSandbox, parseSandboxOverride, resolveAgent, sandboxForRole } from "./config.ts";
import { isRecord } from "./review.ts";
import type { ForegroundDispatchRequest, WorkerAssignment, WorkerBrief } from "./runtime.ts";
import type { TraceContext } from "./telemetry.ts";

type AgentProfile = Awaited<ReturnType<typeof resolveAgent>>;
type Aggregation = AgentProfile["workflows"][number]["aggregation"];
type Task = WorkerAssignment & { agent: string; slot?: string };

export type ChildRun = {
  runId: string;
  profile: AgentProfile;
  lineage: readonly string[];
  brief: WorkerBrief;
  slot?: string;
  aggregation?: Aggregation;
  parentSessionId?: string;
  signal?: AbortSignal;
  traceParent?: TraceContext;
};

type ChildIdentity = { runId: string; agent: string; slot?: string };
type ChildResult = ChildIdentity & (
  | { state: "succeeded"; reply: string }
  | { state: "failed"; error: { code: "child_failed" | "invalid_review_report"; message: string } }
  | { state: "cancelled"; error: { code: "cancelled"; message: string } }
);
type ReviewFinding = {
  file: string;
  line: number;
  message: string;
  evidence: string;
  severity: "info" | "warning" | "error";
};
export type DispatchResult = { results: ChildResult[]; findings?: ReviewFinding[] };

type Dispatch = {
  profile: AgentProfile;
  lineage: readonly string[];
  request: ForegroundDispatchRequest;
  parentSessionId?: string;
  signal?: AbortSignal;
  traceParent?: TraceContext;
};

const maxDepth = 4;
const maxBatch = 16;
const maxActive = 8;
const maxTurnRuns = 64;
const maxBriefBytes = 65_536;
const maxReplyBytes = 4_096;

export class InvalidReviewReport extends Error {
  constructor() {
    super("Child returned an invalid review report");
    this.name = "InvalidReviewReport";
  }
}

export function parseWorkerFindings(reply: string): ReviewFinding[] {
  if (Buffer.byteLength(reply) > maxReplyBytes) throw new InvalidReviewReport();
  let value: unknown;
  try {
    value = JSON.parse(reply);
  } catch {
    throw new InvalidReviewReport();
  }
  if (!isRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.findings)) {
    throw new InvalidReviewReport();
  }
  return value.findings.map((finding: unknown) => {
    if (!isRecord(finding) || Object.keys(finding).length !== 5) throw new InvalidReviewReport();
    const { file, line, message, evidence, severity } = finding;
    if (typeof file !== "string" || file.includes("\\") || file.includes("\0") ||
        file.split("/").some((part) => part === "" || part === "." || part === "..") ||
        typeof line !== "number" || !Number.isSafeInteger(line) || line < 1 ||
        typeof message !== "string" || !message.trim() || typeof evidence !== "string" || !evidence.trim() ||
        (severity !== "info" && severity !== "warning" && severity !== "error")) {
      throw new InvalidReviewReport();
    }
    return { file, line, message, evidence, severity };
  });
}

function boundedReply(reply: string): string {
  if (Buffer.byteLength(reply) <= maxReplyBytes) return reply;
  const suffix = "\n[Child reply truncated]";
  const prefix = Buffer.alloc(maxReplyBytes - suffix.length);
  return prefix.toString("utf8", 0, prefix.write(reply)) + suffix;
}

function plan(profile: AgentProfile, request: ForegroundDispatchRequest): {
  tasks: Task[];
  concurrency: number;
  aggregation?: Aggregation;
} {
  const size = request.kind === "delegate" ? request.tasks.length : request.workers.length;
  if (size < 1 || size > maxBatch) throw new Error(`Expected between 1 and ${maxBatch} child tasks`);
  if (request.kind === "delegate") return { tasks: request.tasks, concurrency: maxActive };

  if (profile.role !== "orchestrator") throw new Error("Only a configured orchestrator can dispatch a swarm");
  const workflow = profile.workflows.find(({ name, coordinator }) => name === request.workflow && coordinator === profile.agent);
  if (!workflow) throw new Error("The named swarm is outside the current agent's workflows");
  const requested = new Map(request.workers.map((worker) => [worker.slot, worker]));
  if (size !== workflow.workers.length || requested.size !== size) {
    throw new Error("Swarm workers must include each configured slot once");
  }
  const tasks = workflow.workers.map(({ slot, agent }) => {
    const worker = requested.get(slot);
    if (!worker) throw new Error("Swarm workers must include each configured slot once");
    return { ...worker, agent };
  });
  return { tasks, concurrency: workflow.concurrency, aggregation: workflow.aggregation };
}

export function createDelegationScheduler({
  runChild,
  resolveProfile = resolveAgent,
}: {
  runChild: (run: ChildRun) => Promise<string>;
  resolveProfile?: typeof resolveAgent;
}) {
  let active = 0;
  let admitted = 0;

  async function dispatch({ profile, lineage, request, parentSessionId, signal, traceParent }: Dispatch): Promise<DispatchResult> {
    signal?.throwIfAborted();
    if (lineage.at(-1) !== profile.agent || new Set(lineage).size !== lineage.length) {
      throw new Error("Invalid delegation lineage");
    }
    if (lineage.length > maxDepth) throw new Error(`Delegation depth limit reached (${maxDepth})`);
    const { tasks, concurrency, aggregation } = plan(profile, request);
    for (const { agent, instructions, evidence, verification } of tasks) {
      if (!profile.delegates.includes(agent)) throw new Error("A requested child agent is outside the current delegation policy");
      if (lineage.includes(agent)) throw new Error("Delegation would create a cycle");
      const fields = [instructions, evidence, verification];
      if (fields.some((field) => typeof field !== "string" || !field.trim())) {
        throw new Error("Each child brief must provide instructions, evidence, and a verification procedure");
      }
      if (fields.reduce((bytes, field) => bytes + Buffer.byteLength(field), 0) > maxBriefBytes) {
        throw new Error(`Child briefs must not exceed ${maxBriefBytes} bytes each`);
      }
    }
    const profiles = await Promise.all(tasks.map(async ({ agent, skills, sandbox }) => {
      const child = await resolveProfile({ agent, cwd: profile.projectRoot, skills }).catch(() => {
        throw new Error(`Cannot resolve the configured profile or selected skills for child agent ${agent}`);
      });
      if (child.agent !== agent || child.projectRoot !== profile.projectRoot) {
        throw new Error("A child agent is outside the current project");
      }
      const maximum = intersectSandbox(
        sandboxForRole(child.sandbox, child.role), sandboxForRole(profile.sandbox, profile.role),
      );
      if (sandbox === undefined) return { ...child, sandbox: maximum };
      const label = `child agent ${agent} sandbox`;
      const sandboxOverride = parseSandboxOverride(sandbox, label);
      return { ...child, sandbox: narrowSandbox(maximum, sandboxOverride, label), sandboxOverride };
    }));
    signal?.throwIfAborted();
    const lanes = Math.min(concurrency, tasks.length, maxActive - active);
    if (lanes < 1) throw new Error("Delegation capacity is exhausted for this turn");
    if (admitted + tasks.length > maxTurnRuns) throw new Error(`Delegation run limit reached (${maxTurnRuns})`);

    const runs = tasks.map(({ agent, slot, instructions, evidence, verification }, index) => ({
      identity: { runId: randomUUID(), agent, ...(slot === undefined ? {} : { slot }) },
      brief: { instructions, evidence, verification },
      profile: profiles[index],
      lineage: [...lineage, agent],
    }));
    active += lanes;
    admitted += runs.length;
    const results: ChildResult[] = Array(runs.length);
    const reports: ReviewFinding[][] = [];
    let next = 0;
    await Promise.all(Array.from({ length: lanes }, async () => {
      try {
        for (let index = next++; index < runs.length; index = next++) {
          const { identity, brief, profile: child, lineage: childLineage } = runs[index];
          try {
            signal?.throwIfAborted();
            const reply = await runChild({
              runId: identity.runId, slot: identity.slot, profile: child, lineage: childLineage,
              brief, aggregation, parentSessionId, signal, traceParent,
            });
            if (aggregation === "review-findings") reports[index] = parseWorkerFindings(reply);
            results[index] = { ...identity, state: "succeeded", reply: boundedReply(reply) };
          } catch (error) {
            if (error instanceof InvalidReviewReport) {
              results[index] = { ...identity, state: "failed", error: { code: "invalid_review_report", message: error.message } };
            } else if (signal?.aborted) {
              results[index] = { ...identity, state: "cancelled", error: { code: "cancelled", message: "Child execution was cancelled" } };
            } else {
              results[index] = { ...identity, state: "failed", error: { code: "child_failed", message: "Child execution failed" } };
            }
          }
        }
      } finally {
        active--;
      }
    }));
    if (aggregation === "review-findings") {
      const unique = new Map(reports.flat().map((finding) => [JSON.stringify(finding), finding]));
      return { results, findings: [...unique.values()] };
    }
    return { results };
  }

  return { dispatch };
}
