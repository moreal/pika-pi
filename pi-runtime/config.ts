import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { parse } from "@iarna/toml";

const exec = promisify(execFile);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

type AgentRole = "orchestrator" | "reviewer";
type SandboxTool = "read" | "bash" | "webfetch";
type SandboxResources = { cpuPercent?: number; memoryBytes?: number; maxProcesses?: number };
export type SandboxPolicy = {
  workspace: "none" | "read-only";
  network: "none" | "allowlisted";
  timeoutMs: number;
  tools: SandboxTool[];
  webOrigins: string[];
  resources?: SandboxResources;
};
type SandboxOverride = Partial<SandboxPolicy>;
const maxSandboxTimeoutMs = 3_600_000;
const resourceSettings: Record<
  "cpu_percent" | "memory_bytes" | "max_processes",
  { key: keyof SandboxResources; maximum: number }
> = {
  cpu_percent: { key: "cpuPercent", maximum: 6_400 },
  memory_bytes: { key: "memoryBytes", maximum: Number.MAX_SAFE_INTEGER },
  max_processes: { key: "maxProcesses", maximum: 65_535 },
};
type Agent = { instructions: string; skills: string[]; delegates: string[]; role: AgentRole; sandbox: SandboxPolicy };
type SelectedSkill = { name: string; path: string };

type WorkerSlot = { slot: string; agent: string };
type Aggregation = "ordered-results" | "review-findings";
type WorkflowSettings = {
  coordinator: string;
  workers: WorkerSlot[];
  concurrency: number;
  aggregation: Aggregation;
};
type Workflow = WorkflowSettings & { name: string };
type Catalog = {
  userSkills: Map<string, string>;
  projectSkills: Map<string, string>;
  agents: Map<string, Partial<Agent>>;
  workflows: Map<string, Partial<WorkflowSettings>>;
  sandbox: SandboxPolicy;
};
const userSkillGrants = new WeakMap<object, ReadonlyMap<string, string>>();

function table(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`Expected a TOML table for ${label}`);
  }
  return value;
}

function names(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((name): name is string => typeof name === "string" && !!name.trim())) {
    throw new Error(`Expected a list of names for ${label}`);
  }
  if (new Set(value).size !== value.length) throw new Error(`Duplicate name in ${label}`);
  return value;
}

function canonicalWebOrigins(value: unknown, label: string): string[] {
  const origins = names(value, label).map((origin) => {
    const invalid = () => new Error(`Expected exact HTTPS origins with DNS hostnames for ${label}`);
    if (origin !== origin.trim() || !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(origin)) throw invalid();
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw invalid();
    }
    const { hostname, port } = url;
    const labels = hostname.split(".");
    if (isIP(hostname) || hostname.length > 253 || labels.length < 2 || port === "0" ||
        labels.some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
      throw invalid();
    }
    return url.origin;
  });
  if (new Set(origins).size !== origins.length) throw new Error(`Duplicate origin in ${label}`);
  return origins;
}

export function parseSandboxOverride(value: unknown, label: string): SandboxOverride {
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`Expected an object for ${label}`);
  }
  const settings: SandboxOverride = {};
  for (const [field, entry] of Object.entries(value)) {
    switch (field) {
      case "workspace":
        if (entry !== "none" && entry !== "read-only") {
          throw new Error(`Unsupported workspace access for ${label}.workspace`);
        }
        settings.workspace = entry;
        break;
      case "network":
        if (entry !== "none" && entry !== "allowlisted") {
          throw new Error(`Unsupported network access for ${label}.network`);
        }
        settings.network = entry;
        break;
      case "web_origins":
        settings.webOrigins = canonicalWebOrigins(entry, `${label}.web_origins`);
        break;
      case "timeout_ms":
        if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < 1 || entry > maxSandboxTimeoutMs) {
          throw new Error(`Expected an integer from 1 to ${maxSandboxTimeoutMs} for ${label}.timeout_ms`);
        }
        settings.timeoutMs = entry;
        break;
      case "cpu_percent":
      case "memory_bytes":
      case "max_processes": {
        const { key, maximum } = resourceSettings[field];
        if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < 1 || entry > maximum) {
          throw new Error(`Expected an integer from 1 to ${maximum} for ${label}.${field}`);
        }
        (settings.resources ??= {})[key] = entry;
        break;
      }
      case "tools": {
        const tools = names(entry, `${label}.tools`);
        if (!tools.every((tool): tool is SandboxTool => tool === "read" || tool === "bash" || tool === "webfetch")) {
          throw new Error(`Unsupported tool in ${label}.tools`);
        }
        settings.tools = tools;
        break;
      }
      default:
        throw new Error(`Unknown setting ${label}.${field}`);
    }
  }
  if (settings.network === "none" && settings.webOrigins?.length) {
    throw new Error(`${label}.web_origins requires ${label}.network = allowlisted`);
  }
  return settings;
}

export function sandboxOverrideInput(settings: SandboxOverride) {
  return {
    workspace: settings.workspace,
    network: settings.network,
    web_origins: settings.webOrigins,
    timeout_ms: settings.timeoutMs,
    tools: settings.tools,
    cpu_percent: settings.resources?.cpuPercent,
    memory_bytes: settings.resources?.memoryBytes,
    max_processes: settings.resources?.maxProcesses,
  };
}

function operatorSandbox(defaults: SandboxPolicy, settings: Partial<SandboxPolicy>): SandboxPolicy {
  const policy = { ...defaults, ...settings };
  if (policy.network === "allowlisted" && policy.webOrigins.length === 0) {
    throw new Error("sandbox.network = allowlisted requires sandbox.web_origins");
  }
  if (policy.network === "none" && policy.webOrigins.length > 0) {
    throw new Error("sandbox.web_origins requires sandbox.network = allowlisted");
  }
  return policy;
}

export function narrowSandbox(maximum: SandboxPolicy, settings: SandboxOverride, label: string): SandboxPolicy {
  const policy = { ...maximum, ...settings };
  if (settings.resources) {
    for (const [field, { key }] of Object.entries(resourceSettings)) {
      const previous = maximum.resources?.[key];
      const requested = settings.resources[key];
      if (previous !== undefined && requested !== undefined && requested > previous) {
        throw new Error(`${label}.${field} exceeds the allowed resource limit`);
      }
    }
    policy.resources = { ...maximum.resources, ...settings.resources };
  }
  if (maximum.workspace === "none" && policy.workspace === "read-only") {
    throw new Error(`${label}.workspace exceeds the allowed workspace access`);
  }
  if (policy.timeoutMs > maximum.timeoutMs) {
    throw new Error(`${label}.timeout_ms exceeds the allowed timeout`);
  }
  if (policy.tools.some((tool) => !maximum.tools.includes(tool))) {
    throw new Error(`${label}.tools exceeds the allowed tools`);
  }
  if (policy.network === "allowlisted" && maximum.network === "none") {
    throw new Error(`${label}.network exceeds the allowed network access`);
  }
  if (policy.webOrigins.some((origin) => !maximum.webOrigins.includes(origin))) {
    throw new Error(`${label}.web_origins exceeds the allowed origins`);
  }
  if (policy.network === "none" && settings.webOrigins?.length) {
    throw new Error(`${label}.web_origins requires ${label}.network = allowlisted`);
  }
  if (policy.network === "none" || policy.webOrigins.length === 0) {
    return { ...policy, network: "none", webOrigins: [] };
  }
  return policy;
}

export function intersectSandbox(first: SandboxPolicy, second: SandboxPolicy): SandboxPolicy {
  const webOrigins = first.network === "allowlisted" && second.network === "allowlisted"
    ? first.webOrigins.filter((origin) => second.webOrigins.includes(origin))
    : [];
  const policy: SandboxPolicy = {
    workspace: first.workspace === "none" ? "none" : second.workspace,
    network: webOrigins.length ? "allowlisted" : "none",
    timeoutMs: Math.min(first.timeoutMs, second.timeoutMs),
    tools: first.tools.filter((tool) => second.tools.includes(tool)),
    webOrigins,
  };
  if (first.resources || second.resources) {
    const resources = { ...first.resources, ...second.resources };
    for (const { key } of Object.values(resourceSettings)) {
      const left = first.resources?.[key];
      const right = second.resources?.[key];
      if (left !== undefined && right !== undefined) resources[key] = Math.min(left, right);
    }
    policy.resources = resources;
  }
  return policy;
}

export function resumeSandbox(current: SandboxPolicy, settings: SandboxOverride): SandboxPolicy {
  const requested = { ...current, ...settings };
  if (settings.resources) requested.resources = { ...current.resources, ...settings.resources };
  return intersectSandbox(current, requested);
}

export function sandboxForRole(policy: SandboxPolicy, role?: AgentRole): SandboxPolicy {
  return role === "reviewer" && policy.tools.includes("bash")
    ? { ...policy, tools: policy.tools.filter((tool) => tool !== "bash") }
    : policy;
}

function insideProject(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`);
}

async function readableSkill(name: string, path: string): Promise<string> {
  try {
    const canonical = await realpath(path);
    if (!(await stat(canonical)).isFile()) throw new Error("Expected a regular file");
    await access(canonical, constants.R_OK);
    return canonical;
  } catch (error) {
    throw new Error(`Cannot read selected skill ${name} at ${path}`, { cause: error });
  }
}

function scopedSkill(name: string, root: string, path: string): string {
  if (!insideProject(root, path)) throw new Error(`Project skill ${name} is outside the project: ${path}`);
  return path;
}

function workerSlots(value: unknown, label: string): WorkerSlot[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Expected a nonempty list of worker slots for ${label}`);
  }
  const workers = value.map((entry: unknown, index) => {
    const worker = table(entry, `${label}[${index}]`);
    if (Object.keys(worker).some((key) => key !== "slot" && key !== "agent") ||
        typeof worker.slot !== "string" || !worker.slot.trim() ||
        typeof worker.agent !== "string" || !worker.agent.trim()) {
      throw new Error(`Expected slot and agent names for ${label}[${index}]`);
    }
    return { slot: worker.slot, agent: worker.agent };
  });
  if (new Set(workers.map(({ slot }) => slot)).size !== workers.length) {
    throw new Error(`Duplicate worker slot in ${label}`);
  }
  return workers;
}

function mergeWorkflow(name: string, entry: unknown, catalog: Catalog): void {
  const label = `workflows.${name}`;
  const workflow = { ...catalog.workflows.get(name) };
  for (const [field, value] of Object.entries(table(entry, label))) {
    switch (field) {
      case "coordinator":
        if (typeof value !== "string" || !value.trim()) throw new Error(`Expected an agent name for ${label}.coordinator`);
        workflow.coordinator = value;
        break;
      case "workers":
        workflow.workers = workerSlots(value, `${label}.workers`);
        break;
      case "concurrency":
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
          throw new Error(`Expected a positive integer for ${label}.concurrency`);
        }
        workflow.concurrency = value;
        break;
      case "aggregation":
        if (value !== "ordered-results" && value !== "review-findings") throw new Error(`Unknown aggregation for ${label}`);
        workflow.aggregation = value;
        break;
      default:
        throw new Error(`Unknown setting ${label}.${field}`);
    }
  }
  catalog.workflows.set(name, workflow);
}

function resolveWorkflows(catalog: Catalog): Workflow[] {
  return Array.from(catalog.workflows, ([name, workflow]) => {
    const { coordinator, workers, concurrency, aggregation } = workflow;
    if (coordinator === undefined || workers === undefined || concurrency === undefined || aggregation === undefined) {
      throw new Error(`Workflow ${name} requires coordinator, workers, concurrency and aggregation`);
    }
    const agent = catalog.agents.get(coordinator);
    if (!agent) throw new Error(`Unknown coordinator ${coordinator} for workflow ${name}`);
    if (agent.role !== "orchestrator") throw new Error(`Coordinator ${coordinator} must be an orchestrator for workflow ${name}`);
    for (const worker of workers) {
      if (!catalog.agents.has(worker.agent)) throw new Error(`Unknown worker agent ${worker.agent} for workflow ${name}`);
      if (!agent.delegates?.includes(worker.agent)) {
        throw new Error(`Coordinator ${coordinator} cannot delegate to ${worker.agent} for workflow ${name}`);
      }
    }
    return { name, coordinator, workers, concurrency, aggregation };
  });
}

async function projectRoot(start: string): Promise<string> {
  const cwd = await realpath(start);
  let root: string;
  try {
    const { stdout } = await exec("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      env: { ...process.env, LC_ALL: "C" },
    });
    root = await realpath(stdout.trimEnd());
  } catch (error) {
    if (isRecord(error) && error.code === 128 && typeof error.stderr === "string" &&
        error.stderr.includes("not a git repository")) return cwd;
    throw error;
  }

  for (let directory = cwd; directory !== root; directory = dirname(directory)) {
    try {
      await access(join(directory, ".pika-pi", "config.toml"));
      return directory;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (dirname(directory) === directory) throw new Error("Current directory is outside the Git worktree");
  }
  return root;
}

async function readConfig(file: string, catalog: Catalog, project?: string): Promise<void> {
  let source: string;
  try {
    source = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  try {
    const config = table(parse(source), "config");
    const sandbox = parseSandboxOverride(config.sandbox ?? {}, "sandbox");
    catalog.sandbox = project
      ? narrowSandbox(catalog.sandbox, sandbox, "sandbox")
      : operatorSandbox(catalog.sandbox, sandbox);
    if (project) {
      for (const agent of catalog.agents.values()) {
        if (agent.sandbox) agent.sandbox = intersectSandbox(agent.sandbox, catalog.sandbox);
      }
    }
    for (const [name, path] of Object.entries(table(config.skills ?? {}, "skills"))) {
      if (typeof path !== "string" || basename(path) !== "SKILL.md") {
        throw new Error(`Skill ${name} must reference a SKILL.md file`);
      }
      const absolute = resolve(dirname(file), path);
      if (project) {
        const canonical = await realpath(absolute).catch((error: unknown) => {
          if (!isMissing(error)) throw error;
          return absolute;
        });
        scopedSkill(name, project, canonical);
        catalog.projectSkills.set(name, absolute);
      } else {
        catalog.userSkills.set(name, absolute);
      }
    }
    for (const [name, entry] of Object.entries(table(config.agents ?? {}, "agents"))) {
      const profile = table(entry, `agents.${name}`);
      const merged = { ...catalog.agents.get(name) };
      for (const [field, value] of Object.entries(profile)) {
        switch (field) {
          case "instructions":
            if (typeof value !== "string") throw new Error(`Expected text for agents.${name}.instructions`);
            merged.instructions = value;
            break;
          case "skills":
            merged.skills = names(value, `agents.${name}.skills`);
            break;
          case "delegates":
            merged.delegates = names(value, `agents.${name}.delegates`);
            break;
          case "role":
            if (value !== "orchestrator" && value !== "reviewer") throw new Error(`Unknown role for agents.${name}`);
            if (project && merged.role === "reviewer" && value === "orchestrator") {
              throw new Error(`agents.${name}.role exceeds the operator's allowed role`);
            }
            merged.role = value;
            break;
          case "sandbox": {
            const label = `agents.${name}.sandbox`;
            merged.sandbox = narrowSandbox(merged.sandbox ?? catalog.sandbox, parseSandboxOverride(value, label), label);
            break;
          }
          default:
            throw new Error(`Unknown setting agents.${name}.${field}`);
        }
      }
      catalog.agents.set(name, merged);
    }
    for (const [name, entry] of Object.entries(table(config.workflows ?? {}, "workflows"))) {
      mergeWorkflow(name, entry, catalog);
    }
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function defaultUserConfig(): string {
  const override = process.env.PIKA_USER_CONFIG_FILE;
  if (override === undefined) return join(homedir(), ".config", "pika-pi", "config.toml");
  if (!isAbsolute(override)) throw new Error("PIKA_USER_CONFIG_FILE must be an absolute path");
  return override;
}

export async function resolveAgent(options: {
  agent: string;
  cwd: string;
  userConfig?: string;
  skills?: string[];
  sandboxOverride?: unknown;
}) {
  const root = await projectRoot(options.cwd);
  const catalog: Catalog = {
    userSkills: new Map(), projectSkills: new Map(), agents: new Map(), workflows: new Map(),
    sandbox: { workspace: "none", network: "none", timeoutMs: 10_000, tools: ["read"], webOrigins: [] },
  };
  await readConfig(options.userConfig ?? defaultUserConfig(), catalog);
  await readConfig(join(root, ".pika-pi", "config.toml"), catalog, root);
  for (const [name, agent] of catalog.agents) {
    for (const skill of agent.skills ?? []) {
      if (!catalog.projectSkills.has(skill) && !catalog.userSkills.has(skill)) {
        throw new Error(`Unknown skill ${skill} for agent ${name}`);
      }
    }
    for (const delegate of agent.delegates ?? []) {
      if (!catalog.agents.has(delegate)) throw new Error(`Unknown delegate ${delegate} for agent ${name}`);
    }
  }
  const agent = catalog.agents.get(options.agent);
  if (!agent) throw new Error(`Unknown agent ${options.agent}`);
  const workflows = resolveWorkflows(catalog).filter(({ coordinator }) => coordinator === options.agent);
  const skills: SelectedSkill[] = [];
  for (const name of options.skills === undefined ? agent.skills ?? [] : names(options.skills, "selected skills")) {
    const projectPath = catalog.projectSkills.get(name);
    const path = projectPath ?? catalog.userSkills.get(name);
    if (!path) throw new Error(`Unknown skill ${name} for agent ${options.agent}`);
    const canonical = await readableSkill(name, path);
    skills.push({ name, path: projectPath ? scopedSkill(name, root, canonical) : canonical });
  }
  const maximum = sandboxForRole(agent.sandbox ?? catalog.sandbox, agent.role);
  const label = "session sandbox";
  const sandboxOverride = options.sandboxOverride === undefined ? undefined :
    parseSandboxOverride(options.sandboxOverride, label);
  const profile = {
    projectRoot: root,
    agent: options.agent,
    role: agent.role,
    instructions: agent.instructions ?? "",
    skills,
    delegates: agent.delegates ?? [],
    workflows,
    sandbox: sandboxOverride ? narrowSandbox(maximum, sandboxOverride, label) : maximum,
    ...(sandboxOverride && { sandboxOverride }),
  };
  userSkillGrants.set(profile, catalog.userSkills);
  return profile;
}

export async function authorizeSavedSkills(
  current: Awaited<ReturnType<typeof resolveAgent>>,
  saved: SelectedSkill[],
): Promise<SelectedSkill[]> {
  names(saved.map(({ name }) => name), "saved skills");
  const authorized: SelectedSkill[] = [];
  for (const { name, path } of saved) {
    const canonical = await readableSkill(name, path);
    if (!insideProject(current.projectRoot, canonical)) {
      const configured = userSkillGrants.get(current)?.get(name);
      const trusted = configured && await realpath(configured).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
        return undefined;
      });
      if (trusted !== canonical) throw new Error(`Saved skill ${name} is outside the authorized skill paths: ${path}`);
    }
    authorized.push({ name, path: canonical });
  }
  return authorized;
}
