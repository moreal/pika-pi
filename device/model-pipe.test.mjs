import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createSandbox } from "./sandbox.mjs";

const isolated = { skip: process.platform !== "darwin" || process.env.PIKA_TEST_MACOS_SANDBOX !== "1" };
const artifact = Buffer.from("review artifact");
const input = { artifact: { content_base64: artifact.toString("base64"), sha256: createHash("sha256").update(artifact).digest("hex") } };
const profile = (script) => ({ argv: ["/bin/bash", "-c", script], runtimeDirs: [], runtimeFiles: [], timeoutMs: 3000 });

test("the attempt receives only a verified, read-only source snapshot", isolated, async (context) => {
  const state = await mkdtemp(join(tmpdir(), "pika-source-snapshot-"));
  context.after(() => rm(state, { recursive: true, force: true }));
  const sandbox = await createSandbox(state);
  const source = "committed source\n";
  const digest = createHash("sha256").update(source).digest("hex");
  const assignment = { ...input, sourceSnapshotSha256: digest };
  const worker = profile(`
    IFS= read -r snapshot < "$PIKA_SANDBOX_SOURCE_SNAPSHOT" || exit 10
    [ "$snapshot" = "committed source" ] || exit 11
    if { printf unsafe > "$PIKA_SANDBOX_SOURCE_SNAPSHOT"; } 2>/dev/null; then exit 12; fi
    printf '{"reviewed":true}'
  `);
  const signal = new AbortController().signal;
  const valid = await sandbox(worker, assignment, signal, undefined, undefined, (expected) => {
    assert.equal(expected, digest);
    return new Response(source, { headers: { "Content-Type": "application/json" } });
  });
  assert.deepEqual(valid, { state: "succeeded", output: { reviewed: true } });
  const tampered = await sandbox(worker, assignment, signal, undefined, undefined, () =>
    new Response("different source", { headers: { "Content-Type": "application/json" } }));
  assert.deepEqual(tampered, { state: "failed", output: { reason: "invalid_source_snapshot" } });
});

test("the sandbox exchanges model frames while returning an ordinary attempt result", isolated, async (context) => {
  const state = await mkdtemp(join(tmpdir(), "pika-model-pipe-"));
  context.after(() => rm(state, { recursive: true, force: true }));
  const sandbox = await createSandbox(state);
  const exchanges = [];
  const model = {
    descriptor: { id: "test-model", contextWindow: 4096, maxTokens: 128 },
    async request(body, signal) {
      assert.equal(signal.aborted, false);
      exchanges.push(body);
      return new Response("streamed output");
    },
  };
  const result = await sandbox(profile(`
    read -r hello
    case "$hello" in *test-model*) ;; *) exit 1;; esac
    [ -z "$PIKA_DEVICE_MODEL_TOKEN" ] || exit 2
    if { printf 1 >&3; } 2>/dev/null; then exit 6; fi
    printf '%s\\n' '{"kind":"model","body":{"messages":[]}}'
    read -r response; read -r chunk; read -r end
    case "$response" in *200*) ;; *) exit 3;; esac
    case "$chunk" in *c3RyZWFtZWQgb3V0cHV0*) ;; *) exit 4;; esac
    case "$end" in *end*) ;; *) exit 5;; esac
    printf '%s\\n' '{"reviewed":true}'
  `), input, new AbortController().signal, model);
  assert.deepEqual(exchanges, [{ messages: [] }]);
  assert.deepEqual(result, { state: "succeeded", output: { reviewed: true } });
});

test("the sandbox uses the host budget denial even when the command reports success", isolated, async (context) => {
  const state = await mkdtemp(join(tmpdir(), "pika-model-budget-"));
  context.after(() => rm(state, { recursive: true, force: true }));
  const sandbox = await createSandbox(state);
  const command = profile(`
    read -r hello
    printf '%s\\n' '{"kind":"model","body":{"messages":[]}}'
    read -r response; read -r chunk; read -r end
    case "$response" in *402*) ;; *) exit 1;; esac
    printf '%s\\n' '{"reviewed":true,"requiredNanoUsd":"1"}'
  `);
  command.deviceTimings = true;
  const cases = [
    ["9007199254740993", "blocked", { reason: "model_budget_exceeded", requiredNanoUsd: "9007199254740993" }],
    [undefined, "failed", { reason: "model_budget_exceeded" }],
  ];
  for (const [quote, state, output] of cases) {
    const result = await sandbox(command, input, AbortSignal.timeout(5_000), {
      descriptor: { id: "test-model", contextWindow: 4096, maxTokens: 128 },
      async request() {
        return new Response("Budget exceeded", { status: 402, headers: quote ? { "x-pika-required-nano-usd": quote } : {} });
      },
    });
    const { deviceTimings, ...reported } = result.output;
    assert.deepEqual(Object.keys(deviceTimings), ["verify", "prepare", "transfer"]);
    assert.deepEqual({ state: result.state, output: reported }, { state, output });
  }
});

test("invalid frames cannot invoke the model host", isolated, async (context) => {
  const state = await mkdtemp(join(tmpdir(), "pika-bad-model-pipe-"));
  context.after(() => rm(state, { recursive: true, force: true }));
  const sandbox = await createSandbox(state);
  const invalid = await sandbox(profile("printf '%s\\n' '{\"kind\":\"model\",\"body\":[1,2]}'"), input, new AbortController().signal, {
    descriptor: { id: "test-model" },
    request() { assert.fail("model host received invalid input"); },
  });
  assert.deepEqual(invalid, { state: "failed", output: { reason: "invalid_model_protocol" } });
});

test("ending the sandbox attempt aborts its pending model request and confirms cleanup", { ...isolated, timeout: 7_000 }, async (context) => {
  const state = await mkdtemp(join(tmpdir(), "pika-model-cancel-"));
  context.after(() => rm(state, { recursive: true, force: true }));
  const sandbox = await createSandbox(state);
  const lease = new AbortController();
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  let cancelled = false;
  let cleanupConfirmed = false;
  let running;
  const outcome = sandbox(profile(`
    read -r hello
    printf '{"kind":"model","body":{"pid":%s,"work":"%s"}}\\n' "$$" "$PWD"
    read -r response
  `), input, lease.signal, {
    descriptor: { id: "test-model", contextWindow: 4096, maxTokens: 128 },
    async request(body, signal) {
      started(body);
      await new Promise((_, reject) => signal.addEventListener("abort", () => {
        cancelled = true;
        reject(signal.reason);
      }, { once: true }));
    },
  }, () => {
    assert.throws(() => process.kill(running.pid, 0), { code: "ESRCH" });
    assert.equal(existsSync(running.work), false);
    assert.deepEqual(readdirSync(join(state, "attempts")), []);
    cleanupConfirmed = true;
  });
  const rejected = assert.rejects(outcome, { name: "AbortError" });
  running = await waiting;
  lease.abort();
  await rejected;
  assert.ok(cancelled);
  assert.ok(cleanupConfirmed);
});

test("a killed launcher does not confirm cleanup while its isolated child is alive", { ...isolated, timeout: 7_000 }, async (context) => {
  const state = await mkdtemp(join(tmpdir(), "pika-model-kill-"));
  context.after(() => rm(state, { recursive: true, force: true }));
  const sandbox = await createSandbox(state);
  const lease = new AbortController();
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  let cleanupConfirmed = false;
  const outcome = sandbox(profile(`
    read -r hello
    printf '{"kind":"model","body":{"pid":%s,"launcher":%s,"work":"%s"}}\\n' "$$" "$PPID" "$PWD"
    while :; do :; done
  `), input, lease.signal, {
    descriptor: { id: "test-model" },
    async request(body, signal) {
      started(body);
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  }, () => { cleanupConfirmed = true; });
  const { pid, launcher, work } = await waiting;
  context.after(async () => {
    try { process.kill(pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    await rm(join(work, ".."), { recursive: true, force: true });
  });
  process.kill(launcher, "SIGSTOP");
  const rejected = assert.rejects(outcome, { name: "AbortError" });
  lease.abort();
  await rejected;
  assert.doesNotThrow(() => process.kill(pid, 0));
  assert.equal(cleanupConfirmed, false);
  assert.deepEqual(await readdir(join(state, "attempts")), []);
});

test("failure to remove the Device attempt directory prevents cleanup confirmation", {
  skip: isolated.skip || process.getuid?.() === 0, timeout: 7_000,
}, async (context) => {
  const state = await mkdtemp(join(tmpdir(), "pika-model-cleanup-failure-"));
  context.after(() => rm(state, { recursive: true, force: true }));
  const sandbox = await createSandbox(state);
  const lease = new AbortController();
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  let cleanupConfirmed = false;
  const outcome = sandbox(profile(`
    read -r hello
    printf '%s\\n' '{"kind":"model","body":{}}'
    read -r response
  `), input, lease.signal, {
    descriptor: { id: "test-model" },
    async request(_body, signal) {
      started();
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  }, () => { cleanupConfirmed = true; });
  const rejected = assert.rejects(outcome, { code: "EACCES" });
  await waiting;
  const attempts = join(state, "attempts");
  await chmod(attempts, 0o500);
  try {
    lease.abort();
    await rejected;
    assert.equal(cleanupConfirmed, false);
  } finally {
    await chmod(attempts, 0o700);
  }
});

const packagedProfile = process.env.PIKA_TEST_MODEL_PROFILE;
test("the packaged Pi reviewer sends the declared diff and returns provider findings over the isolated pipe", {
  skip: isolated.skip || !packagedProfile,
}, async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "pika-pi-model-pipe-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const sandbox = await createSandbox(temporary);
  const manifest = JSON.parse(await readFile(join(packagedProfile, "share/pika-pi/runtime.json"), "utf8"));
  const closure = execFileSync("nix", ["path-info", "--recursive", packagedProfile], { encoding: "utf8" }).trim().split("\n");
  const runtime = { argv: [manifest.executable, ...manifest.args, "--device-review"], timeoutMs: 10_000, runtimeDirs: [], runtimeFiles: [] };
  for (const entry of closure) {
    ((await stat(entry)).isDirectory() ? runtime.runtimeDirs : runtime.runtimeFiles).push(entry);
  }
  const patch = "diff --git a/settings b/settings\n--- a/settings\n+++ b/settings\n@@ -1 +1,2 @@\n old\n+discardSaveResult()\n";
  const finding = { file: "settings", line: 2, evidence: "discardSaveResult()", severity: "error",
    message: "The caller cannot tell whether the save succeeded." };
  const review = Buffer.from(JSON.stringify({
    version: 1, command: "review", role: "reviewer", profile: "correctness", revision: "a".repeat(40),
    prompt: "Review the proposed save behavior.",
    patch,
  }));
  const job = { artifact: { content_base64: review.toString("base64"), sha256: createHash("sha256").update(review).digest("hex") } };
  const seen = [];
  const model = {
    descriptor: { id: "pipe-reviewer", contextWindow: 8192, maxTokens: 512 },
    async request(body) {
      seen.push(body);
      assert.equal(body.model, "pipe-reviewer");
      assert.equal(body.stream, true);
      const call = seen.length === 1 ? { name: "read_patch", arguments: "{}" }
        : seen.length === 2 ? { name: "submit_review", arguments: JSON.stringify({ findings: [finding] }) } : undefined;
      const delta = call ? {
        tool_calls: [{ index: 0, id: `call_review_${seen.length}`, type: "function", function: call }],
      } : { content: "Review completed." };
      const events = [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ];
      const text = events.map((event) => "data: " + JSON.stringify({
        id: "fixture-pipe", object: "chat.completion.chunk", created: 1, model: body.model, ...event,
      }) + "\n\n").join("") + "data: [DONE]\n\n";
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(Buffer.from(text));
          await delay(50);
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  };
  const run = await sandbox(runtime, job, new AbortController().signal, model);
  assert.equal(run.state, "succeeded", `${JSON.stringify(run)}; ${seen.length} model requests`);
  assert.equal(seen.length, 3);
  const diff = seen[1].messages.find(({ role }) => role === "tool");
  assert.deepEqual(JSON.parse(diff.content), { diff: patch, nextCursor: null });
  assert.equal(run.output.usage.source, "provider");
  assert.equal(run.output.usage.output, 6);
  assert.deepEqual(run.output.toolCalls, [{ name: "read_patch", ok: true }, { name: "submit_review", ok: true }]);
  assert.deepEqual(run.output.report.findings, [finding]);
});
