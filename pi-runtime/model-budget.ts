import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { centralClient } from "./central-client.mjs";
import type { Tokens } from "./model-requests.ts";
import { isRecord } from "./review.ts";

type Scope = { origin: string; project: string };
type Settlement = { requestId: string; usage: Tokens | null; billing: Scope };
const identifier = /^(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,128}$/;
const requestFile = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json$/;

export async function modelBudget(sessionId: string, env = process.env) {
  const project = env.PIKA_BUDGET_PROJECT;
  const version = env.PIKA_BUDGET_RATE_VERSION;
  const run = env.PIKA_BUDGET_RUN ?? sessionId;
  if (project === undefined && version === undefined && env.PIKA_BUDGET_RUN === undefined) return;
  if (!project || !version || ![project, version, run].every((value) => identifier.test(value))) {
    throw new Error("Model budgets require PIKA_BUDGET_PROJECT and PIKA_BUDGET_RATE_VERSION");
  }
  const request = await centralClient(env);
  const scope: Scope = { origin: new URL(env.PIKA_CENTRAL_URL ?? "").origin, project };
  const path = (id: string) => `/v1/projects/${encodeURIComponent(project)}/model-requests/${id}`;
  return {
    scope,
    async reserve(id: string, provider: string, model: string, estimate: Tokens) {
      await request(`${path(id)}/reservation`, "PUT", { run, provider, model, version, estimate });
    },
    async settle(journal: string, { requestId, usage, billing }: Settlement) {
      if (billing.origin !== scope.origin || billing.project !== project) {
        throw new Error("Pending model settlement requires its original Central origin and budget project");
      }
      await request(`${path(requestId)}/settlement`, "PUT", { usage });
      await writeFile(join(journal, `${requestId}.settled`), "", { mode: 0o600, flush: true });
    },
  };
}

export type ModelBudget = NonNullable<Awaited<ReturnType<typeof modelBudget>>>;

export async function reconcileModelBudget(directory: string, budget: ModelBudget | undefined) {
  const journal = join(directory, "model-requests");
  let files: Set<string>;
  try {
    files = new Set(await readdir(journal));
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return;
    throw error;
  }
  for (const file of files) {
    const id = requestFile.exec(file)?.[1];
    if (!id || files.has(`${id}.settled`)) continue;
    const record: unknown = JSON.parse(await readFile(join(journal, file), "utf8"));
    if (!isRecord(record) || record.billing === undefined) continue;
    if (!budget) throw new Error("Pending model settlement requires Central budget configuration");
    await budget.settle(journal, pendingSettlement(id, record));
  }
}

function pendingSettlement(id: string, record: Record<string, unknown>): Settlement {
  const { billing, usage } = record;
  if (record.requestId !== id || !isRecord(billing) || typeof billing.origin !== "string" || typeof billing.project !== "string") {
    throw new Error("Invalid pending model settlement");
  }
  if (usage === null) return { requestId: id, usage, billing: { origin: billing.origin, project: billing.project } };
  if (isRecord(usage)) {
    const { input, output, cacheRead, cacheWrite } = usage;
    if (tokenCount(input) && tokenCount(output) && tokenCount(cacheRead) && tokenCount(cacheWrite)) {
      return { requestId: id, usage: { input, output, cacheRead, cacheWrite }, billing: { origin: billing.origin, project: billing.project } };
    }
  }
  throw new Error("Invalid pending model usage");
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
