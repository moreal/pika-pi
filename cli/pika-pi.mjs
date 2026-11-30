#!/usr/bin/env -S node --experimental-import-meta-resolve
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { buffer, text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { deviceReview, deviceReviewUsage, reviewInput, reviewWorkflow, reviewWorkflowOption, reviewUsage, workspace, workspaceUsage } from "./central-review.mjs";
import { createForegroundTools } from "./foreground.mjs";
import { centralClient } from "../pi-runtime/central-client.mjs";

const usage = `Usage:
  pika-pi submit <issue-id> <markdown-path|-> <request-id>
  pika-pi config <agent> [--skills=name,...]
  pika-pi run [--fixture] <agent> [--skills=name,...] [--sandbox=<json>] [<markdown-path|->]
  pika-pi resume [--fixture] <session-id> [<markdown-path|->]
  pika-pi session show <session-id>
  pika-pi list [phase]
  pika-pi status <run-id>
  pika-pi cancel <run-id>
  pika-pi answer <run-id> <question-id> <markdown-path|->
  pika-pi watch <run-id> [after-cursor]
  pika-pi task submit <project> <markdown-path|-> <request-id> [--issue=<id>] [--constraint=<text>]... [--criterion=<text>]... [--input=<file>]... [--skills=<role>:<name,...>]... [--sandbox=<json>]
  pika-pi task list [--project=<id>] [--state=<state>]
  pika-pi task status <id>
  pika-pi task verification-artifact <id> <sha256>
  pika-pi task watch <id> [after-cursor]
  pika-pi task answer <id> <question-id> <markdown-path|->
  pika-pi task cancel <id>
  pika-pi task operator-session <project>
  pika-pi task --central submit <project> <markdown-path|-> <request-id> [[--follow-up-of=<task-id>] [--input=<file>]... [--skills=<role>:<name,...>]... [--sandbox=<json>] | --revision=<sha> [--patch=<path|->] [--workflow=<name>] [--checkout=<path> | --patch-only=true]] [--issue=<id>] [--constraint=<text>]... [--criterion=<text>]...
  pika-pi task --central list [--project=<id>] [--issue=<id>] [--kind=<implementation|review>] [--state=<state>]
  pika-pi task --central verification-artifact <id> <sha256>
  pika-pi task --central <status|watch|answer|cancel> ...
  pika-pi task --central group submit <markdown-path|-> <request-id> (--target=<project[:issue]> ... | --targets=<json-path|->) [--planning-project=<project>]
  pika-pi task --central group status <group-id>
  pika-pi task --central group watch <group-id> [after-cursor]
  pika-pi task --central group cancel <group-id>
${deviceReviewUsage}
${reviewUsage}
${workspaceUsage}

PIKA_SERVICE_URL defaults to http://127.0.0.1:8765.`;

async function request(path, method = "GET", body, traceparent) {
  const base = process.env.PIKA_SERVICE_URL ?? "http://127.0.0.1:8765";
  const response = await fetch(new URL(path, base), { method, signal: AbortSignal.timeout(10_000),
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(traceparent ? { traceparent } : {}),
    },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch((error) => {
    if (response.ok || !(error instanceof SyntaxError)) throw error;
  });
  if (!response.ok) throw Object.assign(new Error(result?.error ?? `HTTP ${response.status}`), { status: response.status });
  return result;
}

function print(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function readMarkdown(path) {
  return text(path === "-" ? process.stdin : createReadStream(path));
}

async function readInputArtifacts(paths) {
  if (paths.length > 8) throw new Error("Expected at most eight input artifacts.");
  const artifacts = [];
  const names = new Set();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let remaining = 64 * 1024;
  for (const path of paths) {
    const name = basename(path);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || names.has(name)) {
      throw new Error("Input artifacts must have distinct names of up to 64 letters, digits, '.', '_' or '-' starting with a letter or digit.");
    }
    names.add(name);
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error(`Expected "${name}" to be a regular input file.`);
      const bytes = await buffer(file.createReadStream({ start: 0, end: remaining, autoClose: false }));
      if (bytes.length > remaining) throw new Error("Input artifacts must fit within 64 KiB total.");
      let content;
      try { content = decoder.decode(bytes); }
      catch { throw new Error(`Input artifact "${name}" must be UTF-8 text.`); }
      if (!content || content.includes("\0")) throw new Error(`Input artifact "${name}" must be nonempty text without NUL characters.`);
      artifacts.push({ kind: "text", name, sha256: createHash("sha256").update(bytes).digest("hex"), content });
      remaining -= bytes.length;
    } finally {
      await file.close();
    }
  }
  return artifacts;
}

async function answerRun(send, path, questionId, markdownPath) {
  return send(path, "POST", { questionId, answer: await readMarkdown(markdownPath) });
}

async function watchRun(send, path, start = "0", { stopAtTerminalEvent = true } = {}) {
  if (!/^\d+$/.test(start) || !Number.isSafeInteger(Number(start))) {
    throw new Error("Expected a non-negative event cursor.");
  }
  const terminal = new Set(["completed", "succeeded", "failed", "cancelled", "error"]);
  const failed = new Set(["failed", "cancelled", "error"]);
  const transientNetwork = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH",
    "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
  let cursor = Number(start);
  let retries = 0;
  while (true) {
    let page;
    try {
      page = await send(`${path}?after=${cursor}`);
    } catch (error) {
      const retryable = error.status === 408 || error.status === 429 || error.status >= 500 ||
        error.name === "TimeoutError" || transientNetwork.has(error.cause?.code);
      if (!retryable || retries === 8) throw error;
      await delay(Math.min(250 * 2 ** retries, 2_000));
      retries++;
      continue;
    }
    retries = 0;
    for (const event of page.events) {
      print(event);
      cursor = event.cursor;
      const state = event.state ?? event.phase;
      if (stopAtTerminalEvent && terminal.has(state)) {
        if (failed.has(state)) process.exitCode = 1;
        return;
      }
    }
    const state = page.state ?? page.phase;
    if (page.events.length === 0 && terminal.has(state)) {
      if (failed.has(state)) process.exitCode = 1;
      return;
    }
    await delay(750);
  }
}

function taskOptions(args, single, repeated = {}) {
  const options = {};
  for (const arg of args) {
    const equals = arg.indexOf("=");
    const name = arg.slice(2, equals);
    const value = arg.slice(equals + 1);
    if (!arg.startsWith("--") || equals < 3 || !value.trim()) throw new Error(usage);
    if (Object.hasOwn(repeated, name)) {
      (options[repeated[name]] ??= []).push(value);
    } else if (Object.hasOwn(single, name) && !Object.hasOwn(options, single[name])) {
      options[single[name]] = value;
    } else {
      throw new Error(usage);
    }
  }
  return options;
}

function taskSkillSelection(specs) {
  const selection = {};
  for (const spec of specs) {
    const [role, names, extra] = spec.split(":");
    if (!["operator", "implementation", "reviewer"].includes(role) || names === undefined || extra !== undefined) {
      throw new Error("Expected --skills=<operator|implementation|reviewer>:<name,...>. An empty list clears role defaults.");
    }
    const skills = names === "" ? [] : names.split(",");
    if (Object.hasOwn(selection, role) || skills.length > 16 ||
        new Set(skills).size !== skills.length || skills.some((name) => !/^[a-z0-9_-]{1,64}$/.test(name))) {
      throw new Error("Select each role once with at most 16 distinct skill names.");
    }
    selection[role] = skills;
  }
  return selection;
}

function sandboxOption(value) {
  let sandbox;
  try {
    sandbox = JSON.parse(value);
  } catch {
    throw new Error("Expected a JSON object for --sandbox.");
  }
  if (sandbox === null || typeof sandbox !== "object" || Array.isArray(sandbox)) {
    throw new Error("Expected a JSON object for --sandbox.");
  }
  return sandbox;
}

async function submitWithTrace(kind, id, submit) {
  const { implementationSubmissionTrace, reviewSubmissionTrace } = await import("../pi-runtime/telemetry.ts");
  const createTrace = kind === "review" ? reviewSubmissionTrace : implementationSubmissionTrace;
  const trace = createTrace(id, process.env);
  let status = "failed";
  try {
    const result = await submit(trace.traceparent);
    status = "succeeded";
    print(result);
  } finally {
    await trace.finish(status);
  }
}

function validateImplementationRequestId(requestId) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(requestId)) {
    throw new Error("Expected a request ID of at most 64 ASCII letters, digits or hyphens.");
  }
}

const workspaceIdentifier = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;

async function groupTargets({ targetsPath, targetSpecs = [] }, outcomePath) {
  if (targetsPath !== undefined && (targetSpecs.length || (targetsPath === "-" && outcomePath === "-"))) {
    throw new Error("Supply targets once and use standard input for either the outcome or the targets.");
  }
  const targets = targetsPath === undefined ? targetSpecs.map((target) => {
    const [project, issueId, extra] = target.split(":");
    if (extra !== undefined) throw new Error("Expected a project identifier with an optional ':issue' suffix.");
    return { project, issueId };
  }) : JSON.parse(await readMarkdown(targetsPath));
  if (!Array.isArray(targets) || targets.length < 2 || targets.length > 8) {
    throw new Error("Expected between two and eight project targets.");
  }
  for (const target of targets) {
    if (!target || typeof target.project !== "string" || !workspaceIdentifier.test(target.project) ||
        (target.issueId != null && (typeof target.issueId !== "string" || !workspaceIdentifier.test(target.issueId)))) {
      throw new Error("Expected each target to have a project identifier and an optional issue identifier.");
    }
  }
  if (new Set(targets.map(({ project }) => project)).size !== targets.length) {
    throw new Error("Expected distinct project targets.");
  }
  return targets;
}

async function taskGroup(send, [action, ...args]) {
  const groups = "/v1/task-groups";
  if (action === "submit" && args.length >= 2) {
    const [path, requestId, ...flags] = args;
    validateImplementationRequestId(requestId);
    const { planningProject, ...targetOptions } = taskOptions(flags,
      { targets: "targetsPath", "planning-project": "planningProject" }, { target: "targetSpecs" });
    const targets = await groupTargets(targetOptions, path);
    if (planningProject !== undefined && !targets.some(({ project }) => project === planningProject)) {
      throw new Error("The planning project must be one of the task group targets.");
    }
    const outcome = await readMarkdown(path);
    if (!outcome.trim()) throw new Error("Expected a nonempty task outcome.");
    await submitWithTrace("implementation", `group-${requestId}`, (traceparent) =>
      send(groups, "POST", { requestId, outcome, targets, planningProject }, traceparent));
    return;
  }

  const [id, ...parameters] = args;
  if (!id) throw new Error(usage);
  if (!/^group-[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error("Expected a task group identifier.");
  const path = `${groups}/${id}`;
  if (action === "watch" && parameters.length <= 1) {
    await watchRun(send, `${path}/events`, parameters[0], { stopAtTerminalEvent: false });
  } else if (action === "status" && parameters.length === 0) {
    print(await send(path));
  } else if (action === "cancel" && parameters.length === 0) {
    print(await send(`${path}/cancel`, "POST"));
  } else {
    throw new Error(usage);
  }
}

async function task(inputs) {
  const remote = inputs[0] === "--central";
  const [action, ...args] = remote ? inputs.slice(1) : inputs;
  if (action === "verification-artifact") {
    if (args.length !== 2) throw new Error(usage);
    const [id, sha256] = args;
    if (!id.length || id.length > 100 || /[^A-Za-z0-9-]/.test(id) ||
        sha256.length !== 64 || /[^a-f0-9]/.test(sha256)) {
      throw new Error("Expected a task identifier and a lowercase SHA-256 digest.");
    }
    const send = remote ? await centralClient(process.env) : request;
    print(await send(`/v1/tasks/${id}/verification-artifacts/${sha256}`));
    return;
  }
  if (action === "operator-session") {
    const [project] = args;
    if (remote || args.length !== 1) throw new Error(usage);
    if (!workspaceIdentifier.test(project)) {
      throw new Error("Expected a project identifier.");
    }
    const session = await request(`/v1/projects/${encodeURIComponent(project)}/operator-session`);
    if (session?.project !== project || typeof session.id !== "string" ||
        !/^operator-[a-f0-9]{64}$/.test(session.id) || !Array.isArray(session.turns)) {
      throw new Error("The service returned an invalid project operator session.");
    }
    print(session);
    return;
  }
  if (action === "group") {
    if (!remote) throw new Error(usage);
    await taskGroup(await centralClient(process.env), args);
    return;
  }
  const send = remote ? await centralClient(process.env) : request;
  const tasks = "/v1/tasks";
  if (action === "submit" && args.length >= 3) {
    const [project, path, requestId, ...flags] = args;
    const single = { issue: "issueId", sandbox: "sandboxJson", ...(remote && {
      revision: "revision", patch: "patchPath", workflow: "workflow", checkout: "checkout", "patch-only": "patchOnly",
      "follow-up-of": "followUpTaskId",
    }) };
    const { revision, patchPath, workflow, checkout, patchOnly, sandboxJson, inputPaths = [], skillSpecs = [], ...options } = taskOptions(flags, single,
      { constraint: "constraints", criterion: "criteria", input: "inputPaths", skills: "skillSpecs" });
    if ((path === "-" && patchPath === "-") ||
        (!revision && [patchPath, workflow, checkout, patchOnly].some((flag) => flag !== undefined)) ||
        (patchOnly !== undefined && (patchOnly !== "true" || patchPath === undefined || checkout !== undefined))) throw new Error(usage);
    if (revision && inputPaths.length) throw new Error("Input files are supported for implementation tasks.");
    if (revision && skillSpecs.length) throw new Error("Project skill selection is supported for implementation tasks.");
    if (revision && sandboxJson !== undefined) throw new Error("Project sandbox overrides are supported for implementation tasks.");
    if (options.followUpTaskId !== undefined && (revision || !options.issueId || !/^implementation-[A-Za-z0-9-]{1,64}$/.test(options.followUpTaskId))) {
      throw new Error("A follow-up requires an issue and a previous Central implementation task ID.");
    }
    const sandbox = sandboxJson === undefined ? undefined : sandboxOption(sandboxJson);
    const reviewOptions = reviewWorkflowOption(workflow);
    if (revision && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new Error("Expected a full Git revision");
    const outcome = await readMarkdown(path);
    if (!outcome.trim()) throw new Error("Expected a nonempty task outcome.");
    const input = { requestId, project, outcome, ...options };
    if (revision) {
      await submitWithTrace("review", `task-${requestId}`, async (traceparent) => {
        const review = await reviewInput(send, project, revision, patchPath, { checkout, patchOnly: patchOnly === "true" });
        return send(tasks, "POST", { ...input, review: { ...review, ...reviewOptions } }, traceparent);
      });
    } else {
      validateImplementationRequestId(requestId);
      if (inputPaths.length) input.inputArtifacts = await readInputArtifacts(inputPaths);
      if (skillSpecs.length) input.skills = taskSkillSelection(skillSpecs);
      if (sandbox && Object.keys(sandbox).length) input.sandbox = sandbox;
      const id = `${remote ? "implementation" : "task"}-${requestId}`;
      await submitWithTrace("implementation", id, (traceparent) => send(tasks, "POST", input, traceparent));
    }
    return;
  }
  if (action === "list") {
    const filters = new URLSearchParams(taskOptions(args, { project: "project", state: "state", ...(remote && { issue: "issue", kind: "kind" }) }));
    const results = [];
    while (true) {
      const page = await send(filters.size ? `${tasks}?${filters}` : tasks);
      results.push(...page.tasks);
      if (!remote || !page.nextCursor) break;
      if (page.nextCursor === filters.get("after")) throw new Error("Central repeated a task list cursor");
      filters.set("after", page.nextCursor);
    }
    print(results);
    return;
  }
  if (args.length === 0) throw new Error(usage);
  const [id, ...parameters] = args;
  const path = `${tasks}/${encodeURIComponent(id)}`;
  if (action === "watch" && parameters.length <= 1) {
    await watchRun(send, `${path}/events`, parameters[0]);
  } else if (action === "answer" && parameters.length === 2) {
    print(await answerRun(send, `${path}/answer`, ...parameters));
  } else if (action === "cancel" && parameters.length === 0) {
    print(await send(`${path}/cancel`, "POST"));
  } else if (action === "status" && parameters.length === 0) {
    print(await send(path));
  } else {
    throw new Error(usage);
  }
}

async function conversation(turn, sessionId) {
  if (!process.stdin.isTTY) throw new Error("Pass a Markdown path or '-' when reading a prompt outside a terminal");
  const { interactiveTrace } = await import("../pi-runtime/telemetry.ts");
  const trace = interactiveTrace();
  const terminal = createInterface({
    input: process.stdin, output: process.stderr, terminal: true, prompt: "pika> ",
  });
  const lifetime = new AbortController();
  let outcome = "succeeded";
  let open = true;
  terminal.once("close", () => { open = false; });
  const interrupt = () => {
    lifetime.abort();
    terminal.close();
  };
  terminal.on("SIGINT", interrupt);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  process.stderr.write("Enter a prompt or type /exit to leave.\n");
  try {
    const lines = terminal[Symbol.asyncIterator]();
    terminal.prompt();
    for await (const line of lines) {
      const command = line.trim();
      if (command === "/exit" || lifetime.signal.aborted) break;
      if (command) {
        const openTools = createForegroundTools(lifetime.signal);
        const result = await turn(line, sessionId, { openTools, signal: lifetime.signal, traceParent: trace.parent });
        if (!sessionId) {
          sessionId = result.sessionId;
          process.stderr.write(`Session ${sessionId}\n`);
        }
        const reply = stripVTControlCharacters(result.reply).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
        process.stdout.write(reply + "\n");
      }
      if (open) terminal.prompt();
    }
  } catch (error) {
    outcome = "failed";
    if (!lifetime.signal.aborted) throw error;
  } finally {
    terminal.close();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await trace.finish(sessionId, lifetime.signal.aborted ? "cancelled" : outcome);
  }
}

async function foregroundTurn(turn) {
  const lifetime = new AbortController();
  const interrupt = () => lifetime.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const openTools = createForegroundTools(lifetime.signal);
    return await turn({ openTools, signal: lifetime.signal });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

async function main([command, ...args]) {
  if (command === "project" || command === "issue") {
    print(await workspace(command, args));
    return;
  }
  if (command === "review") {
    print(await reviewWorkflow(args));
    return;
  }
  if (command === "device-review") {
    print(await deviceReview(args));
    return;
  }
  if (command === "task") {
    await task(args);
    return;
  }
  if (command === "session" && args[0] === "show" && args.length === 2) {
    const { inspectSession } = await import("../pi-runtime/sessions.ts");
    print(await inspectSession(args[1]));
    return;
  }
  if (command === "config" || command === "run") {
    const run = command === "run";
    const fixture = run && args[0] === "--fixture";
    const [agent, ...options] = fixture ? args.slice(1) : args;
    let selection;
    let sandbox;
    while (options[0]?.startsWith("--skills=") || (run && options[0]?.startsWith("--sandbox="))) {
      const option = options.shift();
      if (option.startsWith("--skills=") && selection === undefined) {
        selection = option.slice("--skills=".length);
      } else if (run && option.startsWith("--sandbox=") && sandbox === undefined) {
        try {
          sandbox = JSON.parse(option.slice("--sandbox=".length));
        } catch {
          throw new Error("Expected a JSON object for --sandbox");
        }
      } else {
        throw new Error(usage);
      }
    }
    if (!agent || options.length > (run ? 1 : 0)) throw new Error(usage);
    const { resolveAgent } = await import("../pi-runtime/config.ts");
    const profile = await resolveAgent({
      agent, cwd: process.cwd(), skills: selection === undefined ? undefined : selection ? selection.split(",") : [],
      sandboxOverride: sandbox,
    });
    if (!run) {
      print(profile);
      return;
    }
    const { startSession, resumeSession } = await import("../pi-runtime/sessions.ts");
    const source = fixture ? "fixture" : "provider";
    if (options.length === 0) {
      await conversation((prompt, sessionId, execution) => sessionId
        ? resumeSession(sessionId, prompt, fixture, execution)
        : startSession(profile, prompt, source, execution));
      return;
    }
    const prompt = await readMarkdown(options[0]);
    if (!prompt.trim()) throw new Error("Expected a nonempty prompt");
    print(await foregroundTurn((execution) => startSession(profile, prompt, source, execution)));
    return;
  }
  if (command === "resume") {
    const fixture = args[0] === "--fixture";
    const inputs = fixture ? args.slice(1) : args;
    if (inputs.length < 1 || inputs.length > 2) throw new Error(usage);
    const [sessionId, path] = inputs;
    const { resumeSession, validateSessionId } = await import("../pi-runtime/sessions.ts");
    validateSessionId(sessionId);
    if (path === undefined) {
      await conversation((prompt, id, execution) => resumeSession(id, prompt, fixture, execution), sessionId);
      return;
    }
    const prompt = await readMarkdown(path);
    if (!prompt.trim()) throw new Error("Expected a nonempty prompt");
    print(await foregroundTurn((execution) => resumeSession(sessionId, prompt, fixture, execution)));
    return;
  }
  if (command === "submit" && args.length === 3) {
    const [issueId, path, requestId] = args;
    validateImplementationRequestId(requestId);
    const prompt = await readMarkdown(path);
    await submitWithTrace("implementation", `implementation-${requestId}`, async (traceparent) => {
      const run = await request("/api/implementations", "POST", { issueId, prompt, requestId }, traceparent);
      return { id: run.id, phase: run.phase, traceId: run.traceId };
    });
    return;
  }
  if (command === "list" && args.length <= 1) {
    const { runs } = await request("/api/inventory");
    print(args.length ? runs.filter(({ phase }) => phase === args[0]) : runs);
    return;
  }
  if (command === "answer" && args.length === 3) {
    const [id, questionId, path] = args;
    print(await answerRun(request, `/api/run-answers/${encodeURIComponent(id)}`, questionId, path));
    return;
  }
  if (command === "cancel" && args.length === 1) {
    print(await request(`/api/run-cancellations/${encodeURIComponent(args[0])}`, "POST"));
    return;
  }
  if (command === "status" && args.length === 1) {
    print(await request(`/api/runs/${encodeURIComponent(args[0])}`));
    return;
  }
  if (command === "watch" && args.length >= 1 && args.length <= 2) {
    const [id, start] = args;
    await watchRun(request, `/api/run-events/${encodeURIComponent(id)}`, start);
    return;
  }
  if (command === "--help" || command === "-h") {
    process.stdout.write(usage + "\n");
    return;
  }
  throw new Error(usage);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`pika-pi: ${error.message}\n`);
  process.exitCode = 1;
}
