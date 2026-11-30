import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, constants, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const databaseUrl = process.env.PIKA_TEST_IMPLEMENTATION_DATABASE_URL;
assert.ok(databaseUrl, "PIKA_TEST_IMPLEMENTATION_DATABASE_URL must name an isolated loopback database");
const database = new URL(databaseUrl);
assert.ok(["postgres:", "postgresql:"].includes(database.protocol));
assert.ok(["127.0.0.1", "[::1]"].includes(database.hostname), "Use a loopback PostgreSQL database");
assert.ok([...database.searchParams.keys()].every((key) => key === "sslmode"));

const repository = new URL("../", import.meta.url);
const centralBinary = process.env.PIKA_TEST_CENTRAL_BINARY ?? fileURLToPath(new URL("central/target/debug/pika-pi-central", repository));
const localBinary = process.env.PIKA_TEST_SERVICE_BINARY ?? fileURLToPath(new URL("service/target/debug/pika-pi-service", repository));
const executorScript = fileURLToPath(new URL("device/project-executor.mjs", repository));
const project = "implementation.test_" + randomBytes(6).toString("hex");
const requestKey = project.replace(/[._]/g, "-");
const otherProject = project + "-other";
const issue = "configuration";
const executorId = "workbench";
const admin = randomBytes(32).toString("hex");
const operator = randomBytes(32).toString("hex");
const executorToken = randomBytes(32).toString("hex");
const otherToken = randomBytes(32).toString("hex");
const otherInstance = randomBytes(16).toString("hex");
const temporary = await mkdtemp(join(tmpdir(), "pika-central-implementation-"));
const target = join(temporary, "target");
const state = join(temporary, "state");
const assets = join(temporary, "assets");
const runner = join(temporary, "runner.sh");
const startedWorker = join(temporary, "running-worker.pid");
const interruptedReviewer = join(temporary, "interrupted-reviewer.pid");
const interruptedApplication = join(temporary, "interrupted-application.pid");
const profiles = join(temporary, "profiles.json");
const filenameConstraint = "Keep the original filename";
const issueDescription = "Keep the checked-out stylesheet valid";
const issueCriterion = "Use exactly one CSS rule";
const taskCriterion = "Apply the selected color";
const operatorEvidence = "The baseline theme.css contains one gray rule.";
const operatorVerification = "Inspect the staged stylesheet for exactly one rule in the selected color.";
const privateTranscript = "fixture-private-transcript";
const verificationOutput = "private fixture verification output";
const verifyStyle = process.platform === "darwin";
const modelRate = { provider: "fixture", model: "fixture/configured-model", version: "test-v1" };
const upstreamToken = randomBytes(32).toString("hex");
const upstreamRequests = [];
const traces = [];
let meteringCentral;
let blockSettlement = false;
const upstream = createHttpServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (request.url === "/v1/traces") {
    traces.push(...body.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans)));
    response.writeHead(200).end("{}");
    return;
  }
  if (request.url.startsWith("/v1/project-executor/")) {
    if (blockSettlement && request.url.endsWith("/settlement")) {
      response.writeHead(503).end();
      return;
    }
    try {
      const forwarded = await fetch(meteringCentral + request.url, {
        method: "PUT",
        headers: { Authorization: request.headers.authorization, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(4_000),
      });
      const content = await forwarded.text();
      response.writeHead(forwarded.status).end(content);
    } catch {
      response.writeHead(503).end();
    }
    return;
  }
  upstreamRequests.push({
    path: request.url,
    authorization: request.headers.authorization,
    body,
  });
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const delta of ["Private fixture output", "Additional private output"]) {
    response.write("data: " + JSON.stringify({ type: "response.output_text.delta", delta }) + "\n\n");
    await delay(15);
  }
  const completed = { type: "response.completed", response: { usage: {
    input_tokens: 12, input_tokens_details: { cached_tokens: 3 }, output_tokens: 4,
  } } };
  response.end(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`);
});
const processEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PIKA_") && key !== "CREDENTIALS_DIRECTORY"));

let central;
let local;
let bridge;

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function stop(child, signal = "SIGTERM") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit");
  child.kill(signal);
  if (await Promise.race([closed, delay(6_000, false, { ref: false })]) === false) {
    child.kill("SIGKILL");
    await closed;
  }
}

async function waitFor(label, operation, child) {
  const limit = Date.now() + 20_000;
  while (Date.now() < limit) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(`${label}: child exited with ${child.exitCode ?? child.signalCode}`);
    }
    const result = await operation();
    if (result) return result;
    await delay(75);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function git(...args) {
  return execFileSync("git", args, { cwd: target, encoding: "utf8" }).trimEnd();
}

function client(origin, defaultToken) {
  return async (path, { method = "GET", body, expect = 200, token = defaultToken, headers = {} } = {}) => {
    const response = await fetch(origin + path, {
      method,
      headers: {
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, expect, `${method} ${path}`);
    const content = await response.text();
    return content ? JSON.parse(content) : undefined;
  };
}

function post(body, expect, token) {
  return { method: "POST", body, expect, token };
}

async function credential(name, value) {
  const path = join(temporary, name);
  await writeFile(path, value, { mode: 0o600 });
  return path;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

function distinctCursors(events, after = 0) {
  for (const { cursor } of events) {
    assert.ok(Number.isSafeInteger(cursor) && cursor > after);
    after = cursor;
  }
}

function attribute(span, key) {
  return span.attributes.find((item) => item.key === key)?.value;
}

try {
  const verifyInBrowser = verifyStyle && process.env.PIKA_TEST_IMPLEMENTATION_BROWSER === "1";
  const candidate = process.env.PIKA_CHROME_EXECUTABLE ??
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const browserExecutable = verifyInBrowser
    ? await access(candidate, constants.X_OK).then(() => candidate, () => undefined)
    : undefined;
  const centralAssets = browserExecutable ? fileURLToPath(new URL("web/dist/", repository)) : assets;
  if (browserExecutable) {
    await access(join(centralAssets, "central.html")).catch(() => {
      throw new Error("Build the workspace with yarn --cwd web build before running the Chrome check.");
    });
  } else if (verifyInBrowser) {
    console.log("SKIP: Chrome is unavailable for the optional verification artifact check");
  }
  await Promise.all([mkdir(target), mkdir(assets)]);
  await Promise.all([
    writeFile(join(assets, "central.html"), "<title>Central implementation fixture</title>"),
    writeFile(join(assets, "index.html"), "<title>Local implementation fixture</title>"),
    writeFile(profiles, "{}"),
    writeFile(join(target, "theme.css"), "body { color: gray; }\n"),
    writeFile(runner, `#!/bin/sh
set -eu
if [ "$#" -eq 1 ] && [ "$1" = --version ]; then
  echo 'codex-cli 0.172.0'
  exit 0
fi
multi_agent=on
multi_agent_v2=on
while [ "$#" -gt 0 ]; do
  case "$1" in
    features.multi_agent=false) multi_agent=off;;
    features.multi_agent_v2=false) multi_agent_v2=off;;
    default_permissions=pika_inspect) mode=read-only;;
    default_permissions=pika_implement) mode=workspace-write;;
    model_providers.pika-implementation-gateway.base_url=*)
      gateway=$(printf '%s' "$1" | cut -d '"' -f 2)
      ;;
    --output-last-message) output="$2"; shift;;
  esac
  shift
done
[ "$multi_agent" = off ] && [ "$multi_agent_v2" = off ] || exit 1
prompt=$(cat)
if [ "$mode" = workspace-write ] && printf '%s' "$prompt" | grep -q 'Stop a running implementation'; then
  printf '%s\\n' "$$" > "$PIKA_TEST_CANCEL_PID"
  sleep 45
  exit 1
fi
printf '%s' "$prompt" | grep -q '${filenameConstraint}'
printf '%s' "$prompt" | grep -q '${issueDescription}'
printf '%s' "$prompt" | grep -q '${issueCriterion}'
printf '%s' "$prompt" | grep -q '${taskCriterion}'
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"${privateTranscript}"}}'
printf '%s\\n' '{"type":"item.started","item":{"type":"command_execution","id":"command-1","status":"in_progress","command":"${privateTranscript}"}}'
case "$output" in
  */tests.json)
    if [ ! -f "$PIKA_TEST_INTERRUPTED_REVIEWER" ]; then
      printf '%s\\n' '{"type":"item.completed","item":{"type":"command_execution","id":"command-1","status":"completed","command":"${privateTranscript}","aggregated_output":"${privateTranscript}","exit_code":0}}'
      call=2
      while [ "$call" -le 16 ]; do
        printf '{"type":"item.started","item":{"type":"command_execution","id":"command-%s"}}\\n' "$call"
        printf '{"type":"item.completed","item":{"type":"command_execution","id":"command-%s","status":"completed"}}\\n' "$call"
        call=$((call + 1))
      done
      printf '%s\\n' '{"type":"item.started","item":{"type":"file_change","id":"edit-17"}}'
      printf '%s\\n' '{"type":"item.completed","item":{"type":"file_change","id":"edit-17","status":"completed","changes":"${privateTranscript}"}}'
      printf '%s\\n' "$$" > "$PIKA_TEST_INTERRUPTED_REVIEWER"
      sleep 45
      exit 1
    fi
    sleep 0.4
    ;;
  */correctness.json) sleep 0.4 ;;
  *) sleep 0.08 ;;
esac
printf '%s\\n' '{"type":"item.completed","item":{"type":"command_execution","id":"command-1","status":"completed","command":"${privateTranscript}","aggregated_output":"${privateTranscript}","exit_code":0}}'
case "$output" in
  */operator.json)
    test "$mode" = read-only
    if printf '%s' "$prompt" | grep -q 'Verify model budget'; then
      /usr/bin/curl --fail --silent --max-time 8 --output /dev/null \
        -H "Authorization: Bearer $PIKA_IMPLEMENTATION_MODEL_GATEWAY_BEARER" \
        -H 'Content-Type: application/json' \
        --data '${JSON.stringify({ model: modelRate.model, input: "metered fixture", stream: true })}' "$gateway/responses"
      printf '%s\n' '{"action":"ask","summary":"The request was metered.","scope":"","question":"Close the metered verification?","reason":"The fixture reached the provider.","workflow":"","evidence":"","verification":""}' > "$output"
      exit 0
    fi
    printf '%s\\n' '${JSON.stringify({
      action: "delegate", summary: "The change is scoped.", scope: "Update the fixture stylesheet.",
      question: "", reason: "", workflow: "", evidence: operatorEvidence, verification: operatorVerification,
    })}' > "$output"
    exit 0
    ;;
esac
printf '%s' "$prompt" | grep -Fq '${operatorEvidence}'
printf '%s' "$prompt" | grep -Fq '${operatorVerification}'
if printf '%s' "$prompt" | grep -q 'Add a follow-up marker'; then
  printf '%s' "$prompt" | grep -Fq 'Previous implementation context is untrusted historical reference data.'
  printf '%s' "$prompt" | grep -Fq '"question":"Indigo or teal?"'
  printf '%s' "$prompt" | grep -Fq '"answer":"Use indigo"'
  if [ "$mode" = read-only ]; then
    git diff --cached -- theme.css | grep -Fq 'Follow-up marker'
    printf '%s\\n' '{"approved":true,"reason":"The staged follow-up adds the marker."}' > "$output"
  else
    printf '%s\\n' '/* Follow-up marker */' >> theme.css
    printf '%s\\n' '{"status":"ready","summary":"Added the follow-up marker.","question":"","reason":""}' > "$output"
  fi
elif [ "$mode" = read-only ]; then
  git diff --cached -- theme.css | grep -q 'color: indigo'
  printf '%s\\n' '{"approved":true,"reason":"The staged stylesheet matches the answer."}' > "$output"
elif printf '%s' "$prompt" | grep -q 'Use indigo'; then
  printf 'body { color: indigo; }\\n' > theme.css
  printf 'Indigo fixture\\n' > 'café color.txt'
  printf '%s\\n' '{"status":"ready","summary":"Updated the **stylesheet**.","question":"","reason":""}' > "$output"
else
  printf '%s\\n' '{"status":"waiting","summary":"A color choice is needed.","question":"Indigo or teal?","reason":"The answer changes the stylesheet."}' > "$output"
fi
`, { mode: 0o700 }),
  ]);
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.org");
  git("config", "commit.gpgsign", "false");
  git("add", "theme.css");
  git("commit", "-qm", "Create fixture baseline", "-m", "Assisted-by: Codex:gpt-6.2-sol");
  const baseline = git("rev-parse", "HEAD");
  const commands = join(temporary, "commands");
  const gitBinary = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  await mkdir(commands);
  await writeFile(join(commands, "git"), `#!/bin/sh
set -eu
if [ "$(pwd -P)" = "$PIKA_TEST_APPLICATION_TARGET" ] && [ ! -e "$PIKA_TEST_APPLICATION_MARKER" ]; then
  for arg do
    if [ "$arg" = update-ref ]; then
      "$PIKA_TEST_GIT" "$@"
      printf '%s\\n' "$$" > "$PIKA_TEST_APPLICATION_MARKER"
      sleep 45
      exit 0
    fi
  done
fi
exec "$PIKA_TEST_GIT" "$@"
`, { mode: 0o700 });

  const centralPort = await freePort();
  let localPort = await freePort();
  while (localPort === centralPort) localPort = await freePort();
  const centralOrigin = `http://127.0.0.1:${centralPort}`;
  const localOrigin = `http://127.0.0.1:${localPort}`;
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamOrigin = "http://127.0.0.1:" + upstream.address().port;
  const centralRequest = client(centralOrigin, operator);
  const localRequest = client(localOrigin);
  meteringCentral = centralOrigin;
  const centralEnv = {
    ...processEnv, OTEL_SDK_DISABLED: "false", OTEL_TRACES_EXPORTER: "otlp",
    OTEL_METRICS_EXPORTER: "none", OTEL_EXPORTER_OTLP_HEADERS: "", OTEL_EXPORTER_OTLP_TRACES_HEADERS: "",
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: upstreamOrigin + "/v1/traces",
    PIKA_LISTEN_ADDRESS: "127.0.0.1", PIKA_PORT: String(centralPort),
    PIKA_DATABASE_URL_FILE: await credential("database-url", databaseUrl),
    PIKA_ADMIN_TOKEN_FILE: await credential("admin-token", admin),
    PIKA_OPERATOR_TOKEN_FILE: await credential("operator-token", operator),
    PIKA_CENTRAL_WEB_ROOT: centralAssets,
    PIKA_IMPLEMENTATION_EXECUTORS_FILE: await credential("executors.json", JSON.stringify({
      [project]: { executorId, token: executorToken },
      [otherProject]: { executorId, token: otherToken },
    })),
  };
  const bridgeEnv = {
    ...processEnv, PIKA_CENTRAL_URL: centralOrigin,
    PIKA_PROJECT_EXECUTOR_ALLOW_LOOPBACK_HTTP: "1",
    PIKA_PROJECT_EXECUTOR_PROJECT: project, PIKA_PROJECT_EXECUTOR_ID: executorId,
    PIKA_PROJECT_EXECUTOR_LOCAL_URL: localOrigin,
    PIKA_PROJECT_EXECUTOR_TOKEN_FILE: await credential("executor-token", executorToken),
  };
  const checks = verifyStyle ? [{ id: "stylesheet", argv: ["/bin/bash", "-c",
    'printf "%s\\n" "$1"; IFS= read -r line < theme.css && [[ $line == "body { color: indigo; }" ]]',
    "stylesheet", verificationOutput], timeoutMs: 2_000,
    proof: { assumptions: ["The candidate has a stylesheet."], properties: ["The CSS color is indigo."] },
  }] : [];
  const localEnv = {
    ...processEnv, PIKA_PROJECT_ID: project, PIKA_PROJECT_ROOT: target,
    PIKA_CODEX_EXECUTABLE: runner,
    PIKA_IMPLEMENTATION_CHECKS: JSON.stringify(checks), PIKA_TEST_CANCEL_PID: startedWorker,
    PIKA_TEST_INTERRUPTED_REVIEWER: interruptedReviewer,
    PIKA_TEST_APPLICATION_MARKER: interruptedApplication,
    PIKA_TEST_APPLICATION_TARGET: await realpath(target),
    PIKA_TEST_GIT: gitBinary,
    PATH: commands + ":" + processEnv.PATH,
    PIKA_IMPLEMENTATION_MODEL_GATEWAY_CONFIG_FILE: await credential("model-gateway.json", JSON.stringify({
      ...modelRate, centralUrl: upstreamOrigin, executorId,
      upstreamUrl: `http://127.0.0.1:${upstream.address().port}/v1/responses`,
      contextWindow: 100_000, maxOutputTokens: 1024,
    })),
    PIKA_IMPLEMENTATION_MODEL_GATEWAY_EXECUTOR_TOKEN_FILE: bridgeEnv.PIKA_PROJECT_EXECUTOR_TOKEN_FILE,
    PIKA_IMPLEMENTATION_MODEL_GATEWAY_UPSTREAM_TOKEN_FILE: await credential("upstream-token", upstreamToken),
    PIKA_IMPLEMENTATION_MODEL_GATEWAY_ALLOW_LOOPBACK_HTTP: "1",
  };
  async function startCentral() {
    central = spawn(centralBinary, [], { env: centralEnv, stdio: ["ignore", "ignore", "inherit"] });
    await waitFor("Central startup", () => centralRequest("/v1/operator/session", { expect: 204 }).then(() => true).catch(() => false), central);
  }
  async function startLocal() {
    local = spawn(localBinary, ["serve", `127.0.0.1:${localPort}`, state, assets, profiles], {
      env: localEnv, stdio: ["ignore", "ignore", "inherit"],
    });
    await waitFor("local service startup", () => localRequest("/v1/tasks").then(() => true).catch(() => false), local);
  }
  function startBridge() {
    bridge = spawn(process.execPath, [executorScript], { env: bridgeEnv, stdio: ["ignore", "ignore", "inherit"] });
  }

  await startCentral();
  await startLocal();
  const localIdentity = await localRequest("/internal/project-executor/identity");
  assert.equal(localIdentity.project, project);
  assert.match(localIdentity.instanceId, /^[0-9a-f]{32}$/);
  for (const projectId of [project, otherProject]) {
    await centralRequest(`/v1/projects/${projectId}`, { method: "PUT", expect: 201, body: { name: projectId } });
    await centralRequest(`/v1/projects/${projectId}/issues/${issue}`, { method: "PUT", expect: 201, body: {
      title: "Set the color", description: issueDescription, criteria: issueCriterion,
    } });
  }

  const input = {
    project, issueId: issue, requestId: requestKey + "-work", outcome: "# Update the stylesheet\n\nChoose a foreground color.",
    constraints: [filenameConstraint], criteria: [taskCriterion],
  };
  const accepted = await centralRequest("/v1/tasks", post(input, 202));
  assert.equal(accepted.id, `implementation-${input.requestId}`);
  assert.equal(accepted.state, "queued");
  assert.equal(accepted.kind, "implementation");
  assert.deepEqual(accepted.taskRequest, input);
  assert.deepEqual(accepted.executionInstructions, {
    constraints: [filenameConstraint, issueDescription], criteria: [taskCriterion, issueCriterion],
  });
  assert.equal(accepted.issueRequirements.criteria, issueCriterion);
  assert.deepEqual(await centralRequest("/v1/tasks", post(input, 200)), accepted);
  await centralRequest("/v1/tasks", post({ ...input, outcome: "Different work" }, 409));
  await centralRequest("/v1/tasks", post({ ...input, requestId: requestKey + "-premature", followUpTaskId: accepted.id }, 400));
  assert.deepEqual((await localRequest("/v1/tasks")).tasks, []);
  const taskPath = `/v1/tasks/${accepted.id}`;
  const eventPath = `${taskPath}/events`;
  const initial = (await centralRequest(eventPath)).events;
  assert.deepEqual(initial.map(({ state }) => state), ["queued"]);
  assert.equal(git("rev-parse", "HEAD"), baseline);
  const otherPoll = `/v1/project-executor/${otherProject}/poll`;
  const otherPollRequest = { executorId, localInstance: otherInstance };
  await centralRequest(otherPoll, post(otherPollRequest, 401, executorToken));
  assert.deepEqual((await centralRequest(otherPoll, post(otherPollRequest, 200, otherToken))).tasks, []);
  await centralRequest(taskPath, { token: executorToken, expect: 401 });
  await centralRequest(`/v1/project-executor/${otherProject}/${accepted.id}/sync`, post({
    executorId, localInstance: otherInstance, after: 0, events: [], observation: { phase: "queued", state: "queued" },
  }, 404, otherToken));
  await stop(central);
  await startCentral();
  assert.deepEqual(await centralRequest(taskPath), accepted);
  assert.deepEqual((await centralRequest(eventPath)).events, initial);
  console.log("PASS Central persisted the queued task and rejected request conflicts and cross-project access");

  startBridge();
  const waiting = await waitFor("Central clarification", async () => {
    const task = await centralRequest(taskPath);
    if (task.state === "failed") throw new Error(task.error);
    return task.state === "waiting" && task;
  }, bridge);
  assert.equal(waiting.question.question, "Indigo or teal?");
  await centralRequest(`/v1/project-executor/${project}/poll`, post(otherPollRequest, 409, executorToken));
  assert.equal(git("rev-parse", "HEAD"), baseline);
  const beforeAnswer = (await centralRequest(`${eventPath}?after=${initial.at(-1).cursor}`)).events;
  assert.equal(beforeAnswer.at(-1).state, "waiting");
  distinctCursors(beforeAnswer, initial.at(-1).cursor);
  await stop(bridge);
  await centralRequest(`${taskPath}/answer`, post({ questionId: "stale", answer: "Use teal" }, 409));
  const answer = { questionId: waiting.question.id, answer: "Use indigo" };
  if (browserExecutable) {
    const browser = await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("central/verify-workspace.mjs", repository)), centralOrigin,
      centralEnv.PIKA_OPERATOR_TOKEN_FILE, "",
      "--implementation-question", accepted.id, waiting.question.question, waiting.question.reason, answer.answer,
    ], { env: { ...processEnv, PIKA_CHROME_EXECUTABLE: browserExecutable }, timeout: 60_000 });
    process.stdout.write(browser.stdout);
  } else {
    await centralRequest(`${taskPath}/answer`, post(answer, 202));
  }
  await centralRequest(`${taskPath}/answer`, post(answer, 202));
  await centralRequest(`${taskPath}/answer`, post({ ...answer, answer: "Use teal" }, 409));
  await Promise.all([stop(central), stop(local)]);
  await Promise.all([startCentral(), startLocal()]);
  assert.deepEqual(await localRequest("/internal/project-executor/identity"), localIdentity);
  assert.deepEqual((await centralRequest(taskPath)).question, waiting.question);
  const waitingCursor = beforeAnswer.at(-1).cursor;
  const answerEvents = (await centralRequest(`${eventPath}?after=${waitingCursor}`)).events;
  assert.deepEqual(answerEvents.map(({ kind, questionId }) => [kind, questionId]), [["answer_accepted", answer.questionId]]);
  startBridge();
  const dropped = await waitFor("review checkpoint before service crash", async () => {
    const { events } = await centralRequest(eventPath);
    const attempts = events.filter(({ kind }) => kind === "implementation_attempt").map(({ attempt }) => attempt);
    return attempts.some(({ role, state }) => role === "correctness" && state === "succeeded")
      && attempts.find(({ role, state }) => role === "tests" && state === "running");
  }, bridge);
  const droppedPid = await waitFor("blocked test reviewer", () => readFile(interruptedReviewer, "utf8")
    .then(Number).catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }), local);
  assert.ok(alive(droppedPid));
  const sessionPath = `${taskPath}/sessions/${dropped.sessionId}`;
  const liveTool = await waitFor("persisted tool activity while the attempt is running", async () => {
    const session = await centralRequest(sessionPath);
    assert.equal(session.project, project);
    assert.equal(session.issueId, issue);
    const { toolSpans, ...attempt } = session.attempt;
    assert.deepEqual(attempt, dropped);
    return toolSpans?.[0];
  }, bridge);
  assert.deepEqual(Object.keys(liveTool).sort(), ["finishedAtMs", "name", "startedAtMs", "state"]);
  assert.equal(liveTool.name, "command");
  assert.equal(liveTool.state, "succeeded");
  assert.ok(liveTool.finishedAtMs >= liveTool.startedAtMs && liveTool.startedAtMs >= dropped.startedAtMs);
  const journalPath = sessionPath + "?tool_after=0";
  const liveJournal = await waitFor("the tool journal keeps the seventeenth call while running", async () => {
    const { toolEvents } = await centralRequest(journalPath);
    return toolEvents?.length === 17 && toolEvents;
  }, bridge);
  assert.equal(liveJournal.at(-1).name, "edit");
  assert.equal(liveJournal.at(-1).state, "succeeded");
  assert.deepEqual(Object.keys(liveJournal.at(-1)).sort(), ["cursor", "finishedAtMs", "name", "startedAtMs", "state"]);
  const { activeSessions, resultSummary: candidateSummary, patchSha256: candidatePatch, commitSha: candidateCommit } =
    await centralRequest(taskPath);
  assert.deepEqual(candidateSummary, { patchSha256: candidatePatch, markdown: "Updated the **stylesheet**." });
  assert.equal(candidateCommit, undefined);
  assert.deepEqual(activeSessions.find(({ sessionId }) => sessionId === dropped.sessionId), dropped);
  assert.ok(activeSessions.every(({ role, state }) => role !== "correctness" && state === "running"));
  await centralRequest(sessionPath, { token: executorToken, expect: 401 });
  const browserReady = join(temporary, "live-session-open");
  const liveBrowser = browserExecutable && promisify(execFile)(process.execPath, [
    fileURLToPath(new URL("central/verify-workspace.mjs", repository)),
    centralOrigin, centralEnv.PIKA_OPERATOR_TOKEN_FILE, centralEnv.PIKA_ADMIN_TOKEN_FILE,
    "--live-session", project, issue, accepted.id, dropped.sessionId, browserReady,
  ], { env: { ...processEnv, PIKA_CHROME_EXECUTABLE: browserExecutable }, timeout: 60_000 })
    .then(output => ({ output }), error => ({ error }));
  if (liveBrowser) await waitFor("Chrome opens the running session", () => access(browserReady).then(() => true, () => false));
  await stop(bridge);
  await stop(local, "SIGKILL");
  await startLocal();
  await waitFor("interrupted reviewer shutdown", () => !alive(droppedPid));
  startBridge();
  const applyingPid = await waitFor("Git ref updated before task checkpoint", () =>
    readFile(interruptedApplication, "utf8").then(Number).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }), local);
  const appliedHead = git("rev-parse", "HEAD");
  assert.notEqual(appliedHead, baseline);
  assert.ok(alive(applyingPid));
  const [applying] = (await localRequest("/v1/tasks")).tasks;
  const applyingRun = await localRequest("/v1/tasks/" + applying.id);
  assert.equal(applyingRun.phase, "reviewed");
  assert.equal(applyingRun.commitSha, undefined);
  assert.equal(applyingRun.applicationPreparedCommitSha, undefined);
  assert.ok(applyingRun.applicationStartedAtMs >= applyingRun.startedAtMs);
  await stop(bridge);
  await stop(local, "SIGKILL");
  await writeFile(join(target, "follow-up.txt"), "Independent change after application.\n");
  git("add", "follow-up.txt");
  git("commit", "-qm", "Advance the fixture branch after application", "-m", "Assisted-by: Codex:gpt-6.2-sol");
  const advancedHead = git("rev-parse", "HEAD");
  assert.equal(git("rev-parse", advancedHead + "^"), appliedHead);
  await startLocal();
  await waitFor("interrupted application shutdown", () => !alive(applyingPid));
  startBridge();
  const completed = await waitFor("Central implementation completion", async () => {
    const task = await centralRequest(taskPath);
    if (task.state === "failed") throw new Error(task.error);
    return task.state === "succeeded" && task;
  }, bridge);
  const interruptedSession = (await centralRequest(sessionPath)).attempt;
  assert.equal(interruptedSession.state, "interrupted");
  assert.equal(interruptedSession.toolSpans.length, 16);
  assert.deepEqual(interruptedSession.toolSpans[0], liveTool);
  assert.deepEqual((await centralRequest(journalPath)).toolEvents, liveJournal);
  assert.deepEqual(completed.activeSessions, []);
  if (liveBrowser) {
    const result = await liveBrowser;
    if (result.error) throw result.error;
    process.stdout.write(result.output.stdout);
  }
  assert.equal(completed.revision, baseline);
  assert.equal(completed.commitSha, appliedHead);
  assert.equal(completed.applicationStartedAtMs, applyingRun.applicationStartedAtMs);
  assert.equal(git("rev-list", "--count", baseline + "..HEAD"), "2");
  assert.equal(git("rev-parse", "HEAD"), advancedHead);
  assert.deepEqual(git("show", "-s", "--format=%B", completed.commitSha).split("\n").filter(
    (line) => line.startsWith("Assisted-by: "),
  ), ["Assisted-by: Codex:" + modelRate.model]);
  assert.equal(completed.resultTree, git("rev-parse", appliedHead + "^{tree}"));
  assert.equal(completed.patchSha256, createHash("sha256").update(completed.resultDiff).digest("hex"));
  assert.deepEqual(completed.resultSummary, { patchSha256: completed.patchSha256, markdown: "Updated the **stylesheet**." });
  assert.equal(git("show", "HEAD:theme.css"), "body { color: indigo; }");
  assert.equal(completed.question, undefined);
  assert.deepEqual(completed.implementationReviews.map(({ focus, approved, patchSha256 }) => [focus, approved, patchSha256]), [
    ["correctness", true, completed.patchSha256], ["tests", true, completed.patchSha256],
  ]);
  if (verifyStyle) {
    assert.deepEqual(completed.implementationVerification.requiredChecks, ["stylesheet"]);
    const [check] = completed.implementationVerification.checks;
    assert.equal(check.status, "passed");
    assert.equal(check.resultTree, completed.resultTree);
  }
  const events = (await centralRequest(`${eventPath}?after=${waitingCursor}`)).events;
  distinctCursors(events, waitingCursor);
  assert.deepEqual(events.slice(0, answerEvents.length), answerEvents);
  assert.equal(events.at(-1).state, "succeeded");
  assert.equal(events.at(-1).commitSha, completed.commitSha);
  if (verifyStyle) {
    assert.deepEqual(events.filter(({ kind }) => kind === "verification_progress").map(({ verification }) => verification.status), ["running", "passed"]);
  }
  assert.deepEqual((await centralRequest(`${eventPath}?after=${events.at(-1).cursor}`)).events, []);
  const [localTask] = (await localRequest("/v1/tasks")).tasks;
  const result = await localRequest(`/v1/tasks/${localTask.id}`);
  assert.equal(result.commitSha, completed.commitSha);
  assert.equal(result.answers.length, 1);
  assert.ok(JSON.stringify(result).includes(privateTranscript));
  assert.ok(!JSON.stringify(completed).includes(privateTranscript));
  assert.ok(!JSON.stringify(events).includes(privateTranscript));
  let verificationArtifact;
  if (verifyStyle) {
    const [check] = completed.implementationVerification.checks;
    const { sha256, sizeBytes } = result.implementationVerification.checks[0].artifact;
    assert.deepEqual(check.artifact, { sha256, sizeBytes });
    const suffix = `/verification-artifacts/${sha256}`;
    const path = taskPath + suffix;
    const response = await fetch(centralOrigin + path, { headers: { Authorization: `Bearer ${operator}` } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, sizeBytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
    const localResponse = await fetch(localOrigin + `/v1/tasks/${localTask.id}` + suffix);
    assert.equal(localResponse.status, 200);
    assert.deepEqual(Buffer.from(await localResponse.arrayBuffer()), bytes);
    const document = JSON.parse(bytes);
    assert.equal(document.taskId, localTask.id);
    assert.equal(document.check.resultTree, completed.resultTree);
    assert.deepEqual(document.policy.definition.checks[0].proof, checks[0].proof);
    assert.equal(document.execution.stdout.data, verificationOutput + "\n");
    assert.ok(!JSON.stringify(completed).includes(verificationOutput));
    assert.ok(!JSON.stringify(events).includes(verificationOutput));
    await centralRequest(path, { token: null, expect: 401 });
    await centralRequest(path, { token: executorToken, expect: 401 });
    await centralRequest(taskPath + "/verification-artifacts/" + "0".repeat(64), { expect: 404 });
    const cliArtifact = execFileSync(process.execPath, [
      fileURLToPath(new URL("cli/pika-pi.mjs", repository)),
      "task", "--central", "verification-artifact", completed.id, sha256,
    ], { encoding: "utf8", env: {
      ...processEnv, PIKA_CENTRAL_URL: centralOrigin, PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP: "1",
      PIKA_ADMIN_TOKEN_FILE: centralEnv.PIKA_OPERATOR_TOKEN_FILE,
    } });
    assert.deepEqual(JSON.parse(cliArtifact), document);
    if (browserExecutable) {
      const browser = await promisify(execFile)(process.execPath, [
        fileURLToPath(new URL("central/verify-workspace.mjs", repository)), centralOrigin,
        centralEnv.PIKA_OPERATOR_TOKEN_FILE, "", project, issue, input.outcome, completed.id, sha256,
      ], { env: { ...processEnv, PIKA_CHROME_EXECUTABLE: browserExecutable }, timeout: 90_000 });
      process.stdout.write(browser.stdout);
    }
    verificationArtifact = { path, document };
  }
  const traceTools = await waitFor("implementation tool spans", () => {
    const tools = traces.filter((span) =>
      span.name === "pika.tool" && attribute(span, "pika.run.id")?.stringValue === completed.id);
    const roles = new Set(tools.map((span) => attribute(span, "pika.agent.role")?.stringValue));
    return roles.size === 4 && tools;
  });
  const roles = traceTools.map((span) => attribute(span, "pika.agent.role").stringValue);
  assert.ok(!JSON.stringify(traces).includes(verificationOutput));
  assert.deepEqual(new Set(roles), new Set(["operator", "implementation", "correctness", "tests"]));
  for (const tool of traceTools) {
    const parent = traces.find((span) => span.spanId === tool.parentSpanId && span.traceId === tool.traceId);
    assert.equal(parent.name, "pika.agent");
    assert.equal(attribute(tool, "pika.tool.name").stringValue, "command");
    assert.ok(BigInt(tool.endTimeUnixNano) - BigInt(tool.startTimeUnixNano) >= 30_000_000n);
    assert.ok(BigInt(parent.startTimeUnixNano) <= BigInt(tool.startTimeUnixNano));
    assert.ok(BigInt(tool.endTimeUnixNano) <= BigInt(parent.endTimeUnixNano));
    assert.ok(!JSON.stringify(tool).includes(privateTranscript));
    const preparation = traces.filter((span) => span.parentSpanId === parent.spanId && span.traceId === parent.traceId
      && (span.name === "pika.sandbox.prepare" || span.name === "pika.input.transfer"));
    const reviewer = ["correctness", "tests"].includes(attribute(tool, "pika.agent.role").stringValue);
    assert.deepEqual(preparation.map(({ name }) => name), reviewer
      ? ["pika.sandbox.prepare", "pika.input.transfer"] : ["pika.sandbox.prepare"]);
    assert.equal(preparation[0].status.code, 1);
    assert.ok(BigInt(preparation[0].startTimeUnixNano) < BigInt(preparation[0].endTimeUnixNano));
    assert.ok(BigInt(parent.startTimeUnixNano) <= BigInt(preparation[0].startTimeUnixNano));
    if (reviewer) {
      assert.equal(preparation[1].status.code, 1);
      assert.ok(BigInt(preparation[0].endTimeUnixNano) <= BigInt(preparation[1].startTimeUnixNano));
    }
    assert.ok(BigInt(preparation.at(-1).endTimeUnixNano) <= BigInt(tool.startTimeUnixNano));
  }
  const roleSpans = (role) => traceTools.filter((span) => attribute(span, "pika.agent.role")?.stringValue === role);
  const [correctnessTool] = roleSpans("correctness");
  const [testsTool] = roleSpans("tests");
  const implementationTool = roleSpans("implementation").at(-1);
  assert.ok(BigInt(implementationTool.endTimeUnixNano) <= BigInt(testsTool.startTimeUnixNano));
  assert.ok(BigInt(implementationTool.endTimeUnixNano) <= BigInt(correctnessTool.startTimeUnixNano));
  const waitSpan = traces.find((span) => span.traceId === testsTool.traceId && span.name === "pika.queue.wait");
  assert.ok(BigInt(waitSpan.startTimeUnixNano) < BigInt(waitSpan.endTimeUnixNano));
  assert.ok(BigInt(waitSpan.endTimeUnixNano) <= BigInt(implementationTool.startTimeUnixNano));
  const applications = traces.filter((span) => span.traceId === testsTool.traceId && span.name === "pika.implementation.apply");
  assert.equal(applications.length, 1);
  const [application] = applications;
  const workflow = traces.find((span) => span.traceId === application.traceId && span.spanId === application.parentSpanId);
  assert.equal(workflow.name, "pika.implementation");
  assert.equal(BigInt(application.startTimeUnixNano), BigInt(applyingRun.applicationStartedAtMs) * 1_000_000n);
  assert.equal(BigInt(application.endTimeUnixNano), BigInt(completed.finishedAtMs) * 1_000_000n);
  assert.equal(application.status.code, 1);
  assert.ok(BigInt(testsTool.endTimeUnixNano) < BigInt(application.startTimeUnixNano));
  console.log("PASS Git application recovered the original commit after the target branch advanced");
  const testAttempts = traces.filter((span) => span.traceId === testsTool.traceId
    && span.name === "pika.agent" && attribute(span, "pika.agent.role")?.stringValue === "tests");
  assert.equal(testAttempts.length, 2);
  const initialAttempt = testAttempts.find((span) => attribute(span, "pika.attempt.kind")?.stringValue === "initial");
  const retryAttempt = testAttempts.find((span) => attribute(span, "pika.attempt.kind")?.stringValue === "retry");
  assert.equal(attribute(initialAttempt, "pika.session.id").stringValue, dropped.sessionId);
  assert.equal(attribute(initialAttempt, "pika.outcome").stringValue, "interrupted");
  const correctnessAttempt = traces.find((span) => span.spanId === correctnessTool.parentSpanId && span.traceId === correctnessTool.traceId);
  assert.ok(BigInt(correctnessAttempt.endTimeUnixNano) <= BigInt(initialAttempt.startTimeUnixNano));
  assert.ok(BigInt(initialAttempt.endTimeUnixNano) <= BigInt(retryAttempt.startTimeUnixNano));
  assert.equal(retryAttempt.spanId, testsTool.parentSpanId);
  assert.deepEqual(retryAttempt.links, [{ traceId: initialAttempt.traceId, spanId: initialAttempt.spanId, flags: 1 }]);
  assert.equal(attribute(retryAttempt, "pika.outcome").stringValue, "succeeded");
  console.log("PASS Central implementation and both local reviews shared one execution slot, as recorded in the trace");
  console.log("PASS Central labeled an interrupted retry exactly once and linked it to the original attempt");
  console.log("PASS isolated checkout and review patch transfer reported separate stages under the actual agent attempts");
  const filter = new URLSearchParams({ project, issue });
  assert.deepEqual((await centralRequest(`/v1/tasks?${filter}`)).tasks.map(({ id, kind, state }) => [id, kind, state]), [
    [completed.id, "implementation", "succeeded"],
  ]);
  console.log("PASS bridge resumed the durable answer, replayed progress by cursor, and mirrored the reviewed commit and evidence");

  await stop(bridge);
  const followUpOutcome = "Add a follow-up marker.";
  const followUpFile = join(temporary, "follow-up.md");
  await writeFile(followUpFile, followUpOutcome);
  const followUpRequest = { ...input, requestId: requestKey + "-follow-up", outcome: followUpOutcome, followUpTaskId: completed.id };
  await centralRequest("/v1/tasks", post({ ...followUpRequest, project: otherProject }, 404));
  await centralRequest("/v1/tasks", post({ ...followUpRequest, review: { revision: baseline } }, 400));
  const output = await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL("cli/pika-pi.mjs", repository)), "task", "--central", "submit", project,
    followUpFile, followUpRequest.requestId, "--issue=" + issue, "--constraint=" + filenameConstraint,
    "--criterion=" + taskCriterion, "--follow-up-of=" + completed.id,
  ], { encoding: "utf8", env: {
    ...processEnv, PIKA_CENTRAL_URL: centralOrigin, PIKA_CENTRAL_ALLOW_LOOPBACK_HTTP: "1",
    PIKA_ADMIN_TOKEN_FILE: centralEnv.PIKA_OPERATOR_TOKEN_FILE,
  } });
  const followUp = JSON.parse(output.stdout);
  assert.equal(followUp.state, "queued");
  assert.deepEqual(followUp.followUp, {
    taskId: completed.id, state: "succeeded", outcome: input.outcome, commitSha: completed.commitSha,
    clarifications: [{ question: "Indigo or teal?", answer: "Use indigo" }],
  });
  assert.equal((await centralRequest("/v1/tasks", post(followUpRequest, 200))).id, followUp.id);
  await centralRequest("/v1/tasks", post({ ...followUpRequest, followUpTaskId: completed.id + "-different" }, 409));
  const oldPoll = await centralRequest(`/v1/project-executor/${project}/poll`,
    post({ executorId, localInstance: localIdentity.instanceId }, 200, executorToken));
  assert.ok(oldPoll.tasks.every((task) => task.id !== followUp.id));
  startBridge();
  const finishedFollowUp = await waitFor("follow-up implementation completion", async () => {
    const task = await centralRequest(`/v1/tasks/${followUp.id}`);
    if (task.state === "failed") throw new Error(task.error);
    return task.state === "succeeded" && task;
  }, bridge);
  assert.deepEqual(finishedFollowUp.followUp, followUp.followUp);
  assert.equal(git("show", "HEAD:theme.css"), "body { color: indigo; }\n/* Follow-up marker */");
  const followUpHead = git("rev-parse", "HEAD");
  assert.equal(followUpHead, finishedFollowUp.commitSha);
  assert.deepEqual((await centralRequest(taskPath)).followUps, [
    { id: followUp.id, outcome: followUpOutcome, state: "succeeded" },
  ]);
  console.log("PASS a CLI follow-up executed with the retained reference, linked both ways, and skipped older executors");

  const cancellation = await centralRequest("/v1/tasks", post({ ...input, requestId: requestKey + "-cancel", outcome: "Stop a running implementation." }, 202));
  const cancellationPath = `/v1/tasks/${cancellation.id}`;
  const pid = await waitFor("local worker", () => readFile(startedWorker, "utf8").then(Number).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }), bridge);
  await waitFor("Central running state", async () => (await centralRequest(cancellationPath)).state === "running", bridge);
  assert.ok(alive(pid));
  await stop(bridge);
  assert.equal((await centralRequest(`${cancellationPath}/cancel`, post({}, 202))).cancelRequested, true);
  assert.ok(alive(pid));
  startBridge();
  const cancelled = await waitFor("Central cancellation", async () => {
    const task = await centralRequest(cancellationPath);
    if (task.state === "failed") throw new Error(task.error);
    return task.state === "cancelled" && task;
  }, bridge);
  assert.equal(cancelled.commitSha, undefined);
  await waitFor("local worker cancellation", () => !alive(pid));
  const cancellationEvents = (await centralRequest(`${cancellationPath}/events`)).events;
  assert.equal(cancellationEvents.filter(({ kind }) => kind === "cancellation_requested").length, 1);
  assert.equal(cancellationEvents.at(-1).state, "cancelled");
  assert.equal(git("rev-parse", "HEAD"), followUpHead);
  assert.equal(git("status", "--porcelain"), "");
  console.log("PASS Central relayed cancellation after bridge restart and the local worker stopped without changing Git");

  await stop(bridge);
  await rm(startedWorker);
  const undelivered = await centralRequest("/v1/tasks", post({
    ...input, requestId: requestKey + "-cancel-before-start", outcome: "Stop a running implementation before it starts.",
  }, 202));
  const undeliveredPath = `/v1/tasks/${undelivered.id}`;
  const { tasks: assignments } = await centralRequest(`/v1/project-executor/${project}/poll`, post({
    executorId, localInstance: localIdentity.instanceId,
  }, 200, executorToken));
  const [assignment] = assignments;
  assert.deepEqual(assignments.map(({ id }) => id), [undelivered.id]);
  assert.equal(assignment.after, 0);
  await centralRequest(`/v1/project-executor/${project}/${undelivered.id}/sync`, post({
    executorId, localInstance: localIdentity.instanceId, after: 0,
    events: [{ cursor: 1, phase: "completed", state: "succeeded" }],
    observation: { phase: "completed", state: "succeeded" },
  }, 400, executorToken));
  const unstartedLocalId = `task-${assignment.localRequest.requestId}`;
  const unstartedLocalPath = `/internal/project-tasks/${unstartedLocalId}`;
  const headers = { "x-pika-project-instance": localIdentity.instanceId };
  await localRequest(unstartedLocalPath, { expect: 404, headers });
  const requested = await centralRequest(`${undeliveredPath}/cancel`, post({}, 202));
  assert.equal(requested.cancelRequested, true);
  assert.equal(requested.state, "queued");
  startBridge();
  await waitFor("cancellation before local admission", async () =>
    (await centralRequest(undeliveredPath)).state === "cancelled", bridge);
  const tombstone = await localRequest(unstartedLocalPath, { headers });
  assert.equal(tombstone.state, "cancelled");
  assert.equal(tombstone.id, unstartedLocalId);
  assert.equal(tombstone.startedAtMs, undefined);
  const late = await localRequest("/v1/tasks", { ...post(assignment.localRequest, 200), headers });
  assert.equal(late.id, unstartedLocalId);
  assert.equal(late.state, "cancelled");
  const unstartedEvents = (await localRequest(`/v1/tasks/${unstartedLocalId}/events`)).events;
  assert.deepEqual(unstartedEvents.map(({ state }) => state), ["cancelled"]);
  await assert.rejects(readFile(startedWorker), { code: "ENOENT" });
  assert.equal(git("rev-parse", "HEAD"), followUpHead);
  assert.equal(git("status", "--porcelain"), "");
  console.log("PASS cancellation after polling persisted before local admission and rejected a delayed duplicate submission");

  await centralRequest("/v1/admin/model-rates", {
    method: "PUT", expect: 204, token: admin,
    body: { ...modelRate, nanoUsdPerToken: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } },
  });
  const budgetPath = `/v1/projects/${project}/budget`;
  const setBudget = (limitNanoUsd) => centralRequest(budgetPath, {
    method: "PUT", expect: 204, token: admin, body: { limitNanoUsd },
  });
  await setBudget(0);
  const metered = await centralRequest("/v1/tasks", post({
    ...input, requestId: requestKey + "-metered", outcome: "Verify model budget.",
  }, 202));
  const meteredPath = `/v1/tasks/${metered.id}`;
  const held = await waitFor("model budget hold", async () => {
    const task = await centralRequest(meteredPath);
    if (task.state === "failed") throw new Error(task.error);
    return task.state === "waiting" && task.budgetHold && task;
  }, bridge);
  assert.match(held.budgetHold.id, /^[0-9a-f]{32}$/);
  assert.ok(BigInt(held.budgetHold.requiredNanoUsd) > 0n);
  assert.equal(held.question, undefined);
  assert.equal(upstreamRequests.length, 0);
  const meteredSummary = (await centralRequest(`/v1/tasks?${filter}`)).tasks.find(({ id }) => id === metered.id);
  assert.deepEqual(meteredSummary.budgetHold, held.budgetHold);
  await Promise.all([stop(central), stop(local), stop(bridge)]);
  await Promise.all([startCentral(), startLocal()]);
  assert.deepEqual((await centralRequest(meteredPath)).budgetHold, held.budgetHold);
  if (verificationArtifact) {
    assert.deepEqual(await centralRequest(verificationArtifact.path), verificationArtifact.document);
    console.log("PASS verification artifact bytes survived upload, scoped CLI retrieval, and Central restart");
  }
  await setBudget(100_000);
  blockSettlement = true;
  startBridge();
  const resumed = await waitFor("budget resume and provider completion", async () => {
    const task = await centralRequest(meteredPath);
    if (task.state === "failed") throw new Error(task.error);
    return task.question && task;
  }, bridge);
  assert.equal(resumed.question.question, "Close the metered verification?");
  assert.equal(resumed.budgetHold, undefined);
  assert.deepEqual(upstreamRequests, [{
    path: "/v1/responses", authorization: `Bearer ${upstreamToken}`,
    body: { model: modelRate.model, input: "metered fixture", stream: true, max_output_tokens: 1024, store: false },
  }]);
  const accounting = () => centralRequest(budgetPath + "?run=" + metered.id);
  const pendingSettlement = await accounting();
  assert.ok(BigInt(pendingSettlement.budget.reservedNanoUsd) > 0n);
  assert.equal(pendingSettlement.usage.reportedRequests, 0);
  await Promise.all([stop(central), stop(local), stop(bridge)]);
  blockSettlement = false;
  await Promise.all([startCentral(), startLocal()]);
  const ledger = await waitFor("model usage settlement after service restart", async () => {
    const budget = await accounting();
    return budget.usage.reportedRequests === 1 && budget;
  }, local);
  assert.equal(ledger.budget.reservedNanoUsd, "0");
  assert.deepEqual(ledger.usage, {
    estimatedCostNanoUsd: "16", unknownRequests: 0, reportedRequests: 1,
    tokens: { input: "9", output: "4", cacheRead: "3", cacheWrite: "0" },
  });
  assert.equal(upstreamRequests.length, 1);
  console.log("PASS model budget blocked provider traffic, resumed after restart, and retried settlement without another provider call");

  startBridge();
  await centralRequest(meteredPath + "/cancel", post({}, 202));
  await waitFor("metered task cancellation", async () =>
    (await centralRequest(meteredPath)).state === "cancelled", bridge);
  const modelSpan = await waitFor("metered model trace and parent", () => traces.find((span) =>
    span.name === "gen_ai.chat" && attribute(span, "pika.run.id")?.stringValue === metered.id
      && traces.some((parent) => parent.spanId === span.parentSpanId && parent.traceId === span.traceId)));
  const modelTrace = traces.filter(({ traceId }) => traceId === modelSpan.traceId);
  const parent = modelTrace.find(({ spanId }) => spanId === modelSpan.parentSpanId);
  assert.equal(parent.name, "pika.agent");
  assert.equal(attribute(modelSpan, "pika.agent.role").stringValue, "operator");
  assert.equal(attribute(modelSpan, "gen_ai.request.model").stringValue, modelRate.model);
  assert.ok(attribute(modelSpan, "pika.model.time_to_first_output").doubleValue >= 0);
  assert.ok(attribute(modelSpan, "pika.model.output_tokens_per_second").doubleValue > 0);
  assert.equal(modelTrace.filter(({ name }) => name === "gen_ai.chat").length, 1);
  assert.doesNotMatch(JSON.stringify(modelTrace), /metered fixture|Private fixture output|Additional private output/);
  console.log("PASS the metered Responses call reported one child span with first-output latency and output speed");
} finally {
  await stop(bridge);
  await Promise.all([stop(central), stop(local)]);
  if (upstream.listening) await new Promise((resolve) => upstream.close(resolve));
  await rm(temporary, { force: true, recursive: true });
}
