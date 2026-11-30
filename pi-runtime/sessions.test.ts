import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("a separate CLI process resumes the recorded Pi conversation, skill selection, and role", async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "pika-session-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const config = join(temporary, ".pika-pi");
  const file = join(config, "skill", "SKILL.md");
  await mkdir(join(config, "skill"), { recursive: true });
  const skill = (content: string) => writeFile(file, `---\nname: session-skill\ndescription: Test skill\n---\n${content}`);
  const profile = (role: string, skills: string) => writeFile(join(config, "config.toml"), `
[skills]
session-skill = "skill/SKILL.md"
[agents.pika-session-test]
role = "${role}"
skills = ${skills}
`);
  await profile("reviewer", '["session-skill"]');
  await skill("First version.");
  function cli(args: string[], input: string) {
    const command = process.env.PIKA_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "pika-pi.mjs");
    const result = spawnSync(command, args, {
      cwd: temporary, input, encoding: "utf8",
      env: { ...process.env, PIKA_SESSIONS_DIR: join(temporary, "sessions") },
    });
    assert.ifError(result.error);
    return result;
  }
  const first = cli(["run", "--fixture", "pika-session-test", "-"], "First prompt.");
  assert.equal(first.status, 0, first.stderr);
  const saved = JSON.parse(first.stdout);
  assert.equal(saved.role, "reviewer");
  assert.match(saved.reply, /First version/);
  await profile("orchestrator", "[]");
  await skill("Second version.");
  const second = cli(["resume", "--fixture", saved.sessionId, "-"], "Second prompt.");
  assert.equal(second.status, 0, second.stderr);
  const resumed = JSON.parse(second.stdout);
  assert.equal(resumed.sessionId, saved.sessionId);
  assert.equal(resumed.role, "reviewer");
  assert.notEqual(resumed.span.traceId, saved.span.traceId);
  assert.deepEqual(resumed.skills, ["session-skill"]);
  assert.deepEqual(resumed.messages.filter(({ role }: { role: string }) => role === "user").map(({ text }: { text: string }) => text),
    ["First prompt.", "Second prompt."]);
  assert.match(resumed.reply, /Second version/);
  const profilePath = join(temporary, "sessions", saved.sessionId, "profile.json");
  const stored = JSON.parse(await readFile(profilePath, "utf8"));
  assert.equal(stored.role, "reviewer");
  delete stored.role;
  await writeFile(profilePath, JSON.stringify(stored));
  await profile("reviewer", "[]");
  const legacy = cli(["resume", "--fixture", saved.sessionId, "-"], "Legacy profile.");
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).role, "orchestrator");
  await rm(file);
  const missing = cli(["resume", "--fixture", saved.sessionId, "-"], "Third prompt.");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Cannot read selected skill session-skill/);
  await writeFile(join(config, "config.toml"), "");
  const deleted = cli(["resume", "--fixture", saved.sessionId, "-"], "Third prompt.");
  assert.equal(deleted.status, 1);
  assert.match(deleted.stderr, /Unknown agent pika-session-test/);
});
