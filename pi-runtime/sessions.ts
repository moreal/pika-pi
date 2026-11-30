import { randomUUID } from "node:crypto";
import { closeSync, createReadStream, lstatSync, openSync } from "node:fs";
import { mkdir, readFile, readdir, readlink, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import {
  authorizeSavedSkills, parseSandboxOverride, resolveAgent, resumeSandbox, sandboxForRole, sandboxOverrideInput,
} from "./config.ts";
import { createDelegationScheduler, parseWorkerFindings } from "./delegation.ts";
import { isRecord } from "./review.ts";
import { runSession, type OpenTurnTools } from "./runtime.ts";
import type { TraceContext } from "./telemetry.ts";

type TurnOptions = { openTools: OpenTurnTools; signal?: AbortSignal; traceParent?: TraceContext };
type ModelSource = "provider" | "fixture";
type ResolvedAgent = Awaited<ReturnType<typeof resolveAgent>>;
type Role = NonNullable<ResolvedAgent["role"]>;
type DelegationLink = { rootSessionId: string; parentSessionId: string; slot?: string };
type SavedProfile = Pick<ResolvedAgent, "projectRoot" | "agent" | "instructions" | "skills" | "sandboxOverride"> & {
  role: Role;
  modelSource: ModelSource;
  delegation?: DelegationLink;
};
type Turn = {
  id: string;
  directory: string;
  file?: string;
  profile: ResolvedAgent | { agent: string; resolve(): Promise<ResolvedAgent> };
  role: Role;
  prompt: string;
  traceParent?: TraceContext;
  signal?: AbortSignal;
};

const sessionIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sessionLockFile = "session-lock.sqlite";
const sqliteBusy = 5;

export function validateSessionId(id: string) {
  if (!sessionIdPattern.test(id)) {
    throw new Error("Expected a Pi session ID");
  }
}

function sessionHome() {
  const home = process.env.PIKA_SESSIONS_DIR ?? join(homedir(), ".local", "state", "pika-pi", "sessions");
  if (!isAbsolute(home)) throw new Error("PIKA_SESSIONS_DIR must be an absolute path");
  return home;
}

function parseProfile(value: unknown): SavedProfile {
  if (!isRecord(value) || value.version !== 1 ||
      typeof value.agent !== "string" || typeof value.projectRoot !== "string" ||
      !isAbsolute(value.projectRoot) || typeof value.instructions !== "string" ||
      !Array.isArray(value.skills)) throw new Error("Invalid saved session profile");
  const skills = value.skills.map((skill: unknown) => {
    if (!isRecord(skill) || typeof skill.name !== "string" || typeof skill.path !== "string" ||
        !isAbsolute(skill.path)) throw new Error("Invalid saved session skill");
    return { name: skill.name, path: skill.path };
  });
  const modelSource = value.modelSource ?? "fixture";
  if (modelSource !== "provider" && modelSource !== "fixture") throw new Error("Invalid saved session model source");
  const role = value.role === undefined ? "orchestrator" : value.role;
  if (role !== "orchestrator" && role !== "reviewer") throw new Error("Invalid saved session role");
  let delegation: DelegationLink | undefined;
  if (value.delegation !== undefined) {
    const link = value.delegation;
    if (!isRecord(link) || typeof link.rootSessionId !== "string" || typeof link.parentSessionId !== "string" ||
        (link.slot !== undefined && typeof link.slot !== "string")) throw new Error("Invalid saved delegation link");
    validateSessionId(link.rootSessionId);
    validateSessionId(link.parentSessionId);
    delegation = { rootSessionId: link.rootSessionId, parentSessionId: link.parentSessionId, slot: link.slot };
  }
  const sandboxOverride = value.sandboxOverride === undefined ? undefined :
    parseSandboxOverride(value.sandboxOverride, "saved session sandbox");
  return {
    projectRoot: value.projectRoot, agent: value.agent, role, instructions: value.instructions,
    skills, modelSource, delegation, sandboxOverride,
  };
}

async function withSessionLock<T>(directory: string, action: () => Promise<T>): Promise<T> {
  const { DatabaseSync } = await import("node:sqlite");
  const lockPath = join(directory, sessionLockFile);
  try {
    closeSync(openSync(lockPath, "wx", 0o600));
  } catch (error) {
    if (!isRecord(error) || error.code !== "EEXIST") throw error;
  }
  const lock = lstatSync(lockPath);
  if (!lock.isFile() || (lock.mode & 0o077) !== 0) throw new Error("Invalid private Pi session lock file");
  const database = new DatabaseSync(lockPath, { timeout: 0 });
  try {
    try {
      database.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (isRecord(error) && error.errcode === sqliteBusy) throw new Error("This Pi session is already open", { cause: error });
      throw error;
    }
    const active = join(directory, "active");
    try {
      await symlink(sessionLockFile, active);
    } catch (error) {
      if (!isRecord(error) || error.code !== "EEXIST") throw error;
      if (await readlink(active).catch(() => undefined) !== sessionLockFile) {
        throw new Error("This Pi session is already open", { cause: error });
      }
    }
    try {
      return await action();
    } finally {
      await unlink(active);
    }
  } finally {
    database.close();
  }
}

async function saveNewSession<T>(home: string, id: string, profile: ResolvedAgent, modelSource: ModelSource,
  action: (directory: string, role: Role) => Promise<T>, delegation?: DelegationLink) {
  const directory = join(home, id);
  await mkdir(directory, { mode: 0o700 });
  const role = profile.role ?? "orchestrator";
  return withSessionLock(directory, async () => {
    await writeFile(join(directory, "profile.json"), JSON.stringify({
      version: 1, agent: profile.agent, projectRoot: profile.projectRoot, role, modelSource,
      instructions: profile.instructions, skills: profile.skills, delegation,
      sandboxOverride: profile.sandboxOverride && sandboxOverrideInput(profile.sandboxOverride),
    }), { flag: "wx", mode: 0o600 });
    return action(directory, role);
  });
}

async function writeDelegationState(directory: string, startedAt: string,
  state: "running" | "succeeded" | "failed" | "cancelled") {
  const temporary = join(directory, "delegation.tmp");
  const finishedAt = state === "running" ? undefined : new Date().toISOString();
  await writeFile(temporary, JSON.stringify({ state, startedAt, finishedAt }), { mode: 0o600 });
  await rename(temporary, join(directory, "delegation.json"));
}

async function delegatedRunIds(directory: string) {
  const entries = await readdir(directory).catch((error: unknown) => {
    if (isRecord(error) && error.code === "ENOENT") return [];
    throw error;
  });
  return entries.filter((id) => sessionIdPattern.test(id)).sort();
}

function foregroundTree(root: Turn, home: string, modelSource: ModelSource, execution: TurnOptions) {
  const children = join(root.directory, "delegations");
  const scheduler = createDelegationScheduler({
    async runChild({ runId, parentSessionId, profile, lineage, brief, slot, aggregation, signal, traceParent }) {
      if (!parentSessionId) throw new Error("A delegated session requires its parent session");
      const delegation = { rootSessionId: root.id, parentSessionId, slot };
      const report = aggregation === "review-findings" ? {
        format: "Return a bare JSON object with a findings array. Use an empty array when there are no findings.",
        finding: {
          file: "project-relative path", line: "positive line number", message: "actionable issue",
          evidence: "exact source excerpt", severity: "info, warning, or error",
        },
      } : undefined;
      const prompt = JSON.stringify({ type: "delegated_task", agent: profile.agent, slot, ...brief, report });
      await mkdir(children, { recursive: true, mode: 0o700 });
      await writeFile(join(children, runId), "", { flag: "wx", mode: 0o600, flush: true });
      return saveNewSession(home, runId, profile, modelSource, async (directory, role) => {
        const startedAt = new Date().toISOString();
        await writeDelegationState(directory, startedAt, "running");
        let state: "failed" | "succeeded" | "cancelled" = "failed";
        try {
          const result = await turn({ id: runId, directory, profile, role, prompt, signal, traceParent }, lineage);
          if (aggregation === "review-findings") parseWorkerFindings(result.reply);
          state = "succeeded";
          return result.reply;
        } finally {
          if (state !== "succeeded" && signal?.aborted) state = "cancelled";
          await writeDelegationState(directory, startedAt, state);
        }
      }, delegation);
    },
  });
  function turn({ id, directory, file, profile, role, prompt, signal, traceParent }: Turn,
    lineage: readonly string[]): ReturnType<typeof runSession> {
    return runSession({ version: 1, role, prompt }, {
      openTools: execution.openTools, profile, modelSource, signal, traceParent, budgetRunId: root.id,
      delegatedBudgetDirectories: file && id === root.id ?
        async () => (await delegatedRunIds(children)).map((childId) => join(home, childId)) : undefined,
      persistence: { id, directory, file },
      dispatch(request, child) {
        return scheduler.dispatch({
          request, profile: child.profile, lineage, parentSessionId: id, signal: child.signal, traceParent: child.traceParent,
        });
      },
    });
  }
  return turn(root, [root.profile.agent]);
}

export async function startSession(profile: ResolvedAgent, prompt: string, modelSource: ModelSource, execution: TurnOptions) {
  const id = randomUUID();
  const home = sessionHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  return saveNewSession(home, id, profile, modelSource, (directory, role) =>
    foregroundTree({ id, directory, profile, role, prompt, signal: execution.signal, traceParent: execution.traceParent },
      home, modelSource, execution));
}

export async function resumeSession(id: string, prompt: string, fixtureOnly: boolean, execution: TurnOptions) {
  validateSessionId(id);
  const home = sessionHome();
  const directory = join(home, id);
  return withSessionLock(directory, async () => {
    const saved = parseProfile(JSON.parse(await readFile(join(directory, "profile.json"), "utf8")));
    if (saved.delegation) throw new Error("Delegated sessions are read-only. Use pika-pi session show.");
    if (fixtureOnly && saved.modelSource !== "fixture") throw new Error("This session uses a configured model provider");
    const files = (await readdir(directory)).filter((file) => file.endsWith(`_${id}.jsonl`));
    if (files.length !== 1) throw new Error(`Session ${id} has no unique Pi conversation`);
    return foregroundTree({
      id, directory, file: join(directory, files[0]), role: saved.role, prompt,
      signal: execution.signal, traceParent: execution.traceParent,
      profile: {
        agent: saved.agent,
        async resolve() {
          const current = await resolveAgent({ agent: saved.agent, cwd: saved.projectRoot, skills: [] });
          if (current.projectRoot !== saved.projectRoot) throw new Error("The saved Pi project root has changed");
          const skills = await authorizeSavedSkills(current, saved.skills);
          const maximum = sandboxForRole(current.sandbox, saved.role);
          const sandbox = saved.sandboxOverride ? resumeSandbox(maximum, saved.sandboxOverride) : maximum;
          return { ...current, instructions: saved.instructions, skills, sandbox };
        },
      },
    }, home, saved.modelSource, execution);
  });
}

export async function inspectSession(id: string) {
  validateSessionId(id);
  const directory = join(sessionHome(), id);
  const profile = parseProfile(JSON.parse(await readFile(join(directory, "profile.json"), "utf8")));
  const files = await readdir(directory);
  const state = files.includes("delegation.json") ? JSON.parse(await readFile(join(directory, "delegation.json"), "utf8")) : undefined;
  const conversations = files.filter((file) => file.endsWith(`_${id}.jsonl`));
  if (conversations.length > 1) throw new Error(`Session ${id} has no unique Pi conversation`);
  const messages: unknown[] = [];
  if (conversations.length === 1) {
    const input = createReadStream(join(directory, conversations[0]));
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (entry.type !== "message" || !isRecord(entry.message)) continue;
      const { role, content, toolName, toolCallId, isError } = entry.message;
      if (role === "user" || role === "assistant" || role === "toolResult") {
        const visible = role === "assistant" && Array.isArray(content) ?
          content.filter((item) => isRecord(item) && (item.type === "text" || item.type === "toolCall")) : content;
        messages.push({ role, content: visible, toolName, toolCallId, isError });
      }
    }
  }
  const delegated = await delegatedRunIds(join(directory, "delegations"));
  return {
    sessionId: id,
    profile: { ...profile, sandboxOverride: profile.sandboxOverride && sandboxOverrideInput(profile.sandboxOverride) },
    state, delegatedRunIds: delegated, messages,
  };
}
