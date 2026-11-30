import assert from "node:assert/strict";
import { execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

test("a killed CLI releases its session without racing a second resume or taking over a legacy lock", { timeout: 45_000 }, async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "pika-session-lock-"));
  const children = new Set<ChildProcess>();
  const interrupted = Promise.withResolvers<void>();
  const recovered = Promise.withResolvers<ServerResponse>();
  const prompts: string[] = [];

  function reply(response: ServerResponse) {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const choice of [
      { index: 0, delta: { content: "Fixture turn complete." }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "stop" },
    ]) {
      const frame = { id: "session-lock", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [choice] };
      response.write(`data: ${JSON.stringify(frame)}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  }

  const server = createServer(async (incoming, response) => {
    const payload = JSON.parse(await text(incoming));
    const lastUser = payload.messages.findLast(({ role }: { role: string }) => role === "user");
    const prompt = typeof lastUser.content === "string" ? lastUser.content
      : lastUser.content.map(({ text }: { text: string }) => text).join("");
    prompts.push(prompt);
    if (prompt === "Suspend this turn.") interrupted.resolve();
    else if (prompt === "Resume after the hard kill.") recovered.resolve(response);
    else reply(response);
  });
  context.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(temporary, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const provider = join(temporary, "provider");
  const sessionHome = join(temporary, "sessions");
  const userConfig = join(temporary, "user.toml");
  await mkdir(provider);
  await writeFile(userConfig, '[sandbox]\nworkspace = "none"\n[agents.reader]\nrole = "reviewer"\n');
  await writeFile(join(provider, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "session-lock-fixture-key",
    models: [{ id: "fixture" }],
  } } }));
  await writeFile(join(provider, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "fixture" }));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_") && !name.startsWith("PIKA_BUDGET_"))),
    PI_CODING_AGENT_DIR: provider, PIKA_SESSIONS_DIR: sessionHome, PIKA_USER_CONFIG_FILE: userConfig,
  };
  const command = process.env.PIKA_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "pika-pi.mjs");
  function cli(args: string[], prompt: string) {
    const result = Promise.withResolvers<{ code: number | string | undefined; signal: string | undefined; stdout: string; stderr: string }>();
    const child = execFile(command, [...args, "-"], { cwd: temporary, env, timeout: 20_000 }, (error, stdout, stderr) => {
      children.delete(child);
      result.resolve({ code: error?.code ?? (error ? undefined : 0), signal: error?.signal, stdout, stderr });
    });
    children.add(child);
    assert.ok(child.stdin);
    child.stdin.end(prompt);
    return { child, done: result.promise };
  }

  const initial = await cli(["run", "reader"], "Initial turn.").done;
  assert.equal(initial.code, 0, initial.stderr);
  const id = JSON.parse(initial.stdout).sessionId;
  const resume = ["resume", id];
  const directory = join(sessionHome, id);
  assert.equal((await lstat(join(directory, "session-lock.sqlite"))).mode & 0o777, 0o600);

  const running = cli(resume, "Suspend this turn.");
  await Promise.race([interrupted.promise, running.done.then(({ stderr }) => { throw new Error(stderr); })]);
  const rejected = await cli(resume, "Contend with the live process.").done;
  assert.equal(rejected.code, 1, rejected.stderr);
  assert.match(rejected.stderr, /This Pi session is already open/);
  assert.ok(running.child.kill("SIGKILL"));
  assert.equal((await running.done).signal, "SIGKILL");
  const active = join(directory, "active");
  assert.ok((await lstat(active)).isSymbolicLink());

  const first = cli(resume, "Resume after the hard kill.");
  const second = cli(resume, "Resume after the hard kill.");
  const competing = await Promise.race([first.done, second.done]);
  assert.equal(competing.code, 1, competing.stderr);
  assert.match(competing.stderr, /This Pi session is already open/);
  reply(await recovered.promise);
  const successes = (await Promise.all([first.done, second.done])).filter(({ code }) => code === 0);
  assert.equal(successes.length, 1);
  const conversation = JSON.parse(successes[0].stdout);
  assert.equal(conversation.sessionId, id);
  assert.equal(conversation.reply, "Fixture turn complete.");
  assert.deepEqual(prompts, ["Initial turn.", "Suspend this turn.", "Resume after the hard kill."]);

  await mkdir(active, { mode: 0o700 });
  const refusedLegacy = await cli(resume, "Contend with an older client.").done;
  assert.equal(refusedLegacy.code, 1, refusedLegacy.stderr);
  assert.match(refusedLegacy.stderr, /This Pi session is already open/);
  assert.ok((await lstat(active)).isDirectory());
});
