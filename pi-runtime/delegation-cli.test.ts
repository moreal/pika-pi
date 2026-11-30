import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

type Message = { role: string; content: string | { text?: string }[] };
type Tool = { function: { name: string } };
type ToolCall = { name: string; args: object };
type Assignment = { runId: string; agent: string; slot?: string; state: string; reply?: string; error?: unknown };
type Span = {
  name: string; traceId: string; spanId: string; parentSpanId?: string;
  attributes: { key: string; value: { stringValue?: string } }[];
};
type TraceBatch = { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] };

function content(message: Message) {
  return typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
}

function assignments(message: Message): Assignment[] {
  const result = JSON.parse(content(message));
  assert.ok(Array.isArray(result.results));
  return result.results;
}

function waitFor(promise: Promise<void>, timeoutMessage: string) {
  return Promise.race([promise, delay(10_000, undefined, { ref: false }).then(() => assert.fail(timeoutMessage))]);
}

test("foreground delegation validates the batch, joins parallel children, and persists independent sessions", async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "pika-delegation-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const project = join(temporary, "project");
  const piDir = join(temporary, "provider");
  const sessionRoot = join(temporary, "sessions");
  const userConfig = join(temporary, "user.toml");
  const skill = join(temporary, "SKILL.md");
  await mkdir(project);
  await mkdir(piDir);
  await writeFile(skill, "---\nname: evidence\ndescription: Check fixture evidence\n---\nAPPROVED_SKILL_MARKER\n");
  await writeFile(userConfig, `
[skills]
evidence = "SKILL.md"
[agents.lead]
role = "orchestrator"
delegates = ["fast", "slow", "broken"]
[agents.fast]
role = "reviewer"
skills = ["evidence"]
[agents.slow]
role = "reviewer"
skills = ["evidence"]
[agents.broken]
role = "reviewer"
[agents.reviewer]
role = "reviewer"
delegates = ["fast"]
[workflows.inspection]
coordinator = "lead"
workers = [{slot = "inspect", agent = "fast"}, {slot = "verify", agent = "slow"}]
concurrency = 2
aggregation = "ordered-results"
`);

  const rootPrompt = "Lead the fixture delegation.";
  const reviewerPrompt = "Respond as a reviewer.";
  const rejected = "Must not start.";
  const fast = "Collect fast evidence.";
  const slow = "Collect delayed evidence.";
  const broken = "Return a provider failure.";
  const inspect = "Inspect the named slot.";
  const verify = "Verify the named slot.";
  const expectedEvidence = "Return the checked input and your conclusion.";
  const verification = "Compare the result to the requested behavior.";
  const briefFor = (instructions: string) => ({ instructions, evidence: expectedEvidence, verification });
  const starts: string[] = [];
  const direct = Promise.withResolvers<void>();
  const named = Promise.withResolvers<void>();
  const fastFinished = Promise.withResolvers<void>();
  const providerErrors: unknown[] = [];
  const traces: Span[] = [];
  let observedDirect: Assignment[] = [];
  let observedNamed: Assignment[] = [];
  let nextCall = 0;

  function lead(completed: Message[], tools: string[]): ToolCall | undefined {
    assert.deepEqual(new Set(tools), new Set(["read", "delegate", "swarm"]));
    switch (completed.length) {
      case 0:
        return { name: "delegate", args: { tasks: [
          { agent: "fast", ...briefFor(rejected) }, { agent: "unapproved", ...briefFor("Outside the allowlist.") },
        ] } };
      case 1:
        assert.deepEqual(starts, [], "rejecting a mixed batch must start zero children");
        assert.match(content(completed[0]), /outside the current delegation policy/);
        return { name: "delegate", args: { tasks: [
          { agent: "slow", ...briefFor(slow), skills: [], sandbox: { tools: [] } },
          { agent: "fast", ...briefFor(fast) },
          { agent: "broken", ...briefFor(broken) },
        ] } };
      case 2:
        observedDirect = assignments(completed[1]);
        assert.deepEqual(observedDirect.map(({ agent }) => agent), ["slow", "fast", "broken"]);
        assert.deepEqual(observedDirect.slice(0, 2).map(({ state, reply }) => [state, reply]), [
          ["succeeded", "Slow evidence."], ["succeeded", "Fast evidence."],
        ]);
        assert.equal(observedDirect[2].state, "failed");
        assert.ok(observedDirect[2].error);
        return { name: "swarm", args: { workflow: "inspection", workers: [
          { slot: "verify", ...briefFor(verify), skills: [], sandbox: { tools: [] } },
          { slot: "inspect", ...briefFor(inspect) },
        ] } };
      case 3:
        observedNamed = assignments(completed[2]);
        assert.deepEqual(observedNamed.map(({ slot, agent, state }) => [slot, agent, state]), [
          ["inspect", "fast", "succeeded"], ["verify", "slow", "succeeded"],
        ]);
        return undefined;
      default:
        assert.fail("unexpected leader tool round");
    }
  }

  const server = createServer(async (incoming, response) => {
    try {
      if (incoming.url === "/traces") {
        const body = await text(incoming);
        assert.doesNotMatch(body, /APPROVED_SKILL_MARKER|delegate-fixture-key/);
        assert.ok([rootPrompt, reviewerPrompt, fast, slow, broken, inspect, verify, expectedEvidence, verification]
          .every((prompt) => !body.includes(prompt)));
        const batch: TraceBatch = JSON.parse(body);
        traces.push(...batch.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans)));
        response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
        return;
      }
      assert.equal(incoming.headers.authorization, "Bearer delegate-fixture-key");
      const payload = JSON.parse(await text(incoming));
      const messages: Message[] = payload.messages;
      const lastUser = messages.findLastIndex(({ role }) => role === "user");
      const user = content(messages[lastUser]);
      const completed = messages.slice(lastUser + 1).filter(({ role }) => role === "tool");
      const tools = (payload.tools ?? []).map(({ function: { name } }: Tool) => name);
      let call: ToolCall | undefined;
      let reply = "Delegation verified.";
      if (user === rootPrompt) {
        call = lead(completed, tools);
      } else if (user === reviewerPrompt) {
        assert.ok(!tools.includes("swarm"), "reviewers cannot schedule a swarm");
        reply = "Reviewer verified.";
      } else {
        const assignment = JSON.parse(user);
        assert.equal(assignment.type, "delegated_task");
        const instructions = assignment.instructions;
        assert.equal(assignment.evidence, expectedEvidence);
        assert.equal(assignment.verification, verification);
        assert.ok([fast, slow, broken, inspect, verify].includes(instructions), `Unexpected child: ${instructions}`);
        assert.equal(assignment.agent, instructions === broken ? "broken" : [fast, inspect].includes(instructions) ? "fast" : "slow");
        assert.ok(!tools.includes("swarm"));
        const system = messages.filter(({ role }) => role === "system").map(content).join("\n");
        assert.ok(!system.includes(skill), "child prompt exposed the host path of a selected skill");
        const alias = /<location>([^<]+)<\/location>/.exec(system)?.[1];
        if (instructions === broken) {
          starts.push(instructions);
          response.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "Fixture child failed." } }));
          return;
        }
        if (completed.length === 0) {
          starts.push(instructions);
          const batch = [fast, slow].includes(instructions) ? [fast, slow] : [inspect, verify];
          const barrier = batch.includes(fast) ? direct : named;
          if (batch.every((item) => starts.includes(item))) barrier.resolve();
          await waitFor(barrier.promise, "child requests did not overlap");
        }
        if ([fast, inspect].includes(instructions)) {
          assert.ok(alias?.startsWith("/pika-"), "default child skill was not selected");
          if (completed.length === 0) call = { name: "read", args: { path: alias } };
          else assert.match(content(completed[0]), /APPROVED_SKILL_MARKER/);
          reply = "Fast evidence.";
        } else {
          assert.equal(alias, undefined, "an explicit empty skill list must override the child defaults");
          assert.ok(!tools.includes("read"), "a worker override must remove the inherited read tool");
          if (instructions === slow) await waitFor(fastFinished.promise, "fast child did not finish first");
          reply = "Slow evidence.";
        }
        if (instructions === fast && !call) fastFinished.resolve();
      }
      const delta = call ? { tool_calls: [{
        index: 0, id: `delegate-${++nextCall}`, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }] } : { content: reply };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const fragment of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }]) {
        response.write(`data: ${JSON.stringify({ id: "delegation", object: "chat.completion.chunk", created: 1, model: payload.model, choices: [fragment] })}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    } catch (error) {
      providerErrors.push(error);
      response.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await writeFile(join(piDir, "models.json"), JSON.stringify({ providers: { delegation: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "delegate-fixture-key",
    models: [{ id: "delegation-model" }],
  } } }));
  await writeFile(join(piDir, "settings.json"), JSON.stringify({ defaultProvider: "delegation", defaultModel: "delegation-model" }));
  const brief = join(temporary, "brief.md");
  async function cli(args: string[]) {
    const executable = process.env.PIKA_TEST_CLI ?? join(import.meta.dirname, "..", "cli", "pika-pi.mjs");
    const result = await promisify(execFile)(executable, args, {
      cwd: project, timeout: 45_000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("OTEL_") && !name.startsWith("PIKA_BUDGET_"))),
        PI_CODING_AGENT_DIR: piDir, PIKA_SESSIONS_DIR: sessionRoot, PIKA_USER_CONFIG_FILE: userConfig,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${address.port}/traces`,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      },
    });
    assert.deepEqual(providerErrors, []);
    return JSON.parse(result.stdout);
  }
  await writeFile(brief, rootPrompt);
  const result = await cli(["run", "lead", brief]);
  assert.equal(result.reply, "Delegation verified.");
  assert.deepEqual(result.toolCalls, [
    { name: "delegate", ok: false }, { name: "delegate", ok: true }, { name: "swarm", ok: true },
  ]);
  assert.deepEqual([...starts].sort(), [fast, slow, broken, inspect, verify].sort());
  const children = [...observedDirect, ...observedNamed];
  assert.equal(new Set(children.map(({ runId }) => runId)).size, 5);
  const turnFor = (id: string) => traces.find(({ name, attributes }) => name === "pika.turn" &&
    attributes.some(({ key, value }) => key === "pika.session.id" && value.stringValue === id));
  const leadTurn = turnFor(result.sessionId);
  assert.ok(leadTurn);
  const toolParents = new Map<string, string>();
  for (const [index, { runId, agent, slot, state }] of children.entries()) {
    const saved = await cli(["session", "show", runId]);
    assert.equal(saved.sessionId, runId);
    assert.equal(saved.state.state, state);
    assert.equal(saved.profile.delegation.rootSessionId, result.sessionId);
    assert.equal(saved.profile.delegation.parentSessionId, result.sessionId);
    assert.equal(saved.profile.delegation.slot, slot);
    assert.equal(saved.profile.agent, agent);
    assert.equal(saved.profile.role, "reviewer");
    assert.deepEqual(saved.profile.sandboxOverride, agent === "slow" ? { tools: [] } : undefined);
    assert.deepEqual(saved.profile.skills.map(({ name }: { name: string }) => name), agent === "fast" ? ["evidence"] : []);
    const assigned = saved.messages.find(({ role }: Message) => role === "user");
    assert.ok(assigned);
    const { instructions, evidence, verification: procedure } = JSON.parse(content(assigned));
    assert.deepEqual({ instructions, evidence, verification: procedure },
      briefFor([slow, fast, broken, inspect, verify][index]));
    const turn = turnFor(runId);
    assert.ok(turn);
    assert.equal(turn.traceId, leadTurn.traceId);
    const parent = traces.find(({ spanId }) => spanId === turn.parentSpanId);
    assert.ok(parent);
    assert.equal(parent.traceId, leadTurn.traceId);
    assert.equal(parent.name, "pika.delegate");
    const tool = slot ? "swarm" : "delegate";
    assert.ok(parent.attributes.some(({ key, value }) => key === "pika.tool.name" && value.stringValue === tool));
    assert.equal(parent.spanId, toolParents.get(tool) ?? parent.spanId);
    toolParents.set(tool, parent.spanId);
  }
  assert.notEqual(toolParents.get("delegate"), toolParents.get("swarm"));
  await assert.rejects(() => cli(["resume", children[0].runId, brief]), /Delegated sessions are read-only/);
  await writeFile(brief, reviewerPrompt);
  const reviewer = await cli(["run", "reviewer", brief]);
  assert.equal(reviewer.reply, "Reviewer verified.");
  assert.ok(!reviewer.tools.includes("swarm"));
});
