import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

test("CLI traces two skill selections and resumes the saved project skill from a nested directory", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "pika-telemetry-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  const project = join(root, "nested");
  const cwd = join(project, "src");
  const config = join(project, ".pika-pi");
  const userConfig = join(root, "user.toml");
  const projectConfig = join(config, "config.toml");
  const skill = join(config, "SKILL.md");
  await Promise.all([cwd, config, join(root, "sample"), join(root, "alternate")].map((path) =>
    mkdir(path, { recursive: true })));
  await writeFile(userConfig, `
[skills]
sample = "sample/SKILL.md"
alternate = "alternate/SKILL.md"
[agents.telemetry-test]
skills = ["alternate"]
`);
  const updateProfile = (selected: string) => writeFile(projectConfig, `
[skills]
sample = "SKILL.md"
[agents.telemetry-test]
skills = ["${selected}"]
`);
  await updateProfile("sample");
  await writeFile(join(root, "sample", "SKILL.md"), "---\nname: sample\ndescription: Example\n---\nPRIVATE_GLOBAL_SAMPLE\n");
  await writeFile(join(root, "alternate", "SKILL.md"), "---\nname: alternate\ndescription: Example\n---\nPRIVATE_ALTERNATE_SKILL\n");
  const updateSkill = (body: string) => writeFile(skill, `---\nname: sample\ndescription: Example\n---\n${body}\n`);
  await updateSkill("PRIVATE_PROJECT_SKILL");

  const received: { path: string; body: string; header: string | undefined }[] = [];
  const collector = createServer(async (request, response) => {
    received.push({ path: request.url ?? "", body: await text(request), header: request.headers.authorization });
    response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve, reject) => collector.once("error", reject).listen(0, "127.0.0.1", resolve));
  const closeCollector = () => new Promise<void>((resolve) => collector.close(() => resolve()));
  context.after(() => collector.listening ? closeCollector() : undefined);
  const address = collector.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_")));
  async function cli(...args: string[]) {
    const packaged = process.env.PIKA_TEST_CLI;
    const command = packaged ?? process.execPath;
    const launcherArgs = packaged ? [] : ["--experimental-import-meta-resolve", join(import.meta.dirname, "../cli/pika-pi.mjs")];
    const child = spawn(command, [...launcherArgs, ...args, "-"], {
      cwd,
      env: {
        ...env,
        PIKA_SESSIONS_DIR: join(root, "sessions"),
        PIKA_USER_CONFIG_FILE: userConfig,
        OTEL_EXPORTER_OTLP_ENDPOINT: `${origin}/collector`,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${origin}/metrics`,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20PRIVATE_HEADER",
        OTEL_EXPORTER_OTLP_TIMEOUT: "400",
      },
    });
    child.stdin.end("PRIVATE_PROMPT");
    const exit = new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
    const [stdout, stderr, status] = await Promise.all([text(child.stdout), text(child.stderr), exit]);
    return { stdout, stderr, status };
  }

  const first = await cli("run", "--fixture", "telemetry-test");
  assert.equal(first.status, 0, first.stderr);
  const started = JSON.parse(first.stdout);
  assert.deepEqual(started.skills, ["sample"]);
  assert.match(started.reply, /PRIVATE_PROJECT_SKILL/);
  assert.doesNotMatch(started.reply, /PRIVATE_GLOBAL_SAMPLE|PRIVATE_ALTERNATE_SKILL/);
  const { sessionId } = started;
  const second = await cli("run", "--fixture", "telemetry-test", "--skills=alternate");
  assert.equal(second.status, 0, second.stderr);
  const alternate = JSON.parse(second.stdout);
  assert.notEqual(alternate.sessionId, sessionId);
  assert.deepEqual(alternate.skills, ["alternate"]);
  assert.match(alternate.reply, /PRIVATE_ALTERNATE_SKILL/);
  assert.doesNotMatch(alternate.reply, /PRIVATE_PROJECT_SKILL|PRIVATE_GLOBAL_SAMPLE/);

  await updateProfile("alternate");
  await updateSkill("PRIVATE_UPDATED_PROJECT_SKILL");
  const resume = await cli("resume", "--fixture", sessionId);
  assert.equal(resume.status, 0, resume.stderr);
  const resumed = JSON.parse(resume.stdout);
  assert.equal(resumed.sessionId, sessionId);
  assert.deepEqual(resumed.skills, ["sample"]);
  assert.match(resumed.reply, /PRIVATE_UPDATED_PROJECT_SKILL/);
  assert.doesNotMatch(resumed.reply, /PRIVATE_ALTERNATE_SKILL|PRIVATE_GLOBAL_SAMPLE/);
  await rm(skill);
  const failure = await cli("resume", "--fixture", sessionId);
  assert.equal(failure.status, 1);

  const traces = received.filter(({ path }) => path === "/collector/v1/traces");
  const metrics = received.filter(({ path }) => path === "/metrics");
  const sessions = [sessionId, alternate.sessionId, sessionId, sessionId];
  assert.equal(traces.length, sessions.length);
  assert.equal(metrics.length, sessions.length);
  const traceIds = new Set<string>();
  for (const [index, { body }] of traces.entries()) {
    const [{ scopeSpans: [{ spans }] }] = JSON.parse(body).resourceSpans;
    const root = spans.find(({ name }: { name: string }) => name === "pika.turn");
    const agent = spans.find(({ name }: { name: string }) => name === "pika.agent");
    assert.match(root.traceId, /^[0-9a-f]{32}$/);
    assert.equal(root.parentSpanId, undefined);
    assert.equal(agent.parentSpanId, root.spanId);
    assert.equal(agent.traceId, root.traceId);
    assert.ok(root.attributes.some(({ key, value }) => key === "pika.session.id" && value.stringValue === sessions[index]));
    traceIds.add(root.traceId);
    if (index === sessions.length - 1) {
      assert.equal(root.status.code, 2);
      assert.equal(agent.status.code, 2);
    } else {
      const tool = spans.find(({ name }: { name: string }) => name === "pika.tool");
      assert.equal(tool.parentSpanId, agent.spanId);
      assert.equal(tool.traceId, root.traceId);
    }
  }
  assert.equal(traceIds.size, sessions.length);
  for (const { body, header } of received) {
    assert.equal(header, "Bearer PRIVATE_HEADER");
    assert.doesNotMatch(body, /PRIVATE_|SKILL\.md/);
  }
  for (const { body } of metrics) {
    assert.ok(sessions.every((id) => !body.includes(id)));
    const [{ scopeMetrics: [{ metrics: data }] }] = JSON.parse(body).resourceMetrics;
    assert.equal(data[0].name, "pika.agent.duration");
    assert.equal(data[0].histogram.dataPoints[0].count, "1");
  }
  await closeCollector();
  await updateSkill("Available.");
  const offline = await cli("resume", "--fixture", sessionId);
  assert.equal(offline.status, 0, offline.stderr);
});
