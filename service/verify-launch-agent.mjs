import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

assert.equal(process.platform, "darwin", "LaunchAgent verification requires macOS");
const [service, cli, assets, template = fileURLToPath(new URL(
  "../nix/examples/macos/pika-pi-project-service.plist", import.meta.url,
))] = process.argv.slice(2);
assert.ok([service, cli, assets, template].every((path) => path && isAbsolute(path)),
  "Usage: node service/verify-launch-agent.mjs SERVICE CLI WEB_ASSETS [PLIST] (absolute paths)");

const run = promisify(execFile);
const launchctl = "/bin/launchctl";
const label = "dev.moreal.pika-pi-fixture." + randomUUID();
const domain = "gui/" + process.getuid();
const job = domain + "/" + label;
const project = "terminal-fixture";
const request = "close-terminal";
const id = "task-" + request;
const temporary = await mkdtemp(join(tmpdir(), "pika launch agent "));
const target = join(temporary, "checkout");
const state = join(temporary, "state");
const codexHome = join(temporary, "codex");
const runner = join(temporary, "fixture-codex");
const profiles = join(temporary, "profiles.json");
const markdown = join(temporary, "task.md");
const release = join(temporary, "release-worker");
const output = join(state, "service.out");
const errors = join(state, "service.err");
const plist = join(temporary, label + ".plist");

const editPlist = String.raw`
import json, plistlib, sys
with open(sys.argv[1], "rb") as source:
    document = plistlib.load(source)
document.update(json.load(sys.stdin))
with open(sys.argv[2], "wb") as destination:
    plistlib.dump(document, destination)
`;

const closeSubmitterTerminal = fileURLToPath(new URL("./close-submitting-terminal.py", import.meta.url));
const operatorEvidence = "The baseline color is defined in theme.css.";
const operatorVerification = "Check that the staged theme.css uses black.";

const fixtureCodex = String.raw`#!/bin/sh
set -eu
if [ "$#" -eq 1 ] && [ "$1" = --version ]; then
  echo 'codex-cli 0.172.0'
  exit 0
fi
write=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    default_permissions=pika_implement) write=1 ;;
    --output-last-message) output="$2"; shift ;;
  esac
  shift
done
prompt=$(cat)
case "$output" in
  */operator.json)
    printf '%s\n' '${JSON.stringify({
      action: "delegate", summary: "Update stylesheet.", scope: "Edit only theme.css.",
      question: "", reason: "", workflow: "", evidence: operatorEvidence, verification: operatorVerification,
    })}' > "$output" ;;
  *)
    printf '%s' "$prompt" | grep -Fq '${operatorEvidence}'
    printf '%s' "$prompt" | grep -Fq '${operatorVerification}'
    if [ "$write" = 1 ]; then
      while [ ! -f "$PIKA_TEST_RELEASE_WORKER" ]; do /bin/sleep 0.1; done
      printf '%s\n' 'body { color: black; }' > theme.css
      printf '%s\n' '{"status":"ready","summary":"Updated the stylesheet.","question":"","reason":""}' > "$output"
    else
      git diff --cached -- theme.css | grep -Fq 'color: black'
      printf '%s\n' '{"approved":true,"reason":"The staged stylesheet matches the request."}' > "$output"
    fi ;;
esac
`;

function git(...args) {
  return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", ...args], {
    cwd: target, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8",
  }).trim();
}

async function waitFor(check, message) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error(message);
}

async function fixturePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function servicePid() {
  const { stdout } = await run(launchctl, ["print", job]);
  return stdout.match(/^\s+pid = (\d+)$/m)?.[1];
}

let bootstrapped = false;
try {
  await Promise.all([target, state, codexHome].map((directory) => mkdir(directory, { mode: 0o700 })));
  await Promise.all([
    writeFile(join(target, "theme.css"), "body { color: green; }\n"),
    writeFile(profiles, "{}\n"),
    writeFile(markdown, "# Update the stylesheet\n\nSet the foreground colour to black.\n"),
    writeFile(runner, fixtureCodex, { mode: 0o700 }),
  ]);
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.org");
  git("config", "commit.gpgsign", "false");
  git("add", "theme.css");
  git("commit", "-qm", "Create fixture baseline");
  const baseline = git("rev-parse", "HEAD");

  const address = "127.0.0.1:" + await fixturePort();
  const base = "http://" + address;
  const cliEnv = { ...process.env, PIKA_SERVICE_URL: base };
  const taskPath = base + "/v1/tasks/" + id;
  async function get(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    assert.equal(response.status, 200, url);
    return response.json();
  }
  execFileSync("python3", ["-c", editPlist, template, plist], {
    input: JSON.stringify({
      Label: label,
      ProgramArguments: [service, "serve", address, state, assets, profiles],
      EnvironmentVariables: {
        PIKA_PROJECT_ROOT: target, PIKA_PROJECT_ID: project, PIKA_IMPLEMENTATION_MODEL: "gpt-6.2-sol",
        PIKA_CODEX_EXECUTABLE: runner, CODEX_HOME: codexHome, PIKA_TEST_RELEASE_WORKER: release,
      },
      StandardOutPath: output, StandardErrorPath: errors,
    }),
  });
  await run("/usr/bin/plutil", ["-lint", plist]);
  await run(launchctl, ["bootstrap", domain, plist]);
  bootstrapped = true;
  const pid = await waitFor(servicePid, "LaunchAgent did not start");
  const ready = () => fetch(base, { signal: AbortSignal.timeout(2_000) })
    .then((response) => response.ok).catch(() => false);
  await waitFor(ready, "LaunchAgent service did not start listening");

  const terminal = await run("python3", [
    closeSubmitterTerminal, cli, project, markdown, request, id,
  ], { env: cliEnv, timeout: 32_000 });
  const cursor = Number(terminal.stdout.trim());
  assert.ok(Number.isSafeInteger(cursor) && cursor > 0, terminal.stdout);
  const running = await get(taskPath);
  assert.equal(running.state, "running");
  assert.equal(await servicePid(), pid);
  assert.equal(git("rev-parse", "HEAD"), baseline);

  await writeFile(release, "");
  const done = await waitFor(async () => {
    const task = await get(taskPath);
    if (task.state === "failed") throw new Error(task.error);
    return task.state === "succeeded" && task;
  }, "The implementation did not finish after the terminal closed");
  assert.equal(done.commitSha, git("rev-parse", "HEAD"));
  assert.notEqual(done.commitSha, baseline);
  assert.equal(git("show", "HEAD:theme.css"), "body { color: black; }");
  assert.equal(await servicePid(), pid);

  const replay = await run(cli, ["task", "watch", id, String(cursor)], { env: cliEnv, timeout: 10_000 });
  const events = replay.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(events.every((event) => event.cursor > cursor));
  assert.equal(events.at(-1).phase, "completed");
  assert.deepEqual(events, (await get(taskPath + "/events?after=" + cursor)).events);

  await run(launchctl, ["kill", "SIGKILL", job]);
  await waitFor(async () => {
    const current = await servicePid();
    return current && current !== pid;
  }, "launchd did not restart the service after SIGKILL");
  await waitFor(ready, "The restarted service did not start listening");
  const restarted = await get(taskPath);
  assert.equal(restarted.state, "succeeded");
  assert.equal(restarted.commitSha, done.commitSha);
  assert.deepEqual((await get(taskPath + "/events?after=" + cursor)).events, events);
  console.log("PASS: The launchd project service finished work after the terminal closed, replayed events, and preserved results after a supervised restart.");
} catch (error) {
  const stderr = await readFile(errors, "utf8").catch(() => "");
  if (stderr) console.error(stderr.trim());
  throw error;
} finally {
  if (bootstrapped) {
    await run(launchctl, ["bootout", job]);
    await assert.rejects(run(launchctl, ["print", job]));
  }
  await rm(temporary, { recursive: true, force: true });
}
