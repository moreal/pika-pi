import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withEgressSocket } from "../cli/foreground-egress.mjs";
import { runProjectTurn } from "./project-turn.ts";
import type { ReviewSessionSnapshot } from "./review-session.ts";

const request = {
  version: 1,
  role: "implementation",
  sessionId: "fixture-implementation-attempt",
  revision: "a".repeat(40),
  prompt: "Change the fixture file.",
  schema: {
    type: "object", additionalProperties: false,
    required: ["status", "summary"],
    properties: { status: { type: "string", enum: ["ready", "waiting"] }, summary: { type: "string" } },
  },
};

const result = { status: "ready", summary: "Updated the fixture." };
const operatorId = "12345678-1234-1234-1234-123456789abc";
function operatorPipe(pipe: ReturnType<typeof modelPipe>, checkpoint: ReviewSessionSnapshot | null,
  saveProjectSession: (value: ReviewSessionSnapshot) => Promise<void> = async () => {}) {
  return { ...pipe, projectSession: { sessionId: operatorId, checkpoint }, saveProjectSession };
}

function call(sequence: number, name: string, args: object) {
  return { id: `fc_${sequence}`, call_id: `call_${sequence}`, type: "function_call", name, arguments: JSON.stringify(args) };
}

function modelPipe(responses: (body: string) => object[]) {
  let sequence = 0;
  return {
    model: { id: "fixture-model", contextWindow: 16_384, maxTokens: 1_024 },
    close() {},
    async fetch(resource: URL | RequestInfo, options?: RequestInit) {
      const req = new Request(resource, options);
      assert.equal(new URL(req.url).pathname, "/v1/responses");
      const output = responses(await req.text());
      const events = output.flatMap((item, output_index) => [
        { type: "response.output_item.added", output_index, item },
        { type: "response.output_item.done", output_index, item },
      ]);
      const finished = { type: "response.completed", response: { id: `resp_${++sequence}`, status: "completed", output } };
      return new Response([...events, finished].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  };
}

test("the bundled project operator skill is available through the scoped Read tool", async () => {
  const name = "operate-project";
  const path = `/pika-project-skills/${name}/SKILL.md`;
  const body = await readFile(new URL("../service/src/implementation/skills/operate-project/SKILL.md", import.meta.url), "utf8");
  let step = 0;
  const pipe = modelPipe((raw) => {
    const tools = JSON.parse(raw).tools.map(({ name }: { name: string }) => name).sort();
    assert.deepEqual(tools, ["complete_project_turn", "read"]);
    if (step++ === 0) {
      assert.match(raw, /operate-project/);
      assert.doesNotMatch(raw, /Give the worker a brief/);
      return [call(1, "read", { path })];
    }
    if (step === 2) {
      assert.match(raw, /Give the worker a brief/);
      return [call(2, "complete_project_turn", result)];
    }
    return [];
  });
  const response = await runProjectTurn({
    ...request,
    role: "operator",
    profile: { tools: ["read"], instructions: [], skills: [{ name, body }] },
  }, operatorPipe(pipe, null));
  assert.deepEqual(response.result, result);
  assert.deepEqual(response.tools.map(({ name, succeeded }) => ({ name, succeeded })), [{ name: "read", succeeded: true }]);
  assert.doesNotMatch(JSON.stringify(response.messages), /Give the worker a brief/);
});

test("Pi project turns scope tool selection and return only one typed decision", async (context) => {
  const workspace = await mkdtemp(join(tmpdir(), "pika-project-turn-test-"));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  const previous = process.env.PIKA_PROJECT_WORKSPACE;
  const previousShell = process.env.PIKA_PROJECT_SHELL;
  process.env.PIKA_PROJECT_WORKSPACE = workspace;
  process.env.PIKA_PROJECT_SHELL = "1";
  context.after(() => {
    if (previous === undefined) delete process.env.PIKA_PROJECT_WORKSPACE;
    else process.env.PIKA_PROJECT_WORKSPACE = previous;
    if (previousShell === undefined) delete process.env.PIKA_PROJECT_SHELL;
    else process.env.PIKA_PROJECT_SHELL = previousShell;
  });
  const fixture = join(workspace, "fixture.txt");
  await writeFile(fixture, "private original contents");

  const allowed = { operator: ["complete_project_turn", "read"], reviewer: ["bash", "complete_project_turn", "read"],
    implementation: ["bash", "complete_project_turn", "edit", "read", "write"] };
  for (const [role, tools] of Object.entries(allowed)) {
    let step = 0;
    const observed: string[] = [];
    const pipe = modelPipe((raw) => {
      assert.deepEqual(JSON.parse(raw).tools.map(({ name }: { name: string }) => name).sort(), tools);
      const current = step++;
      if (role === "implementation" && current < 16) {
        return [call(current + 1, "read", { path: "fixture.txt" })];
      }
      if (role === "implementation" && current === 16) {
        assert.equal(observed.length, 16);
        assert.ok(observed.every((name) => name === "read"));
        assert.match(raw, /private original contents/);
        return [call(current + 1, "write", { path: "fixture.txt", content: "changed" })];
      }
      if (current === (role === "implementation" ? 17 : 0)) return [call(current + 1, "complete_project_turn", result)];
      return [];
    });
    const response = await runProjectTurn({ ...request, role }, {
      ...(role === "operator" ? operatorPipe(pipe, null) : pipe),
      recordProjectTool: ({ name }) => { observed.push(name); },
    });
    assert.deepEqual(response.result, result);
    assert.equal(response.role, role);
    assert.equal(response.revision, request.revision);
    assert.equal(response.sessionId, request.sessionId);
    assert.doesNotMatch(JSON.stringify(response.messages), /private original contents/);
    if (role === "implementation") {
      assert.equal(observed.length, 17);
      assert.equal(observed.at(-1), "write");
      assert.equal(await readFile(fixture, "utf8"), "changed");
      assert.equal(response.tools.length, 16);
      assert.ok(response.tools.every(({ name, succeeded }) => name === "read" && succeeded));
    }
  }

  process.env.PIKA_PROJECT_SHELL = "0";
  try {
    let step = 0;
    const pipe = modelPipe((raw) => {
      const names = JSON.parse(raw).tools.map(({ name }: { name: string }) => name).sort();
      assert.deepEqual(names, ["complete_project_turn", "read"]);
      if (step++ === 0) return [call(1, "read", { path: "fixture.txt" })];
      if (step === 2) {
        assert.match(raw, /changed/);
        return [call(2, "complete_project_turn", result)];
      }
      return [];
    });
    const review = await runProjectTurn({ ...request, role: "reviewer" }, pipe);
    assert.deepEqual(review.tools.map(({ name }) => name), ["read"]);
  } finally {
    process.env.PIKA_PROJECT_SHELL = "1";
  }

  for (const output of [[], [call(1, "complete_project_turn", { ...result, status: "incorrect" })],
    [call(1, "complete_project_turn", result), call(2, "complete_project_turn", result)]]) {
    let responded = false;
    const pipe = modelPipe(() => {
      if (responded) return [];
      responded = true;
      return output;
    });
    await assert.rejects(runProjectTurn(request, pipe), /Pi.*project turn/);
  }
});

test("a new operator worker restores a checkpoint and records only the current final result", async () => {
  const operator = { ...request, role: "operator", prompt: "Historical turn asks for the destination." };
  const first = { status: "waiting", summary: "Which destination should be used?" };
  const second = { status: "ready", summary: "Use the confirmed destination." };
  let checkpoint: ReviewSessionSnapshot | null = null;
  const save = async (value: ReviewSessionSnapshot) => { checkpoint = value; };
  let calls = 0;
  const opening = modelPipe(() => calls++ === 0 ? [call(1, "complete_project_turn", first)] : []);
  const opened = await runProjectTurn(operator, operatorPipe(opening, null, save));
  assert.deepEqual(opened.result, first);
  assert.equal(opened.sessionId, operator.sessionId);
  assert.equal(checkpoint?.sessionId, operatorId);

  calls = 0;
  const resuming = modelPipe((raw) => {
    assert.match(raw, /Historical turn asks for the destination/);
    assert.match(raw, /Which destination should be used\?/);
    assert.match(raw, /The destination is fixed in this turn/);
    return calls++ === 0 ? [call(2, "complete_project_turn", second)] : [];
  });
  const resumed = await runProjectTurn({ ...operator, sessionId: "resumed-attempt",
    prompt: "The destination is fixed in this turn." }, operatorPipe(resuming, checkpoint, save));
  assert.deepEqual(resumed.result, second);
  assert.equal(resumed.sessionId, "resumed-attempt");
  assert.equal(checkpoint?.sessionId, operatorId);
  assert.equal(calls, 2);

  const latest = checkpoint;
  await assert.rejects(runProjectTurn({ ...operator, sessionId: "invalid-final-attempt" },
    operatorPipe(modelPipe(() => []), latest, save)), /no single final project turn result/);
  assert.equal(checkpoint, latest);
});

test("a bounded operator checkpoint retains the decision when an earlier turn is too large", async () => {
  const operator = { ...request, role: "operator", prompt: "Very long earlier input. ".repeat(25_000) };
  const openingDecision = { status: "waiting", summary: "Confirm the expected destination." };
  const checkpoints: ReviewSessionSnapshot[] = [];
  const save = async (value: ReviewSessionSnapshot) => { checkpoints.push(value); };
  let calls = 0;
  const opening = modelPipe(() => calls++ === 0 ? [call(1, "complete_project_turn", openingDecision)] : []);
  await runProjectTurn(operator, operatorPipe(opening, null, save));
  assert.equal(checkpoints.length, 1);
  assert.ok(Buffer.from(checkpoints[0].bodyBase64, "base64").length <= 512 * 1024);

  calls = 0;
  const resuming = modelPipe((raw) => {
    assert.match(raw, /Confirm the expected destination/);
    assert.doesNotMatch(raw, /Very long earlier input/);
    return calls++ === 0 ? [call(2, "complete_project_turn", result)] : [];
  });
  await runProjectTurn({ ...operator, sessionId: "resumed-compact-attempt", prompt: "The expected destination is X." },
    operatorPipe(resuming, checkpoints[0], save));
  assert.equal(checkpoints.length, 2);

  calls = 0;
  await runProjectTurn({ ...operator, sessionId: "another-large-attempt" },
    operatorPipe(opening, checkpoints[1], save));
  assert.equal(checkpoints.length, 3);
  assert.notEqual(checkpoints[2].sha256, checkpoints[1].sha256);
});

test("operator history retains legacy decisions without inventing evidence after the schema changes", async () => {
  const textField = { type: "string" };
  const originalFields = { action: { ...textField, enum: ["delegate", "ask", "swarm"] }, summary: textField,
    scope: textField, question: textField, reason: textField, workflow: textField };
  const currentFields = { ...originalFields, evidence: textField, verification: textField };
  const schema = (properties: object) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
  const legacy = { action: "delegate", summary: "Saved plan from the legacy schema.", scope: "Update the fixture.",
    question: "", reason: "", workflow: "" };
  const current = { ...legacy, summary: "Current plan with review instructions.", evidence: "Return the changed file path.",
    verification: "Check the behavior under the new fixture." };
  const operator = { ...request, role: "operator", prompt: "Earlier private project instructions.", schema: schema(originalFields) };
  const snapshots: ReviewSessionSnapshot[] = [];
  const save = async (snapshot: ReviewSessionSnapshot) => { snapshots.push(snapshot); };
  let step = 0;
  await runProjectTurn(operator, operatorPipe(modelPipe(() => step++ === 0 ? [call(1, "complete_project_turn", legacy)] : []), null, save));

  const currentOperator = { ...operator, sessionId: "operator-current-attempt", prompt: "Use the new result schema.",
    profile: { tools: ["read"], instructions: ["Updated project profile."], skills: [] }, schema: schema(currentFields) };
  step = 0;
  const invalid = modelPipe(() => step++ === 0 ? [call(2, "complete_project_turn", legacy)] : []);
  await assert.rejects(runProjectTurn(currentOperator, operatorPipe(invalid, snapshots[0], save)), /no single final project turn result/);
  assert.equal(snapshots.length, 1);

  function checkHistory(raw: string, decisions: object[]) {
    const historyPrefix = "Earlier completed operator decisions, for historical context only:\n";
    const messages: { content?: string | { text: string }[] }[] = JSON.parse(raw).input;
    const history = messages.flatMap(({ content }) => typeof content === "string" ? [content] : content?.map(({ text }) => text) ?? [])
      .find((entry) => entry?.startsWith(historyPrefix));
    assert.ok(history);
    assert.deepEqual(JSON.parse(history.slice(historyPrefix.length)), decisions);
    assert.doesNotMatch(raw, /Earlier private project instructions/);
  }

  step = 0;
  const resuming = modelPipe((raw) => {
    checkHistory(raw, [legacy]);
    return step++ === 0 ? [call(3, "complete_project_turn", current)] : [];
  });
  const resumed = await runProjectTurn(currentOperator, operatorPipe(resuming, snapshots[0], save));
  assert.deepEqual(resumed.result, current);
  assert.equal(snapshots.length, 2);

  step = 0;
  const recompacting = modelPipe((raw) => {
    checkHistory(raw, [legacy, current]);
    return step++ === 0 ? [call(4, "complete_project_turn", current)] : [];
  });
  await runProjectTurn({ ...currentOperator, sessionId: "operator-current-narrowed", profile: { tools: [], instructions: [], skills: [] } },
    operatorPipe(recompacting, snapshots[1], save));
  assert.equal(snapshots.length, 3);
});

test("the Pi operator sees selected project skills and preserves their scope across recovery", async (context) => {
  const workspace = await mkdtemp(join(tmpdir(), "pika-project-skill-test-"));
  const previous = process.env.PIKA_PROJECT_WORKSPACE;
  process.env.PIKA_PROJECT_WORKSPACE = workspace;
  context.after(async () => {
    if (previous === undefined) delete process.env.PIKA_PROJECT_WORKSPACE;
    else process.env.PIKA_PROJECT_WORKSPACE = previous;
    await rm(workspace, { recursive: true, force: true });
  });
  const ambient = join(workspace, ".pi", "skills", "ambient-skill");
  await mkdir(ambient, { recursive: true });
  await writeFile(join(ambient, "SKILL.md"), "---\nname: ambient-skill\ndescription: Unselected workspace skill\n---\nAMBIENT-BODY");
  await writeFile(join(workspace, "fixture.txt"), "Fixture worktree contents");
  const skillPath = "/pika-project-skills/selected_skill/SKILL.md";
  const instructions = ["Attach the selected test evidence to project decisions."];
  const profile = { tools: ["read"], instructions, skills: [{ name: "selected_skill",
    body: "---\nname: selected-fixture\ndescription: Selected project fixture skill\n---\nAPPROVED SKILL BODY" }] };
  const operator = { ...request, role: "operator", prompt: "First selected operator turn.", profile };
  const first = { status: "waiting", summary: "Saved prior operator decision." };
  const snapshots: ReviewSessionSnapshot[] = [];
  const save = async (value: ReviewSessionSnapshot) => { snapshots.push(value); };

  let step = 0;
  const opening = modelPipe((raw) => {
    assert.match(raw, /Attach the selected test evidence/);
    assert.match(raw, /Selected project fixture skill/);
    assert.match(raw, new RegExp(skillPath));
    assert.doesNotMatch(raw, /Unselected workspace skill|AMBIENT-BODY/);
    assert.deepEqual(JSON.parse(raw).tools.map(({ name }: { name: string }) => name).sort(), ["complete_project_turn", "read"]);
    switch (step++) {
      case 0:
        assert.doesNotMatch(raw, /APPROVED SKILL BODY/);
        return [call(1, "read", { path: skillPath })];
      case 1:
        assert.match(raw, /APPROVED SKILL BODY/);
        return [call(2, "read", { path: "/pika-project-skills/ambient-skill/SKILL.md" })];
      case 2:
        assert.match(raw, /The skill is outside the selected project profile/);
        return [call(3, "read", { path: "fixture.txt" })];
      case 3:
        assert.match(raw, /Fixture worktree contents/);
        return [call(4, "complete_project_turn", first)];
      default: return [];
    }
  });
  const opened = await runProjectTurn(operator, operatorPipe(opening, null, save));
  assert.deepEqual(opened.tools.map(({ succeeded }) => succeeded), [true, false, true]);
  assert.equal(snapshots.length, 1);

  step = 0;
  const sameProfile = modelPipe((raw) => {
    assert.match(raw, /First selected operator turn/);
    assert.match(raw, /APPROVED SKILL BODY/);
    assert.match(raw, /Saved prior operator decision/);
    return step++ === 0 ? [call(5, "complete_project_turn", result)] : [];
  });
  await runProjectTurn({ ...operator, sessionId: "same-profile-attempt", prompt: "Continue the selected profile." },
    operatorPipe(sameProfile, snapshots[0], save));

  step = 0;
  const changed = modelPipe((raw) => {
    assert.doesNotMatch(raw, /APPROVED SKILL BODY|Selected project fixture skill|Unselected workspace skill|Attach the selected test evidence/);
    assert.match(raw, /Saved prior operator decision/);
    assert.deepEqual(JSON.parse(raw).tools.map(({ name }: { name: string }) => name), ["complete_project_turn"]);
    return step++ === 0 ? [call(6, "complete_project_turn", result)] : [];
  });
  await runProjectTurn({ ...operator, sessionId: "narrowed-profile-attempt", prompt: "Continue without any tools or skills.",
    profile: { tools: [], instructions: [], skills: [] } }, operatorPipe(changed, snapshots[1], save));
  assert.equal(snapshots.length, 3);
});

test("the Pi project turn rejects unsupported profile grants before calling the model", async (context) => {
  const previousShell = process.env.PIKA_PROJECT_SHELL;
  process.env.PIKA_PROJECT_SHELL = "0";
  context.after(() => {
    if (previousShell === undefined) delete process.env.PIKA_PROJECT_SHELL;
    else process.env.PIKA_PROJECT_SHELL = previousShell;
  });
  const invalid = [
    { tools: ["bash"], skills: [], instructions: [] },
    { tools: ["read", "read"], skills: [], instructions: [] },
    { tools: ["webfetch"], skills: [], instructions: [] },
    { tools: [], skills: [{ name: "requires-read", body: "Unreachable skill" }], instructions: [] },
    { tools: ["read"], skills: [], instructions: ["a".repeat(8193)] },
    { tools: ["read"], skills: [{ name: "unlisted", body: "---\nname: unlisted\ndescription: Hidden skill\n" +
      "disable-model-invocation: true\n---\nHidden skill" }], instructions: [] },
  ];
  let modelCalls = 0;
  const pipe = modelPipe(() => { modelCalls++; return []; });
  for (const profile of invalid) {
    await assert.rejects(runProjectTurn({ ...request, profile }, pipe), /project turn profile/);
  }
  await assert.rejects(runProjectTurn({ ...request, role: "reviewer",
    profile: { tools: ["write"], skills: [], instructions: [] } }, pipe), /project turn profile/);
  assert.equal(modelCalls, 0);
});

const webProfile = { tools: ["webfetch"], skills: [], instructions: [] };
const webOrigin = "https://docs.example";
const webBody = "Untrusted fixture response text.";

test("project WebFetch sends only allowed URLs through its Unix socket", async (context) => {
  const previousSocket = process.env.PIKA_EGRESS_SOCKET;
  context.after(() => {
    if (previousSocket === undefined) delete process.env.PIKA_EGRESS_SOCKET;
    else process.env.PIKA_EGRESS_SOCKET = previousSocket;
  });
  const calls: string[] = [];
  const allowed = webOrigin + "/guide?first=value+with+pluses&second=two";
  const rejected = webOrigin + "/rejected";
  await withEgressSocket(async (url: string) => {
    calls.push(url);
    if (url === rejected) throw new Error("Host rejects this fetch");
    return { url, status: 200, contentType: "text/plain", body: webBody };
  }, AbortSignal.timeout(10_000), async (socket: string) => {
    process.env.PIKA_EGRESS_SOCKET = socket;
    let step = 0;
    const pipe = modelPipe((raw) => {
      assert.deepEqual(JSON.parse(raw).tools.map(({ name }: { name: string }) => name).sort(), ["complete_project_turn", "webfetch"]);
      switch (step++) {
        case 0: return [call(1, "webfetch", { url: "https://other.example/guide" })];
        case 1:
          assert.match(raw, /WebFetch requires an approved HTTPS URL/);
          return [call(2, "webfetch", { url: rejected })];
        case 2:
          assert.match(raw, /HTTPS fetch failed or was not allowed/);
          return [call(3, "webfetch", { url: allowed })];
        case 3:
          assert.ok(raw.includes(webBody));
          return [call(4, "complete_project_turn", result)];
        default: return [];
      }
    });
    const response = await runProjectTurn({ ...request, profile: webProfile, webOrigins: [webOrigin] }, pipe);
    assert.deepEqual(calls, [rejected, allowed]);
    assert.deepEqual(response.tools.map(({ name, succeeded }) => ({ name, succeeded })), [
      { name: "webfetch", succeeded: false },
      { name: "webfetch", succeeded: false },
      { name: "webfetch", succeeded: true },
    ]);
    assert.doesNotMatch(JSON.stringify(response.messages), /Untrusted fixture response text|first=value/);

    let stepsWithoutWeb = 0;
    const noWebTools = modelPipe((raw) => {
      assert.deepEqual(JSON.parse(raw).tools.map(({ name }: { name: string }) => name), ["complete_project_turn"]);
      return stepsWithoutWeb++ === 0 ? [call(1, "complete_project_turn", result)] : [];
    });
    const withoutWeb = await runProjectTurn({ ...request, webOrigins: [webOrigin],
      profile: { ...webProfile, tools: [] } }, noWebTools);
    assert.deepEqual(withoutWeb.result, result);
  });

  process.env.PIKA_EGRESS_SOCKET = "./not-a-bound-socket";
  const unusedModel = modelPipe(() => { throw new Error("Model should not run without a valid egress policy"); });
  await assert.rejects(runProjectTurn({ ...request, profile: webProfile, webOrigins: [webOrigin] }, unusedModel), /bound HTTPS egress socket/);
  await assert.rejects(runProjectTurn({ ...request, profile: webProfile,
    webOrigins: [webOrigin + "/path"] }, unusedModel), /Invalid Pi project WebFetch origins/);
});

test("narrowed WebFetch origins keep operator decisions and remove previous fetched text from restored context", async (context) => {
  const previousSocket = process.env.PIKA_EGRESS_SOCKET;
  context.after(() => {
    if (previousSocket === undefined) delete process.env.PIKA_EGRESS_SOCKET;
    else process.env.PIKA_EGRESS_SOCKET = previousSocket;
  });
  const origin = "https://current.example";
  const operator = { ...request, role: "operator", profile: webProfile };
  const checkpoints: ReviewSessionSnapshot[] = [];
  await withEgressSocket(async (url: string) => ({
    url, status: 200, contentType: "text/plain", body: webBody,
  }), AbortSignal.timeout(10_000), async (socket: string) => {
    process.env.PIKA_EGRESS_SOCKET = socket;
    let step = 0;
    const opening = modelPipe(() => {
      switch (step++) {
        case 0: return [call(1, "webfetch", { url: webOrigin + "/guide" })];
        case 1: return [call(2, "complete_project_turn", result)];
        default: return [];
      }
    });
    await runProjectTurn({ ...operator, webOrigins: [webOrigin, origin] },
      operatorPipe(opening, null, async (value) => { checkpoints.push(value); }));
    const [checkpoint] = checkpoints;
    assert.ok(checkpoint);
    assert.ok(Buffer.from(checkpoint.bodyBase64, "base64").toString("utf8").includes(webBody));

    step = 0;
    const resumed = modelPipe((raw) => {
      assert.match(raw, /Updated the fixture/);
      assert.ok(raw.includes(origin));
      assert.ok(!raw.includes(webOrigin));
      assert.ok(!raw.includes(webBody));
      return step++ === 0 ? [call(3, "complete_project_turn", result)] : [];
    });
    const response = await runProjectTurn({ ...operator, webOrigins: [origin], prompt: "Use the current scope." },
      operatorPipe(resumed, checkpoint));
    assert.deepEqual(response.result, result);
  });
});
