import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { runDeviceReview, runDeviceReviewLead } from "./device-review.ts";
import { projectReviewTranscript, type ReviewSessionSnapshot, type ReviewTranscriptArchive } from "./review-session.ts";
import { parseRequest } from "./runtime.ts";
import { loadSourceSnapshot } from "./source-snapshot.ts";
import { loadModelBroker } from "../device/model-broker.mjs";
import { exchangeModelFrames, openModelPipe, writeFrame } from "./model-pipe.mjs";

const revision = "a".repeat(40);
const patch = [
  "diff --git a/src/settings.rs b/src/settings.rs",
  "--- a/src/settings.rs",
  "+++ b/src/settings.rs",
  "@@ -1 +1,2 @@",
  " pub fn settings() {}",
  "+// TODO check failed saves",
].join("\n");

const request = {
  version: 1,
  role: "reviewer",
  command: "review",
  profile: "correctness",
  prompt: "Review this patch.",
  revision,
  patch,
};

test("the Device runner returns revision-bound evidence from a real Pi session", async () => {
  const artifact = JSON.stringify(request);
  const result = await runDeviceReview(artifact, "correctness");
  assert.equal(result.revision, revision);
  assert.equal(result.artifactSha256, createHash("sha256").update(artifact).digest("hex"));
  assert.equal("sourceSnapshotSha256" in result, false);
  assert.equal(result.piVersion, "1.7.0");
  assert.ok(result.sessionId);
  assert.deepEqual(result.toolCalls, [{ name: "review_patch", ok: true }]);
  assert.equal(result.usage.source, "fixture");
  assert.equal(result.report.profile, "correctness");
  assert.deepEqual(result.report.evidence, [{ file: "src/settings.rs", line: 2, evidence: "// TODO check failed saves" }]);
  assert.equal(result.report.findings.length, 1);
  assert.equal(result.toolEvents[0].span.parentSpanId, result.span.spanId);
});

type ProviderMessage =
  | { role: "user"; content: { type: "text"; text: string }[] }
  | { role: "system" | "assistant" | "tool"; content: string };

function reviewModel(respond: (messages: ProviderMessage[], tools: string[]) => {
  name: string; arguments: object;
} | undefined, replyText = "Reviewed.") {
  let sequence = 0;
  return {
    model: { id: "test-model", contextWindow: 8_192, maxTokens: 512 },
    async fetch(resource: string, options: RequestInit) {
      const body = await new Request(resource, options).json();
      const call = respond(body.messages, body.tools.map(({ function: tool }: { function: { name: string } }) => tool.name));
      const delta = call ? { tool_calls: [{ index: 0, id: `call_${++sequence}`, type: "function", function: {
        name: call.name, arguments: JSON.stringify(call.arguments),
      } }] } : { content: replyText };
      const chunks = [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ];
      return new Response(chunks.map((chunk) => `data: ${JSON.stringify({
        id: "test-review-model", object: "chat.completion.chunk", created: 1, model: body.model, ...chunk,
      })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
    close() {},
  };
}

test("fresh Device sandboxes send identical provider requests and can read the declared skill alias", async () => {
  const requests: unknown[][] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const bodies: unknown[] = [];
    const pipe = reviewModel((messages) => {
      const system = messages.find(({ role }) => role === "system");
      const results = messages.filter(({ role }) => role === "tool");
      const alias = "/pika-review/skills/review-evidence/SKILL.md";
      assert.ok(system?.content.includes(alias));
      assert.ok(system?.content.includes("<cwd>\n/pika-review\n</cwd>"));
      if (results.length === 0) return { name: "read", arguments: { path: alias } };
      assert.match(results[0].content, /name: review-evidence/);
      if (results.length === 1) return { name: "read_patch", arguments: {} };
      if (results.length === 2) return { name: "submit_review", arguments: { findings: [] } };
    });
    const result = await runDeviceReview(JSON.stringify(request), "correctness", undefined, {
      ...pipe,
      async fetch(resource, options) {
        bodies.push(await new Request(resource, options).json());
        return pipe.fetch(resource, options);
      },
    });
    assert.deepEqual(result.toolCalls, ["read", "read_patch", "submit_review"].map((name) => ({ name, ok: true })));
    requests.push(bodies);
  }
  assert.deepEqual(requests[0], requests[1]);
});

test("the Device provider reads the declared diff and authors the findings", async () => {
  const finding = {
    file: "src/settings.rs", line: 2, severity: "error", evidence: "let _ = save(settings);",
    message: "Ignoring the save result makes callers see success even when persistence fails.",
  };
  const diff = patch.replace("+// TODO check failed saves", "+    let _ = save(settings);");
  const pipe = reviewModel((messages, tools) => {
    assert.deepEqual(tools.sort(), ["read", "read_patch", "submit_review"]);
    const results = messages.filter(({ role }) => role === "tool");
    if (results.length === 0) return { name: "read_patch", arguments: {} };
    if (results.length === 1) {
      assert.deepEqual(JSON.parse(results[0].content), { diff, nextCursor: null });
      return { name: "submit_review", arguments: { findings: [finding] } };
    }
  });
  const result = await runDeviceReview(JSON.stringify({ ...request, patch: diff }), "correctness", undefined, pipe);
  assert.equal(result.usage.source, "provider");
  assert.equal(result.usage.modelCalls, 3);
  assert.deepEqual(result.report, {
    profile: "correctness",
    evidence: [{ file: finding.file, line: finding.line, evidence: finding.evidence }],
    findings: [finding],
  });
});

for (const auth of ["api-key", "pi-codex"]) test(`a ${auth} Responses review runs Pi tools, settles usage, and replays across lease generations`, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pika-responses-review-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, "model.json");
  const token = join(directory, "token");
  const subscription = auth === "pi-codex";
  const endpoint = subscription ? "https://chatgpt.com/backend-api/codex/responses" : "https://fixture.invalid/v1/responses";
  await writeFile(config, JSON.stringify({ endpoint, auth, provider: subscription ? "openai-codex" : "fixture",
    id: "responses-fixture", version: "v1", contextWindow: 65_536, maxTokens: 512,
    ...(subscription ? { allowedProjects: ["fixture"] } : {}) }));
  const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url");
  const bearer = subscription ? `fixture.${claims}.fixture` : "fixture-provider-token";
  if (subscription) {
    await writeFile(join(directory, "auth.json"), JSON.stringify({
      "openai-codex": { type: "oauth", access: bearer, refresh: "fixture-refresh", expires: Date.now() - 1_000 },
    }), { mode: 0o600 });
  } else await writeFile(token, bearer, { mode: 0o600 });
  const broker = await loadModelBroker(directory, {
    PIKA_DEVICE_MODEL_CONFIG_FILE: config,
    ...(subscription ? { PIKA_DEVICE_SUBSCRIPTION_DIR: directory } : { PIKA_DEVICE_MODEL_TOKEN_FILE: token }),
  });
  const finding = { file: "src/settings.rs", line: 2, severity: "warning", evidence: "// TODO check failed saves",
    message: "Check failed saves before returning success." };
  const upstream = t.mock.method(globalThis, "fetch", async (url: URL | string, options: RequestInit) => {
    if (subscription && String(url) === "https://auth.openai.com/oauth/token") {
      assert.match(String(options.body), /(?:^|&)refresh_token=fixture-refresh(?:&|$)/);
      return Response.json({ access_token: bearer, refresh_token: "fixture-rotated-refresh", expires_in: 3_600 });
    }
    assert.equal(String(url), endpoint);
    const headers = new Headers(options.headers);
    assert.equal(headers.get("authorization"), `Bearer ${bearer}`);
    assert.equal(headers.get("chatgpt-account-id"), subscription ? "fixture-account" : null);
    const body = JSON.parse(String(options.body));
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.ok(body.max_output_tokens <= 512);
    assert.ok(body.tools.some((tool: { name: string }) => tool.name === "read_patch"));
    const results = body.input.filter((item: { type: string }) => item.type === "function_call_output");
    const turn = results.length;
    if (turn === 1) assert.match(JSON.stringify(results[0]), /TODO check failed saves/);
    const name = turn === 0 ? "read_patch" : "submit_review";
    const item = turn < 2 ? {
      id: `fc_${turn}`, call_id: `call_${turn}`, type: "function_call", name,
      arguments: JSON.stringify(turn === 0 ? {} : { findings: [finding] }), status: "completed",
    } : { id: "msg_done", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "Review finished.", annotations: [] }] };
    const response = { id: `resp_${turn}`, status: "in_progress", output: [], model: body.model };
    const events = [
      { type: "response.created", response },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress",
        ...(turn < 2 ? { arguments: "" } : { content: [] }) } },
      turn < 2 ? { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments }
        : { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: "Review finished." },
      { type: "response.output_item.done", output_index: 0, item },
      { type: subscription ? "response.done" : "response.completed", response: { ...response, status: "completed", output: [item],
        usage: { input_tokens: 30, output_tokens: 4, input_tokens_details: { cached_tokens: 5 }, total_tokens: 34 } } },
    ];
    const stream = new ReadableStream({ start(controller) {
      const bytes = Buffer.from(events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""));
      for (let i = 0; i < bytes.length; i += 17) controller.enqueue(bytes.subarray(i, i + 17));
      controller.close();
    } });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const job = { id: `review-workflow-${"a".repeat(64)}correctness`, project: "fixture", profile: "correctness" };
  if (subscription) {
    const other = broker.forLease({ job: { ...job, project: "other" }, key: {} },
      async () => assert.fail("Unauthorized project attempted model accounting"));
    assert.equal((await other.request({}, AbortSignal.timeout(1_000))).status, 403);
    assert.equal(upstream.mock.callCount(), 0);
  }
  const checkpoints = new Map<string, { generation: number; bodyBase64: string }>();
  let settlements = 0;
  for (const generation of [1, 2]) {
    const key = { job: job.id, generation, device: "device", worker: "worker" };
    const bridge = broker.forLease({ job, key }, async (path, body) => {
      if (path.endsWith("/settlement")) {
        assert.deepEqual(body.usage, { input: 25, output: 4, cacheRead: 5, cacheWrite: 0 });
        settlements++;
      }
      if (path.startsWith("model-checkpoints/")) checkpoints.set(path, { generation, bodyBase64: body.bodyBase64 });
      return 204;
    }, async (path) => checkpoints.has(path) ? { status: 200, body: checkpoints.get(path) } : { status: 404 });
    const incoming = new PassThrough();
    const outgoing = new PassThrough();
    const exchange = exchangeModelFrames({ stdin: incoming, stdout: outgoing }, bridge, AbortSignal.timeout(5_000), 64_000,
      () => assert.fail("The fixture rejected the model budget")).catch((error) => {
      incoming.destroy(error);
      throw error;
    });
    const reviewer = (async () => {
      const modelPipe = await openModelPipe(incoming, outgoing);
      assert.equal(modelPipe.model.api, "openai-responses");
      try {
        const result = await runDeviceReview(JSON.stringify(request), "correctness", undefined, modelPipe);
        await writeFrame(outgoing, result);
        return result;
      } finally {
        outgoing.end();
        modelPipe.close();
      }
    })();
    const [result, output] = await Promise.all([reviewer, exchange]);
    assert.deepEqual(JSON.parse(output.stdout).report, result.report);
    assert.deepEqual(result.report.findings, [finding]);
    assert.equal(upstream.mock.callCount(), subscription ? 4 : 3);
    assert.equal(settlements, 3);
    assert.equal(checkpoints.size, 3);
  }
  if (subscription) {
    const authorization = JSON.parse(await readFile(join(directory, "auth.json"), "utf8"));
    assert.equal(authorization["openai-codex"].refresh, "fixture-rotated-refresh");
  }
});

test("the Device reviewer records a private conversation only after a valid report", async () => {
  const saved: ReviewTranscriptArchive[] = [];
  const reply = "Private reviewer response.";
  const pipe = reviewModel((messages) => {
    const results = messages.filter(({ role }) => role === "tool");
    if (results.length === 0) return { name: "read_patch", arguments: {} };
    if (results.length === 1) return { name: "submit_review", arguments: { findings: [] } };
  }, reply);
  const result = await runDeviceReview(JSON.stringify(request), "correctness", undefined, {
    ...pipe,
    async saveReviewTranscript(value) { saved.push(value); },
  });
  assert.deepEqual(saved, [{
    sessionId: result.sessionId,
    transcript: {
      version: 1,
      messages: [{ role: "user", text: request.prompt }, { role: "assistant", text: reply }],
    },
  }]);
  assert.equal(JSON.stringify(result).includes(reply), false);
  await assert.rejects(runDeviceReview(JSON.stringify(request), "correctness", undefined, {
    ...reviewModel(() => undefined, reply),
    async saveReviewTranscript() { assert.fail("Pi returned no report"); },
  }), /did not submit a review report/);
});

test("a bounded reviewer transcript preserves the opening request and recent plain text", () => {
  const oldReply = { role: "assistant", text: "옛".repeat(24_000) } satisfies ReviewTranscriptArchive["transcript"]["messages"][number];
  const oldReplies = Array.from({ length: 256 }, () => oldReply);
  const { transcript } = projectReviewTranscript({
    sessionId: "12345678-1234-4234-abcd-123456789abc",
    messages: [
      { role: "user", text: request.prompt }, ...oldReplies,
      { role: "assistant", text: "tool metadata", toolCallId: "call_read" },
      { role: "tool", text: "source file contents" },
      { role: "assistant", text: "Recent reply." },
    ],
  });
  assert.equal(transcript.truncated, true);
  assert.deepEqual(transcript.messages[0], { role: "user", text: request.prompt });
  assert.deepEqual(transcript.messages.at(-1), { role: "assistant", text: "Recent reply." });
  assert.ok(Buffer.byteLength(JSON.stringify(transcript)) <= 128 * 1024);
  assert.ok(transcript.messages.every(({ text }) =>
    !text.includes("tool metadata") && !text.includes("source file contents") && !text.includes("\uFFFD") &&
    Buffer.byteLength(text) <= 24 * 1024));
});

test("a failed reviewer preserves plain turns without retaining tool contents or provider errors", async () => {
  const saved: ReviewTranscriptArchive[] = [];
  async function capture(value: ReviewTranscriptArchive) { saved.push(value); }
  const reply = "I could not finish the review.";
  const pipe = reviewModel((messages) => {
    if (!messages.some(({ role }) => role === "tool")) return { name: "read_patch", arguments: {} };
  }, reply);
  const artifact = JSON.stringify(request);
  await assert.rejects(runDeviceReview(artifact, "correctness", undefined, {
    ...pipe,
    async saveReviewTranscript() { assert.fail("failed review cannot publish a successful archive"); },
    saveFailedReviewTranscript: capture,
  }), /did not submit a review report/);
  assert.deepEqual(saved[0].transcript.messages, [
    { role: "user", text: request.prompt }, { role: "assistant", text: reply },
  ]);
  await assert.rejects(runDeviceReview(artifact, "correctness", undefined, {
    ...pipe,
    async fetch() { return Response.json({ error: { message: "provider-error-private-marker" } }, { status: 400 }); },
    saveFailedReviewTranscript: capture,
  }));
  assert.deepEqual(saved[1].transcript.messages, [{ role: "user", text: request.prompt }]);
  assert.ok(saved.every(({ sessionId }) => /^[a-f0-9-]{36}$/.test(sessionId)));
  assert.ok(!JSON.stringify(saved).includes("provider-error-private-marker"));
  await assert.rejects(runDeviceReview(artifact, "correctness", undefined, {
    ...pipe,
    async saveFailedReviewTranscript() { throw new Error("archive-rejected-private-marker"); },
  }), /did not submit a review report/);
});

test("a source-only transcript keeps only trusted user text", () => {
  const { transcript } = projectReviewTranscript({
    sessionId: "12345678-1234-4234-abcd-123456789abc",
    messages: [
      { role: "user", text: request.prompt },
      { role: "tool", text: "source-private-marker" },
      { role: "assistant", text: "The source says source-private-marker." },
    ],
  }, "user");
  assert.deepEqual(transcript.messages, [{ role: "user", text: request.prompt }]);
});

test("the Device reviewer accepts an empty provider report after rejecting an unsupported finding", async () => {
  const pipe = reviewModel((messages) => {
    const results = messages.filter(({ role }) => role === "tool");
    if (results.length === 0) return { name: "read_patch", arguments: {} };
    if (results.length === 1) return { name: "submit_review", arguments: { findings: [{
      file: "src/settings.rs", line: 2, severity: "error", evidence: "fabricated evidence",
      message: "Unsupported finding.",
    }] } };
    if (results.length === 2) return { name: "submit_review", arguments: { findings: [] } };
  });
  const result = await runDeviceReview(JSON.stringify(request), "correctness", undefined, pipe);
  assert.deepEqual(result.toolCalls, [
    { name: "read_patch", ok: true }, { name: "submit_review", ok: false }, { name: "submit_review", ok: true },
  ]);
  assert.deepEqual(result.report.findings, []);
});

test("the Device requires each criterion and verifies cited changed lines", async () => {
  const longPath = "src/" + "한".repeat(341) + ".rs";
  const diff = patch + "\n" + patch.replaceAll("src/settings.rs", longPath);
  const criteria = [
    { id: "criterion-1", criterion: "Identify any unfinished save behavior." },
    { id: "criterion-2", criterion: "Confirm regression tests ran successfully." },
  ];
  const failure = {
    criterionId: "criterion-1", status: "failed", reason: "The failed-save handling remains a TODO.",
    evidence: { file: "src/settings.rs", line: 2, excerpt: "TODO check failed saves" },
  };
  const unverified = {
    criterionId: "criterion-2", status: "unverified", reason: "The patch cannot establish that regression tests ran.",
  };
  const submissions = [
    { findings: [], assessments: [failure, { ...unverified, criterionId: "criterion-1" }] },
    { findings: [], assessments: [{ ...failure, evidence: { ...failure.evidence, line: 1 } }, unverified] },
    { findings: [], assessments: [{ ...failure, evidence: { ...failure.evidence, file: longPath } }, unverified] },
    { findings: [], assessments: [failure, unverified] },
  ];
  const pipe = reviewModel((messages) => {
    const user = messages.find(({ role }) => role === "user");
    assert.ok(user?.role === "user");
    assert.deepEqual(JSON.parse(user.content[0].text), { prompt: request.prompt, criteria });
    const calls = messages.filter(({ role }) => role === "tool").length;
    if (calls === 0) return { name: "read_patch", arguments: {} };
    const submission = submissions[calls - 1];
    if (submission) return { name: "submit_review", arguments: submission };
  });
  const result = await runDeviceReview(JSON.stringify({ ...request, patch: diff, criteria }), "correctness", undefined, pipe);
  assert.deepEqual(result.report.assessments, [failure, unverified]);
  assert.deepEqual(result.toolCalls, [
    { name: "read_patch", ok: true },
    { name: "submit_review", ok: false },
    { name: "submit_review", ok: false },
    { name: "submit_review", ok: false },
    { name: "submit_review", ok: true },
  ]);
});

test("the Device reviewer reads a multi-page diff before accepting a removed-line citation", async () => {
  const diff = [
    'diff --git "a/\\303\\251.txt" "b/\\303\\251.txt"',
    '--- "a/\\303\\251.txt"',
    '+++ "b/\\303\\251.txt"',
    "@@ -10,2 +10 @@",
    " " + "한".repeat(2_600),
    "-guardFailedSave()",
    "",
  ].join("\n");
  const finding = { file: "é.txt", line: 11, severity: "warning", evidence: "guardFailedSave()",
    message: "Failed writes now leave callers without an error." };
  const pipe = reviewModel((messages) => {
    const results = messages.filter(({ role }) => role === "tool");
    if (results.length === 0) return { name: "read_patch", arguments: {} };
    const firstPage = JSON.parse(results[0].content);
    assert.ok(Number.isInteger(firstPage.nextCursor));
    assert.ok(Buffer.byteLength(firstPage.diff) <= 8_192);
    if (results.length === 1) return { name: "submit_review", arguments: { findings: [] } };
    if (results.length === 2) return { name: "read_patch", arguments: { cursor: firstPage.nextCursor } };
    const secondPage = JSON.parse(results[2].content);
    assert.equal(firstPage.diff + secondPage.diff, diff);
    assert.equal(secondPage.nextCursor, null);
    if (results.length === 3) return { name: "submit_review", arguments: { findings: [finding] } };
  });
  const result = await runDeviceReview(JSON.stringify({ ...request, patch: diff }), "correctness", undefined, pipe);
  assert.deepEqual(result.report.findings, [finding]);
  assert.deepEqual(result.toolCalls, [
    { name: "read_patch", ok: true }, { name: "submit_review", ok: false },
    { name: "read_patch", ok: true }, { name: "submit_review", ok: true },
  ]);
  for (const event of result.toolEvents.filter(({ name }) => name === "read_patch")) {
    assert.doesNotMatch(JSON.stringify(event.response), /guardFailedSave|한/);
  }
});

test("the Device runner refuses a different role, profile, or unbound patch", async () => {
  for (const change of [
    { role: "orchestrator" },
    { profile: "tests" },
    { revision: "main" },
    { patch: undefined },
  ]) {
    await assert.rejects(runDeviceReview(JSON.stringify({ ...request, ...change }), "correctness"),
      /Device review/);
  }
});

test("the live Device reviewer reads paged snapshot text and cannot read an undeclared path", async (t) => {
  const text = "\uFEFF" + "한".repeat(3_000) + "\nconst snapshotOnly = 12;\n";
  const files = [
    { path: "src/defaults.rs", mode: "100644", contentBase64: Buffer.from(text).toString("base64") },
    { path: "bin/data", mode: "100755", contentBase64: "w6kA" },
    { path: "bin/invalid", mode: "100644", contentBase64: "/w==" },
    { path: "external", mode: "120000", contentBase64: Buffer.from("/etc/passwd").toString("base64") },
    { path: "vendor/module", mode: "160000", objectId: "b".repeat(40) },
  ];
  const { path, digest } = await stageSnapshot(t, { version: 1, revision, files });
  const artifact = JSON.stringify({ ...request, sourceSnapshotSha256: digest });
  const model = reviewModel((messages, tools) => {
    assert.deepEqual(tools.sort(), ["read", "read_patch", "read_source", "submit_review"]);
    const results = messages.filter(({ role }) => role === "tool");
    switch (results.length) {
      case 0:
        return { name: "read_patch", arguments: {} };
      case 1:
        assert.deepEqual(JSON.parse(results[0].content), { diff: patch, nextCursor: null });
        return { name: "read_source", arguments: {} };
      case 2: {
        const listing = JSON.parse(results[1].content);
        assert.equal(listing.nextCursor, null);
        assert.deepEqual(listing.entries.trimEnd().split("\n").map((line: string) => JSON.parse(line).path),
          files.map((file) => file.path));
        return { name: "read_source", arguments: { path: "src/defaults.rs" } };
      }
      case 3: {
        const first = JSON.parse(results[2].content);
        assert.equal(first.kind, "text");
        assert.ok(first.nextCursor > 0);
        assert.equal(first.nextCursor, Buffer.byteLength(first.text));
        return { name: "read_source", arguments: { path: "src/defaults.rs", cursor: first.nextCursor } };
      }
      case 4: {
        const first = JSON.parse(results[2].content);
        const last = JSON.parse(results[3].content);
        assert.equal(first.text + last.text, text);
        assert.equal(last.nextCursor, null);
        return { name: "read_source", arguments: { path: "external" } };
      }
      case 5:
        assert.deepEqual(JSON.parse(results[4].content), {
          kind: "symlink", mode: "120000", sizeBytes: 11, nextCursor: null,
        });
        return { name: "read_source", arguments: { path: "bin/data" } };
      case 6:
        assert.deepEqual(JSON.parse(results[5].content), {
          kind: "binary", mode: "100755", sizeBytes: 3, nextCursor: null,
        });
        return { name: "read_source", arguments: { path: "bin/invalid" } };
      case 7:
        assert.deepEqual(JSON.parse(results[6].content), {
          kind: "binary", mode: "100644", sizeBytes: 1, nextCursor: null,
        });
        return { name: "read_source", arguments: { path: "vendor/module" } };
      case 8:
        assert.deepEqual(JSON.parse(results[7].content), {
          kind: "gitlink", mode: "160000", objectId: files.at(-1)?.objectId, nextCursor: null,
        });
        return { name: "read_source", arguments: { path: "external/passwd" } };
      case 9:
        assert.match(results[8].content, /absent from the declared source snapshot/);
        return { name: "read_source", arguments: { path: "src/defaults.rs", cursor: 1 } };
      case 10:
        assert.match(results[9].content, /UTF-8 byte boundary/);
        return { name: "submit_review", arguments: { findings: [{
          file: "src/defaults.rs", line: 2, severity: "warning", evidence: "const snapshotOnly = 12;",
          message: "A finding grounded only in source.",
        }] } };
      case 11:
        assert.match(results[10].content, /must cite an excerpt from that added or removed line/);
        return { name: "submit_review", arguments: { findings: [] } };
    }
  });
  const result = await runDeviceReview(artifact, "correctness", undefined, model, path);
  assert.equal(result.sourceSnapshotSha256, digest);
  assert.equal(result.toolEvents.findLast(({ name }) => name === "read_source")?.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /snapshotOnly|한|\/etc\/passwd/);
});

test("the Device reviews only pinned text with exact source paging and citation checks", async (t) => {
  const file = "src/설정.rs";
  const privateSource = "This source text must stay out of the public result.";
  const excerpt = "const retry = false;";
  const text = `${privateSource}\r\n${"한".repeat(3_000)}\r\n${excerpt}\r\n`;
  const { path, digest } = await stageSnapshot(t, { version: 1, revision, files: [
    { path: file, mode: "100644", contentBase64: Buffer.from(text).toString("base64") },
    { path: "link", mode: "120000", contentBase64: Buffer.from(excerpt).toString("base64") },
  ] });
  const criteria = [{ id: "criterion-1", criterion: "Verify retry behavior." }];
  const artifact = { ...request, sourceOnly: true, patch: undefined, sourceSnapshotSha256: digest, criteria };
  const finding = { file, line: 3, evidence: excerpt, message: "Retry is disabled on failure.", severity: "warning" };
  const assessment = {
    criterionId: "criterion-1", status: "failed", reason: "The flag disables retry.", evidence: { file, line: 3, excerpt },
  };
  const model = reviewModel((messages, tools) => {
    assert.deepEqual(tools.sort(), ["read", "read_source", "submit_review"]);
    const user = messages.find(({ role }) => role === "user");
    assert.ok(user?.role === "user");
    assert.deepEqual(JSON.parse(user.content[0].text), { prompt: request.prompt, criteria, sourceOnly: true });
    const results = messages.filter(({ role }) => role === "tool");
    switch (results.length) {
      case 0: return { name: "submit_review", arguments: { findings: [finding], assessments: [assessment] } };
      case 1:
        assert.match(results[0].content, /Read the pinned source/);
        return { name: "read_source", arguments: {} };
      case 2:
        assert.deepEqual(JSON.parse(results[1].content).entries.trimEnd().split("\n").map((line: string) => JSON.parse(line).path),
          [file, "link"]);
        return { name: "read_source", arguments: { path: file, cursor: 1 } };
      case 3:
        assert.match(results[2].content, /Use the next source cursor/);
        return { name: "read_source", arguments: { path: file } };
      case 4: {
        const first = JSON.parse(results[3].content);
        assert.equal(first.startLine, 1);
        assert.equal(first.nextCursor, Buffer.byteLength(first.text));
        return { name: "read_source", arguments: { path: file, cursor: first.nextCursor } };
      }
      case 5: {
        const last = JSON.parse(results[4].content);
        assert.equal(last.startLine, 2);
        assert.equal(last.nextCursor, null);
        assert.equal(JSON.parse(results[3].content).text + last.text, text);
        return { name: "submit_review", arguments: { findings: [{ ...finding, line: 2 }], assessments: [assessment] } };
      }
      case 6:
        assert.match(results[5].content, /exact excerpt from its pinned source line/);
        return { name: "submit_review", arguments: { findings: [], assessments: [
          { ...assessment, evidence: { file: "link", line: 1, excerpt } },
        ] } };
      case 7:
        assert.match(results[6].content, /criterion must cite an exact excerpt/);
        return { name: "submit_review", arguments: { findings: [finding], assessments: [assessment] } };
    }
  }, `The model copied: ${privateSource}`);
  const archives: ReviewTranscriptArchive[] = [];
  const reviewed = await runDeviceReview(JSON.stringify(artifact), "correctness", undefined, {
    ...model,
    async saveReviewTranscript(archive) { archives.push(archive); },
  }, path);
  assert.deepEqual(reviewed.report, {
    profile: "correctness", evidence: [{ file, line: 3, evidence: excerpt }], findings: [finding], assessments: [assessment],
  });
  assert.equal(reviewed.sourceSnapshotSha256, digest);
  assert.doesNotMatch(JSON.stringify(reviewed), /This source text|한{10}/);
  assert.deepEqual(archives, [{
    sessionId: reviewed.sessionId,
    transcript: {
      version: 1,
      messages: [{ role: "user", text: JSON.stringify({ prompt: request.prompt, criteria, sourceOnly: true }) }],
    },
  }]);
});

test("snapshot-only review artifacts are Device-scoped and fixture workers use source tools", async (t) => {
  const { path, digest } = await stageSnapshot(t, { version: 1, revision, files: [] });
  const worker = { ...request, sourceOnly: true, patch: undefined, sourceSnapshotSha256: digest };
  assert.throws(() => parseRequest(worker), /assigned Device review/);
  for (const invalid of [
    { patch },
    { sourceSnapshotSha256: undefined },
    { sourceSnapshotSha256: "c".repeat(64) },
    { sourceOnly: false, patch },
  ]) {
    await assert.rejects(runDeviceReview(JSON.stringify({ ...worker, ...invalid }), "correctness", undefined, undefined, path),
      /snapshot-only|pinned source snapshot|SHA-256 mismatch/);
  }
  await assert.rejects(runDeviceReview(JSON.stringify(worker), "correctness"), /staged source snapshot/);
  const criteria = [{ id: "criterion-1", criterion: "Verify behavior." }];
  const reviewed = await runDeviceReview(JSON.stringify({ ...worker, criteria }), "correctness", undefined, undefined, path);
  assert.deepEqual(reviewed.toolCalls, [{ name: "read_source", ok: true }, { name: "submit_review", ok: true }]);
  assert.deepEqual(reviewed.report.findings, []);
  assert.equal(reviewed.report.assessments?.[0].status, "unverified");

  const lead = { ...plan, sourceOnly: true, workflow: "review", structuredBriefs: true, proposeCriteria: true };
  const planned = await runDeviceReviewLead(JSON.stringify(lead));
  assert.match(JSON.stringify(planned.actions), /pinned source/);
  assert.doesNotMatch(JSON.stringify(planned.actions), /patch/);
  await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...lead, sourceSnapshotSha256: digest }), undefined, undefined, path),
    /unexpected source snapshot/);
});

test("the Device rejects missing, unsolicited, mismatched, and invalid source snapshots", async (t) => {
  const valid = { version: 1, revision, files: [] };
  const { path, digest } = await stageSnapshot(t, valid);
  const run = (declaration: object, stagedPath?: string) =>
    runDeviceReview(JSON.stringify({ ...request, ...declaration }), "correctness", undefined, undefined, stagedPath);
  await assert.rejects(run({ sourceSnapshotSha256: digest }), /requires a staged source snapshot/);
  await assert.rejects(run({}, path), /unexpected staged source snapshot/);
  await assert.rejects(run({ sourceSnapshotSha256: "b".repeat(64) }, path), /snapshot SHA-256 mismatch/);
  await assert.rejects(run({ sourceSnapshotSha256: "not-a-digest" }, path), /source snapshot SHA-256/);
  const linked = join(dirname(path), "link.json");
  await symlink(path, linked);
  await assert.rejects(run({ sourceSnapshotSha256: digest }, linked), /read the staged source snapshot/);
  for (const snapshot of [
    { ...valid, revision: "b".repeat(40) },
    { ...valid, files: [{ path: "../secret", mode: "100644", contentBase64: "" }] },
    { ...valid, files: [{ path: "secret", mode: "100644", contentBase64: "YQ" }] },
    { ...valid, files: [{ path: "secret", mode: "100644", contentBase64: "", objectId: revision }] },
    { ...valid, files: Array(2).fill({ path: "secret", mode: "100644", contentBase64: "" }) },
    { ...valid, files: [
      { path: "src", mode: "120000", contentBase64: "YQ==" },
      { path: "src-other", mode: "100644", contentBase64: "" },
      { path: "src/file", mode: "100644", contentBase64: "" },
    ] },
    { ...valid, files: [{ path: "vendor", mode: "160000", objectId: "a".repeat(64) }] },
  ]) {
    const invalid = await stageSnapshot(t, snapshot);
    await assert.rejects(run({ sourceSnapshotSha256: invalid.digest }, invalid.path), /Invalid source snapshot/);
  }
  const fixture = await run({ sourceSnapshotSha256: digest }, path);
  assert.equal(fixture.sourceSnapshotSha256, digest);
  assert.deepEqual(fixture.toolCalls, [{ name: "review_patch", ok: true }]);
});

test("manifest pages preserve complete UTF-8 file metadata across page boundaries", async (t) => {
  const files = [
    { path: "src/" + "한".repeat(80), mode: "100644", contentBase64: "" },
    { path: "another", mode: "100644", contentBase64: "" },
  ];
  const { path, digest } = await stageSnapshot(t, { version: 1, revision, files });
  const snapshot = await loadSourceSnapshot(path, digest, revision);
  let cursor: number | null = 0;
  let entries = "";
  while (cursor !== null) {
    const page = snapshot.list(cursor, 64);
    assert.equal(page.bytesRead, Buffer.byteLength(page.entries));
    assert.ok(page.bytesRead > 0 && page.bytesRead <= 64);
    if (page.nextCursor !== null) assert.equal(page.nextCursor, cursor + page.bytesRead);
    entries += page.entries;
    cursor = page.nextCursor;
  }
  assert.deepEqual(entries.trimEnd().split("\n").map((line) => JSON.parse(line)),
    files.map(({ path, mode }) => ({ path, mode, sizeBytes: 0 })));
});

async function stageSnapshot(t: TestContext, snapshot: object) {
  const directory = await mkdtemp(join(tmpdir(), "pika-pi-source-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "source.json");
  const bytes = JSON.stringify(snapshot);
  await writeFile(path, bytes, { mode: 0o400 });
  return { path, digest: createHash("sha256").update(bytes).digest("hex") };
}

test("the Device lead synthesizes the successful report and keeps its severity", async () => {
  const finding = { file: "src/settings.rs", line: 2, evidence: "// TODO", message: "Unresolved behavior", severity: "warning" };
  const artifact = {
    version: 1, role: "orchestrator", command: "review", phase: "synthesize", revision,
    prompt: "Review the patch.", failedProfiles: ["tests"],
    reports: [{ profile: "correctness", evidence: [], findings: [finding] }],
  };
  const result = await runDeviceReviewLead(JSON.stringify(artifact));
  assert.deepEqual(result.actions, [{ type: "finalize", findings: [finding] }]);
  const criterionResults = [{
    id: "criterion-1", criterion: "Confirm failed writes are handled.", status: "failed",
    reason: "Handling remains unresolved.",
    evidence: [{ file: "src/settings.rs", line: 2, excerpt: "// TODO", slot: "correctness" }],
  }];
  const reviewed = await runDeviceReviewLead(JSON.stringify({ ...artifact, criterionResults }), undefined, reviewModel((messages) => {
    const user = messages.find(({ role }) => role === "user");
    assert.ok(user?.role === "user");
    assert.deepEqual(JSON.parse(user.content[0].text).criterionResults, criterionResults);
    if (!messages.some(({ role }) => role === "tool")) return { name: "finalize", arguments: { findings: [finding] } };
  }));
  assert.deepEqual(reviewed.actions, result.actions);
});

const plan = { version: 1, role: "orchestrator", command: "review", phase: "plan", revision, prompt: "Plan this review." };

test("a Device lead restores the same Pi conversation through clarification and synthesis", async () => {
  const snapshots: ReviewSessionSnapshot[] = [];
  const saveReviewSession = async (snapshot: ReviewSessionSnapshot) => { snapshots.push(snapshot); };
  const workflow = "review";
  const workers = [{ slot: "behavior", agent: "correctness" }];
  const planRequest = { ...plan, workflow, workers, structuredBriefs: true, allowClarification: true };
  const marker = "This assistant message exists only in the saved Pi conversation.";
  const initialPipe = { ...reviewModel((messages) => !messages.some(({ role }) => role === "tool")
    ? { name: "ask", arguments: { question: "Should we retry?", reason: "The desired behavior changes." } }
    : undefined, marker), reviewSession: null, saveReviewSession };
  const initial = await runDeviceReviewLead(JSON.stringify(planRequest), undefined, initialPipe);
  assert.equal(initial.actions[0].type, "ask");
  const [asked] = snapshots;
  assert.ok(asked);
  assert.equal(asked.sessionId, initial.sessionId);
  assert.doesNotMatch(JSON.stringify(initial), /exists only in the saved/);

  const resumed = await runDeviceReviewLead(JSON.stringify({ ...planRequest, prompt: "Retry once." }), undefined, {
    ...reviewModel((messages) => {
      assert.ok(messages.some(({ role, content }) => role === "assistant" && content === marker));
      return messages.filter(({ role }) => role === "tool").length === 1 ? { name: "swarm", arguments: { workflow, workers: [{
        slot: "behavior", scope: "Check retries.", evidence: "Return the changed line.", verification: "Read the diff.",
      }] } } : undefined;
    }),
    reviewSession: asked, saveReviewSession,
  });
  assert.equal(resumed.sessionId, initial.sessionId);
  assert.equal(resumed.usage.modelCalls, 2);
  assert.equal(resumed.actions[0].type, "swarm");
  const planned = snapshots[1];
  assert.ok(planned);
  assert.equal(planned.sessionId, initial.sessionId);
  const previousEntries = JSON.parse(Buffer.from(asked.bodyBase64, "base64").toString("utf8")).entries;
  const resumedEntries = JSON.parse(Buffer.from(planned.bodyBase64, "base64").toString("utf8")).entries;
  assert.deepEqual(resumedEntries.slice(1, previousEntries.length), previousEntries.slice(1));

  const synthesized = await runDeviceReviewLead(JSON.stringify({
    ...planRequest, phase: "synthesize", prompt: "Summarize.", structuredBriefs: undefined, allowClarification: undefined,
    reports: [{ slot: "behavior", profile: "correctness", evidence: [], findings: [] }], failedSlots: [],
  }), undefined, {
    ...reviewModel((messages, tools) => {
      assert.ok(messages.some(({ role, content }) => role === "assistant" && content === marker));
      assert.deepEqual(tools.sort(), ["finalize", "read"]);
      return messages.filter(({ role }) => role === "tool").length === 2
        ? { name: "finalize", arguments: { findings: [] } } : undefined;
    }),
    reviewSession: planned, saveReviewSession,
  });
  assert.equal(synthesized.sessionId, initial.sessionId);
  assert.equal(synthesized.usage.modelCalls, 2);
  assert.deepEqual(synthesized.actions, [{ type: "finalize", findings: [] }]);
  assert.equal(snapshots.length, 3);
  assert.doesNotMatch(JSON.stringify(synthesized), /exists only in the saved/);
});

test("a Device lead waits and continues in the same Pi conversation after child and deadline events", async () => {
  let checkpoint: ReviewSessionSnapshot | null = null;
  const saveReviewSession = async (snapshot: ReviewSessionSnapshot) => { checkpoint = snapshot; };
  const workflow = "review";
  const workers = [{ slot: "behavior", agent: "correctness" }, { slot: "coverage", agent: "tests" }];
  const assignments = workers.map(({ slot }) => ({ slot, scope: "Inspect the assigned behavior and cite the changed line." }));
  const marker = "The lead remembers its earlier review plan.";
  const wait = { afterCursor: 0, slot: "behavior", timeoutMs: 60_000 };
  const planned = await runDeviceReviewLead(JSON.stringify({ ...plan, workflow, workers, waitCursor: 0 }), undefined, {
    ...reviewModel((messages, tools) => {
      assert.deepEqual(tools.sort(), ["read", "swarm"]);
      const attempted = messages.filter(({ role }) => role === "tool").length;
      const conditions = [
        { afterCursor: 0 },
        { afterCursor: 1, slot: "behavior" },
        { afterCursor: 0, slot: "unassigned" },
        { afterCursor: 0, timeoutMs: 0 },
        { afterCursor: 0, timeoutMs: 86_400_001 },
        wait,
      ];
      if (attempted < conditions.length) {
        return { name: "swarm", arguments: { workflow, workers: assignments, wait: conditions[attempted] } };
      }
    }, marker),
    reviewSession: checkpoint, saveReviewSession,
  });
  assert.deepEqual(planned.actions, [{ type: "swarm", workflow, workers: assignments, wait }]);
  assert.deepEqual(planned.toolCalls.map(({ ok }) => ok), [false, false, false, false, false, true]);
  assert.equal(planned.usage.modelCalls, 7);

  const completed = [
    { slot: "behavior", state: "succeeded", cursor: 1 },
    { slot: "coverage", state: "succeeded", cursor: 2 },
  ];
  const child = {
    kind: "child_result", ...completed[0],
    report: { profile: "correctness", evidence: [], findings: [] },
  };
  const wakeArtifact = { ...plan, phase: "wake", workflow, workers, completed, prompt: "Resume this review." };
  const runWake = (event: object, waitCursor: number, actions: { name: string; arguments: object }[], mayWait = true) =>
    runDeviceReviewLead(JSON.stringify({ ...wakeArtifact, event, waitCursor, mayWait }), undefined, {
      ...reviewModel((messages, tools) => {
        assert.ok(messages.some(({ role, content }) => role === "assistant" && content === marker));
        assert.deepEqual(tools.sort(), ["continue_review", "read", ...(mayWait ? ["wait"] : [])]);
        const lastUser = messages.findLastIndex(({ role }) => role === "user");
        const user = messages[lastUser];
        assert.ok(user?.role === "user");
        assert.deepEqual(JSON.parse(user.content[0].text), {
          prompt: wakeArtifact.prompt, workflow, workers, event, completed, waitCursor, mayWait,
        });
        return actions[messages.slice(lastUser + 1).filter(({ role }) => role === "tool").length];
      }),
      reviewSession: checkpoint, saveReviewSession,
    });

  const waitingForBufferedWorker = await runWake(child, 1, [
    { name: "wait", arguments: { afterCursor: 1, slot: "behavior" } },
    { name: "wait", arguments: { afterCursor: 1, slot: "coverage" } },
  ]);
  assert.deepEqual(waitingForBufferedWorker.actions, [{ type: "wait", afterCursor: 1, slot: "coverage" }]);
  assert.deepEqual(waitingForBufferedWorker.toolCalls.map(({ ok }) => ok), [false, true]);
  assert.equal(waitingForBufferedWorker.sessionId, planned.sessionId);
  assert.equal(waitingForBufferedWorker.usage.modelCalls, 3);

  const waitingForDeadline = await runWake({ kind: "child_result", ...completed[1] }, 2, [
    { name: "wait", arguments: { afterCursor: 2, slot: "coverage", timeoutMs: 250 } },
    { name: "wait", arguments: { afterCursor: 2, timeoutMs: 250 } },
  ]);
  assert.deepEqual(waitingForDeadline.actions, [{ type: "wait", afterCursor: 2, timeoutMs: 250 }]);
  assert.deepEqual(waitingForDeadline.toolCalls.map(({ ok }) => ok), [false, true]);
  assert.equal(waitingForDeadline.sessionId, planned.sessionId);

  const continued = await runWake({ cursor: 3, kind: "deadline" }, 3, [{ name: "continue_review", arguments: {} }], false);
  assert.deepEqual(continued.actions, [{ type: "continue" }]);
  assert.equal(continued.sessionId, planned.sessionId);
  assert.equal(continued.usage.modelCalls, 2);
  assert.doesNotMatch(JSON.stringify(continued), /remembers its earlier review plan/);
});

test("review waits are scoped to assigned Device turns with valid cursors and worker events", async () => {
  const workers = [{ slot: "behavior", agent: "correctness" }, { slot: "coverage", agent: "tests" }];
  const namedPlan = { ...plan, workflow: "review", workers };
  assert.throws(() => parseRequest({ ...namedPlan, waitCursor: 0 }), /assigned Device review plan/);
  await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...namedPlan, waitCursor: 0 })), /requires Pi conversation persistence/);
  assert.equal(parseRequest({ ...plan, workflow: "review", waitCursor: 0 }, { allowReviewSwarm: true }).review?.phase, "plan");
  for (const waitCursor of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...namedPlan, waitCursor })), /coordinator plan/);
  }
  const event = { cursor: 1, kind: "child_result", slot: "behavior", state: "failed" };
  const completed = [{ slot: "behavior", state: "failed", cursor: 1 }];
  const wake = { ...namedPlan, phase: "wake", waitCursor: 1, mayWait: true, completed, event };
  assert.throws(() => parseRequest(wake), /assigned Device review plan/);
  for (const invalid of [
    { waitCursor: 2 },
    { mayWait: undefined },
    { mayWait: "true" },
    { completed: [] },
    { completed: [...completed, ...completed] },
    { completed: [...completed, { slot: "coverage", state: "failed", cursor: 1 }] },
    { completed: [{ ...completed[0], cursor: 0 }] },
    { completed: [{ ...completed[0], cursor: 2 }] },
    { event: { ...event, slot: "other" } },
    { event: { ...event, state: "succeeded" } },
    { event: { ...event, kind: "deadline" } },
    { event: { cursor: 1, kind: "deadline" } },
  ]) {
    await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...wake, ...invalid })), /valid wake inputs/);
  }
  await assert.rejects(runDeviceReviewLead(JSON.stringify(wake)), /requires a restored Pi conversation/);
});

test("the Device rejects malformed and mis-scoped review sessions before a model call", async () => {
  const provider = reviewModel(() => assert.fail("the checkpoint must be rejected before starting the model"));
  const saveReviewSession = async () => assert.fail("the rejected checkpoint must never be saved");
  const sessionId = "01a2327e-7001-7542-97de-16faff6b8b6f";
  const header = { type: "session", version: 3, id: sessionId, cwd: "/pika-review", timestamp: "2026-01-01T00:00:00.000Z" };
  const body = Buffer.from(JSON.stringify({ version: 1, entries: [header, {
    type: "message", id: "disconnected", parentId: "no-such-entry", timestamp: header.timestamp,
    message: { role: "user", content: [], timestamp: 1 },
  }] }));
  const reviewSession = { sessionId, bodyBase64: body.toString("base64"), sha256: createHash("sha256").update(body).digest("hex") };
  await assert.rejects(runDeviceReviewLead(JSON.stringify(plan), undefined, { ...provider, reviewSession, saveReviewSession }),
    /Invalid Device review session checkpoint/);
  await assert.rejects(runDeviceReviewLead(JSON.stringify(plan), undefined, {
    ...provider, reviewSession: { ...reviewSession, sha256: "0".repeat(64) }, saveReviewSession,
  }), /Invalid Device review session checkpoint/);
  await assert.rejects(runDeviceReview(JSON.stringify(request), "correctness", undefined, {
    ...provider, reviewSession: null, saveReviewSession,
  }), /Only the Device review lead/);
});

test("an enabled Device lead records one bounded clarification before delegating", async () => {
  const workers = [{ slot: "behavior", agent: "correctness" }];
  const assignment = { slot: "behavior", scope: "Check failure handling.",
    evidence: "Return the relevant branch.", verification: "Compare it against the expected result." };
  const question = { question: "Should an interrupted write be retried?", reason: "Retry behavior changes the intended outcome.\r\n\tThis needs confirmation." };
  const ask = { name: "ask", arguments: question };
  const swarm = { name: "swarm", arguments: { workflow: "review", workers: [assignment] } };
  const artifact = JSON.stringify({ ...plan, workflow: "review", workers, structuredBriefs: true, allowClarification: true });
  const invalid = [
    { name: "ask", arguments: { ...question, question: " " } },
    { name: "ask", arguments: { ...question, reason: "한".repeat(683) } },
    { name: "ask", arguments: { ...question, question: "Embedded\x00NUL" } },
    { name: "ask", arguments: { ...question, reason: "Embedded\x1fcontrol" } },
  ];
  const responses = [...invalid, ask, swarm, ask];
  const result = await runDeviceReviewLead(artifact, undefined, reviewModel((messages, tools) => {
    assert.deepEqual(tools.sort(), ["ask", "read", "swarm"]);
    return responses[messages.filter(({ role }) => role === "tool").length];
  }));
  assert.deepEqual(result.actions, [{ type: "ask", ...question }]);
  assert.deepEqual(result.toolCalls, responses.map(({ name }, index) => ({ name, ok: index === invalid.length })));
  assert.doesNotMatch(JSON.stringify(result.toolEvents), /interrupted write|Retry behavior/);

  const afterAnswer = [swarm, ask];
  const resumed = await runDeviceReviewLead(artifact, undefined, reviewModel((messages) =>
    afterAnswer[messages.filter(({ role }) => role === "tool").length]));
  assert.deepEqual(resumed.actions, [{ type: "swarm", ...swarm.arguments }]);
  assert.deepEqual(resumed.toolCalls, [{ name: "swarm", ok: true }, { name: "ask", ok: false }]);
});

test("clarification permission requires an assigned Device review plan", async () => {
  assert.throws(() => parseRequest({ ...plan, allowClarification: true }), /assigned Device review plan/);
  await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...plan, allowClarification: true })), /coordinator plan/);
  await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...plan, workflow: "review", allowClarification: "true" })),
    /coordinator plan/);
  await assert.rejects(runDeviceReview(JSON.stringify({ ...request, allowClarification: true }), "correctness"),
    /assigned Device review plan/);
});

test("a structured Central review plan requires and returns each worker's complete brief", async () => {
  const workers = [{ slot: "correctness", agent: "correctness" }];
  const assignment = {
    slot: "correctness",
    scope: "Check the failed save.",
    evidence: "Return the cited failure branch.",
    verification: "Compare the branch against the error handling requirement.",
  };
  const calls = [
    { slot: assignment.slot, scope: assignment.scope },
    { ...assignment, verification: " " },
    assignment,
  ];
  const pipe = reviewModel((messages) => {
    const worker = calls[messages.filter(({ role }) => role === "tool").length];
    if (worker) return { name: "swarm", arguments: { workflow: "strict", workers: [worker] } };
  });
  const artifact = JSON.stringify({ ...plan, workflow: "strict", workers, structuredBriefs: true });
  const result = await runDeviceReviewLead(artifact, undefined, pipe);
  assert.deepEqual(result.actions, [{ type: "swarm", workflow: "strict", workers: [assignment] }]);
  assert.deepEqual(result.toolCalls.map(({ ok }) => ok), [false, false, true]);
});

test("an enabled Device plan proposes bounded and distinct criteria", async () => {
  const workers = [{ slot: "behavior", agent: "correctness" }];
  const assignment = { slot: "behavior", scope: "Check failed saves." };
  const proposed = "Check whether failed saves reach the caller.";
  const artifact = JSON.stringify({ ...plan, workflow: "review", workers, proposeCriteria: true });
  const proposals = [
    [],
    [proposed, " " + proposed],
    ["한".repeat(171)],
    [" " + proposed + "\n"],
  ];
  const pipe = reviewModel((messages) => {
    const criteria = proposals[messages.filter(({ role }) => role === "tool").length];
    if (criteria) return {
      name: "swarm",
      arguments: { workflow: "review", workers: [assignment], proposedCriteria: criteria },
    };
  });
  const result = await runDeviceReviewLead(artifact, undefined, pipe);
  assert.deepEqual(result.actions, [{
    type: "swarm", workflow: "review", workers: [assignment], proposedCriteria: [proposed],
  }]);
  assert.deepEqual(result.toolCalls.map(({ ok }) => ok), [false, false, false, true]);
  const fixture = await runDeviceReviewLead(artifact);
  const [action] = fixture.actions;
  assert.ok(action?.type === "swarm");
  assert.equal(action.proposedCriteria?.length, 1);
});

test("the Device lead requests the assigned swarm exactly once after validating both slots", async () => {
  const workers = [{ slot: "tests", scope: "Check regression coverage." }, { slot: "correctness", scope: "Check failed saves." }];
  const valid = { workflow: "review", workers };
  const calls = [
    { ...valid, project: "another-project" },
    { ...valid, workers: [{ ...workers[0], artifact: "undeclared" }, workers[1]] },
    { ...valid, workflow: "another-workflow" },
    { ...valid, workers: [workers[0], workers[0]] },
    { ...valid, workers: [{ ...workers[0], scope: " " }, workers[1]] },
    { ...valid, workers: [{ ...workers[0], scope: "한".repeat(1_334) }, workers[1]] },
    valid,
    valid,
  ];
  const pipe = reviewModel((messages, tools) => {
    assert.deepEqual(tools.sort(), ["read", "swarm"]);
    assert.deepEqual(messages.find(({ role }) => role === "user")?.content, [{ type: "text", text: plan.prompt }]);
    assert.match(String(messages.find(({ role }) => role === "system")?.content),
      /behavior to inspect, the evidence to return, and a verification procedure/);
    const args = calls[messages.filter(({ role }) => role === "tool").length];
    if (args) return { name: "swarm", arguments: args };
  });
  const artifact = JSON.stringify({ ...plan, workflow: "review" });
  const result = await runDeviceReviewLead(artifact, undefined, pipe);
  assert.equal(result.artifactSha256, createHash("sha256").update(artifact).digest("hex"));
  assert.deepEqual(result.actions, [{ type: "swarm", ...valid }]);
  assert.deepEqual(result.toolCalls, calls.map((_, index) => ({ name: "swarm", ok: index === 6 })));
  assert.equal(result.toolEvents.find(({ ok }) => ok)?.span.parentSpanId, result.span.spanId);
});

test("workflow selection is limited to an assigned Device coordinator plan", async () => {
  assert.throws(() => parseRequest({ ...plan, workflow: "review" }), /assigned Device review plan/);
  await assert.rejects(runDeviceReview(JSON.stringify({ ...request, workflow: "review" }), "correctness"),
    /assigned Device review plan/);
  for (const update of [
    { workflow: "unknown" },
    { workflow: "review", phase: "synthesize" },
    { workflow: "review", phase: "refine" },
  ]) {
    await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...plan, ...update })),
      /coordinator plan|planning or synthesis/);
  }
  const result = await runDeviceReviewLead(JSON.stringify({ ...plan, workflow: "review" }));
  assert.deepEqual(result.toolCalls, [{ name: "swarm", ok: true }]);
});

test("a named Device plan accepts exactly the configured slots, including repeated agents", async () => {
  const workflow = "release.strict";
  const workers = [
    { slot: "coverage", agent: "tests" },
    { slot: "correctness", agent: "correctness" },
    { slot: "compatibility", agent: "correctness" },
  ];
  const assignments = workers.map(({ slot }) => ({ slot, scope: `Check ${slot}.` })).reverse();
  const valid = { workflow, workers: assignments };
  const responses = [
    { ...valid, workflow: "review" },
    { ...valid, workers: assignments.slice(1) },
    { ...valid, workers: [assignments[0], assignments[0], assignments[2]] },
    { ...valid, workers: [{ ...assignments[0], slot: "unassigned" }, ...assignments.slice(1)] },
    valid,
  ];
  const pipe = reviewModel((messages) => {
    const args = responses[messages.filter(({ role }) => role === "tool").length];
    if (args) return { name: "swarm", arguments: args };
  });
  const result = await runDeviceReviewLead(JSON.stringify({ ...plan, workflow, workers }), undefined, pipe);
  assert.deepEqual(result.actions, [{ type: "swarm", ...valid }]);
  assert.deepEqual(result.toolCalls, responses.map((_, index) => ({ name: "swarm", ok: index === 4 })));

  const singleWorker = await runDeviceReviewLead(JSON.stringify({ ...plan, workflow, workers: workers.slice(0, 1) }));
  assert.deepEqual(singleWorker.actions, [{ type: "swarm", workflow, workers: [
    { slot: "coverage", scope: "Check whether the patch includes regression tests." },
  ] }]);
  for (const invalid of [[], [workers[0], workers[0]], [{ slot: "synthesis", agent: "tests" }]]) {
    await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...plan, workflow, workers: invalid })), /assigned workflow/);
  }
});

test("named Device synthesis combines reports by assigned slot and keeps partial results", async () => {
  const finding = { file: "src/settings.rs", line: 2, evidence: "// TODO", message: "Unresolved behavior", severity: "warning" };
  const workers = [
    { slot: "correctness", agent: "correctness" },
    { slot: "compatibility", agent: "correctness" },
    { slot: "coverage", agent: "tests" },
  ];
  const artifact = {
    ...plan, phase: "synthesize", workflow: "release.strict", workers, failedSlots: ["coverage"],
    reports: workers.slice(0, 2).map(({ slot, agent }) => ({ slot, profile: agent, evidence: [], findings: [finding] })),
  };
  const result = await runDeviceReviewLead(JSON.stringify(artifact));
  assert.deepEqual(result.actions, [{ type: "finalize", findings: [finding] }]);
  const criterionResults = [{
    id: "criterion-1", criterion: "Confirm tests ran.", status: "unverified",
    reason: "Patch review cannot verify test execution.", evidence: [],
  }];
  const grounded = await runDeviceReviewLead(JSON.stringify({ ...artifact, criterionResults }), undefined, reviewModel((messages) => {
    const user = messages.find(({ role }) => role === "user");
    assert.ok(user?.role === "user");
    assert.deepEqual(JSON.parse(user.content[0].text).criterionResults, criterionResults);
    if (!messages.some(({ role }) => role === "tool")) return { name: "finalize", arguments: { findings: [finding] } };
  }));
  assert.deepEqual(grounded.actions, result.actions);
  for (const invalid of [
    { failedSlots: [] },
    { failedSlots: ["correctness"] },
    { failedSlots: ["unassigned"] },
    { failedProfiles: ["tests"] },
    { reports: [artifact.reports[0], { ...artifact.reports[1], profile: "tests" }] },
  ]) {
    await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...artifact, ...invalid })), /complete synthesis inputs/);
  }
});

test("grounded Device synthesis finalizes only offered references and required limitations", async () => {
  const workers = [
    { slot: "behavior", agent: "correctness" },
    { slot: "coverage", agent: "tests" },
    { slot: "second-look", agent: "correctness" },
  ];
  const finding = { file: "src/settings.rs", line: 2, evidence: "save();", message: "The result is ignored.", severity: "warning" };
  const nextFinding = { ...finding, line: 4, evidence: "reopen();", message: "Reopening can fail." };
  const disagreeingFinding = { ...finding, message: "A failed write appears to succeed.", severity: "error" };
  const behavior = { slot: "behavior", index: 0 };
  const second = { slot: "behavior", index: 1 };
  const coverage = { slot: "coverage", index: 0 };
  const synthesisEvidence = [
    { ...behavior, finding }, { ...second, finding: nextFinding }, { ...coverage, finding: disagreeingFinding },
  ];
  const limitationsRequired = [
    { kind: "failed_slot", id: "second-look" },
    { kind: "unverified_criterion", id: "criterion-1" },
  ];
  const criterion = {
    id: "criterion-1", criterion: "Verify a retry is performed.", status: "unverified", reason: "The accepted evidence is insufficient.",
    evidence: [],
  };
  const rawReportEvidence = "This otherwise unused source line belongs to the raw report.";
  const artifact = {
    ...plan, phase: "synthesize", workflow: "release-check", workers, failedSlots: ["second-look"],
    reports: [
      { slot: "behavior", profile: "correctness", findings: [finding, nextFinding],
        evidence: [{ file: "src/settings.rs", line: 1, evidence: rawReportEvidence }] },
      { slot: "coverage", profile: "tests", findings: [disagreeingFinding], evidence: [] },
    ],
    criterionResults: [{ ...criterion, private: rawReportEvidence }],
    groundedSynthesis: true, synthesisEvidence, limitationsRequired,
  };
  const shared = {
    canonical: coverage, evidence: [coverage, behavior],
    disagreementReason: "The effects are the same, but coverage found callers receive a false success.",
  };
  const separate = { canonical: second, evidence: [second] };
  const limitations = limitationsRequired.map((entry) => ({ ...entry, reason: "No accepted conclusion was available." }));
  const answer = { evidenceGroups: [shared, separate], limitations };
  const attempts = [
    { findings: [{ ...finding, message: rawReportEvidence }] },
    { ...answer, evidenceGroups: [{ ...shared, canonical: { slot: "missing", index: 0 } }, separate] },
    { ...answer, evidenceGroups: [{ ...shared, canonical: behavior, evidence: [coverage] }, separate] },
    { ...answer, evidenceGroups: [{ ...shared, evidence: [coverage, behavior, second] }, separate] },
    { ...answer, evidenceGroups: [{ ...shared, evidence: [coverage, behavior, behavior] }, separate] },
    { ...answer, evidenceGroups: [{ canonical: coverage, evidence: [coverage, behavior] }, separate] },
    { ...answer, evidenceGroups: [shared, { ...separate, disagreementReason: "A singleton cannot disagree." }] },
    { ...answer, evidenceGroups: [shared] },
    { ...answer, limitations: [limitations[0], limitations[0]] },
    { ...answer, limitations: [limitations[0], { ...limitations[1], reason: "   " }] },
    answer,
    answer,
  ];
  const model = reviewModel((messages, tools) => {
    assert.deepEqual(tools.sort(), ["finalize", "read"]);
    const user = messages.find(({ role }) => role === "user");
    assert.ok(user?.role === "user");
    assert.deepEqual(JSON.parse(user.content[0].text), {
      prompt: artifact.prompt, groundedSynthesis: true, synthesisEvidence, limitationsRequired,
      criterionResults: [criterion], workflow: artifact.workflow, failedSlots: artifact.failedSlots,
    });
    const choice = attempts[messages.filter(({ role }) => role === "tool").length];
    if (choice) return { name: "finalize", arguments: choice };
  });
  const reviewed = await runDeviceReviewLead(JSON.stringify(artifact), undefined, model);
  assert.deepEqual(reviewed.actions, [{ type: "finalize", ...answer }]);
  assert.deepEqual(reviewed.toolCalls.map(({ ok }) => ok), attempts.map((_, index) => index === attempts.length - 2));
  assert.ok(reviewed.toolEvents.every(({ request, response }) => request === null && response === null));
  assert.doesNotMatch(JSON.stringify(reviewed), /otherwise unused source line/);
  const fixture = await runDeviceReviewLead(JSON.stringify(artifact));
  assert.equal(fixture.toolCalls[0].ok, true);
  assert.equal("findings" in fixture.actions[0], false);

  assert.throws(() => parseRequest(artifact), /assigned Device review plan/);
  for (const invalid of [
    { groundedSynthesis: false },
    { synthesisEvidence: undefined },
    { synthesisEvidence: [synthesisEvidence[0], synthesisEvidence[1]] },
    { synthesisEvidence: [synthesisEvidence[0], synthesisEvidence[1], { ...synthesisEvidence[2], finding }] },
    { limitationsRequired: [limitationsRequired[0], limitationsRequired[0]] },
  ]) {
    await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...artifact, ...invalid })), /Central-verified evidence and limitations/);
  }
});

test("grounded synthesis handles an empty evidence ledger and remains Device-scoped", async () => {
  const artifact = {
    ...plan, phase: "synthesize", groundedSynthesis: true, synthesisEvidence: [], limitationsRequired: [],
    reports: ["correctness", "tests"].map((profile) => ({ profile, findings: [], evidence: [] })),
  };
  assert.throws(() => parseRequest(artifact), /assigned Device synthesis request/);
  await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...artifact, phase: "plan" })), /requires a Device synthesis request/);
  const result = await runDeviceReviewLead(JSON.stringify(artifact));
  assert.deepEqual(result.actions, [{ type: "finalize", evidenceGroups: [], limitations: [] }]);
});

test("the Device lead rejects source declarations and staged snapshots", async () => {
  await assert.rejects(runDeviceReviewLead(JSON.stringify(plan), undefined, undefined, "/input/source"),
    /unexpected source snapshot/);
  await assert.rejects(runDeviceReviewLead(JSON.stringify({ ...plan, sourceSnapshotSha256: "a".repeat(64) })),
    /unexpected source snapshot/);
});
