import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { authorizeSavedSkills, parseSandboxOverride, resolveAgent, resumeSandbox } from "./config.ts";
import { runSession } from "./runtime.ts";

test("a nested project overrides catalog entries and selects distinct Pi skills", async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "pika-config-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));

  const root = join(temporary, "repo");
  const project = join(root, "nested");
  const cwd = join(project, "src");
  const userConfig = join(temporary, "user", "config.toml");
  async function file(path: string, content: string) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  await file(userConfig, `
[skills]
first = "first/SKILL.md"
second = "second/SKILL.md"
[agents.lead]
instructions = "Review the patch carefully."
skills = ["second"]
delegates = ["worker"]
[agents.worker]
`);
  await file(join(root, ".pika-pi", "config.toml"), "[agents.lead]\nskills = []\n");
  await file(join(project, ".pika-pi", "config.toml"), `
[skills]
first = "local/SKILL.md"
[agents.lead]
skills = ["first"]
`);
  await file(join(project, ".pika-pi", "local", "SKILL.md"), "---\nname: first\ndescription: Local first skill\n---\nProject content.");
  await file(join(temporary, "user", "second", "SKILL.md"), "---\nname: second\ndescription: User second skill\n---\nUser content.");
  await mkdir(cwd, { recursive: true });
  execFileSync("git", ["init", "-q", root]);

  const request = { agent: "lead", cwd, userConfig };
  const defaults = await resolveAgent(request);
  assert.equal(defaults.projectRoot, await realpath(project));
  assert.equal(defaults.instructions, "Review the patch carefully.");
  assert.deepEqual(defaults.delegates, ["worker"]);
  assert.equal(defaults.role, undefined);
  assert.deepEqual(defaults.workflows, []);
  assert.deepEqual(defaults.skills.map(({ name }) => name), ["first"]);
  assert.deepEqual(defaults.sandbox, { workspace: "none", network: "none", timeoutMs: 10_000, tools: ["read"], webOrigins: [] });

  const prompt = { version: 1, role: "orchestrator", prompt: "Load your skills." } as const;
  const [first, second, empty, both] = await Promise.all([
    runSession(prompt, { profile: defaults }),
    runSession(prompt, { profile: await resolveAgent({ ...request, skills: ["second"] }) }),
    runSession(prompt, { profile: await resolveAgent({ ...request, skills: [] }) }),
    runSession(prompt, { profile: await resolveAgent({ ...request, skills: ["second", "first"] }) }),
  ]);
  assert.deepEqual(first.skills, ["first"]);
  assert.match(first.reply, /Project content/);
  assert.doesNotMatch(first.reply, /User content/);
  assert.deepEqual(second.skills, ["second"]);
  assert.match(second.reply, /User content/);
  assert.deepEqual(empty.skills, []);
  assert.deepEqual(empty.toolCalls, []);
  assert.deepEqual(both.skills, ["second", "first"]);
  assert.deepEqual(both.toolCalls.map(({ name }) => name), ["read", "read"]);
  await assert.rejects(resolveAgent({ ...request, skills: ["missing"] }), /Unknown skill missing/);
  await assert.rejects(resolveAgent({ ...request, agent: "missing" }), /Unknown agent missing/);
});

test("project and agent sandbox policy can only narrow the operator's settings", async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), "pika-sandbox-policy-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const userConfig = join(cwd, "user.toml");
  const projectConfig = join(cwd, ".pika-pi", "config.toml");
  await mkdir(dirname(projectConfig));
  await writeFile(userConfig, `
[sandbox]
workspace = "read-only"
network = "none"
timeout_ms = 20000
tools = ["read", "bash"]
[agents.lead.sandbox]
timeout_ms = 5000
tools = ["read"]
[agents.worker.sandbox]
workspace = "none"
[agents.other]
`);
  await writeFile(projectConfig, `
[sandbox]
timeout_ms = 15000
tools = ["bash"]
[agents.lead.sandbox]
workspace = "none"
[agents.worker.sandbox]
timeout_ms = 7500
tools = []
`);
  const request = { cwd, userConfig };
  const sandbox = (agent: string) => resolveAgent({ ...request, agent }).then((profile) => profile.sandbox);
  assert.deepEqual(await sandbox("lead"), { workspace: "none", network: "none", timeoutMs: 5000, tools: [], webOrigins: [] });
  assert.deepEqual(await sandbox("worker"), { workspace: "none", network: "none", timeoutMs: 7500, tools: [], webOrigins: [] });
  assert.deepEqual(await sandbox("other"), { workspace: "read-only", network: "none", timeoutMs: 15000, tools: ["bash"], webOrigins: [] });

  const invalid: [string, RegExp][] = [
    ['[sandbox]\nworkspace = "write"', /Unsupported workspace access/],
    ['[sandbox]\nnetwork = "all"', /Unsupported network access/],
    ['[sandbox]\nmemory = 1024', /Unknown setting sandbox.memory/],
    ['[sandbox]\ntimeout_ms = 20001', /sandbox.timeout_ms exceeds/],
    ['[sandbox]\ntimeout_ms = 3600001', /integer from 1 to 3600000/],
    ['[sandbox]\ntimeout_ms = 0', /integer from 1 to 3600000/],
    ['[sandbox]\nworkspace = "none"\n[agents.other.sandbox]\nworkspace = "read-only"', /agents.other.sandbox.workspace exceeds/],
    ['[agents.worker.sandbox]\nworkspace = "read-only"', /agents.worker.sandbox.workspace exceeds/],
    ['[agents.lead.sandbox]\ntimeout_ms = 5001', /agents.lead.sandbox.timeout_ms exceeds/],
    ['[agents.worker.sandbox]\ntoolchain = "shell"', /Unknown setting agents.worker.sandbox.toolchain/],
    ['[sandbox]\ntools = ["read", "write"]', /Unsupported tool in sandbox.tools/],
    ['[sandbox]\ntools = ["read", "read"]', /Duplicate name in sandbox.tools/],
    ['[sandbox]\ntools = "bash"', /Expected a list of names for sandbox.tools/],
    ['[agents.lead.sandbox]\ntools = ["bash"]', /agents.lead.sandbox.tools exceeds/],
    ['[sandbox]\ntools = []\n[agents.worker.sandbox]\ntools = ["read"]', /agents.worker.sandbox.tools exceeds/],
  ];
  for (const [source, expected] of invalid) {
    await writeFile(projectConfig, source);
    await assert.rejects(sandbox("lead"), expected, source);
  }
  await writeFile(userConfig, "[agents.lead]");
  await writeFile(projectConfig, '[sandbox]\nworkspace = "read-only"');
  await assert.rejects(sandbox("lead"), /sandbox.workspace exceeds/);
  await writeFile(projectConfig, '[sandbox]\ntools = ["bash"]');
  await assert.rejects(sandbox("lead"), /sandbox.tools exceeds/);
  await writeFile(projectConfig, "");
  await writeFile(userConfig, "[sandbox]\ntimeout_ms = 3600000\n[agents.lead]");
  assert.deepEqual(await sandbox("lead"), { workspace: "none", network: "none", timeoutMs: 3_600_000, tools: ["read"], webOrigins: [] });
  await writeFile(userConfig, "[sandbox]\ntimeout_ms = 3600001\n[agents.lead]");
  await assert.rejects(sandbox("lead"), /integer from 1 to 3600000/);
});

test("sandbox resource caps merge by field and can only become tighter", async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), "pika-resource-policy-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const userConfig = join(cwd, "user.toml");
  const projectConfig = join(cwd, ".pika-pi", "config.toml");
  await mkdir(dirname(projectConfig));
  await writeFile(userConfig, `
[sandbox]
cpu_percent = 400
max_processes = 100
[agents.lead.sandbox]
cpu_percent = 200
max_processes = 80
[agents.worker]
`);
  const sandbox = async (agent: string) => (await resolveAgent({ agent, cwd, userConfig })).sandbox;
  assert.deepEqual((await sandbox("lead")).resources, { cpuPercent: 200, maxProcesses: 80 });
  await writeFile(projectConfig, `
[sandbox]
cpu_percent = 300
memory_bytes = 268435456
[agents.lead.sandbox]
memory_bytes = 134217728
[agents.worker.sandbox]
max_processes = 50
`);
  assert.deepEqual((await sandbox("lead")).resources, { cpuPercent: 200, memoryBytes: 134_217_728, maxProcesses: 80 });
  assert.deepEqual((await sandbox("worker")).resources, { cpuPercent: 300, memoryBytes: 268_435_456, maxProcesses: 50 });

  const widening: [string, RegExp][] = [
    ['[sandbox]\nmax_processes = 101', /sandbox.max_processes exceeds/],
    ['[agents.lead.sandbox]\ncpu_percent = 201', /agents.lead.sandbox.cpu_percent exceeds/],
    ['[sandbox]\nmax_processes = 50\n[agents.lead.sandbox]\nmax_processes = 51', /agents.lead.sandbox.max_processes exceeds/],
    ['[sandbox]\nmemory_bytes = 1024\n[agents.worker.sandbox]\nmemory_bytes = 1025', /agents.worker.sandbox.memory_bytes exceeds/],
  ];
  for (const [source, expected] of widening) {
    await writeFile(projectConfig, source);
    await assert.rejects(sandbox("lead"), expected);
  }
  await writeFile(projectConfig, "");
  await writeFile(userConfig, "[sandbox]\ncpu_percent = 6400\nmemory_bytes = 9007199254740991\nmax_processes = 65535\n[agents.lead]");
  assert.deepEqual((await sandbox("lead")).resources, {
    cpuPercent: 6_400, memoryBytes: Number.MAX_SAFE_INTEGER, maxProcesses: 65_535,
  });
  const invalid: [string, RegExp][] = [
    ["cpu_percent = 6401", /1 to 6400 for sandbox.cpu_percent/],
    ["cpu_percent = 25.5", /1 to 6400 for sandbox.cpu_percent/],
    ["memory_bytes = 9007199254740992", /1 to 9007199254740991 for sandbox.memory_bytes/],
    ["memory_bytes = 0", /1 to 9007199254740991 for sandbox.memory_bytes/],
    ['max_processes = "20"', /1 to 65535 for sandbox.max_processes/],
    ["max_processes = 65536", /1 to 65535 for sandbox.max_processes/],
  ];
  for (const [source, expected] of invalid) {
    await writeFile(userConfig, `[sandbox]\n${source}\n[agents.lead]`);
    await assert.rejects(sandbox("lead"), expected);
  }
});

test("resumed sessions use the tighter of the saved restrictions and the current sandbox limits", () => {
  const current = {
    workspace: "none", network: "allowlisted", webOrigins: ["https://api.example.com", "https://new.example.com"],
    timeoutMs: 800, tools: ["read", "webfetch"], resources: { cpuPercent: 90, maxProcesses: 12 },
  } satisfies Parameters<typeof resumeSandbox>[0];
  const saved = parseSandboxOverride({
    workspace: "read-only", network: "allowlisted", web_origins: ["https://api.example.com/", "https://old.example.com"],
    timeout_ms: 1000, tools: ["read", "bash"], cpu_percent: 80, memory_bytes: 1024,
  }, "saved session sandbox");
  assert.deepEqual(resumeSandbox(current, saved), {
    ...current, webOrigins: ["https://api.example.com"], tools: ["read"],
    resources: { cpuPercent: 80, memoryBytes: 1024, maxProcesses: 12 },
  });
  assert.deepEqual(resumeSandbox({ ...current, webOrigins: ["https://new.example.com"] }, saved), {
    ...current, network: "none", webOrigins: [], tools: ["read"],
    resources: { cpuPercent: 80, memoryBytes: 1024, maxProcesses: 12 },
  });
});

test("WebFetch uses canonical operator origins that project and agent scopes can remove", async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), "pika-web-policy-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const userConfig = join(cwd, "user.toml");
  const projectConfig = join(cwd, ".pika-pi", "config.toml");
  await mkdir(dirname(projectConfig));
  const operator = `
[sandbox]
network = "allowlisted"
tools = ["read", "webfetch"]
web_origins = ["https://DOCS.example.com:443/", "https://api.example.com:8443"]
[agents.lead.sandbox]
web_origins = ["https://api.example.com:8443/"]
[agents.worker]
[agents.read-only]
`;
  await writeFile(userConfig, operator);
  const sandbox = async (agent = "worker") => (await resolveAgent({ agent, cwd, userConfig })).sandbox;
  assert.deepEqual((await sandbox()).webOrigins, ["https://docs.example.com", "https://api.example.com:8443"]);
  await writeFile(projectConfig, `
[sandbox]
web_origins = ["https://docs.example.com/"]
[agents.read-only.sandbox]
tools = ["read"]
`);
  const scoped = await sandbox();
  assert.equal(scoped.network, "allowlisted");
  assert.deepEqual(scoped.webOrigins, ["https://docs.example.com"]);
  assert.deepEqual((await sandbox("read-only")).tools, ["read"]);
  const noOverlap = await sandbox("lead");
  assert.equal(noOverlap.network, "none");
  assert.deepEqual(noOverlap.webOrigins, []);

  for (const source of ['network = "none"', 'web_origins = []']) {
    await writeFile(projectConfig, `[sandbox]\n${source}`);
    const disabled = await sandbox();
    assert.equal(disabled.network, "none");
    assert.deepEqual(disabled.webOrigins, []);
  }
  const expanding: [string, RegExp][] = [
    ['[sandbox]\nweb_origins = ["https://api.example.com"]', /web_origins exceeds/],
    ['[agents.lead.sandbox]\nweb_origins = ["https://docs.example.com"]', /web_origins exceeds/],
    ['[sandbox]\nnetwork = "none"\n[agents.worker.sandbox]\nnetwork = "allowlisted"', /network exceeds/],
    ['[sandbox]\nnetwork = "none"\nweb_origins = ["https://docs.example.com"]', /web_origins requires/],
  ];
  for (const [source, expected] of expanding) {
    await writeFile(projectConfig, source);
    await assert.rejects(sandbox(), expected);
  }

  await writeFile(projectConfig, "");
  for (const source of ['network = "allowlisted"', 'web_origins = ["https://docs.example.com"]']) {
    await writeFile(userConfig, `[sandbox]\n${source}\n[agents.worker]`);
    await assert.rejects(sandbox(), /requires sandbox\./);
  }
  for (const origin of [
    "http://docs.example.com", "https://docs.example.com/search", "https://docs.example.com?",
    "https://docs.example.com#", "https://user@docs.example.com", "https://*.example.com",
    "https://127.1", "https://0x7f000001", "https://[::1]", "https://localhost",
    "https://docs.example.com:0", "https://docs.example.com:65536", "https://docs.example.com\n",
  ]) {
    await writeFile(userConfig, `[sandbox]\nnetwork = "allowlisted"\nweb_origins = [${JSON.stringify(origin)}]\n[agents.worker]`);
    await assert.rejects(sandbox(), /Expected exact HTTPS origins/, origin);
  }
  await writeFile(userConfig, operator.replace("https://api.example.com:8443", "https://docs.example.com"));
  await assert.rejects(sandbox(), /Duplicate origin in sandbox.web_origins/);
  await writeFile(userConfig, "[agents.worker]");
  await writeFile(projectConfig, '[sandbox]\nnetwork = "allowlisted"\nweb_origins = ["https://docs.example.com"]');
  await assert.rejects(sandbox(), /sandbox.network exceeds/);
});

test("project agents cannot widen an operator-assigned reviewer role", async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), "pika-role-cap-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const userConfig = join(cwd, "user.toml");
  const projectConfig = join(cwd, ".pika-pi", "config.toml");
  await mkdir(dirname(projectConfig));
  await writeFile(userConfig, `
[sandbox]
tools = ["read", "bash"]
[agents.audit]
role = "reviewer"
[agents.lead]
role = "orchestrator"
[agents.local]
`);
  await writeFile(projectConfig, '[agents.audit]\nrole = "orchestrator"');
  const request = { cwd, userConfig };
  await assert.rejects(resolveAgent({ ...request, agent: "lead" }), /agents.audit.role exceeds the operator's allowed role/);

  await writeFile(projectConfig, `
[agents.audit]
role = "reviewer"
[agents.lead]
role = "reviewer"
[agents.local]
role = "orchestrator"
`);
  assert.equal((await resolveAgent({ ...request, agent: "audit" })).role, "reviewer");
  assert.equal((await resolveAgent({ ...request, agent: "lead" })).role, "reviewer");
  assert.equal((await resolveAgent({ ...request, agent: "local" })).role, "orchestrator");
});

test("an operator can select an absolute user config file", async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), "pika-operator-config-"));
  const previous = process.env.PIKA_USER_CONFIG_FILE;
  context.after(async () => {
    if (previous === undefined) delete process.env.PIKA_USER_CONFIG_FILE;
    else process.env.PIKA_USER_CONFIG_FILE = previous;
    await rm(cwd, { recursive: true, force: true });
  });
  const userConfig = join(cwd, "user.toml");
  await writeFile(userConfig, "[agents.lead]\ninstructions = 'Operator config'");
  const request = { agent: "lead", cwd };
  process.env.PIKA_USER_CONFIG_FILE = userConfig;
  assert.equal((await resolveAgent(request)).instructions, "Operator config");
  process.env.PIKA_USER_CONFIG_FILE = "relative.toml";
  await assert.rejects(resolveAgent(request), /PIKA_USER_CONFIG_FILE must be an absolute path/);
  assert.equal((await resolveAgent({ ...request, userConfig })).instructions, "Operator config");
});

test("saved skill paths remain readable within their current authorization", async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "pika-sandbox-skills-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const cwd = join(temporary, "project");
  const projectConfig = join(cwd, ".pika-pi", "config.toml");
  const local = join(cwd, "skill", "SKILL.md");
  const external = join(temporary, "project-sibling", "SKILL.md");
  const userConfig = join(temporary, "user.toml");
  for (const path of [projectConfig, local, external]) await mkdir(dirname(path), { recursive: true });
  await writeFile(local, "# Project skill");
  await writeFile(external, "# User skill");
  await writeFile(userConfig, `
[skills]
user = "project-sibling/SKILL.md"
[agents.lead]
`);
  await writeFile(projectConfig, '[skills]\nlocal = "../skill/SKILL.md"\n[agents.lead]\nskills = ["local", "user"]');
  const request = { agent: "lead", cwd, userConfig };
  const first = await resolveAgent(request);
  assert.deepEqual(Object.keys(first).sort(), [
    "agent", "delegates", "instructions", "projectRoot", "role", "sandbox", "skills", "workflows",
  ]);
  await writeFile(projectConfig, "[agents.lead]\nskills = []");
  const current = await resolveAgent(request);
  assert.deepEqual(current.skills, []);
  assert.deepEqual(await authorizeSavedSkills(current, first.skills), first.skills);
  await assert.rejects(authorizeSavedSkills(current, [{ name: "other", path: external }]), /outside the authorized skill paths/);

  const escape = join(cwd, "escape");
  await symlink(dirname(external), escape);
  await writeFile(projectConfig, '[skills]\nlocal = "../escape/SKILL.md"');
  await assert.rejects(resolveAgent(request), /Project skill local is outside the project/);
  await writeFile(projectConfig, '[skills]\nlocal = "../../project-sibling/SKILL.md"');
  await assert.rejects(resolveAgent(request), /Project skill local is outside the project/);

  await rm(local);
  await assert.rejects(authorizeSavedSkills(current, first.skills), /Cannot read selected skill local/);
  await symlink(external, local);
  await assert.rejects(authorizeSavedSkills(current, first.skills), /Saved skill local is outside the authorized skill paths/);
  await writeFile(userConfig, "[agents.lead]");
  await writeFile(projectConfig, "");
  const revoked = await resolveAgent(request);
  await assert.rejects(authorizeSavedSkills(revoked, [first.skills[1]]), /Saved skill user is outside the authorized skill paths/);
});

test("a project overrides named workflows and exposes them only to their coordinator", async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), "pika-workflows-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const userConfig = join(cwd, "user.toml");
  const projectConfig = join(cwd, ".pika-pi", "config.toml");
  await mkdir(dirname(projectConfig));
  await writeFile(userConfig, `
[agents.lead]
role = "orchestrator"
delegates = ["correctness", "tests"]
[agents.other]
role = "orchestrator"
[agents.correctness]
role = "reviewer"
[agents.tests]
role = "reviewer"
[workflows.review]
coordinator = "lead"
workers = [{slot = "implementation", agent = "correctness"}]
concurrency = 1
aggregation = "review-findings"
`);
  await writeFile(projectConfig, `
[workflows.review]
workers = [{slot = "regressions", agent = "tests"}, {slot = "coverage", agent = "tests"}]
concurrency = 2
aggregation = "ordered-results"
`);
  const lead = await resolveAgent({ agent: "lead", cwd, userConfig });
  assert.equal(lead.role, "orchestrator");
  assert.deepEqual(lead.workflows, [{
    name: "review", coordinator: "lead", concurrency: 2, aggregation: "ordered-results",
    workers: [{ slot: "regressions", agent: "tests" }, { slot: "coverage", agent: "tests" }],
  }]);
  const other = await resolveAgent({ agent: "other", cwd, userConfig });
  assert.deepEqual(other.workflows, []);
  const worker = await resolveAgent({ agent: "tests", cwd, userConfig });
  assert.equal(worker.role, "reviewer");
  assert.deepEqual(worker.workflows, []);
});

test("invalid swarm configuration is rejected before resolving an agent", async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), "pika-invalid-workflows-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const userConfig = join(cwd, "user.toml");
  const projectConfig = join(cwd, ".pika-pi", "config.toml");
  await mkdir(dirname(projectConfig));
  await writeFile(userConfig, `
[agents.lead]
role = "orchestrator"
delegates = ["tests"]
[agents.unscoped]
delegates = ["tests"]
[agents.correctness]
role = "reviewer"
[agents.tests]
role = "reviewer"
[workflows.review]
coordinator = "lead"
workers = [{slot = "coverage", agent = "tests"}]
concurrency = 1
aggregation = "review-findings"
`);
  const invalid: [string, RegExp][] = [
    ['coordinator = "unknown"', /Unknown coordinator unknown/],
    ['coordinator = "unscoped"', /Coordinator unscoped must be an orchestrator/],
    ['coordinator = "tests"', /Coordinator tests must be an orchestrator/],
    ['workers = []', /Expected a nonempty list/],
    ['workers = [{slot = "", agent = "tests"}]', /Expected slot and agent names/],
    ['workers = [{slot = "coverage", agent = "unknown"}]', /Unknown worker agent unknown/],
    ['workers = [{slot = "coverage", agent = "correctness"}]', /Coordinator lead cannot delegate to correctness/],
    ['workers = [{slot = "same", agent = "tests"}, {slot = "same", agent = "tests"}]', /Duplicate worker slot/],
    ['concurrency = 0', /Expected a positive integer/],
    ['concurrency = 1.5', /Expected a positive integer/],
    ['concurrency = 9223372036854775807', /Expected a positive integer/],
    ['aggregation = "unknown"', /Unknown aggregation/],
    ['missing = true', /Unknown setting workflows.review.missing/],
  ];
  for (const [setting, expected] of invalid) {
    await writeFile(projectConfig, `[workflows.review]\n${setting}\n`);
    await assert.rejects(resolveAgent({ agent: "tests", cwd, userConfig }), expected, setting);
  }
  await writeFile(projectConfig, '[workflows.incomplete]\ncoordinator = "lead"\n');
  await assert.rejects(resolveAgent({ agent: "lead", cwd, userConfig }), /Workflow incomplete requires/);
  await writeFile(projectConfig, 'workflows = 2026-12-01\n');
  await assert.rejects(resolveAgent({ agent: "lead", cwd, userConfig }), /Expected a TOML table for workflows/);
});
