import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "pika-resources-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, ".pika-pi");
  const sessions = join(directory, "sessions");
  const operator = join(directory, "operator.toml");
  const brief = join(directory, "brief.md");
  await mkdir(config);
  await writeFile(join(config, "SKILL.md"), "---\nname: marker\ndescription: Test skill\n---\nCGROUP_READ_MARKER\n");
  await writeFile(join(config, "config.toml"), '[skills]\nmarker = "SKILL.md"\n[agents.reader]\nskills = ["marker"]\n');
  await writeFile(operator, "[sandbox]\ncpu_percent = 60\n");
  await writeFile(brief, "Read the selected skill.");
  const command = process.env.PIKA_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "pika-pi.mjs");
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_")));
  async function run(root?: string, limaHome = join(directory, "missing-lima")) {
    const sandbox = '--sandbox={"cpu_percent":30,"memory_bytes":67108864,"max_processes":16}';
    const result = await promisify(execFile)(command, ["run", "--fixture", "reader", sandbox, brief], {
      cwd: directory, timeout: 20_000,
      env: {
        ...environment, PIKA_USER_CONFIG_FILE: operator, PIKA_SESSIONS_DIR: sessions,
        PIKA_CGROUP_ROOT: root, PIKA_FOREGROUND_LIMA_HOME: limaHome,
      },
    });
    return JSON.parse(result.stdout);
  }
  return { run, sessions };
}

test("a requested resource policy fails before conversation when its backend is unavailable", async (context) => {
  const { run, sessions } = await fixture(context);
  await assert.rejects(run(), /cgroup|PIKA_CGROUP_ROOT|foreground Lima/i);
  const [id] = await readdir(sessions);
  assert.ok(id);
  const saved = await readdir(join(sessions, id));
  assert.ok(saved.includes("profile.json"));
  assert.ok(saved.every((entry) => !entry.endsWith(".jsonl")));
});

test("a Lima cgroup applies a resource policy to the real macOS CLI read tool", {
  skip: process.platform !== "darwin" || process.env.PIKA_TEST_LIMA_RESOURCES !== "1",
}, async (context) => {
  const { run } = await fixture(context);
  const limaHome = process.env.PIKA_FOREGROUND_LIMA_HOME;
  assert.ok(limaHome);
  const result = await run(undefined, limaHome);
  assert.equal(result.ok, true);
  assert.deepEqual(result.toolCalls, [{ name: "read", ok: true }]);
  assert.match(result.reply, /CGROUP_READ_MARKER/);
});

test("a delegated Linux cgroup applies a resource policy to the real CLI read tool", {
  skip: process.platform !== "linux" || process.env.PIKA_TEST_LINUX_RESOURCES !== "1",
}, async (context) => {
  const { run } = await fixture(context);
  const root = process.env.PIKA_CGROUP_ROOT;
  assert.ok(root);
  const active = await readdir(root);
  const result = await run(root);
  assert.equal(result.ok, true);
  assert.deepEqual(result.toolCalls, [{ name: "read", ok: true }]);
  assert.match(result.reply, /CGROUP_READ_MARKER/);
  assert.deepEqual(await readdir(root), active);
});
