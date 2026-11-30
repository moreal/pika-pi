import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { promisify } from "node:util";
import { committedProjectSnapshot } from "../cli/review-snapshot.mjs";

type Message = { role: string; content: string | { text?: string }[] };

function content(message: Message) {
  return typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
}

test("foreground run and resume read only declared skills and committed project inputs", async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "pika-foreground-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const project = join(temporary, "project");
  const piDir = join(temporary, "provider");
  const config = join(project, ".pika-pi");
  const skill = join(config, "SKILL.md");
  const userConfig = join(temporary, "user.toml");
  const hostCredential = join(piDir, "control-secret");
  await mkdir(config, { recursive: true });
  await mkdir(piDir);
  await mkdir(join(project, "src"));
  await writeFile(hostCredential, "HOST_PRIVATE_MARKER");
  const issue = join(project, "src", "feature.txt");
  await writeFile(issue, "COMMITTED_FEATURE_MARKER\n");
  await symlink(hostCredential, join(project, "linked-secret"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: project });
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.org");
  git("config", "commit.gpgsign", "false");
  git("add", "src/feature.txt", "linked-secret");
  git("commit", "-qm", "Create fixture baseline", "-m", "Assisted-by: Codex:gpt-6.2-sol");
  const forged = join(temporary, "forged");
  await mkdir(forged);
  await writeFile(join(forged, ".git"), `gitdir: ${join(project, ".git")}\n`);
  await assert.rejects(committedProjectSnapshot(await realpath(forged), 1024), /requires a local Git directory or a registered Git worktree/);
  const worktree = join(temporary, "linked-worktree");
  git("worktree", "add", "-q", "--detach", worktree);
  const snapshot = await committedProjectSnapshot(await realpath(worktree), 1024);
  const feature = JSON.parse(snapshot.toString()).files.find(({ path }: { path: string }) => path === "src/feature.txt");
  assert.equal(Buffer.from(feature.contentBase64, "base64").toString(), "COMMITTED_FEATURE_MARKER\n");
  await writeFile(issue, "DIRTY_FEATURE_MARKER\n");
  await writeFile(join(project, "untracked.txt"), "UNTRACKED_PRIVATE_MARKER");

  const catalog = `[skills]\nforeground = "SKILL.md"\n[agents.reader]\nskills = ["foreground"]\n`;
  await writeFile(join(config, "config.toml"), catalog);
  await writeFile(userConfig, '[sandbox]\nworkspace = "read-only"\n');
  const writeSkill = (value: string) => writeFile(skill, `---\nname: foreground\ndescription: Read fixture\n---\n${value}\n`);
  await writeSkill("FIRST_SKILL_MARKER");

  let providerCalls = 0;
  const server = createServer(async (incoming, response) => {
    try {
      assert.equal(incoming.headers.authorization, "Bearer foreground-fixture-key");
      const payload = JSON.parse(await text(incoming));
      const messages: Message[] = payload.messages;
      const lastUser = messages.findLastIndex(({ role }) => role === "user");
      const restricted = ["Resume with narrower permissions.", "Keep the session restricted."].includes(content(messages[lastUser]));
      const system = messages.filter(({ role }) => role === "system").map(content).join("\n");
      const alias = /<location>([^<]+)<\/location>/.exec(system)?.[1];
      assert.ok(alias && alias.startsWith("/pika-"));
      assert.ok(!system.includes(skill), "the prompt exposed the host path of the selected skill");
      const tools = payload.tools.map(({ function: definition }: { function: { name: string } }) => definition.name);
      assert.deepEqual(tools, ["read"]);
      const requests = restricted
        ? [alias, "/pika-project/src/feature.txt"]
        : [alias, "/pika-project/src/feature.txt", "/pika-project/untracked.txt", "/pika-project/linked-secret", hostCredential];
      const completed = messages.slice(lastUser + 1).filter(({ role }) => role === "tool");
      const results = completed.map(content).join("\n");
      assert.doesNotMatch(results, /DIRTY_FEATURE_MARKER|UNTRACKED_PRIVATE_MARKER|HOST_PRIVATE_MARKER/);
      if (completed.length >= 1) assert.match(content(completed[0]), restricted ? /SECOND_SKILL_MARKER/ : /FIRST_SKILL_MARKER/);
      if (completed.length >= 2) {
        if (restricted) assert.doesNotMatch(content(completed[1]), /COMMITTED_FEATURE_MARKER/);
        else assert.match(content(completed[1]), /COMMITTED_FEATURE_MARKER/);
      }
      const next = requests[completed.length];
      const delta = next ? { tool_calls: [{
        index: 0, id: `foreground-${++providerCalls}`, type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: next }) },
      }] } : { content: "Foreground verified." };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const fragment of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: next ? "tool_calls" : "stop" }]) {
        response.write(`data: ${JSON.stringify({ id: "foreground", object: "chat.completion.chunk", created: 1, model: payload.model, choices: [fragment] })}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    } catch (error) {
      response.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await writeFile(join(piDir, "models.json"), JSON.stringify({ providers: { foreground: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "foreground-fixture-key",
    models: [{ id: "foreground-model" }],
  } } }));
  await writeFile(join(piDir, "settings.json"), JSON.stringify({ defaultProvider: "foreground", defaultModel: "foreground-model" }));
  const brief = join(temporary, "brief.md");
  async function cli(args: string[], prompt: string) {
    await writeFile(brief, prompt);
    const executable = process.env.PIKA_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "pika-pi.mjs");
    const result = await promisify(execFile)(executable, [...args, brief], {
      cwd: project, timeout: 30_000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_") && !name.startsWith("PIKA_BUDGET_"))),
        PI_CODING_AGENT_DIR: piDir, PIKA_SESSIONS_DIR: join(temporary, "sessions"), PIKA_USER_CONFIG_FILE: userConfig,
      },
    });
    assert.doesNotMatch(result.stdout, /HOST_PRIVATE_MARKER|UNTRACKED_PRIVATE_MARKER|DIRTY_FEATURE_MARKER|foreground-fixture-key/);
    return JSON.parse(result.stdout);
  }
  const result = await cli(["run", "reader", '--sandbox={"workspace":"read-only"}'], "Read the declared inputs.");
  assert.equal(result.reply, "Foreground verified.");
  assert.deepEqual(result.toolCalls.map(({ ok }: { ok: boolean }) => ok), [true, true, false, false, false]);
  await writeSkill("SECOND_SKILL_MARKER");
  await writeFile(join(config, "config.toml"), catalog + '\n[sandbox]\nworkspace = "none"\n');
  const resumed = await cli(["resume", result.sessionId], "Resume with narrower permissions.");
  assert.equal(resumed.sessionId, result.sessionId);
  assert.deepEqual(resumed.toolCalls.map(({ ok }: { ok: boolean }) => ok), [true, false]);

  await assert.rejects(cli(["run", "reader", '--sandbox={"workspace":"read-only"}'], "Try broader access."),
    /session sandbox.workspace exceeds the allowed workspace access/);
  await assert.rejects(cli(["run", "reader", "--sandbox={"], "Try invalid JSON."), /Expected a JSON object for --sandbox/);
  await writeFile(join(config, "config.toml"), catalog);
  const restricted = await cli(["run", "reader", '--sandbox={"workspace":"none"}', "--skills=foreground"],
    "Keep the session restricted.");
  assert.deepEqual(restricted.toolCalls.map(({ ok }: { ok: boolean }) => ok), [true, false]);
  const restrictedResume = await cli(["resume", restricted.sessionId], "Keep the session restricted.");
  assert.deepEqual(restrictedResume.toolCalls.map(({ ok }: { ok: boolean }) => ok), [true, false]);
});
