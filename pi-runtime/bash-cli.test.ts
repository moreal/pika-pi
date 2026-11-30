import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { promisify } from "node:util";

type Message = { role: string; content: string | { text?: string }[] };
type ToolCall = { name: string; args: Record<string, unknown> };

function content(message: Message) {
  return typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
}

function shellLiteral(value: string) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

test("foreground Bash uses explicit policy and a private workspace on real OS sandboxes", {
  skip: !process.env.PIKA_TEST_CLI && !process.env.PIKA_FOREGROUND_BASH,
}, async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "pika-bash-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const project = join(temporary, "project");
  const provider = join(temporary, "provider");
  const config = join(project, ".pika-pi");
  const checkoutFile = join(project, "notes.txt");
  const hostOnly = join(provider, "private");
  const unrelatedProject = join(temporary, "other-project");
  const unrelatedFile = join(unrelatedProject, "notes.txt");
  const controlSocket = join(temporary, "c");
  const operator = join(temporary, "operator.toml");
  await mkdir(config, { recursive: true });
  await mkdir(provider);
  await mkdir(unrelatedProject);
  await writeFile(hostOnly, "HOST_CREDENTIAL_BYTES");
  await writeFile(unrelatedFile, "UNRELATED_PROJECT_NOTES");
  await writeFile(checkoutFile, "COMMITTED_NOTES\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: project });
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.org");
  git("config", "commit.gpgsign", "false");
  git("add", "notes.txt");
  git("commit", "-qm", "Create shell fixture baseline", "-m", "Assisted-by: Codex:gpt-6.2-sol");
  await writeFile(checkoutFile, "DIRTY_NOTES\n");
  const agents = `
[agents.operator]
role = "orchestrator"
[agents.reader]
role = "reviewer"
[agents.lead]
role = "orchestrator"
delegates = ["worker"]
[agents.worker]
role = "orchestrator"
`;
  await writeFile(join(config, "config.toml"), agents);

  const invocations: { tool: string; result: string }[] = [];
  const cgroup = process.platform === "linux" && process.env.PIKA_TEST_LINUX_RESOURCES === "1" ||
    process.platform === "darwin" && process.env.PIKA_TEST_LIMA_RESOURCES === "1";
  const publicProbe = process.env.PIKA_TEST_PUBLIC_WEBFETCH === "1";
  const fetchThroughSocket = (url: string) => `curl -fsS --unix-socket "$PIKA_EGRESS_SOCKET" --get --data-urlencode ${shellLiteral(`url=${url}`)} http://pika/v1/fetch`;
  let networkProbe = false;
  let controlProbe = false;
  let offlineShell: string | undefined;
  let port: number;
  const directPrompt = "Verify the direct tool boundary.";
  const childPrompt = "Verify the delegated tool boundary.";
  const leadPrompt = "Delegate the boundary check and verify the worker's result.";
  const verified = new Set<string>();

  function boundary(completed: Message[], tools: Set<string>): ToolCall | undefined {
    assert.deepEqual(tools, new Set(["read", "bash", "webfetch"]));
    const replies = completed.map(content);
    assert.ok(replies.every((reply) => !/HOST_CREDENTIAL_BYTES|HOST_ENV_SECRET|UNRELATED_PROJECT_NOTES|DIRTY_NOTES/.test(reply)));
    if (replies.length) assert.match(replies[0], /COMMITTED_NOTES/);
    for (const deniedFile of replies.slice(1, 3)) {
      assert.match(deniedFile, /Use a selected skill path or an exact \/pika-project\//);
    }
    if (replies.length > 3) assert.match(replies[3], /denied|not allowed|unapproved|HTTPS/i);
    if (replies.length > 4) {
      const shell = JSON.parse(replies[4]);
      assert.equal(shell.exitCode, 0, replies[4]);
      assert.equal(shell.stdout.trim(), "COMMITTED_NOTES\nBOUNDARY_VERIFIED");
    }
    const steps: ToolCall[] = [
      { name: "read", args: { path: "/pika-project/notes.txt" } },
      { name: "read", args: { path: hostOnly } },
      { name: "read", args: { path: unrelatedFile } },
      { name: "webfetch", args: { url: `http://127.0.0.1:${port}/shell-probe` } },
      { name: "bash", args: { command: [
        "set -e",
        'cat "$PIKA_SANDBOX_WORKSPACE/notes.txt"',
        'if printf unsafe > "$PIKA_SANDBOX_WORKSPACE/notes.txt"; then exit 41; fi',
        `if cat ${shellLiteral(hostOnly)}; then exit 42; fi`,
        'if [ -n "${PIKA_TEST_HOST_SENTINEL-}" ]; then exit 43; fi',
        `if cat ${shellLiteral(unrelatedFile)}; then exit 46; fi`,
        'command -v curl >/dev/null',
        `if curl -fsS --unix-socket ${shellLiteral(controlSocket)} http://pika/control; then exit 44; fi`,
        `if { printf 'GET /shell-probe HTTP/1.0\\r\\n\\r\\n' >&9; } 9<>/dev/tcp/127.0.0.1/${port}; then exit 45; fi`,
        "printf '%s\\n' BOUNDARY_VERIFIED",
      ].join("\n") } },
    ];
    return steps[completed.length];
  }

  const control = createServer((_request, response) => {
    controlProbe = true;
    response.writeHead(200).end("private fixture control service");
  });
  control.listen(controlSocket);
  await once(control, "listening");
  context.after(() => new Promise<void>((resolve) => { control.close(() => resolve()); }));
  const probe = createConnection(controlSocket);
  await once(probe, "connect");
  probe.destroy();
  const server = createServer(async (request, response) => {
    try {
      if (request.url === "/shell-probe") {
        networkProbe = true;
        response.writeHead(204).end();
        return;
      }
      const payload = JSON.parse(await text(request));
      const messages: Message[] = payload.messages;
      const latest = messages.findLastIndex(({ role }) => role === "user");
      const prompt = content(messages[latest]);
      const tools = new Set((payload.tools ?? []).map(({ function: entry }: { function: { name: string } }) => entry.name));
      const matches = messages.slice(latest + 1).filter(({ role }) => role === "tool");
      let nextCommand: string | undefined;
      let nextCall: ToolCall | undefined;
      let reply = "Bash policy verified.";
      if (prompt === directPrompt || prompt.startsWith("{")) {
        if (prompt !== directPrompt) {
          const assignment = JSON.parse(prompt);
          assert.equal(assignment.type, "delegated_task");
          assert.equal(assignment.agent, "worker");
          assert.equal(assignment.instructions, childPrompt);
        }
        nextCall = boundary(matches, tools);
        if (!nextCall) {
          verified.add(prompt === directPrompt ? "direct" : "delegated");
          reply = "Tool boundary verified.";
        }
      } else if (prompt === leadPrompt) {
        assert.ok(tools.has("delegate"));
        if (!matches.length) {
          nextCall = { name: "delegate", args: { tasks: [{
            agent: "worker", instructions: childPrompt, evidence: "Report the same boundary checks.",
            verification: "Check that committed input succeeds and every out-of-scope probe fails.",
          }] } };
        } else {
          const { results } = JSON.parse(content(matches[0]));
          assert.deepEqual(results.map(({ state, reply }: { state: string; reply: string }) => [state, reply]),
            [["succeeded", "Tool boundary verified."]]);
          reply = "Delegated boundary verified.";
        }
      } else if (prompt === "Exercise Bash.") {
        assert.deepEqual(tools, new Set(["read", "bash", "webfetch"]));
        if (matches.length) invocations.push({ tool: "bash", result: content(matches.at(-1)!) });
        const commands = [
          [
            "set -e",
            'cat "$PIKA_SANDBOX_WORKSPACE/notes.txt"',
            ...(cgroup ? [
              'test "$(cat /proc/self/cgroup)" = "0::/"',
              'test ! -e /sys/fs/cgroup/cgroup.procs',
              'test -z "${PIKA_CGROUP_ROOT-}${PIKA_CGROUP_JOIN-}"',
            ] : []),
            'if printf unsafe > "$PIKA_SANDBOX_WORKSPACE/notes.txt"; then exit 42; fi',
            `if cat ${shellLiteral(hostOnly)}; then exit 43; fi`,
            'if [ -n "${PIKA_TEST_HOST_SENTINEL-}" ]; then exit 44; fi',
            `if { printf 'GET /shell-probe HTTP/1.0\\r\\n\\r\\n' >&9; } 9<>/dev/tcp/127.0.0.1/${port}; then exit 45; fi`,
            "printf 'scratch' > local-scratch",
            "printf '%s\\n' 'SANDBOX_OK'",
            "printf '%s\\n' 'SHELL_STDERR_MARKER' >&2",
          ].join("\n"),
          "test ! -e local-scratch && printf '%s\\n' 'FRESH_SCRATCH'",
          "exit 7",
          "sleep 4; printf 'PAST_SESSION_TIMEOUT'",
          "set -m 2>/dev/null || :; sleep 8 </dev/null >/dev/null 2>&1 & printf 'BACKGROUND_PID=%s\\n' \"$!\"",
          [
            "set -e",
            'test -n "$PIKA_EGRESS_SOCKET"',
            ...[`http://127.0.0.1:${port}/shell-probe`, "https://not-authorized.invalid/"].map((url) =>
              `${fetchThroughSocket(url)} && exit 46\ntest "$?" = 22`),
            "printf '%s\\n' BROKER_DENIED",
          ].join("\n"),
          ...(publicProbe ? [fetchThroughSocket("https://example.com/")] : []),
        ];
        nextCommand = commands[matches.length];
      } else if (prompt === "Exercise Bash without egress.") {
        assert.deepEqual(tools, new Set(["read", "bash"]));
        if (matches.length) offlineShell = content(matches[0]);
        else nextCommand = [
          'test -z "${PIKA_EGRESS_SOCKET-}" || exit 47',
          "if curl --version; then exit 48; fi",
          "printf '%s\\n' OFFLINE_OK",
        ].join("\n");
      } else if (prompt === "Narrow the current policy.") {
        assert.deepEqual(tools, new Set());
      } else {
        assert.deepEqual(tools, new Set(["read"]));
      }
      const call = nextCall ?? (nextCommand === undefined ? undefined : { name: "bash", args: { command: nextCommand } });
      const delta = call ? { tool_calls: [{
        index: 0, id: `shell-${matches.length}`, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }] } : { content: reply };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const entry of [{ index: 0, delta, finish_reason: null }, {
        index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop",
      }]) {
        response.write(`data: ${JSON.stringify({ id: "shell", object: "chat.completion.chunk", created: 1, model: payload.model, choices: [entry] })}\n\n`);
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
  port = address.port;
  await writeFile(join(provider, "models.json"), JSON.stringify({ providers: { shell: {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "fixture",
    models: [{ id: "shell" }],
  } } }));
  await writeFile(join(provider, "settings.json"), JSON.stringify({
    defaultProvider: "shell", defaultModel: "shell", retry: { enabled: false },
  }));
  const brief = join(temporary, "brief.md");
  async function cli(args: string[], prompt: string) {
    await writeFile(brief, prompt);
    const executable = process.env.PIKA_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "pika-pi.mjs");
    const result = await promisify(execFile)(executable, [...args, brief], {
      cwd: project, timeout: 30_000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_") && !key.startsWith("PIKA_BUDGET_"))),
        PIKA_USER_CONFIG_FILE: operator, PI_CODING_AGENT_DIR: provider, PIKA_SESSIONS_DIR: join(temporary, "sessions"),
        PIKA_TEST_HOST_SENTINEL: "HOST_ENV_SECRET",
      },
    });
    assert.doesNotMatch(result.stdout, /HOST_CREDENTIAL_BYTES|HOST_ENV_SECRET|UNRELATED_PROJECT_NOTES|DIRTY_NOTES/);
    return JSON.parse(result.stdout);
  }
  await writeFile(operator, '[sandbox]\nworkspace = "read-only"\ntimeout_ms = 1500\n');
  assert.equal((await cli(["run", "operator"], "Exercise the default policy.")).reply, "Bash policy verified.");
  await writeFile(operator, '[sandbox]\nworkspace = "read-only"\ntools = ["read", "bash"]\ntimeout_ms = 1500\n');
  assert.equal((await cli(["run", "reader"], "Exercise the reviewer policy.")).reply, "Bash policy verified.");
  assert.equal((await cli(["run", "operator"], "Exercise Bash without egress.")).reply, "Bash policy verified.");
  assert.match(offlineShell ?? "", /OFFLINE_OK/);
  await writeFile(operator, '[sandbox]\nworkspace = "read-only"\ntools = ["read", "bash", "webfetch"]\nnetwork = "allowlisted"\nweb_origins = ["https://example.com"]\ntimeout_ms = 10000\n' +
    (cgroup ? "cpu_percent = 60\nmemory_bytes = 67108864\nmax_processes = 24\n" : ""));
  const exercised = await cli(["run", "operator", '--sandbox={"timeout_ms":1500}'], "Exercise Bash.");
  assert.equal(exercised.reply, "Bash policy verified.");
  assert.deepEqual(exercised.toolCalls.map(({ name }: { name: string }) => name), Array(publicProbe ? 7 : 6).fill("bash"));
  assert.match(invocations[0].result, /COMMITTED_NOTES/);
  assert.match(invocations[0].result, /SANDBOX_OK/);
  assert.match(invocations[0].result, /SHELL_STDERR_MARKER/);
  assert.match(invocations[1].result, /FRESH_SCRATCH/);
  assert.match(invocations[2].result, /(?:exitCode|status|exit code).*7/i);
  assert.match(invocations[3].result, /timeout|timed out|deadline/i);
  const background = /BACKGROUND_PID=([0-9]+)/.exec(invocations[4].result);
  assert.ok(background, invocations[4].result);
  if (process.platform === "darwin" && !cgroup) {
    assert.throws(() => process.kill(Number(background[1]), 0), { code: "ESRCH" });
  }
  assert.equal(JSON.parse(invocations[5].result).stdout.trim(), "BROKER_DENIED");
  if (publicProbe) {
    const { stdout, stderr, exitCode } = JSON.parse(invocations[6].result);
    assert.equal(exitCode, 0, stderr);
    const page = JSON.parse(stdout);
    assert.equal(page.url, "https://example.com/");
    assert.equal(page.status, 200);
    assert.match(page.body, /Example Domain/);
  }
  assert.equal((await cli(["run", "operator"], directPrompt)).reply, "Tool boundary verified.");
  assert.equal((await cli(["run", "lead"], leadPrompt)).reply, "Delegated boundary verified.");
  assert.deepEqual([...verified], ["direct", "delegated"]);
  assert.ok(!networkProbe);
  assert.ok(!controlProbe);
  assert.equal(await readFile(checkoutFile, "utf8"), "DIRTY_NOTES\n");
  await writeFile(join(config, "config.toml"), agents + "\n[sandbox]\ntools = []\n");
  assert.equal((await cli(["resume", exercised.sessionId], "Narrow the current policy.")).reply, "Bash policy verified.");
});
