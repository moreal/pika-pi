import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadModelBroker } from "../device/model-broker.mjs";

const [origin, credentialFile, adminFile, ...fixtureArgs] = process.argv.slice(2);
const taskGroupProjects = fixtureArgs[0] === "--task-group" ? fixtureArgs.slice(1) : [];
if (fixtureArgs[0] === "--task-group") assert.equal(taskGroupProjects.length, 2);
const capacityProjects = fixtureArgs[0] === "--execution-capacity" ? fixtureArgs.slice(1) : [];
if (fixtureArgs[0] === "--execution-capacity") {
  assert.equal(capacityProjects.length, 2);
  assert.ok(adminFile);
}
const reviewQuestionFixture = fixtureArgs[0] === "--review-question";
const reviewCriteriaFixture = fixtureArgs[0] === "--review-criteria";
if (reviewQuestionFixture || reviewCriteriaFixture) {
  assert.equal(fixtureArgs.length, 1);
  assert.ok(adminFile);
}
const liveSession = fixtureArgs[0] === "--live-session" ? fixtureArgs.slice(1) : [];
if (liveSession.length) assert.equal(liveSession.length, 5);
const implementationQuestion = fixtureArgs[0] === "--implementation-question" ? fixtureArgs.slice(1) : [];
if (implementationQuestion.length) assert.equal(implementationQuestion.length, 4);
const taskUpdates = fixtureArgs[0] === "--task-updates" ? fixtureArgs.slice(1) : [];
if (fixtureArgs[0] === "--task-updates") {
  assert.equal(taskUpdates.length, 2);
  assert.ok(adminFile);
}
const attentionPath = "/workspace/-/-/work/attention";
const artifactArgs = taskGroupProjects.length || capacityProjects.length || reviewQuestionFixture || reviewCriteriaFixture || liveSession.length || implementationQuestion.length || taskUpdates.length ? [] : fixtureArgs;
const [artifactProject, artifactIssue, artifactOutcome, artifactTask, artifactDigest] = artifactArgs;
if (artifactArgs.length) {
  assert.equal(artifactArgs.length, 5);
  assert.match(artifactDigest, /^[a-f0-9]{64}$/);
}
const entryPath = liveSession.length
  ? "/workspace/" + liveSession.slice(0, 2).map(encodeURIComponent).join("/") + "/implementation/" + encodeURIComponent(liveSession[2])
  : artifactArgs.length
  ? `/workspace/${encodeURIComponent(artifactProject)}/${encodeURIComponent(artifactIssue)}`
  : implementationQuestion.length ? attentionPath : "/workspace";
const chrome = process.env.PIKA_CHROME_EXECUTABLE ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const token = (await readFile(credentialFile, "utf8")).trim();
const admin = adminFile && (await readFile(adminFile, "utf8")).trim();
const directory = await mkdtemp(join(tmpdir(), "pika-workspace-browser-"));
const profile = join(directory, "chrome");
const patch = join(directory, "changes.patch");
const project = "browser-" + randomBytes(6).toString("hex");
const browser = spawn(chrome, ["--headless", "--disable-background-networking",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, origin + entryPath],
  { stdio: "ignore" });
let socket;

async function central(path, body, access = admin) {
  const response = await fetch(origin + path, {
    method: body === undefined ? "GET" : "PUT",
    headers: { authorization: "Bearer " + access, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.ok(response.ok, `${path} returned ${response.status}`);
  const text = await response.text();
  return text ? JSON.parse(text) : undefined;
}

async function post(path, body, access, expected) {
  const response = await fetch(origin + path, {
    method: "POST", headers: { authorization: "Bearer " + access, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.ok(expected.includes(response.status), path + " returned " + response.status + " " + text);
  return text ? JSON.parse(text) : undefined;
}

async function recordUsage(id, run, usage) {
  const request = `/v1/projects/${project}/model-requests/${id}`;
  await central(request + "/reservation", {
    run, provider: "browser-fixture", model: "budget-model", version: "v1",
    estimate: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
  await central(request + "/settlement", { usage });
}

async function until(assertion, label) {
  for (let count = 0; count < 150; count++) {
    const result = await assertion();
    if (result) return result;
    if (browser.exitCode !== null) throw new Error("Chrome closed before completing the test");
    await sleep(100);
  }
  throw new Error("Timed out waiting for " + label);
}

try {
  const port = await until(async () => {
    try { return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]; }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }, "DevTools");
  const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
  const page = pages.find((entry) => entry.type === "page");
  assert.ok(page);
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, "open");
  let next = 0;
  const pending = new Map();
  socket.addEventListener("message", ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    if (id) {
      const callbacks = pending.get(id);
      pending.delete(id);
      if (error) callbacks?.reject(new Error(error.message));
      else callbacks?.resolve(result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "Browser evaluation failed");
    return result.result.value;
  };
  const waitFor = (expression, label) => until(() => evaluate(expression), label);
  const bodyHas = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`;
  const click = async (expression) => evaluate(`(${expression}).click()`);
  const fill = (selector, value) => evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("input", {bubbles:true}));
    input.dispatchEvent(new Event("change", {bubbles:true}));
  })()`);
  const submit = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).requestSubmit()`);
  async function verifySubscriptionRateSetup(form) {
    const mode = form + ' select:has(option[value="subscription"])';
    const hint = bodyHas("pika-pi-device-subscription models");
    assert.equal(await evaluate(hint), false);
    await fill(mode, "subscription");
    await waitFor(hint, "Pi model catalog command in subscription setup");
    const value = (name) => evaluate(`document.querySelector(${JSON.stringify(form + ` [name=${name}]`)}).value`);
    assert.equal(await value("provider"), "openai-codex");
    if (admin) {
      const model = `fixture/${project}`;
      for (const provider of ["openai-codex", "openai-codex-preview"]) {
        await central("/v1/admin/model-rates", {
          provider, model, version: "registered", nanoUsdPerToken: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        });
      }
      const picker = form + " .registered-rate-picker";
      await click(`document.querySelector(${JSON.stringify(picker + " summary")})`);
      await fill(picker + ' input[type="search"]', model);
      await click(`[...document.querySelectorAll(${JSON.stringify(picker + " button")})].find((button) => button.textContent === "Search rates")`);
      const selector = JSON.stringify(picker + " select");
      await waitFor(`document.querySelector(${selector})?.options[1]?.textContent === ${JSON.stringify(`openai-codex · ${model} · registered`)}`, "registered Codex rate matches the search");
      assert.equal(await evaluate(`document.querySelector(${selector}).options.length`), 2);
      await fill(picker + " select", "1");
      assert.equal(await value("model"), model);
      assert.equal(await value("version"), "registered");
    }
    await fill(mode, "api-key");
    await waitFor(`!(${hint})`, "hide Pi model catalog command for API key setup");
    assert.equal(await value("model"), "");
    assert.equal(await value("version"), "");
  }
  async function chooseWorkProject(term, id, keyboard = false) {
    const dialog = ".project-filter-dialog[open]";
    const input = dialog + " input[type=search]";
    const trigger = "document.getElementById('work-project-trigger')";
    await click(trigger);
    await waitFor(`document.activeElement === document.querySelector(${JSON.stringify(input)})`, "project search focus");
    await fill(input, term);
    const choice = `[...document.querySelectorAll('${dialog} li button')].find((button) => button.querySelector('small')?.textContent === ${JSON.stringify(id)})`;
    await waitFor(`Boolean(${choice})`, "project filter search result");
    if (keyboard) {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    } else {
      await click(choice);
    }
    await waitFor(`document.activeElement === ${trigger} && !document.querySelector('${dialog}')`, "project filter restores focus");
  }
  const issueSection = (label) => `[...document.querySelectorAll('nav[aria-label="Issue sections"] a')].find(
    (link) => link.textContent === ${JSON.stringify(label)})`;
  async function openIssueSection(label) {
    await waitFor(`Boolean(${issueSection(label)})`, `${label} navigation`);
    await click(issueSection(label));
    await waitFor(`(${issueSection(label)})?.getAttribute('aria-current') === 'page'`, `active ${label} section`);
  }
  async function signIn() {
    await waitFor("document.querySelector('input[type=password]') !== null", "operator form");
    await fill("input[type=password]", token);
    await submit("form[aria-label='Sign in']");
  }
  async function verifyDesignFoundation() {
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitFor("Boolean(document.querySelector('.workspace-account button'))", "signed-in workspace shell");
    const foundation = await evaluate(`(() => {
      const root = getComputedStyle(document.documentElement);
      const main = document.querySelector('main');
      const accountButton = document.querySelector('.workspace-account button');
      return {
        viewport: document.querySelector('meta[name=viewport]')?.content ?? '',
        themeColor: document.querySelector('meta[name=theme-color]')?.content ?? '',
        mainWidth: main?.getBoundingClientRect().width ?? 0,
        mainTabIndex: main?.tabIndex,
        accountButtonHeight: accountButton?.getBoundingClientRect().height ?? 0,
        labels: [...document.querySelectorAll('.nav-label')].map((label) => label.textContent),
        waiting: root.getPropertyValue('--waiting-bg').trim(),
        active: root.getPropertyValue('--active-bg').trim(),
        success: root.getPropertyValue('--success-bg').trim(),
        danger: root.getPropertyValue('--danger-bg').trim(),
        designSystem: {
          scaleSpace4: root.getPropertyValue('--scale-space-4').trim(),
          semanticSurface: root.getPropertyValue('--color-bg-surface').trim(),
          semanticText: root.getPropertyValue('--color-fg-primary').trim(),
          bodySize: root.getPropertyValue('--type-body-size').trim(),
          controlHeight: root.getPropertyValue('--control-height-md').trim(),
          surfaceRadius: root.getPropertyValue('--surface-radius-base').trim(),
        },
      };
    })()`);
    assert.match(foundation.viewport, /viewport-fit=cover/);
    assert.match(foundation.viewport, /interactive-widget=resizes-content/);
    assert.ok(foundation.themeColor);
    assert.ok(foundation.mainWidth >= 1100, `workspace uses only ${foundation.mainWidth}px at 1440px`);
    assert.equal(foundation.mainTabIndex, -1);
    assert.ok(foundation.accountButtonHeight >= 44, `account action is only ${foundation.accountButtonHeight}px tall`);
    assert.ok(foundation.labels.includes('Work'));
    assert.ok(foundation.labels.includes('Runtime'));
    assert.equal(new Set([foundation.waiting, foundation.active, foundation.success, foundation.danger]).size, 4);
    assert.deepEqual(foundation.designSystem, {
      scaleSpace4: '16px', semanticSurface: '#ffffff', semanticText: '#202a26', bodySize: '1rem',
      controlHeight: '44px', surfaceRadius: '10px',
    });
    await send("Emulation.clearDeviceMetricsOverride");
    console.log("PASS: shared product shell has semantic status colors, full-width workspace, mobile metadata, focusable content, and 44px controls");
  }
  async function answerInboxTask(id, question, reason, answer, expectedDraft) {
    const entry = `document.querySelector('.work-inbox-entry[href$="/${id}"]')`;
    const disclosure = `(${entry}).parentElement.querySelector('.inbox-task-question summary')`;
    await waitFor(`Boolean(${entry}) && Boolean(${disclosure})`, "question disclosure");
    await click(disclosure);
    await waitFor(bodyHas(question), "inbox question");
    await waitFor(bodyHas(reason), "inbox question reason");
    assert.equal(await evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), true);
    const form = `.work-inbox-entry[href$="/${id}"] + details form[aria-label="Answer task question"]`;
    const input = form + " [name=answer]";
    if (expectedDraft !== undefined) {
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(input)}).value`), expectedDraft);
    }
    await fill(input, answer);
    await evaluate(`document.querySelector(${JSON.stringify(input)}).focus()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 2 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 2 });
    await waitFor(bodyHas("Answer sent for"), "inbox answer accepted");
    await waitFor(`!(${entry})`, "answered task leaves the inbox");
    assert.equal(await evaluate("document.activeElement.textContent"), "Work inbox");
  }
  if (taskUpdates.length) {
    const [project, executorFile] = taskUpdates;
    const { executorId, token: executorToken } = JSON.parse(await readFile(executorFile, "utf8"))[project];
    const issue = "task-update-check";
    await central(`/v1/projects/${project}`, { name: project });
    await central(`/v1/projects/${project}/issues/${issue}`, { title: "Watch task completion", description: "Verify the live status.", criteria: "" });
    const submitTask = (name) => post("/v1/tasks", {
      requestId: `browser-task-update-${name}`, project, issueId: issue, outcome: `Complete the ${name} task`,
    }, admin, [202]);
    const task = await submitTask("implementation");
    const executor = { executorId, localInstance: randomBytes(16).toString("hex") };
    const root = `/v1/project-executor/${project}`;
    const claim = () => post(root + "/poll", executor, executorToken, [200]);
    const complete = (id, markdown) => {
      const patchSha256 = "3".repeat(64);
      const observation = {
        phase: "completed", state: "succeeded", commitSha: "d".repeat(40),
        ...(markdown && { patchSha256, resultSummary: { patchSha256, markdown } }),
      };
      return post(`${root}/${id}/sync`, {
        ...executor, after: 0, observation,
        events: [{ phase: observation.phase, state: observation.state, commitSha: observation.commitSha, cursor: 1 }],
      }, executorToken, [204]);
    };
    await claim();
    const path = `/workspace/${project}/${issue}/implementation/${task.id}`;
    await send("Page.navigate", { url: origin + path });
    await waitFor(`location.pathname === ${JSON.stringify(path)} && Boolean(document.querySelector('input[type=password]'))`, "task sign-in page");
    await evaluate(`(() => {
      window.taskUpdateStatuses = [];
      const interval = window.setInterval.bind(window);
      window.setInterval = (callback, delay, ...args) => interval(callback, Math.max(delay, 60000), ...args);
      const fetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        if (!String(input).endsWith("/task-updates")) return fetch(input, options);
        return fetch(input, options).then((response) => {
          window.taskUpdateStatuses.push([input, response.status]);
          return response;
        }, (error) => {
          window.taskUpdateStatuses.push([input, error.name]);
          throw error;
        });
      };
    })()`);
    await signIn();
    const state = "document.querySelector('[aria-label=\"Implementation task details\"] [role=status] p')?.textContent";
    await waitFor(`Boolean(${state})`, "implementation details are open");
    const waitForStream = (route) => waitFor(
      `window.taskUpdateStatuses.some(([path, status]) => path === ${JSON.stringify(route)} && status === 200)`,
      `${route} stream responds`,
    );
    await waitForStream(`/v1/projects/${project}/issues/${issue}/task-updates`);
    assert.notEqual(await evaluate(state), "Succeeded");
    const resultSummary = "The parser now preserves Unicode clipboard delimiters.";
    await complete(task.id, resultSummary);
    await waitFor(`${state} === 'Succeeded'`, "committed completion appears without polling");
    assert.equal(await evaluate("location.pathname"), path);
    const queued = await submitTask("queued");
    const inbox = `/workspace/-/-/work/queued?project=${project}&kind=implementation`;
    await evaluate(`history.pushState(null, '', ${JSON.stringify(inbox)}); window.dispatchEvent(new PopStateEvent('popstate'))`);
    await waitForStream("/v1/workspace/task-updates");
    const entry = `document.querySelector('.work-inbox-entry[href$="/${queued.id}"]')`;
    await waitFor(`Boolean(${entry})`, "queued task is visible in the filtered inbox");
    await claim();
    await complete(queued.id);
    await waitFor(`!(${entry})`, "completed task leaves the filtered queue");
    assert.equal(await evaluate("location.pathname + location.search"), inbox);
    assert.equal(await evaluate("window.taskUpdateStatuses.length"), 2);
    console.log("PASS: task detail and filtered Work inbox reflected completion with polling delayed");
    await click("document.querySelector('.workspace-search-trigger')");
    const search = "dialog[aria-labelledby=workspace-search-title]";
    const input = search + " input[type=search]";
    await click(`[...document.querySelectorAll('${search} [aria-label="Search scope"] button')].find(button => button.textContent === 'Tasks')`);
    await fill(input, "delimiters clipboard");
    const hit = `document.querySelector('${search} [aria-label="Search results"] a[href="${path}"]')`;
    await waitFor(`${hit}?.textContent.includes('Unicode clipboard delimiters')`, "task result excerpt is searchable");
    await evaluate(`document.querySelector('${input}').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor(`location.pathname === ${JSON.stringify(path)} && ${bodyHas(resultSummary)}`, "search opens the applied implementation result");
    console.log("PASS: searching result text showed an excerpt and opened the completed task");
    const device = "provider-check-browser";
    const enrollment = randomBytes(32).toString("hex");
    const deviceToken = randomBytes(32).toString("hex");
    await central(`/v1/admin/devices/${device}`, {
      enrollment_token: enrollment, projects: [project], profiles: ["orchestrator"], capacity: 1,
    });
    await post(`/v1/devices/${device}/enroll`, { credential: deviceToken }, enrollment, [204]);
    await post(`/v1/devices/${device}/setup-status`, { kind: "provider_check", outcome: "failed", reason: "credentials" }, deviceToken, [204]);
    const devices = `/workspace/${project}/-/devices`;
    const openSetup = async (path) => {
      await send("Page.navigate", { url: origin + path });
      await signIn();
    };
    await openSetup(`${devices}/review-workers/${device}`);
    await waitFor(bodyHas("sign in to ChatGPT again on the host"), "Device setup explains the missing sign-in");
    const executorCheck = `/v1/projects/${project}/executor/model-check`;
    await post(executorCheck, { executorId, outcome: "failed", reason: "rate_limited" }, executorToken, [204]);
    await openSetup(`${devices}/executor`);
    await waitFor(bodyHas("The provider limited the request."), "executor setup explains the rate limit");
    await post(executorCheck, { executorId, outcome: "passed" }, executorToken, [204]);
    await waitFor("Boolean(document.querySelector('[data-executor-model-check=passed]'))", "executor setup shows the next successful check");
    assert.equal(await evaluate(bodyHas("The provider limited the request.")), false);
    console.log("PASS: runtime setup showed specific model failures and cleared the executor warning on recovery");
    await post(executorCheck, { executorId, outcome: "failed", reason: "access_denied" }, executorToken, [204]);
    const held = await submitTask("credential-blocked");
    assert.deepEqual((await claim()).tasks, []);
    await openSetup(`/workspace/${project}/${issue}/implementation/${held.id}`);
    const waiting = bodyHas("Waiting for the project executor to pass its model check.");
    await waitFor(waiting, "queued implementation shows its model check hold");
    await post(executorCheck, { executorId, outcome: "passed" }, executorToken, [204]);
    assert.equal((await claim()).tasks[0]?.id, held.id);
    await complete(held.id);
    await waitFor(`${state} === 'Succeeded' && !(${waiting})`, "the same task completes after the check passes");
    console.log("PASS: an executor credential failure held queued work until a passing check");
  } else if (capacityProjects.length) {
    const [workProject, otherProject] = capacityProjects;
    const issue = "capacity-check";
    for (const id of capacityProjects) await central(`/v1/projects/${id}`, { name: id });
    await central(`/v1/projects/${workProject}/issues/${issue}`, { title: "Check execution capacity", description: "Exercise the shared queue.", criteria: "" });
    const enrollment = randomBytes(32).toString("hex");
    const credential = randomBytes(32).toString("hex");
    const device = "shared-capacity-browser";
    await central(`/v1/admin/devices/${device}`, {
      enrollment_token: enrollment, projects: capacityProjects, profiles: ["orchestrator", "capacity-fixture"], capacity: 3,
    });
    await post(`/v1/devices/${device}/enroll`, { credential }, enrollment, [204]);
    const hold = "browser-capacity-hold";
    await post("/v1/jobs", { id: hold, project: otherProject, profile: "capacity-fixture", input: {}, max_attempts: 1 }, admin, [201]);
    const claim = `/v1/devices/${device}/claim`;
    await post(claim, { worker: "holding", profiles: ["capacity-fixture"], capacity: 3 }, credential, [200]);
    const reviewWorker = { worker: "review", profiles: ["orchestrator"], capacity: 3,
      profile_capabilities: { orchestrator: ["model.broker"] } };
    await post(claim, reviewWorker, credential, [204]);
    const implementation = await post("/v1/tasks", {
      requestId: "browser-implementation-capacity", project: workProject, issueId: issue, outcome: "Wait for a shared execution slot",
    }, admin, [202]);
    const review = "browser-review-capacity";
    await post("/v1/reviews", {
      id: review, project: workProject, issueId: issue, revision: "a".repeat(40),
      patch: "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n", prompt: "Review with Central at capacity.",
    }, admin, [201]);
    const base = `/workspace/${workProject}/${issue}`;
    const go = async (path) => {
      await send("Page.navigate", { url: origin + path });
      await signIn();
    };
    const taskPath = base + "/implementation/" + implementation.id;
    const notice = bodyHas("Waiting for an execution slot in Central.");
    await go(taskPath);
    await waitFor(notice, "implementation explains shared Central capacity");
    await go(base + "/review/" + review);
    await waitFor("Boolean(document.querySelector('[data-review-worker-wait=central_capacity]'))", "idle matching review worker waits for Central capacity");
    await post(`/v1/jobs/${hold}/cancel`, null, admin, [204]);
    await waitFor("Boolean(document.querySelector('[data-review-worker-wait=awaiting_claim]'))", "review sees freed global capacity");
    const deviceCheck = `/v1/devices/${device}/setup-status`;
    await post(deviceCheck, { kind: "provider_check", outcome: "failed", reason: "access_denied" }, credential, [204]);
    await post(claim, reviewWorker, credential, [204]);
    await waitFor("Boolean(document.querySelector('[data-review-worker-wait=model_check_failed]'))", "queued review explains the failed model check");
    await post(deviceCheck, { kind: "provider_check", outcome: "passed" }, credential, [204]);
    await waitFor("Boolean(document.querySelector('[data-review-worker-wait=awaiting_claim]'))", "queued review is eligible after a passing check");
    await go(taskPath);
    await waitFor(bodyHas("Waiting for the project executor to pick up this task."), "implementation sees freed global capacity");
    assert.equal(await evaluate(notice), false);
    console.log("PASS: implementation and review details explain shared Central capacity and clear the reason after release");
    const assignment = await post(claim, reviewWorker, credential, [200]);
    assert.equal(assignment.job.profile, "orchestrator");
    console.log("PASS: review wait and Device claims reflected model check failure and recovery");
  } else if (implementationQuestion.length) {
    await signIn();
    const [id, question, reason, answer] = implementationQuestion;
    const entry = `document.querySelector('.work-inbox-entry[href$="/${id}"]')`;
    await waitFor(`Boolean(${entry})`, "waiting implementation task");
    await click(entry);
    const input = "form[aria-label='Answer implementation question'] [name=answer]";
    await waitFor(`Boolean(document.querySelector(${JSON.stringify(input)}))`, "implementation question form");
    await fill(input, answer);
    await click(`document.querySelector('nav[aria-label="Workspace"] a[href="${attentionPath}"]')`);
    await answerInboxTask(id, question, reason, answer, answer);
    console.log("PASS: Chrome carried the implementation answer draft from its task into the work inbox and sent it");
  } else if (liveSession.length) {
    const [, , , id, ready] = liveSession;
    await signIn();
    const timeline = "document.querySelector('.implementation-thread-progress')";
    const link = `document.querySelector('section[aria-labelledby=active-implementation-sessions] a[href$="/sessions/${id}"]')`;
    await waitFor(`Boolean(${link})`, "running session link above the conversation");
    const candidate = "document.querySelector('section[aria-labelledby=implementation-result-title]')";
    await waitFor(`${candidate}?.textContent.includes('Candidate') && ${candidate}?.textContent.includes('Updated the stylesheet.')`,
      "candidate summary appears before application");
    assert.equal(await evaluate(`${candidate}.textContent.includes('Applied')`), false);
    assert.match(await evaluate(`${link}.textContent`), /Test coverage review/);
    assert.equal(await evaluate(`${timeline}?.querySelector('.implementation-thread-heading strong').textContent`), "Pi activity");
    assert.equal(await evaluate(`${timeline}?.querySelector('.central-progress').getAttribute('role')`), "log");
    assert.equal(await evaluate(`document.querySelector('.implementation-conversation').contains(${candidate})`), true);
    assert.equal(await evaluate(`Boolean((${timeline}).compareDocumentPosition(${candidate}) & Node.DOCUMENT_POSITION_FOLLOWING)`), true);
    await click(link);
    const status = "document.querySelector('[aria-labelledby=implementation-session] [data-phase]')";
    await waitFor(`${status}?.textContent === 'Running'`, "live session running");
    const command = "document.querySelector('[aria-labelledby=implementation-session] [aria-label=\"Tool activity\"] table')?.textContent.includes('Command')";
    await waitFor(command, "completed command visible while the session is running");
    const lateEdit = "document.querySelector('[aria-labelledby=implementation-session] [aria-label=\"Tool activity\"] table')?.textContent.includes('Edit')";
    await waitFor(lateEdit, "seventeenth tool call visible while the session is running");
    assert.equal(await evaluate(bodyHas("fixture-private-transcript")), false);
    const path = await evaluate("location.pathname");
    await writeFile(ready, "ready");
    await waitFor(`${status}?.textContent === 'Interrupted'`, "running session reflects interruption without reload");
    assert.equal(await evaluate(command), true);
    assert.equal(await evaluate(lateEdit), true);
    assert.equal(await evaluate("location.pathname"), path);
    console.log("PASS: Chrome showed completed tool activity before the attempt finished and retained it through interruption");
  } else {
  if (reviewQuestionFixture) {
    const questionProject = "review-questions-" + randomBytes(6).toString("hex");
    const issue = "checks-security-assumptions";
    const title = "Review the URL validation";
    const question = "Should redirects be allowed?";
    const reason = "The answer determines which behavior the reviewers should verify.";
    const answer = "Reject all redirects. 외부 리디렉션 금지.";
    const revision = "a".repeat(40);
    const projectPath = "/v1/projects/" + questionProject;
    await central(projectPath, { name: "Review questions workspace" }, token);
    await central(projectPath + "/issues/" + issue, { title, description: title, criteria: "Confirm scope." }, token);
    const submission = {
      requestId: questionProject, project: questionProject, issueId: issue, outcome: title,
      review: {
        revision,
        patch: "diff --git a/settings b/settings\n--- a/settings\n+++ b/settings\n@@ -1 +1,2 @@\n old\n+new\n",
      },
    };
    const review = await post("/v1/tasks", submission, token, [200, 201, 202]);
    const taskPath = "/v1/tasks/" + review.id;
    const deviceId = "planner-" + questionProject;
    const enrollment = randomBytes(32).toString("hex");
    const credential = randomBytes(32).toString("hex");
    await central("/v1/admin/devices/" + deviceId, {
      enrollment_token: enrollment, projects: [questionProject], profiles: ["orchestrator"], capacity: 1,
    });
    const device = "/v1/devices/" + deviceId;
    await post(device + "/enroll", { credential }, enrollment, [204]);
    const claim = () => post(device + "/claim", {
      worker: "planner", profiles: ["orchestrator"], capacity: 1,
    }, credential, [200, 204]);
    async function ask(assignment, questionText) {
      const artifact = assignment.job.input.artifact;
      const input = JSON.parse(Buffer.from(artifact.content_base64, "base64").toString("utf8"));
      assert.equal(input.allowClarification, true);
      await post(device + "/complete", {
        key: assignment.key,
        result: { state: "succeeded", output: {
          revision, artifactSha256: artifact.sha256, sessionId: "browser-planner",
          span: { spanId: "3333333333333333", traceId: input.traceId },
          actions: [{ type: "ask", question: questionText, reason }],
        } },
      }, credential, [204]);
      return input;
    }
    const first = await until(claim, "initial planner");
    await ask(first, question);
    await send("Page.navigate", { url: origin + attentionPath });
    await waitFor(`location.pathname === ${JSON.stringify(attentionPath)} && Boolean(document.querySelector('input[type=password]'))`, "inbox sign-in");
    await evaluate(`(() => {
      const interval = window.setInterval.bind(window);
      window.setInterval = (callback, delay, ...args) => interval(callback, delay === 6000 ? 60000 : delay, ...args);
    })()`);
    await signIn();
    const inboxEntry = (outcome) => `[...document.querySelectorAll('.work-inbox-entry')].find(link =>
      link.querySelector('strong')?.textContent === ${JSON.stringify(outcome)})`;
    const inboxLink = `document.querySelector('nav[aria-label="Workspace"] a[href="${attentionPath}"]')`;
    const inboxBadge = `(${inboxLink}).querySelector('.workspace-nav-count')`;
    await waitFor(`Boolean(${inboxEntry(title)})`, "review question in the work inbox");
    await waitFor(`${inboxBadge}?.textContent === '1'`, "one pending task in the workspace menu");
    assert.equal(await evaluate(`${inboxLink}.getAttribute('aria-label')`), "Work inbox, 1 task needs an answer");
    await click(inboxEntry(title));
    await waitFor(`location.pathname.endsWith(${JSON.stringify(`/review/${review.id}`)})`, "shareable review route");
    async function selectReview(outcome) {
      const button = `[...document.querySelectorAll('.central-review-list button')].find((button) =>
        button.firstElementChild?.textContent === ${JSON.stringify(outcome)})`;
      await waitFor(`Boolean(${button})`, "review entry");
      await click(button);
    }
    await waitFor(bodyHas("Waiting for input"), "review status");
    await waitFor(bodyHas(question), "durable question");
    await waitFor(bodyHas(reason), "question reason");
    const form = "form[aria-label='Answer review question']";
    await waitFor(`Boolean(document.querySelector(${JSON.stringify(form)}))`, "answer form");
    const otherTitle = "Review a separate request";
    const otherReview = await post("/v1/tasks", { ...submission, requestId: questionProject + "-other", outcome: otherTitle }, token, [200, 201, 202]);
    const other = await until(claim, "another review planner");
    const otherQuestion = "Does this other request allow redirects?";
    await ask(other, otherQuestion);
    await waitFor(`${inboxBadge}?.textContent === '2'`, "sidebar badge updates with a question from another worker without polling");
    await fill(form + " [name=answer]", "Draft for the original review");
    await openIssueSection("Overview");
    const recentReview = `document.querySelector('.issue-recent-work a[href$="/review/${review.id}"]')`;
    await waitFor(`(${recentReview})?.querySelector('.status-label').textContent === 'Answer needed'`, "review waiting for an answer on the issue overview");
    await click(recentReview);
    await waitFor(`location.pathname.endsWith(${JSON.stringify(`/review/${review.id}`)})`, "opened the waiting review from recent work");
    await openIssueSection("Reviews");
    await waitFor(bodyHas(question), "selected question restored");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(form + " [name=answer]")}).value`), "Draft for the original review");
    await selectReview(otherTitle);
    await waitFor(bodyHas(otherQuestion), "other review question");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(form + " [name=answer]")}).value`), "");
    await selectReview(title);
    await waitFor(bodyHas(question), "original review question");
    await fill(form + " [name=answer]", "   ");
    await submit(form);
    assert.equal((await central(taskPath, undefined, token)).phase, "waiting");
    await fill(form + " [name=answer]", "한".repeat(1400));
    await submit(form);
    await waitFor(bodyHas("The answer exceeds 4 KiB."), "visible answer size error");
    assert.equal((await central(taskPath, undefined, token)).phase, "waiting");
    await fill(form + " [name=answer]", answer);
    await click(`document.querySelector('nav[aria-label="Workspace"] a[href="${attentionPath}"]')`);
    await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
    await answerInboxTask(review.id, question, reason, answer, answer);
    assert.equal(await evaluate("document.documentElement.scrollWidth"), 320);
    await send("Emulation.clearDeviceMetricsOverride");
    await waitFor(`${inboxBadge}?.textContent === '1'`, "answer reduces the sidebar count");
    await evaluate("history.back()");
    await selectReview(title);
    const answeredTurn = "document.querySelector('section[aria-label=\"Review conversation\"] [data-question-id=\"question-1\"]')";
    await waitFor(`${answeredTurn}?.textContent.includes(${JSON.stringify(answer)})`, "saved answer below its original question");
    await evaluate(`history.pushState(null, '', location.pathname + '?question=question-1'); window.dispatchEvent(new PopStateEvent('popstate'))`);
    await waitFor(`document.activeElement === ${answeredTurn}`, "shareable question URL focuses the answer in conversation history");
    assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(form)}))`), false);
    await click(`document.querySelector('nav[aria-label="Workspace"] a[href="${attentionPath}"]')`);
    await waitFor(`Boolean(${inboxEntry(otherTitle)}) && !(${inboxEntry(title)})`, "answered review left the work inbox");
    await click("document.querySelector('a[href=\"/workspace/-/-/work\"]')");
    await waitFor(`Boolean(${inboxEntry(title)}) && Boolean(${inboxEntry(otherTitle)})`, "all tasks retains the answered review");
    const workFilters = "form[aria-label='Filter work']";
    await chooseWorkProject("Review questions workspace", questionProject);
    await fill(workFilters + " [name=state]", "waiting");
    await submit(workFilters);
    await waitFor(`Boolean(${inboxEntry(otherTitle)}) && !(${inboxEntry(title)})`, "project and task state filter");
    await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
    await waitFor("document.documentElement.clientWidth === 320 && document.querySelector('.work-inbox').getBoundingClientRect().right <= 320 && document.documentElement.scrollWidth <= 320", "320px work inbox");
    await send("Emulation.clearDeviceMetricsOverride");
    const resumed = await until(claim, "resumed planner");
    assert.notEqual(resumed.key.job, first.key.job);
    const nextInput = await ask(resumed, "Is there any host exception?");
    assert.ok(JSON.stringify(nextInput).includes(answer));
    await send("Page.navigate", { url: origin + "/workspace/" + questionProject + "/" + issue + "/review" });
    await signIn();
    await selectReview(title);
    await waitFor(bodyHas("Is there any host exception?"), "next persisted question");
    await waitFor(bodyHas("Plan round 2"), "resumed planner stage");
    const cancel = "[...document.querySelectorAll('[aria-label=\"Central review details\"] button')].find((item) => item.textContent === 'Cancel review')";
    await waitFor(`Boolean(${cancel})`, "waiting review cancellation");
    await click(cancel);
    await until(async () => (await central(taskPath, undefined, token)).phase === "cancelled", "persisted cancellation");
    await waitFor(`document.querySelector('[aria-label="Central review details"] h3')?.textContent === "Cancelled"`, "cancelled status");
    assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(form)}))`), false);
    await post("/v1/tasks/" + otherReview.id + "/cancel", {}, token, [200, 202]);
    await waitFor(`!(${inboxBadge})`, "sidebar badge disappears when no tasks need an answer");
    console.log("PASS: Work inbox badge tracks outstanding questions from other clients, answers, and cancellation");
    console.log("PASS: patch review accepts an answer from the work inbox at 320px, resumes, and can be cancelled while waiting");
    await send("Page.navigate", { url: origin + "/workspace" });
  }
  if (taskGroupProjects.length) {
    const issue = ".joint-work";
    const outcome = "Coordinate the settings update";
    for (const id of taskGroupProjects) {
      const path = `/v1/projects/${encodeURIComponent(id)}`;
      await central(path, { name: id }, token);
      await central(`${path}/issues/${issue}`, { title: "Settings work", description: outcome, criteria: "Check the result." }, token);
    }
    const sortProject = taskGroupProjects[0] + "-sorting";
    const sortApi = "/v1/projects/" + sortProject;
    await central(sortApi, { name: "Its issue order" }, token);
    const issueId = (index) => "issue-" + String(index).padStart(3, "0");
    for (let start = 0; start < 105; start += 10) {
      await Promise.all(Array.from({ length: Math.min(10, 105 - start) }, (_, offset) => {
        const index = start + offset;
        return central(sortApi + "/issues/" + issueId(index), {
          title: "Sorting issue " + index, description: "Sorting fixture", criteria: "", status: "todo",
          priority: index === 104 ? "urgent" : "normal",
          ...(index >= 103 && { dueDate: index === 103 ? "2030-04-02" : "2030-04-03" }),
        }, token);
      }));
    }
    const lastEdit = sortApi + "/issues/" + issueId(0);
    const sortingEdit = await fetch(origin + lastEdit, {
      method: "PATCH", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ title: "Recently edited", description: "Sorting fixture", criteria: "", version: 1 }),
    });
    assert.equal(sortingEdit.status, 200);
    const sortPath = "/workspace/" + sortProject;
    await send("Page.navigate", { url: origin + sortPath });
    await signIn();
    const filters = "form[aria-label='Filter issues']";
    const row = ".issue-row-link";
    const listIds = () => evaluate(`[...document.querySelectorAll('${row}')].map(link => link.pathname.split('/').at(-1))`);
    await waitFor(`document.querySelectorAll('${row}').length === 100`, "first issue page");
    assert.equal((await listIds())[0], issueId(0));
    const filterDisclosure = `${filters} .collection-filter-disclosure`;
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(filterDisclosure)})?.open`), false);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(filters + " [name=q]")}).getBoundingClientRect().height >= 44`), true);
    const listTop = await evaluate("document.querySelector('.data-table-region').getBoundingClientRect().top");
    await click(`document.querySelector(${JSON.stringify(filterDisclosure + " > summary")})`);
    await waitFor(`document.querySelector(${JSON.stringify(filterDisclosure)})?.open`, "issue filter disclosure");
    assert.equal(Math.abs((await evaluate("document.querySelector('.data-table-region').getBoundingClientRect().top")) - listTop) < 1, true);
    await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
    assert.equal(await evaluate(`(() => {
      const panel = document.querySelector(${JSON.stringify(filters + " .collection-filter-panel")}).getBoundingClientRect();
      return panel.left >= 0 && panel.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
    })()`), true);
    await send("Emulation.clearDeviceMetricsOverride");
    await click(`document.querySelector(${JSON.stringify(filterDisclosure + " > summary")})`);
    await fill(filters + " [name=sort]", "priority");
    await submit(filters);
    await waitFor(`document.querySelector('${row}')?.pathname.endsWith('/issue-104')`, "priority sort changes list order");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(filterDisclosure + " > summary")}).textContent`), "Filters (1)");
    assert.equal(await evaluate("document.querySelector('.collection-filter-chip').textContent"), "Sort: Highest priority");
    const firstPage = await listIds();
    await click("[...document.querySelectorAll('button')].find(button => button.textContent === 'Next issues')");
    await waitFor(`document.querySelectorAll('${row}').length === 5`, "next priority-sorted page");
    assert.deepEqual([...firstPage, ...(await listIds())], [issueId(104), ...Array.from({ length: 104 }, (_, index) => issueId(index))]);
    assert.match(await evaluate("location.search"), /sort=priority&after=/);
    await fill(filters + " [name=sort]", "updated");
    await submit(filters);
    await waitFor(`document.querySelector('${row}')?.pathname.endsWith('/issue-000') && !location.search.includes('after=')`, "changing sort resets pagination");
    await fill(filters + " [name=sort]", "due_date");
    await submit(filters);
    await waitFor(`document.querySelector('${row}')?.pathname.endsWith('/issue-103')`, "earliest due date sorts first");
    assert.deepEqual((await listIds()).slice(0, 3), ["issue-103", "issue-104", "issue-000"]);
    await click(`document.querySelector('a[href="${sortPath}/-/board?sort=due_date"]')`);
    await waitFor(`document.querySelector('[data-board-status="todo"] .issue-board-card a')?.pathname.endsWith('/issue-103')`, "board preserves issue sort");
    console.log("PASS: list and board sort by updated time, priority and due date, with no missing or duplicated issues across the priority page boundary");
    const link = "/workspace/-/-/task-groups";
    await waitFor(`Boolean(document.querySelector('nav a[href="${link}"]'))`, "task group navigation");
    await click(`document.querySelector('nav a[href="${link}"]')`);
    await waitFor(bodyHas("New task group"), "task group list");
    await click("document.querySelector('.task-group-form summary')");
    await click("[...document.querySelectorAll('button')].find((button) => button.textContent === 'Add target')");
    assert.equal(await evaluate("document.querySelectorAll('.task-group-target').length"), 3);
    await click("document.querySelector('button[aria-label=\"Remove target 3\"]')");
    assert.equal(await evaluate("document.querySelectorAll('.task-group-target').length"), 2);
    await fill("[name=outcome]", outcome);
    for (const target of [1, 2]) {
      await fill(`[name=project-${target}]`, taskGroupProjects[0]);
      await fill(`[name=issue-${target}]`, issue);
    }
    const form = "form[aria-label='New task group']";
    await fill("[name=issue-2]", "..");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(form)}).checkValidity()`), false);
    await fill("[name=issue-2]", issue);
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(form)}).checkValidity()`), true);
    await submit(form);
    await waitFor(bodyHas("Choose a different project for each target."), "duplicate project validation");
    await fill("[name=project-2]", taskGroupProjects[1]);
    await submit(form);
    await waitFor("location.pathname.includes('/task-groups/group-')", "submitted group route");
    const groupPath = await evaluate("location.pathname");
    await waitFor("document.querySelectorAll('[aria-label=\"Project tasks\"] tbody tr').length === 2", "project task table");
    await click("document.querySelector('[aria-label=\"Task group details\"] summary')");
    await waitFor("document.querySelectorAll('.central-progress li').length === 2", "group progress timeline");
    await click("document.querySelector('[aria-label=\"Project tasks\"] tbody a')");
    await waitFor("location.pathname.includes('/implementation/')", "project implementation route");
    await waitFor(bodyHas("Open task group"), "child task detail backlink");
    await click(`document.querySelector('[aria-label="Implementation task details"] a[href="${groupPath}"]')`);
    await waitFor("Boolean(document.querySelector('[aria-label=\"Project tasks\"]'))", "returned to group detail");
    const cancel = "[...document.querySelectorAll('button')].find((button) => button.textContent === 'Cancel task group' && !button.disabled)";
    await waitFor(`Boolean(${cancel})`, "enabled group cancellation");
    await click(cancel);
    await waitFor("document.querySelector('[aria-label=\"Task group details\"] [role=status]')?.innerText === 'Cancelled'", "group cancellation");
    assert.equal(await evaluate("document.querySelectorAll('[aria-label=\"Project tasks\"] tbody [data-phase=cancelled]').length"), 2);
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    await send("Emulation.clearDeviceMetricsOverride");
    const reopened = await fetch(origin + groupPath);
    assert.equal(reopened.status, 200);
    assert.match(await reopened.text(), /<title>Central workspace/);
    const projectPath = `/v1/projects/${encodeURIComponent(taskGroupProjects[0])}`;
    const implementationPath = `/workspace/${encodeURIComponent(taskGroupProjects[0])}/${issue}/implementation`;
    await send("Page.navigate", { url: origin + implementationPath });
    await signIn();
    const implementationForm = "form[aria-label='Submit implementation']";
    const editableInstructions = `document.querySelector(${JSON.stringify(implementationForm + " details summary")})`;
    await waitFor(`Boolean(${editableInstructions})`, "task instruction fields");
    await click(editableInstructions);
    const draftField = (name) => `document.querySelector(${JSON.stringify(implementationForm + ' [name=' + name + ']')})`;
    const typedOutcome = "Change the project settings";
    await fill(implementationForm + " [name=outcome]", typedOutcome);
    await fill(implementationForm + " [name=constraints]", "가".repeat(5460));
    await submit(implementationForm);
    await waitFor(bodyHas("must fit within 16 KiB total."), "combined UTF-8 instruction limit enforced before submission");
    assert.equal(await evaluate("location.pathname"), implementationPath);
    await fill(implementationForm + " [name=constraints]", "- Keep the **existing format**.");
    await fill(implementationForm + " [name=criteria]", "Confirm settings **reload**.");
    const selectTaskFile = async (field, path) => {
      const { root } = await send("DOM.getDocument");
      const { nodeId } = await send("DOM.querySelector", {
        nodeId: root.nodeId, selector: implementationForm + ` [name=${field}]`,
      });
      await send("DOM.setFileInputFiles", { nodeId, files: [path] });
    };
    const malformed = join(directory, "invalid.md");
    await writeFile(malformed, Buffer.from([0xc3, 0x28]));
    await selectTaskFile("instructionFile", malformed);
    await waitFor(bodyHas("Choose a UTF-8 Markdown file."), "invalid Markdown encoding reported");
    assert.equal(await evaluate(`${draftField("outcome")}.value`), typedOutcome);
    const instructions = join(directory, "instructions.md");
    const markdown = "## 변경 범위\n\n- Keep existing defaults.";
    const desiredOutcome = typedOutcome + "\n\n" + markdown;
    await writeFile(instructions, "\uFEFF" + markdown.replaceAll("\n", "\r\n") + "\r\n");
    await selectTaskFile("instructionFile", instructions);
    await waitFor(bodyHas("Imported instructions.md into the draft."), "Markdown entered the editable task draft");
    assert.equal(await evaluate(`${draftField("outcome")}.value`), desiredOutcome);
    const notes = join(directory, "task-notes.txt");
    await writeFile(notes, "\uFEFFSettings fixture evidence.\r\n");
    await selectTaskFile("inputArtifacts", notes);
    await waitFor(bodyHas("task-notes.txt"), "selected implementation file");
    await click(`document.querySelector('nav[aria-label="Workspace"] a[href="${attentionPath}"]')`);
    await waitFor("location.pathname.endsWith('/work/attention') && !document.querySelector('#implementation-tasks-title')", "implementation editor unmounted");
    await evaluate("history.back()");
    await waitFor(`${draftField("outcome")}?.value === ${JSON.stringify(desiredOutcome)}`, "imported Markdown remained in the draft after returning");
    assert.equal(await evaluate(`${draftField("constraints")}.value`), "- Keep the **existing format**.");
    assert.equal(await evaluate(`${draftField("criteria")}.value`), "Confirm settings **reload**.");
    await waitFor(bodyHas("task-notes.txt"), "attachment restored without selecting it again");
    await waitFor(`!document.querySelector(${JSON.stringify(implementationForm + " button[type=submit]")})?.disabled`, "available implementation submission");
    await submit(implementationForm);
    await waitFor(`location.pathname.startsWith(${JSON.stringify(implementationPath + "/")})`, "individual task detail");
    const implementationTask = await evaluate("location.pathname.split('/').at(-1)");
    const executionInstructions = {
      constraints: ["- Keep the **existing format**.", outcome],
      criteria: ["Confirm settings **reload**.", "Check the result."],
    };
    const submittedImplementation = await central(`/v1/tasks/${implementationTask}`, undefined, token);
    assert.equal(submittedImplementation.outcome, desiredOutcome);
    assert.deepEqual(submittedImplementation.executionInstructions, executionInstructions);
    assert.equal(submittedImplementation.inputArtifacts[0].name, "task-notes.txt");
    assert.equal(await evaluate(`${draftField("constraints")}.value`), "");
    assert.equal(await evaluate("Boolean(document.querySelector('.task-draft-actions'))"), false);
    console.log("PASS: Markdown import preserved edits and attachments across navigation and submitted the complete draft");
    const issuePath = `${projectPath}/issues/${issue}`;
    const { version } = await central(issuePath, undefined, token);
    const edited = await fetch(origin + issuePath, {
      method: "PATCH",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ title: "Settings work", description: "Updated issue description", criteria: "Updated criteria.", version }),
    });
    assert.equal(edited.status, 200);
    await send("Page.reload");
    await signIn();
    const savedInstructions = "[...document.querySelectorAll('details > summary')].find((summary) => summary.textContent === 'Execution instructions')";
    await waitFor(`Boolean(${savedInstructions})`, "saved execution instructions");
    await click(savedInstructions);
    const visibleInstructions = await evaluate(`(${savedInstructions}).parentElement.innerText`);
    assert.match(visibleInstructions, /Keep the existing format\.[\s\S]*Coordinate the settings update[\s\S]*Confirm settings reload\.[\s\S]*Check the result\./);
    assert.doesNotMatch(visibleInstructions, /Updated criteria/);
    assert.deepEqual((await central(`/v1/tasks/${implementationTask}`, undefined, token)).executionInstructions, executionInstructions);
    await openIssueSection("Overview");
    const recentWork = ".issue-recent-work .work-inbox-entry";
    await waitFor(`document.querySelectorAll('${recentWork}').length === 2`, "issue-scoped work with implementation and cancelled group child");
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('${recentWork} .status-label')].map(({textContent}) => textContent)`), ["Queued", "Cancelled"]);
    const query = `/v1/tasks?issue_linked=true&project=${encodeURIComponent(taskGroupProjects[0])}&issue=${encodeURIComponent(issue)}&limit=`;
    const first = await central(query + "1", undefined, token);
    assert.equal(first.tasks.length, 1);
    assert.equal(first.nextCursor, implementationTask);
    const older = await central(query + `1&after=${encodeURIComponent(first.nextCursor)}`, undefined, token);
    assert.equal(older.tasks.length, 1);
    assert.equal(older.tasks[0].state, "cancelled");
    assert.equal(older.nextCursor, null);
    assert.equal((await fetch(origin + query + "0", { headers: { authorization: "Bearer " + token } })).status, 400);
    const existingLink = `document.querySelector('${recentWork}[href$="/${implementationTask}"]')`;
    await evaluate(`(${existingLink}).focus()`);
    const background = await post("/v1/tasks", {
      requestId: "recent-work-" + randomBytes(6).toString("hex"),
      project: taskGroupProjects[0], issueId: issue, outcome: "Task submitted by a second client",
    }, token, [202]);
    await waitFor(`document.querySelector('${recentWork}[href$="/${background.id}"]') !== null`, "background task appears without refreshing the issue");
    assert.equal(await evaluate(`document.activeElement === ${existingLink}`), true);
    await click(existingLink);
    await waitFor(bodyHas("Input artifacts (1)"), "original task attachments");
    const attachmentEndpoint = `${issuePath}/implementations/${implementationTask}/input-artifacts/task-notes.txt`;
    assert.equal((await fetch(origin + attachmentEndpoint)).status, 401);
    assert.equal((await fetch(origin + attachmentEndpoint.replace(`/issues/${issue}/`, "/issues/unrelated/"), {
      headers: { authorization: "Bearer " + token },
    })).status, 404);
    const openInputs = "[...document.querySelectorAll('details > summary')].find(summary => summary.textContent === 'Input artifacts (1)')";
    await click(openInputs);
    const downloadInput = "document.querySelector('[aria-label=\"Download task-notes.txt\"]')";
    await waitFor(`Boolean(${downloadInput})`, "input attachment download");
    const downloadDirectory = join(directory, "input-downloads");
    await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDirectory });
    const pauseInput = () => evaluate(`(() => {
      const send = window.fetch;
      window.resumeInputDownload = undefined;
      window.fetch = async (url, options) => {
        if (url === ${JSON.stringify(attachmentEndpoint)} && options?.method === "GET") {
          await new Promise(resolve => { window.resumeInputDownload = resolve; });
          window.fetch = send;
        }
        return send(url, options);
      };
    })()`);
    await pauseInput();
    await click(downloadInput);
    await waitFor("typeof window.resumeInputDownload === 'function'", "attachment request delayed");
    const cancelInputTask = "[...document.querySelectorAll('button')].find(button => button.textContent === 'Cancel implementation')";
    await waitFor(`Boolean(${cancelInputTask}) && !(${cancelInputTask}).disabled`, "fixture task can be cancelled during a download");
    await click(cancelInputTask);
    const followUpButton = "document.querySelector('#start-implementation-follow-up')";
    await waitFor(`Boolean(${followUpButton})`, "follow-up available while the download is delayed");
    await evaluate("window.resumeInputDownload()");
    const originalBytes = await until(async () => {
      try { return await readFile(join(downloadDirectory, "task-notes.txt")); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    }, "downloaded original task attachment");
    assert.deepEqual(originalBytes, await readFile(notes));
    assert.equal(createHash("sha256").update(originalBytes).digest("hex"), submittedImplementation.inputArtifacts[0].sha256);
    const selectInput = async (form, name) => {
      const file = join(directory, name);
      await writeFile(file, name);
      const { root } = await send("DOM.getDocument");
      const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: form + " [name=inputArtifacts]" });
      await send("DOM.setFileInputFiles", { nodeId, files: [file] });
      await waitFor(`document.querySelector(${JSON.stringify(form + ' [aria-label="Selected input files"]')})?.textContent === ${JSON.stringify(name)}`, "local draft attachment");
    };
    await selectInput(implementationForm, "normal-draft.txt");
    await click(followUpButton);
    const followUpForm = 'form[aria-label="Submit follow-up"]';
    await fill(followUpForm + " [name=outcome]", "Use the archived settings notes");
    const reuse = "[...document.querySelectorAll('button')].find(button => button.textContent === 'Reuse original files')";
    await selectInput(followUpForm, "manual-follow-up.txt");
    assert.equal(await evaluate(`Boolean(${reuse})`), false);
    await click("[...document.querySelectorAll('button')].find(button => button.textContent === 'Remove files')");
    await waitFor(`Boolean(${reuse})`, "reuse original attachments in the follow-up");
    await pauseInput();
    await click(reuse);
    await waitFor("typeof window.resumeInputDownload === 'function'", "reuse request delayed");
    const discardFollowUp = `[...document.querySelector(${JSON.stringify(followUpForm)}).querySelectorAll('button')].find(button => button.textContent === 'Discard draft')`;
    await click(discardFollowUp);
    await evaluate("window.resumeInputDownload()");
    await waitFor(`Boolean(${reuse}) && !(${reuse}).disabled && !(${discardFollowUp})`, "discarded draft stays empty after a delayed reuse");
    await fill(followUpForm + " [name=outcome]", "Use the archived settings notes");
    await click(reuse);
    await waitFor(`document.querySelector(${JSON.stringify(followUpForm + ' [aria-label="Selected input files"]')})?.textContent === 'task-notes.txt'`, "original file in follow-up draft");
    await submit(followUpForm);
    await waitFor(`location.pathname.startsWith(${JSON.stringify(implementationPath + "/")}) && !location.pathname.endsWith(${JSON.stringify("/" + implementationTask)})`, "follow-up submitted with original attachment");
    const followUpId = await evaluate("location.pathname.split('/').at(-1)");
    const followUp = await central(`/v1/tasks/${followUpId}`, undefined, token);
    assert.equal(followUp.followUp.taskId, implementationTask);
    assert.deepEqual(followUp.inputArtifacts, submittedImplementation.inputArtifacts);
    await waitFor(`document.querySelector(${JSON.stringify(implementationForm + ' [aria-label="Selected input files"]')})?.textContent === 'normal-draft.txt'`, "normal implementation draft still owns its independent file");
    console.log("PASS: scoped implementation inputs download byte-for-byte and can be reused in a follow-up");
    if (admin) {
      const retryProject = taskGroupProjects[0] + "-reruns";
      const projectApi = `/v1/projects/${retryProject}`;
      const retryIssue = "failed-implementation";
      const retryIssueApi = `${projectApi}/issues/${retryIssue}`;
      await central(projectApi, { name: "Implementation reruns" }, token);
      await central(retryIssueApi, {
        title: "Correct the settings", description: "Preserve the old format.", criteria: "Check the legacy reload.",
      }, token);
      const executorId = "rerun-fixture";
      const executorToken = "pxe_" + randomBytes(32).toString("hex");
      await central(projectApi + "/executor/grant", { executorId, token: executorToken }, admin);
      const content = "\uFEFFOriginal operational notes\r\n";
      const original = await post("/v1/tasks", {
        requestId: "failed-" + randomBytes(6).toString("hex"), project: retryProject, issueId: retryIssue,
        outcome: "Correct the settings", constraints: ["Keep unknown keys."], criteria: ["Exercise restart."],
        inputArtifacts: [{ kind: "text", name: "notes.txt", content, sha256: createHash("sha256").update(content).digest("hex") }],
      }, token, [202]);
      const localInstance = randomBytes(16).toString("hex");
      const executorApi = `/v1/project-executor/${retryProject}`;
      const assignment = await post(executorApi + "/poll", { executorId, localInstance }, executorToken, [200]);
      assert.equal(assignment.tasks[0].id, original.id);
      const failure = { phase: "failed", state: "failed" };
      await post(`${executorApi}/${original.id}/sync`, {
        executorId, localInstance, after: 0, events: [{ cursor: 1, ...failure }], observation: failure,
      }, executorToken, [204]);
      const update = await fetch(origin + retryIssueApi, {
        method: "PATCH", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ title: "Correct settings", description: "Use the new format.", criteria: "Check the new reload.", version: 1 }),
      });
      assert.equal(update.status, 200);
      const originalPath = `/workspace/${retryProject}/${retryIssue}/implementation/${original.id}`;
      await send("Page.navigate", { url: origin + originalPath });
      await signIn();
      const retryButton = "[...document.querySelectorAll('button')].find(button => button.textContent === 'Run implementation again')";
      await waitFor(`Boolean(${retryButton})`, "failed implementation can be rerun");
      const retryApi = `${retryIssueApi}/implementations/${original.id}/retry`;
      await evaluate(`(() => {
        const send = window.fetch;
        window.fetch = async (url, options) => {
          const response = await send(url, options);
          if (url === ${JSON.stringify(retryApi)} && options?.method === "POST" && response.ok) {
            window.fetch = send;
            throw new TypeError("Implementation rerun acknowledgement lost");
          }
          return response;
        };
      })()`);
      await click(retryButton);
      await waitFor(bodyHas("Implementation rerun acknowledgement lost"), "implementation rerun response lost after creation");
      assert.equal(await evaluate("location.pathname"), originalPath);
      await send("Page.reload");
      await signIn();
      await waitFor(`Boolean(${retryButton})`, "rerun restored after reloading");
      await click(retryButton);
      const sourceLink = `document.querySelector('main a[href="${originalPath}"]:not(.implementation-task-link)')`;
      await waitFor(`(${sourceLink})?.textContent === 'Original implementation'`, "rerun links to the failed implementation");
      const rerunId = await evaluate("location.pathname.split('/').at(-1)");
      assert.notEqual(rerunId, original.id);
      const retried = await central(`/v1/tasks/${rerunId}`, undefined, token);
      assert.deepEqual(retried.executionInstructions, original.executionInstructions);
      assert.deepEqual(retried.inputArtifacts, original.inputArtifacts);
      assert.equal(retried.retryOfTaskId, original.id);
      assert.equal(retried.state, "queued");
      const issueTasks = await central(`/v1/tasks?kind=implementation&project=${retryProject}&issue=${retryIssue}`, undefined, token);
      assert.equal(issueTasks.tasks.length, 2);
      const download = await fetch(origin + `${retryIssueApi}/implementations/${rerunId}/input-artifacts/notes.txt`, {
        headers: { authorization: "Bearer " + token },
      });
      assert.equal(download.status, 200);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from(content));
      await click(sourceLink);
      await waitFor(bodyHas("Reruns"), "original task lists linked reruns");
      assert.equal(await evaluate(`document.querySelector('section[aria-label="Implementation task details"] a[href$="/${rerunId}"]')?.textContent`),
        "Correct the settingsQueued");
      console.log("PASS: failed implementation reruns once after a lost receipt and restores original instructions and attachment bytes");
    }
    console.log("PASS: implementation submission and historical execution instructions");
    console.log("PASS: task group creation with leading-dot IDs, project timelines, child navigation, cancellation, and mobile layout");
    await send("Page.navigate", { url: origin + "/workspace" });
  }
  if (artifactArgs.length) {
    const artifactRequests = [];
    const artifactPath = `/v1/tasks/${encodeURIComponent(artifactTask)}/verification-artifacts/${artifactDigest}`;
    socket.addEventListener("message", ({ data }) => {
      const { method, params } = JSON.parse(data);
      if (method === "Network.requestWillBeSent" && new URL(params.request.url).pathname === artifactPath) {
        artifactRequests.push(params.request.method);
      }
    });
    await send("Network.enable");
    await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
    await signIn();
    const { commitSha, patchSha256 } = await central("/v1/tasks/" + encodeURIComponent(artifactTask), undefined, token);
    assert.match(commitSha, /^[a-f0-9]{40,64}$/);
    await waitFor("Boolean(document.querySelector('.workspace-search-trigger'))", "workspace search");
    await click("document.querySelector('.workspace-search-trigger')");
    const search = ".workspace-search-dialog input";
    const taskLink = `document.querySelector('.workspace-search-results a[href$="/${artifactTask}"]')`;
    for (const term of [artifactTask, commitSha.slice(0, 8).toUpperCase()]) {
      await fill(search, term);
      await waitFor(`(${taskLink})?.innerText.includes('Implementation')`, `search result for ${term}`);
    }
    await click(taskLink);
    await waitFor(bodyHas(artifactTask), "selected implementation task");
    const result = "document.querySelector('section[aria-labelledby=implementation-result-title]')";
    await waitFor(`${result}?.querySelector('.status-label')?.textContent === 'Applied'`, "applied result status");
    assert.equal(await evaluate(`${result}.querySelector('.markdown-copy strong')?.textContent`), "stylesheet");
    assert.equal(await evaluate(`${result}.querySelector('dl code')?.textContent`), commitSha);
    assert.ok(await evaluate(`Boolean(${result}.querySelector('#central-implementation-verification'))`));
    const resultDiff = "[...document.querySelectorAll('details > summary')].find((summary) => summary.textContent === 'Result diff')";
    await waitFor(`Boolean(${resultDiff})`, "result diff after commit search");
    await click(resultDiff);
    await waitFor(`(${resultDiff}).parentElement.innerText.includes('diff --git ')`, "applied diff content");
    const select = "document.querySelector('.result-diff select')";
    const preview = "document.querySelector('.result-diff pre')";
    await waitFor(`Boolean(${select})`, "changed file picker");
    assert.deepEqual(await evaluate(`[...(${select}).options].map(option => option.textContent)`), [
      "All files (2)", "café color.txt", "theme.css",
    ]);
    await evaluate(`(() => {
      const picker = ${select};
      picker.value = "1";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitFor(`(${preview}).textContent.includes('+body { color: indigo; }') &&
      !(${preview}).textContent.includes('+Indigo fixture')`, "selected stylesheet diff");
    const rowGutters = (kind) => `[...document.querySelector('[data-kind=${kind}]').querySelectorAll('.patch-code-gutter')].map(cell => cell.textContent)`;
    assert.deepEqual(await evaluate(rowGutters("removed")), ["1", ""]);
    assert.deepEqual(await evaluate(rowGutters("added")), ["", "1"]);
    assert.equal(await evaluate("document.querySelector('.patch-code-header > span').getAttribute('aria-label')"), "1 addition, 1 deletion");
    await click("document.querySelector('.result-diff button')");
    const patch = await until(async () => {
      try { return await readFile(join(directory, artifactTask + ".patch")); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    }, "complete patch download");
    assert.match(patchSha256, /^[a-f0-9]{64}$/);
    assert.equal(createHash("sha256").update(patch).digest("hex"), patchSha256);
    await send("Browser.grantPermissions", { origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
    const copyFileLink = "document.querySelector('.result-diff .copy-link button')";
    await fill(".result-diff select", "0");
    await click(copyFileLink);
    await waitFor("document.querySelector('.result-diff .copy-link [role=status]')?.textContent === 'Link copied'", "copied file permalink");
    const clipboard = await send("Runtime.evaluate", { expression: "navigator.clipboard.readText()", awaitPromise: true, returnByValue: true });
    const filePermalink = new URL(clipboard.result.value);
    assert.equal(filePermalink.searchParams.get("file"), "café color.txt");
    await send("Page.navigate", { url: filePermalink.href });
    await signIn();
    await waitFor(`${select}?.value === '0' && ${preview}?.checkVisibility() && ${preview}.textContent.includes('+Indigo fixture')`, "file permalink restored and opened the correct diff");
    assert.equal(await evaluate(`document.activeElement === ${preview}`), true);
    console.log("PASS: Chrome opened a linked Unicode filename, read original and modified line numbers, and downloaded a byte-identical complete patch");
    const download = `[...document.querySelectorAll('[aria-label="Implementation task details"] button')]
      .find((button) => button.textContent === "Download verification artifact")`;
    await waitFor(`Boolean(${download})`, "verification artifact download");
    assert.deepEqual(artifactRequests, []);
    await click(download);
    const file = join(directory, `verification-${artifactDigest}.json`);
    const downloaded = await until(async () => {
      try { return await readFile(file); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    }, "artifact file");
    assert.deepEqual(artifactRequests, ["GET"]);
    assert.equal(createHash("sha256").update(downloaded).digest("hex"), artifactDigest);
    console.log("PASS: operator clicked the verification artifact download in Chrome and the file matched its SHA-256");
    const attempts = "[aria-label='Implementation execution attempts'] table";
    const openAttempts = "[...document.querySelectorAll('details > summary')].find((summary) => summary.textContent.startsWith('Execution attempts ('))";
    await waitFor(`Boolean(${openAttempts})`, "execution attempts");
    await click(openAttempts);
    const openSession = `[...document.querySelectorAll(${JSON.stringify(attempts + " tbody tr")})]
      .find(row => row.firstElementChild.textContent === 'Implementation')?.querySelector('a')`;
    await waitFor(`Boolean(${openSession})`, "linked implementation session");
    await click(openSession);
    await waitFor("location.pathname.includes('/sessions/') && document.activeElement.id === 'implementation-session'", "execution session route and focus");
    const currentSession = await evaluate("location.pathname");
    const sessionPanel = '[aria-labelledby="implementation-session"]';
    const prepRows = `document.querySelectorAll(${JSON.stringify(sessionPanel + ' [aria-label="Preparation steps"] tbody th')})`;
    const prepNames = () => evaluate(`[...${prepRows}].map(node => node.textContent)`);
    const toolRows = `document.querySelectorAll(${JSON.stringify(sessionPanel + ' [aria-label="Tool activity"] tbody tr')})`;
    await waitFor(`${toolRows}.length > 0`, "recorded tool activity in the session");
    assert.deepEqual(await prepNames(), ["Prepare checkout"]);
    assert.ok(await evaluate(`[...${toolRows}].some(row => row.firstElementChild.textContent === 'Command')`));
    await fill(sessionPanel + " select", "read");
    await waitFor(bodyHas("No tool calls match these filters."), "filter hides other tools");
    await send("Page.reload");
    await signIn();
    await waitFor(`${toolRows}.length > 0`, "direct session URL restores execution activity");
    assert.equal(await evaluate("location.pathname"), currentSession);
    await click(`document.querySelector(${JSON.stringify(sessionPanel + " > a")})`);
    await waitFor(`location.pathname.endsWith(${JSON.stringify("/implementation/" + artifactTask)})`, "returned to original task");
    await waitFor(`Boolean(${openAttempts})`, "reopened execution attempts");
    if (!await evaluate(`(${openAttempts}).parentElement.open`)) await click(openAttempts);
    const reviewSession = `[...document.querySelectorAll(${JSON.stringify(attempts + " tbody tr")})]
      .find(row => row.firstElementChild.textContent === 'Correctness review')?.querySelector('a')`;
    await click(reviewSession);
    await waitFor(`${prepRows}.length === 2`, "review preparation includes both ordered steps");
    assert.deepEqual(await prepNames(), ["Prepare checkout", "Apply patch for review"]);
    await click(`document.querySelector(${JSON.stringify(sessionPanel + " > a")})`);
    console.log("PASS: Chrome opened a shareable execution session and filtered its recorded tools");
    const implementationComposer = "form[aria-label='Submit implementation']";
    await fill(implementationComposer + " [name=outcome]", "Independent implementation draft");
    await click("document.querySelector('#start-implementation-follow-up')");
    await waitFor("document.activeElement.matches('form[aria-label=\"Submit follow-up\"] [name=outcome]')", "follow-up composer focus");
    assert.equal(await evaluate("document.activeElement.value"), "");
    await waitFor(`document.querySelector('.implementation-follow-up-context')?.innerText.includes(${JSON.stringify(artifactOutcome.split("\n")[0])})`, "previous implementation shown on the composer");
    const followUpOutcome = "form[aria-label='Submit follow-up'] [name=outcome]";
    await fill(followUpOutcome, "Follow-up draft");
    await click("[...document.querySelectorAll('button')].find(button => button.textContent === 'Close follow-up')");
    await waitFor("document.activeElement.id === 'start-implementation-follow-up'", "focus restored after closing the follow-up composer");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(implementationComposer + " [name=outcome]")}).value`), "Independent implementation draft");
    await click("document.querySelector('#start-implementation-follow-up')");
    await waitFor(`document.querySelector(${JSON.stringify(followUpOutcome)})?.value === 'Follow-up draft'`, "follow-up draft restored independently");
    await click("[...document.querySelectorAll('button')].find(button => button.textContent === 'Discard draft')");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(followUpOutcome)}).value`), "");
    await send("Page.navigate", { url: origin + "/workspace" });
  }
  await signIn();
  await waitFor(bodyHas("Register project"), "workspace");
  await verifyDesignFoundation();
  await waitFor("document.querySelector('.workspace-account-name')?.textContent === 'Operator token'", "signed-in workspace profile");
  await click("document.querySelector('nav a[href=\"/workspace/-/-/notifications\"]')");
  await waitFor(bodyHas("Sign in with Authentik to follow issues and receive notifications."), "notifications require a personal account");
  await click("document.querySelector('main a[href=\"/workspace/-/-/notifications/all\"]')");
  assert.equal(await evaluate("location.pathname"), "/workspace/-/-/notifications/all");
  await click("document.querySelector('.brand')");
  await click("document.querySelector('nav a[href=\"/workspace/-/-/my-issues\"]')");
  await waitFor(bodyHas("Sign in with Authentik to see the issues assigned to you."), "My issues requires a personal account");
  assert.equal(await evaluate("location.pathname"), "/workspace/-/-/my-issues");
  await click("document.querySelector('.brand')");
  await fill("[name=id]", project);
  await fill("[name=name]", "Browser verification");
  await submit("section[aria-label='Register a project'] form");
  await waitFor(`location.pathname === ${JSON.stringify("/workspace/" + project)}`, "registered project");
  const runtimePath = `/workspace/${project}/-/devices`;
  const followPath = (path) => click(`document.querySelector('main a[href="${path}"]')`);
  await followPath(runtimePath);
  await waitFor(bodyHas("Register your first Device"), "project link leads to the Device registration empty state");
  await click("document.querySelector('.brand')");
  await click("document.querySelector('nav a[href=\"/workspace/-/-/devices\"]')");
  await waitFor(bodyHas("Connect a project executor to implement issues."), "workspace runtime picker");
  const setupGroup = 'main [aria-label="Setup for Browser verification"]';
  for (const route of ["executor", "register", "review-workers"]) {
    await waitFor(`document.querySelector(${JSON.stringify(setupGroup + ` a[href="${runtimePath}/${route}"]`)}) !== null`, `direct ${route} setup link`);
  }
  await followPath(runtimePath + "/executor");
  assert.equal(await evaluate("location.pathname"), runtimePath + "/executor");
  const executorForm = 'form[aria-label="NixOS executor configuration"]';
  await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
  await fill(executorForm + ' [name="executorId"]', "browser-builder");
  await fill(executorForm + ' [name="checkout"]', '/var/lib/pika/test ${checkout}');
  await fill(executorForm + ' [name="user"]', "pika-builder");
  await submit(executorForm);
  const moduleFile = join(directory, `pika-pi-executor-${project}.nix`);
  const executorModule = await until(async () => {
    try { return await readFile(moduleFile, "utf8"); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }, "executor NixOS module download");
  assert.ok(executorModule.includes(`project = "${project}";`));
  assert.ok(executorModule.includes(`centralUrl = "${new URL(origin).origin}";`));
  assert.ok(executorModule.includes('executorId = "browser-builder";'));
  assert.ok(executorModule.includes('checkout = "/var/lib/pika/test \\${checkout}";'));
  assert.ok(executorModule.includes('user = "pika-builder";'));
  assert.ok(executorModule.includes("builtins.readFile ./pika-pi-model.json"));
  await waitFor("Boolean(document.querySelector('details.executor-setup summary'))", "file-based executor setup");
  await click("document.querySelector('details.executor-setup summary')");
  await waitFor(bodyHas("implementationExecutorsFile"), "file-based executor settings");
  await click("[...document.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Generate executor token')");
  const generated = await evaluate("document.querySelector('.executor-setup input[readonly]').value");
  assert.match(generated, /^[a-f0-9]{64}$/);
  const centralGrant = JSON.parse(await evaluate("document.querySelector('.executor-setup textarea[readonly]').value"));
  assert.deepEqual(centralGrant, { [project]: { executorId: "browser-builder", token: generated } });
  await rm(moduleFile);
  await click(`document.querySelector(${JSON.stringify(executorForm + ' input[type="checkbox"]')})`);
  await verifySubscriptionRateSetup(executorForm);
  for (const [name, value] of Object.entries({
    upstreamUrl: "https://secrettest@models.example.org/v1/responses", provider: "test-provider",
    model: "provider/test-model", version: "rates-1", contextWindow: "4096", maxOutputTokens: "8192",
  })) await fill(executorForm + ` [name="${name}"]`, value);
  await submit(executorForm);
  await waitFor(bodyHas("Enter an HTTPS /v1/responses endpoint"), "endpoint must omit credentials");
  await fill(executorForm + ' [name="upstreamUrl"]', "https://models.example.org/v1/responses");
  await submit(executorForm);
  await waitFor(bodyHas("Maximum output tokens must fit within the context window."), "model limits validated before download");
  await fill(executorForm + ' [name="maxOutputTokens"]', "1024");
  await submit(executorForm);
  const completeModule = await until(async () => {
    try { return await readFile(moduleFile, "utf8"); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }, "executor module with inlined model settings");
  assert.ok(completeModule.includes('upstreamUrl = "https://models.example.org/v1/responses";'));
  assert.ok(completeModule.includes('model = "provider/test-model";'));
  assert.ok(completeModule.includes("maxOutputTokens = 1024;"));
  assert.ok(completeModule.includes('upstreamTokenFile = "/run/secrets/pika-pi-project-model-token";'));
  assert.ok(!completeModule.includes("builtins.readFile") && !completeModule.includes("secrettest") && !completeModule.includes(generated));
  await click("[...document.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Clear generated token')");
  assert.equal(await evaluate("document.querySelector('.executor-setup input[readonly]')"), null);
  let pollWorkspaceExecutor;
  let reportWorkspaceExecutorModelCheck;
  if (admin) {
    const registration = 'form[aria-label="Executor registration"]';
    const registrationToken = registration + " [name=adminToken]";
    if (admin !== token) {
      await fill(registrationToken, token);
      await submit(registration);
      await waitFor(bodyHas("invalid credentials"), "an operator token cannot register an executor");
    }
    await fill(registrationToken, admin);
    await submit(registration);
    await waitFor(bodyHas("Executor credential saved."), "workspace executor registered");
    const hostToken = () => evaluate("document.querySelector('[aria-label=\"Host token\"]').value");
    const first = await hostToken();
    assert.match(first, /^pxe_[a-f0-9]{64}$/);
    await waitFor(bodyHas("Waiting for first poll"), "registered executor appears without restarting Central");
    await send("Page.reload");
    await signIn();
    await waitFor(bodyHas("Replace executor token"), "pending executor registration restores after reload");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(executorForm + ' [name=executorId]')}).value`), "browser-builder");
    assert.equal(await evaluate("document.querySelector('[aria-label=\"Host token\"]')"), null);
    const replace = async () => {
      await waitFor(bodyHas("Replace executor token"), "executor token replacement disclosure");
      await click("[...document.querySelectorAll('summary')].find(summary => summary.textContent === 'Replace executor token')");
      const form = 'form[aria-label="Executor token replacement"]';
      await fill(form + " [name=adminToken]", admin);
      await submit(form);
      await waitFor(bodyHas("Executor credential saved."), "executor token replaced");
      return hostToken();
    };
    const replacement = await replace();
    assert.match(replacement, /^pxe_[a-f0-9]{64}$/);
    assert.notEqual(replacement, first);
    const poll = { executorId: "browser-builder", localInstance: randomBytes(16).toString("hex") };
    const pollPath = `/v1/project-executor/${project}/poll`;
    await post(pollPath, poll, first, [401]);
    await post(pollPath, poll, replacement, [200]);
    await waitFor("document.querySelector('[data-executor-state=online]')?.textContent === 'Connected'", "registered executor connects");
    const modelCheckPath = `/v1/projects/${project}/executor/model-check`;
    await post(modelCheckPath, { executorId: "browser-builder", outcome: "failed" }, replacement, [204]);
    await waitFor("Boolean(document.querySelector('[data-executor-model-check=failed]'))", "failed executor model check is visible while connected");
    await post(modelCheckPath, { executorId: "browser-builder", outcome: "passed" }, replacement, [204]);
    await waitFor("Boolean(document.querySelector('[data-executor-model-check=passed]'))", "passed executor model check replaces failure");
    await click("[...document.querySelectorAll('button')].find(button => button.textContent === 'Hide host token')");
    assert.equal(await evaluate("document.querySelector('[aria-label=\"Host token\"]')"), null);
    const rotated = await replace();
    assert.match(rotated, /^pxe_[a-f0-9]{64}$/);
    assert.notEqual(rotated, replacement);
    await waitFor(bodyHas("Waiting for first poll"), "only the replacement token can refresh executor presence");
    assert.equal(await evaluate("document.querySelector('[data-executor-model-check]')"), null);
    await post(pollPath, poll, replacement, [401]);
    await post(pollPath, { ...poll, localInstance: randomBytes(16).toString("hex") }, rotated, [409]);
    await post(pollPath, poll, rotated, [200]);
    await waitFor("document.querySelector('[data-executor-state=online]')?.textContent === 'Connected'", "existing checkout reconnects with rotated token");
    pollWorkspaceExecutor = (query = "") => post(pollPath + query, poll, rotated, [200]);
    reportWorkspaceExecutorModelCheck = (outcome) =>
      post(modelCheckPath, { executorId: poll.executorId, outcome }, rotated, [204]);
    console.log("PASS: workspace executor registration, pending token recovery, and token rotation on the connected host");
  }
  await followPath(runtimePath);
  await waitFor(bodyHas("No Devices registered for this project."), "project device inventory");
  await followPath(runtimePath + "/review-workers");
  const reviewModelForm = 'form[aria-label="Review model configuration"]';
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(reviewModelForm)}))`, "review model setup");
  await verifySubscriptionRateSetup(reviewModelForm);
  assert.equal(await evaluate("location.pathname"), runtimePath + "/review-workers");
  const expectedReviewModel = {
    endpoint: "https://models.example.org/gateway/v1/chat/completions",
    provider: "browser-provider", id: "browser/test-model", version: "rates-1", contextWindow: 4096, maxTokens: 1024,
  };
  for (const [name, value] of Object.entries({
    endpoint: "https://models.example.org/v1/responses?token=fixture",
    model: expectedReviewModel.id, provider: expectedReviewModel.provider,
    version: expectedReviewModel.version, contextWindow: "4096", maxTokens: "8192",
  })) await fill(reviewModelForm + ` [name="${name}"]`, value);
  await submit(reviewModelForm);
  await waitFor(bodyHas("Enter an HTTPS endpoint ending in /chat/completions"), "reject incompatible review endpoint");
  await fill(reviewModelForm + " [name=endpoint]", expectedReviewModel.endpoint);
  await submit(reviewModelForm);
  await waitFor(bodyHas("Maximum output tokens must fit within the context window."), "reject oversized output limit");
  await fill(reviewModelForm + " [name=maxTokens]", String(expectedReviewModel.maxTokens));
  await submit(reviewModelForm);
  const modelFile = join(directory, "review-model.json");
  const reviewModel = await until(async () => {
    try { return JSON.parse(await readFile(modelFile, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }, "review model download");
  assert.deepEqual(reviewModel, expectedReviewModel);
  const modelTokenFile = join(directory, "fixture-provider-token");
  await writeFile(modelTokenFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  const broker = await loadModelBroker(directory, {
    PIKA_DEVICE_MODEL_CONFIG_FILE: modelFile, PIKA_DEVICE_MODEL_TOKEN_FILE: modelTokenFile,
  });
  assert.deepEqual(broker.forLease({ job: { id: "fixture" } }).descriptor,
    { id: expectedReviewModel.id, contextWindow: 4096, maxTokens: 1024 });
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 760, deviceScaleFactor: 1, mobile: true });
  assert.equal(await evaluate("document.documentElement.scrollWidth"), 320);
  await send("Emulation.clearDeviceMetricsOverride");
  console.log("PASS: Chrome exported a credential-free review model configuration accepted by the actual Device broker");
  const budgetPath = `/workspace/${project}/-/budget`;
  await followPath(budgetPath);
  const budgetForm = 'form[aria-label="Set project budget"]';
  const rateForm = 'form[aria-label="Register a model rate"]';
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(budgetForm)}))`, "project model settings");
  assert.equal(await evaluate("location.pathname"), budgetPath);
  if (admin) {
    const projectBudget = `/v1/projects/${project}/budget`;
    const budgetToken = budgetForm + " [name=adminToken]";
    await fill(budgetForm + " [name=budgetUsd]", "9223372036.854775807");
    await fill(budgetToken, token);
    await submit(budgetForm);
    await waitFor(bodyHas("invalid credentials"), "operator cannot change project budget");
    assert.equal((await central(projectBudget, undefined, token)).budget.limitNanoUsd, null);
    await fill(budgetToken, admin);
    await submit(budgetForm);
    await waitFor(bodyHas("Project budget saved."), "exact budget saved");
    assert.equal((await central(projectBudget, undefined, token)).budget.limitNanoUsd, "9223372036854775807");
    await waitFor(bodyHas("$9,223,372,036.854775807"), "live budget summary refreshed");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(budgetToken)}).value`), "");
    await click(`document.querySelector(${JSON.stringify(budgetForm + " [name=uncapped]")})`);
    await fill(budgetToken, admin);
    await submit(budgetForm);
    await waitFor(bodyHas("No limit"), "explicit uncapped budget saved and refreshed");
    assert.equal((await central(projectBudget, undefined, token)).budget.limitNanoUsd, null);

    const rateToken = rateForm + " [name=adminToken]";
    for (const [name, value] of Object.entries({
      provider: expectedReviewModel.provider, model: expectedReviewModel.id, version: expectedReviewModel.version,
      input: "1.234", output: "5", cacheRead: "0.001", cacheWrite: "0",
    })) await fill(rateForm + ` [name="${name}"]`, value);
    await fill(rateToken, admin);
    await submit(rateForm);
    await waitFor(bodyHas("Model rate saved for browser/test-model (rates-1)."), "versioned model rate saved");
    await central("/v1/admin/model-rates", {
      provider: expectedReviewModel.provider, model: expectedReviewModel.id, version: expectedReviewModel.version,
      nanoUsdPerToken: { input: 1234, output: 5000, cacheRead: 1, cacheWrite: 0 },
    });
    await fill(rateForm + " [name=input]", "1.235");
    await fill(rateToken, admin);
    await submit(rateForm);
    await waitFor(bodyHas("This rate version already has different prices."), "conflicting rate version rejected");
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(rateToken)}).value`), "");
    console.log("PASS: project model settings preserve administrator authorization, exact budget precision, and immutable model rate versions");
  }
  await evaluate("history.back()");
  await waitFor(bodyHas("Review model configuration"), "return from model settings to worker setup");
  await followPath("/workspace/-/-/devices");
  await followPath(runtimePath + "/register");
  await waitFor(bodyHas("Central admin token"), "Device enrollment form");
  assert.equal(await evaluate("location.pathname"), runtimePath + "/register");
  if (admin) {
    const form = "section[aria-label='Device registration'] form";
    await fill("[name=deviceId]", project + "-device");
    if (admin !== token) {
      await fill("[name=adminToken]", token);
      await submit(form);
      await waitFor("document.querySelector('[role=alert]')?.textContent.toLowerCase().includes('invalid credentials')", "invalid Device registration credentials");
    }
    await fill("[name=adminToken]", admin);
    await submit(form);
    await waitFor(bodyHas("Waiting for the Device to enroll"), "pending Device registration");
    const inventory = await central(`/v1/projects/${project}/devices`, undefined, token);
    assert.equal(inventory.devices[0].status, "pending");
    assert.deepEqual(inventory.devices[0].profiles, ["correctness", "orchestrator", "tests"]);
    assert.deepEqual(inventory.devices[0].workers, []);
    await waitFor(bodyHas("services.pika-pi.device.enrollmentOnly = true"), "enrollment-only instructions");
    const enrollment = await evaluate("document.querySelector('[aria-label=\"Enrollment token\"]').value");
    await click("[...document.querySelectorAll('button')].find(button => button.textContent === 'Download enrollment-only module')");
    const enrollModule = await until(async () => {
      try { return await readFile(join(directory, `pika-pi-device-${project}-device-enroll.nix`), "utf8"); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    }, "enrollment-only NixOS module download");
    assert.ok(enrollModule.includes("enrollmentOnly = true;"));
    assert.ok(!enrollModule.includes(enrollment));
    const standalone = await evaluate("document.querySelector('pre[aria-label=\"Enroll a standalone Device\"]').textContent");
    assert.ok(standalone.includes(`PIKA_DEVICE_ID='${project}-device'`));
    assert.ok(standalone.endsWith("pika-pi-device --enroll-only") && !standalone.includes(enrollment));
    const deviceSetup = runtimePath + "/review-workers/" + project + "-device";
    const registrationLink = `[aria-label="Device registration"] a[href="${deviceSetup}"]`;
    assert.ok(await evaluate(`Boolean(document.querySelector(${JSON.stringify(registrationLink)}))`));
    const device = `/v1/devices/${project}-device`;
    const credential = randomBytes(32).toString("hex");
    await post(device + "/enroll", { credential }, enrollment, [204]);
    await waitFor("document.querySelector('[aria-label=\"Device capacity\"] [data-phase=disconnected]')?.textContent === 'Enrolled · awaiting first worker'", "enrolled Device without workers");
    const enrolled = (await central(`/v1/projects/${project}/devices`, undefined, token)).devices[0];
    assert.equal(enrolled.availableSlots, 0);
    assert.deepEqual(enrolled.workers, []);
    await post(device + "/setup-status", { kind: "runtime", mode: "enrollment_only" }, credential, [204]);
    await waitFor("document.querySelector('[aria-label=\"Device capacity\"] [data-phase=disconnected]')?.textContent === 'Enrollment only'", "explicit enrollment-only mode");
    await post(device + "/claim", { worker: "browser-worker", profiles: ["orchestrator"], capacity: 1 }, credential, [204]);
    await post(device + "/setup-status", { kind: "runtime", mode: "workers" }, credential, [204]);
    await waitFor(bodyHas("1 worker online"), "first worker poll in registration view");
    await click("[...document.querySelectorAll('button')].find(button => button.textContent === 'Hide token')");
    await waitFor(bodyHas("Configure review workers"), "Device registration provides a worker setup link");
    await followPath(runtimePath);
    const downloadDevice = `document.querySelector('button[aria-label="Download NixOS module for ${project}-device"]')`;
    await waitFor(`Boolean(${downloadDevice})`, "Device configuration available after leaving registration");
    await click(downloadDevice);
    const deviceModule = await until(async () => {
      try { return await readFile(join(directory, `pika-pi-device-${project}-device.nix`), "utf8"); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    }, "existing Device module download");
    assert.ok(deviceModule.includes(`deviceId = "${project}-device";`));
    assert.ok(deviceModule.includes('piReviewProfiles = [ "correctness" "orchestrator" "tests" ];'));
    assert.ok(deviceModule.includes("capacity = 1;"));
    assert.ok(!deviceModule.includes(enrollment));
    assert.equal(await evaluate("document.querySelector('[aria-label=\"Enrollment token\"]') === null"), true);
    await followPath(deviceSetup);
    await waitFor(bodyHas("Review model configuration"), "Device-specific worker setup from inventory");
    assert.equal(await evaluate("document.querySelector('#setup-device-heading').textContent"), project + "-device");
    await waitFor("document.querySelector('[aria-label=\"Worker availability\"]')?.textContent.includes('browser-worker')", "selected Device worker visible");
    assert.equal(await evaluate("location.pathname"), deviceSetup);
    const setupStatus = "document.querySelector('[aria-label=\"Device setup status\"]')";
    await waitFor(`${setupStatus}?.innerText.includes('Workers enabled') && ${setupStatus}?.innerText.includes('Awaiting host report')`, "setup separates worker status and model check");
    let providerStatus = 401;
    const provider = createServer((request, response) => {
      request.resume();
      response.writeHead(providerStatus, { "content-type": "text/event-stream" });
      response.end(providerStatus === 200 ?
        'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"usage":{"prompt_tokens":8,"completion_tokens":1}}\n\ndata: [DONE]\n\n' : "Unauthorized");
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    try {
      const state = join(directory, "device-model-check");
      await mkdir(state, { mode: 0o700 });
      await writeFile(join(state, "identity.json"), JSON.stringify({ origin, device: `${project}-device`, token: credential }), { mode: 0o600 });
      const model = join(state, "model.json");
      const modelToken = join(state, "token");
      await writeFile(modelToken, "fixture-provider-token", { mode: 0o600 });
      await writeFile(model, JSON.stringify({ endpoint: `http://127.0.0.1:${provider.address().port}/v1/chat/completions`,
        id: "fixture", provider: "fixture", version: "v1", contextWindow: 8192, maxTokens: 40 }));
      const checkHost = async (expected) => {
        const child = spawn(process.execPath, ["device/daemon.mjs", "--check-model"], { stdio: "ignore", env: {
          PIKA_CENTRAL_URL: origin, PIKA_DEVICE_ID: `${project}-device`, STATE_DIRECTORY: state,
          PIKA_DEVICE_ALLOW_LOOPBACK_HTTP: "1", PIKA_DEVICE_MODEL_ALLOW_LOOPBACK_HTTP: "1",
          PIKA_DEVICE_MODEL_CONFIG_FILE: model, PIKA_DEVICE_MODEL_TOKEN_FILE: modelToken,
        } });
        const [exitCode] = await once(child, "exit");
        assert.equal(exitCode, expected);
      };
      await checkHost(1);
      await waitFor(`${setupStatus}?.innerText.includes('Failed')`, "host model rejection reaches the browser");
      providerStatus = 200;
      await checkHost(0);
      await waitFor(`${setupStatus}?.innerText.includes('Passed')`, "successful host preflight replaces the failure");
      assert.equal(await evaluate(`${setupStatus}.querySelectorAll('time').length`), 2);
    } finally {
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
    }
    console.log("PASS: actual Device provider checks reported failed and passed outcomes through Central without changing worker presence");
    await send("Page.reload");
    await signIn();
    await waitFor(bodyHas("Review model configuration"), "Device worker setup opens by direct URL");
    await followPath(runtimePath);
    console.log("PASS: project runtime setup offers secret-free enrollment and can be resumed for a registered Device");

    const pendingId = project + "-pending-token";
    const lostToken = randomBytes(32).toString("hex");
    await central(`/v1/admin/devices/${pendingId}`, {
      enrollment_token: lostToken, projects: [project], profiles: ["tests"], capacity: 1,
    });
    const replace = `document.querySelector('button[aria-label="Replace enrollment token for ${pendingId}"]')`;
    await waitFor(`Boolean(${replace})`, "pending Device token replacement");
    await click(replace);
    const rotation = 'dialog[open] form[aria-label="Replace enrollment token"]';
    await fill(rotation + " [name=adminToken]", admin);
    await submit(rotation);
    const replacementTokenField = "dialog[open] [aria-label='Replacement enrollment token']";
    await waitFor(`document.querySelector(${JSON.stringify(replacementTokenField)})?.value.length === 64`, "replacement token shown");
    const replacementToken = await evaluate(`document.querySelector(${JSON.stringify(replacementTokenField)}).value`);
    const enrollPending = `/v1/devices/${pendingId}/enroll`;
    const pendingCredential = randomBytes(32).toString("hex");
    await post(enrollPending, { credential: pendingCredential }, lostToken, [401]);
    await post(enrollPending, { credential: pendingCredential }, replacementToken, [204]);
    await click("document.querySelector('dialog[open] button')");
    await waitFor("document.querySelector('[aria-label=\"Replacement enrollment token\"]') === null", "replacement cleared after closing");
    await waitFor(`${replace} === null`, "replacement hidden after Device enrollment");
    console.log("PASS: pending Device enrolled with a replacement token after the original was invalidated");
  }
  await followPath(`/workspace/-/-/devices`);
  await click(`document.querySelector('nav a[href="/workspace/${project}"]')`);
  await waitFor(bodyHas("New issue"), "back to project");
  if (admin) {
    await waitFor(bodyHas("No limit"), "uncapped budget");
    await central("/v1/admin/model-rates", {
      provider: "browser-fixture", model: "budget-model", version: "v1",
      nanoUsdPerToken: { input: 10_000_000, output: 20_000_000, cacheRead: 2_000_000, cacheWrite: 4_000_000 },
    });
    await central(`/v1/projects/${project}/budget`, { limitNanoUsd: 500_000_000 });
    await recordUsage("known", "analysis-run", { input: 0, output: 1, cacheRead: 2, cacheWrite: 1 });
    await recordUsage("unknown", "other-run", null);
    await click("document.querySelector('button[aria-label=\"Refresh budget and usage\"]')");
    await waitFor(bodyHas("$0.402"), "funded budget balance");
    const panel = "[aria-label='Project budget and usage']";
    const panelText = () => evaluate(`document.querySelector(${JSON.stringify(panel)}).innerText`);
    assert.match(await panelText(), /\$0\.50[\s\S]*\$0\.028[\s\S]*\$0\.07[\s\S]*\$0\.402/);
    assert.match(await panelText(), /Unreported requests\s+1/);
    await fill("[name=usage-run]", "analysis-run");
    await submit("form[aria-label='Filter model usage']");
    await waitFor(bodyHas("Run usage"), "run-scoped usage");
    assert.match(await panelText(), /Unreported requests\s+0/);
    assert.match(await panelText(), /Cache read tokens\s+2/);
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    await send("Emulation.clearDeviceMetricsOverride");
  }
  await followPath(`/workspace/${project}/-/new-issue`);
  await waitFor("Boolean(document.querySelector('form[aria-label=\"Create issue\"] [name=id]'))", "issue creation form");
  await fill("[name=id]", "file-stays-open");
  await fill("[name=title]", "Keep the form open");
  const markdownIssue = [
    "# Recovery plan",
    "",
    "A save may fail.",
    "",
    "1. Keep the **draft**.",
    "2. Retry the save.",
    "",
    "[Project workspace](/workspace)",
    "[Unsafe protocol](javascript:void(0))",
    "![Image alternative](/markdown-fixture-image.png)",
    "",
    '<b id="markdown-fixture-html">Literal HTML</b>',
    "",
    "| Case | Result |",
    "| --- | --- |",
    "| Save | Retry |",
    "",
    "```text",
    "validation-output-".repeat(32),
    "```",
  ].join("\n");
  await fill("[name=description]", markdownIssue);
  await fill("[name=criteria]", "Keep the user's edits.");
  await fill('form[aria-label="Create issue"] [name=dueDate]', "2020-02-29");
  await click(`document.querySelector('nav a[href="/workspace/${project}"]')`);
  await waitFor(`location.pathname === ${JSON.stringify("/workspace/" + project)}`, "left the new issue composer");
  await followPath(`/workspace/${project}/-/new-issue`);
  await waitFor("document.querySelector('form[aria-label=\"Create issue\"] [name=title]')?.value === 'Keep the form open'", "issue title restored");
  assert.equal(await evaluate("document.querySelector('[name=id]').value"), "file-stays-open");
  assert.equal(await evaluate("document.querySelector('[name=description]').value"), markdownIssue);
  assert.equal(await evaluate("document.querySelector('[name=dueDate]').value"), "2020-02-29");
  await submit("form[aria-label='Create issue']");
  await waitFor(bodyHas("Keep the user's edits."), "issue details");
  assert.equal(await evaluate("document.querySelector('.issue-properties .issue-due')?.dateTime"), "2020-02-29");
  const renderedMarkdown = 'section[aria-labelledby="description"] .markdown-copy';
  const markdownElement = (selector) => `document.querySelector(${JSON.stringify(renderedMarkdown)}).querySelector(${JSON.stringify(selector)})`;
  assert.equal(await evaluate(`${markdownElement("h3")}?.textContent`), "Recovery plan");
  assert.equal(await evaluate(`${markdownElement("ol li strong")}?.textContent`), "draft");
  assert.equal(await evaluate(`${markdownElement("table td")}?.textContent`), "Save");
  assert.equal(await evaluate(`${markdownElement("pre")}?.tabIndex`), 0);
  assert.equal(await evaluate(`${markdownElement('a[href="/workspace"]')}?.textContent`), "Project workspace");
  assert.equal(await evaluate(`Boolean(${markdownElement('a[href^="javascript:"], img, #markdown-fixture-html')})`), false);
  assert.ok(await evaluate(bodyHas('<b id="markdown-fixture-html">Literal HTML</b>')));
  assert.ok(await evaluate(bodyHas("Image alternative")));
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
  assert.equal(await evaluate("document.documentElement.scrollWidth <= 320"), true);
  assert.equal(await evaluate(`${markdownElement("pre")}.scrollWidth > ${markdownElement("pre")}.clientWidth`), true);
  await send("Emulation.clearDeviceMetricsOverride");
  assert.equal(await evaluate("location.pathname"), `/workspace/${project}/file-stays-open`);
  assert.match(await evaluate("document.querySelector('.issue-properties').innerText"), /Backlog[\s\S]*No priority/);
  assert.match(await evaluate("document.querySelector('.issue-properties').innerText"), /Assignee\s+Unassigned/);
  assert.equal(await evaluate("document.querySelector('.issue-assignee button') === null"), true);
  assert.equal(await evaluate("document.querySelector('.issue-follow') === null"), true);
  const labelEditor = 'section[aria-labelledby="issue-labels-heading"]';
  const labelButton = `${labelEditor} [aria-label="Remove label Onboarding"]`;
  const issuePath = `/workspace/${project}/file-stays-open`;
  await click(`document.querySelector(${JSON.stringify(labelEditor + " summary")})`);
  await fill('form[aria-label="Create label"] [name=name]', "Onboarding");
  await submit('form[aria-label="Create label"]');
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(labelButton)}))`, "created and attached label");
  await click(`document.querySelector(${JSON.stringify(labelButton)})`);
  await waitFor(bodyHas("No labels on this issue."), "removed label");
  const labels = await central(`/v1/projects/${project}/labels`, undefined, token);
  assert.equal(labels.length, 1);
  const existingLabel = 'form[aria-label="Add existing label"]';
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(existingLabel)}))`, "reusable project label");
  await fill(existingLabel + " select", labels[0].id);
  await submit(existingLabel);
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(labelButton)}))`, "attached existing label");
  await followPath(`/workspace/${project}`);
  await waitFor(`Boolean(document.querySelector('select[name=label] option[value="${labels[0].id}"]'))`, "label filter option");
  await fill('select[name="label"]', labels[0].id);
  await submit('form[aria-label="Filter issues"]');
  await waitFor("document.querySelector('.issue-row-content .issue-label')?.textContent === 'Onboarding'", "label in issue list");
  const labelQuery = `?label=${labels[0].id}`;
  assert.equal(await evaluate("location.search"), labelQuery);
  await followPath(`/workspace/${project}/-/board${labelQuery}`);
  await waitFor("document.querySelector('.issue-board-card .issue-label')?.textContent === 'Onboarding'", "label on filtered board");
  assert.equal(await evaluate("location.search"), labelQuery);
  await followPath(issuePath);
  await waitFor(bodyHas("Keep the user's edits."), "returned to labeled issue");
  const hierarchy = 'section[aria-labelledby="sub-issues-heading"]';
  const childPath = `/workspace/${project}/draft-checks`;
  await followPath(`/workspace/${project}/-/new-issue?parent=file-stays-open`);
  await waitFor(bodyHas("Parent issue Keep the form open"), "parent shown on the sub-issue form");
  const childForm = 'form[aria-label="Create sub-issue"]';
  await fill(childForm + " [name=id]", "draft-checks");
  await fill(childForm + " [name=title]", "Draft validation checks");
  await fill(childForm + " [name=description]", "Validate a draft.");
  await fill(childForm + " [name=status]", "done");
  await click("document.querySelector('.workspace-create-issue')");
  const browseForm = 'form[aria-label="Create issue"]';
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(browseForm)}))`, "opened a top-level draft");
  assert.equal(await evaluate("document.querySelector('[name=title]').value"), "");
  await evaluate("history.back()");
  await waitFor(`location.pathname === ${JSON.stringify(issuePath)}`, "returned to the parent issue");
  const newSubIssue = `/workspace/${project}/-/new-issue?parent=file-stays-open`;
  await waitFor(`Boolean(document.querySelector('main a[href="${newSubIssue}"]'))`, "sub-issue composer link available again");
  await followPath(newSubIssue);
  await waitFor("document.querySelector('form[aria-label=\"Create sub-issue\"] [name=title]')?.value === 'Draft validation checks'", "sub-issue draft restored independently");
  assert.equal(await evaluate("document.querySelector('[name=status]').value"), "done");
  await submit(childForm);
  await waitFor(`location.pathname === ${JSON.stringify(childPath)} && document.querySelector(${JSON.stringify(hierarchy + " .runtime-actions a")})?.textContent === 'Keep the form open'`, "sub-issue points to parent");
  await followPath(issuePath);
  await waitFor(bodyHas("1 of 1 done"), "parent shows completed child");
  await central(`/v1/projects/${project}/issues/rollback-hooks`,
    { title: "Rollback hooks", description: "A separate issue with no parent.", criteria: "" }, token);
  await click(`document.querySelector(${JSON.stringify(hierarchy + " summary")})`);
  const childSearch = 'form[aria-label="Find sub-issues"]';
  await fill(childSearch + " [name=q]", "Rollback hooks");
  await submit(childSearch);
  const attachChild = "document.querySelector('[aria-label=\"Add sub-issue Rollback hooks\"]')";
  await waitFor(`Boolean(${attachChild})`, "existing issue found");
  await click(attachChild);
  await waitFor(bodyHas("1 of 2 done"), "existing child added");
  await click("document.querySelector('[aria-label=\"Remove sub-issue Rollback hooks\"]')");
  await waitFor(bodyHas("1 of 1 done"), "child removed from hierarchy");
  assert.equal((await central(`/v1/projects/${project}/issues/rollback-hooks`, undefined, token)).title, "Rollback hooks");
  const searchProject = `${project}-search`;
  const remoteIssue = "search-target";
  await central(`/v1/projects/${searchProject}`, { name: "Another project" }, token);
  await central(`/v1/projects/${searchProject}/issues/${remoteIssue}`,
    { title: "Find the remote issue", description: "Workspace search coverage", criteria: "" }, token);
  const searchDialog = ".workspace-search-dialog";
  const searchInput = searchDialog + " input";
  await evaluate(`document.querySelector('.workspace-search-trigger').focus();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));`);
  await waitFor(`document.activeElement === document.querySelector(${JSON.stringify(searchInput)})`, "search panel focus");
  await fill(searchInput, `${searchProject}/${remoteIssue}`);
  await waitFor(bodyHas("Find the remote issue"), "cross-project search result");
  const projectScope = `document.querySelector('${searchDialog} input[type=checkbox]')`;
  await click(projectScope);
  await waitFor(bodyHas("No matching results."), "current project excludes the remote issue");
  await click(projectScope);
  await waitFor(bodyHas("Find the remote issue"), "clearing the project filter restores the result");
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
  await waitFor(`(() => {
    const rect = document.querySelector('${searchDialog}').getBoundingClientRect();
    return document.documentElement.clientWidth === 320 && rect.left >= 0 && rect.right <= 320;
  })()`, "search dialog fits a 320px viewport");
  await send("Emulation.clearDeviceMetricsOverride");
  await evaluate(`document.querySelector(${JSON.stringify(searchInput)}).focus()`);
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))");
  assert.equal(await evaluate("document.activeElement.matches('.workspace-search-results a')"), true);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor(`location.pathname === ${JSON.stringify(`/workspace/${searchProject}/${remoteIssue}`)}`, "keyboard opened remote issue");
  await waitFor("document.querySelector('main h1')?.textContent === 'Find the remote issue'", "remote issue heading");
  const quickActions = `${searchDialog} .workspace-search-results[aria-label="Quick actions"]`;
  const templatesPath = `/workspace/${searchProject}/-/templates`;
  const openQuickActions = () => evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }))`);
  await evaluate("document.querySelector('main h1').focus()");
  await openQuickActions();
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(quickActions)}))`, "quick actions when search is empty");
  const actionLinks = [
    [`/workspace/${searchProject}/-/new-issue`, "New issue"],
    [`/workspace/${searchProject}/-/board`, "Issue board"],
    [templatesPath, "Issue templates"],
    [`/workspace/${searchProject}/-/devices/register`, "Register Device"],
    [`/workspace/${searchProject}/-/devices/executor`, "Connect project executor"],
    [`/workspace/${searchProject}/-/devices/review-workers`, "Configure review workers"],
    [`/workspace/${searchProject}/${remoteIssue}/review`, "Issue reviews"],
    [attentionPath, "Work inbox"],
  ];
  for (const [path, label] of actionLinks) {
    const selector = `${quickActions} a[href="${path}"]`;
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(label)})`), true, `${label} links to ${path}`);
  }
  assert.equal(await evaluate(`(() => {
    const input = document.activeElement;
    input.value = 'templates';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return input.closest('dialog').open;
  })()`), true, "Enter waits for ordinary search results");
  await fill(searchInput, "");
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
  await waitFor(`(() => {
    const rect = document.querySelector('${searchDialog}').getBoundingClientRect();
    return document.documentElement.clientWidth === 320 && rect.left >= 0 && rect.right <= 320;
  })()`, "quick actions fit a 320px viewport");
  await send("Emulation.clearDeviceMetricsOverride");
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))");
  assert.equal(await evaluate(`document.activeElement.matches(${JSON.stringify(quickActions + " a")})`), true);
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
  await waitFor("!document.querySelector('.workspace-search-dialog').open && document.activeElement === document.querySelector('main h1')", "Escape restores focus to the issue heading");
  await send("Network.enable");
  let actionSearchRequests = 0;
  const countActionSearchRequests = ({ data }) => {
    const { method, params } = JSON.parse(data);
    if (method === "Network.requestWillBeSent" && new URL(params.request.url).pathname === "/v1/workspace/search") {
      actionSearchRequests++;
    }
  };
  socket.addEventListener("message", countActionSearchRequests);
  await openQuickActions();
  await waitFor(`document.activeElement === document.querySelector(${JSON.stringify(searchInput)})`, "quick actions input focus");
  await fill(searchInput, "> templates");
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(`${quickActions} a[href="${templatesPath}"]`)}))`, "templates action for the current project");
  await sleep(300);
  socket.removeEventListener("message", countActionSearchRequests);
  await send("Network.disable");
  assert.equal(actionSearchRequests, 0, "action-only search skips the workspace search API");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor(`location.pathname === ${JSON.stringify(templatesPath)} && document.querySelector('main h1')?.textContent === 'Issue templates'`, "Enter opens the current project's templates from an action query");
  console.log("PASS: keyboard quick actions reach the current project, preserve focus on Escape, and avoid entity searches for action-only queries");
  await evaluate("history.go(-2)");
  await waitFor(bodyHas("Keep the user's edits."), "browser Back after search");
  const relations = "section[aria-labelledby=issue-relations-title]";
  const relationList = (label) => `document.querySelector(${JSON.stringify(`${relations} ul[aria-label="${label}"]`)})`;
  const relationButton = (label) => `document.querySelector(${JSON.stringify(`${relations} button[aria-label="${label}"]`)})`;
  await click(`document.querySelector('${relations} summary')`);
  await fill(`${relations} select`, "blocked_by");
  await fill(`${relations} input[type=search]`, `${searchProject}/${remoteIssue}`);
  const linkTarget = relationButton("Link Find the remote issue");
  await waitFor(`Boolean(${linkTarget})`, "issue-only relationship search");
  await click(linkTarget);
  await waitFor(`${relationList("Blocked by")}?.innerText.includes("Find the remote issue")`, "saved cross-project dependency");
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
  await waitFor("document.documentElement.clientWidth === 320 && document.documentElement.scrollWidth <= 320", "320px issue relationship layout");
  await send("Emulation.clearDeviceMetricsOverride");
  await click("document.querySelector('.back-link')");
  const blockedFilters = "form[aria-label='Filter issues']";
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(blockedFilters)}))`, "project dependency filters");
  await fill(`${blockedFilters} [name=blocked]`, "true");
  await submit(blockedFilters);
  await waitFor("document.querySelector('.issue-collection tbody .issue-blocker-badge')?.textContent === '1 blocker'", "blocker badge in filtered list");
  assert.equal(await evaluate("new URLSearchParams(location.search).get('blocked')"), "true");
  await click("document.querySelector('nav[aria-label=\"Issue view\"] a[href*=\"/-/board\"]')");
  const blockedCard = "document.querySelector('.issue-board-card a[href$=\"/file-stays-open\"]')";
  await waitFor(`${blockedCard}?.closest('li').querySelector('.issue-blocker-badge')?.textContent === '1 blocker'`, "blocker badge on board");
  assert.equal(await evaluate("document.querySelector('form[aria-label=\"Filter issues\"] [name=blocked]').value"), "true");
  await click(blockedCard);
  await waitFor(`Boolean(${relationList("Blocked by")}?.querySelector('a'))`, "predecessor link reopened from board");
  await click(`${relationList("Blocked by")}.querySelector("a")`);
  await waitFor(`${relationList("Blocks")}?.innerText.includes("Keep the form open")`, "reciprocal dependency on linked issue");
  const statusControl = 'select[aria-label="Change issue status"]';
  const priorityControl = 'select[aria-label="Change issue priority"]';
  await waitFor(`Boolean(document.querySelector(${JSON.stringify(statusControl)}))`, "status control on issue detail");
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
  await waitFor("document.documentElement.clientWidth === 320 && document.documentElement.scrollWidth <= 320", "320px detail triage layout");
  await send("Emulation.clearDeviceMetricsOverride");
  const predecessorApi = `/v1/projects/${searchProject}/issues/${remoteIssue}`;
  const predecessor = await central(predecessorApi, undefined, token);
  const concurrentCriteria = "Preserve the concurrent edit.";
  const concurrentPredecessorEdit = await fetch(origin + predecessorApi, {
    method: "PATCH", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ title: predecessor.title, description: predecessor.description,
      criteria: concurrentCriteria, version: predecessor.version }),
  });
  assert.ok(concurrentPredecessorEdit.ok);
  await fill(statusControl, "done");
  await waitFor(bodyHas("The issue changed. Check the current values and try again."), "stale detail triage refreshed");
  await waitFor(bodyHas(concurrentCriteria), "concurrent issue edit shown");
  await fill(priorityControl, "high");
  await waitFor("document.querySelector('.issue-properties [data-priority=high]') !== null", "priority updated from issue detail");
  await fill(statusControl, "done");
  await waitFor("document.querySelector('.issue-properties [data-status=done]') !== null", "predecessor marked Done");
  const triagedPredecessor = await central(predecessorApi, undefined, token);
  assert.equal(triagedPredecessor.criteria, concurrentCriteria);
  assert.equal(triagedPredecessor.priority, "high");
  assert.equal(triagedPredecessor.status, "done");
  console.log("PASS: issue detail triage preserves concurrent edits, updates priority, and moves a dependency to Done");
  await evaluate("history.go(-2)");
  await waitFor("location.pathname.endsWith('/-/board') && document.querySelector('.issue-board') !== null", "return to blocked board");
  await waitFor(`!${blockedCard} && [...document.querySelectorAll('.issue-board-column')].every(column => column.getAttribute('aria-busy') === 'false')`, "completed predecessor clears blocked result");
  await fill(`${blockedFilters} [name=blocked]`, "false");
  await submit(blockedFilters);
  await waitFor(`Boolean(${blockedCard})`, "resolved dependency appears in no-open-blockers filter");
  assert.equal(await evaluate(`${blockedCard}.closest('li').querySelector('.issue-blocker-badge') === null`), true);
  await click(blockedCard);
  await waitFor(`Boolean(${relationList("Blocked by")}?.querySelector('a'))`, "resolved predecessor still linked");
  await click(`${relationList("Blocked by")}.querySelector("a")`);
  await waitFor(`Boolean(${relationButton("Unlink blocks Keep the form open")})`, "unlink action remains available");
  await click(relationButton("Unlink blocks Keep the form open"));
  await waitFor(`document.querySelector('${relations}').innerText.includes("No linked issues.")`, "dependency removed from reciprocal issue");
  const activity = "document.querySelector('.issue-activity-list')";
  const activityFilter = (label) => `[...document.querySelectorAll('.issue-activity-heading button')].find((button) => button.textContent === ${JSON.stringify(label)})`;
  await openIssueSection("Activity");
  await click(activityFilter("Links"));
  const linkedEvents = `${activity}?.querySelectorAll('[data-activity-kind=relation]')`;
  await waitFor(`${linkedEvents}?.length === 2`, "relationship history on the predecessor");
  assert.match(await evaluate(`${linkedEvents}[0].innerText`), /Unlinked issue · Blocks[\s\S]*Operator token/);
  assert.match(await evaluate(`${linkedEvents}[1].innerText`), /Linked issue · Blocks/);
  await click(`${linkedEvents}[0].querySelector('.issue-activity-task')`);
  await waitFor(`document.querySelector('${relations}')?.innerText.includes("No linked issues.")`, "dependency removed from original issue");
  await evaluate("document.querySelector('.workspace-search-trigger').focus(); document.querySelector('.workspace-search-trigger').click()");
  await waitFor("document.querySelector('.workspace-search-dialog').open", "reopened workspace search");
  await fill(searchInput, "pending search");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor("!document.querySelector('.workspace-search-dialog').open && document.activeElement === document.querySelector('.workspace-search-trigger')", "Escape closes populated search and restores focus");
  assert.equal(await evaluate(`Boolean(${activity})`), false);
  await openIssueSection("Implementation");
  await waitFor("document.querySelector('#implementation-tasks-title') !== null", "implementation screen");
  assert.equal(await evaluate("location.pathname.endsWith('/implementation')"), true);
  assert.equal(await evaluate("Boolean(document.querySelector('#description').closest('[hidden]'))"), true);
  const implementationOutcome = "form[aria-label='Submit implementation'] [name=outcome]";
  await fill(implementationOutcome, "Keep this implementation draft.");
  await evaluate("history.back()");
  await waitFor("!document.querySelector('#description')?.closest('[hidden]')", "browser Back to issue overview");
  await evaluate("location.hash = 'discussion'");
  await waitFor("location.pathname.endsWith('/activity') && location.hash === ''", "old activity link redirects to section");
  await waitFor(`${activity}?.innerText.includes('Issue created')`, "issue creation in Activity");
  await click(activityFilter("Links"));
  await waitFor(`${linkedEvents}?.length === 2`, "relationship history on the dependent issue");
  assert.match(await evaluate(`${linkedEvents}[0].innerText`), /Unlinked issue · Blocked by[\s\S]*Operator token/);
  await click(activityFilter("All activity"));
  const commentField = "section[aria-labelledby=discussion] textarea";
  await fill(commentField, "Verify the draft stays editable.");
  await openIssueSection("Implementation");
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(implementationOutcome)}).value`), "Keep this implementation draft.");
  await openIssueSection("Activity");
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(commentField)}).value`), "Verify the draft stays editable.");
  await submit("section[aria-labelledby=discussion] form");
  await waitFor(`${activity}?.querySelector('[data-activity-kind=comment]')?.innerText.includes('Verify the draft stays editable.')`, "comment in Activity");
  assert.equal(await evaluate(`${activity}.querySelector('[data-activity-kind=comment] .issue-activity-author').textContent`), "Operator token");
  const commentActions = `[...${activity}.querySelectorAll('[data-activity-kind=comment] button')].map(button => button.textContent.trim())`;
  assert.deepEqual(await evaluate(commentActions), ["Copy comment link"]);
  await click(activityFilter("Comments"));
  await waitFor(`${activity}?.children.length === 1 && ${activity}?.firstElementChild.dataset.activityKind === 'comment'`, "comments-only Activity");
  await click(activityFilter("All activity"));
  await waitFor(`${activity}?.innerText.includes('Issue created')`, "all Activity restored");
  await click(`document.querySelector('nav[aria-label="Workspace"] a[href="/workspace/${project}"]')`);
  const projectActivityPath = `/workspace/${project}/-/project-activity`;
  await followPath(projectActivityPath);
  const feed = `document.querySelector('.project-activity-list')`;
  await waitFor(`${feed}?.innerText.includes('Verify the draft stays editable.') && ${feed}?.innerText.includes('Issue created')`, "project activity combines issues and comments");
  await followPath(projectActivityPath + "?kind=comment");
  await waitFor(`${feed}?.innerText.includes('Verify the draft stays editable.') && !${feed}?.innerText.includes('Issue created')`, "project activity comments filter");
  const commentEntry = `[...${feed}.querySelectorAll('li')].find(row => row.textContent.includes('Verify the draft stays editable.')).querySelector('a')`;
  const targetEvent = await evaluate(`new URL(${commentEntry}.href).searchParams.get('at')`);
  assert.ok(targetEvent.startsWith("comment:"));
  await click(commentEntry);
  await waitFor(`document.activeElement.id === ${JSON.stringify("activity-" + targetEvent)}`, "project activity link focuses the issue comment");
  const recentActivity = `[...document.querySelectorAll('main button')].find(button => button.textContent === 'Recent activity')`;
  await click(recentActivity);
  await waitFor("location.search === ''", "return from the pinned comment to recent issue activity");
  console.log("PASS: project activity filters comments and opens the original event in the issue timeline");
  const reviewSetup = "document.querySelector('section[aria-labelledby=central-review-title] details > summary')";
  await openIssueSection("Reviews");
  await click(reviewSetup);
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
  await waitFor("document.documentElement.clientWidth === 320 && document.documentElement.scrollWidth <= 320 && document.querySelector('[name=patch]').getBoundingClientRect().right <= 320", "320px issue navigation and patch upload");
  await send("Emulation.clearDeviceMetricsOverride");
  await openIssueSection("Overview");
  await click("document.querySelector('section[aria-labelledby=description] summary')");
  await fill("form[aria-label='Edit issue'] [name=criteria]", "Keep the draft after a retry.");
  await fill("form[aria-label='Edit issue'] [name=status]", "in_progress");
  await fill("form[aria-label='Edit issue'] [name=priority]", "urgent");
  await fill("form[aria-label='Edit issue'] [name=dueDate]", "2021-03-01");
  await submit("form[aria-label='Edit issue']");
  await waitFor(bodyHas("Keep the draft after a retry."), "saved criteria");
  await waitFor("document.querySelector('.issue-properties').innerText.includes('Urgent')", "saved triage properties");
  await openIssueSection("Activity");
  await waitFor(`${activity}?.querySelector('[data-activity-kind=edited]')?.innerText.includes('Status changed from Backlog to In progress')`, "issue edit in Activity without reload");
  await waitFor(`${activity}?.querySelector('[data-activity-kind=edited]')?.innerText.includes('Due date changed from')`, "due date change in activity");
  assert.equal(await evaluate(`${activity}.querySelector('[data-activity-kind=edited] .issue-activity-author').textContent`), "Operator token");

  await click("document.querySelector('.back-link')");
  const issueTable = "document.querySelector('table[aria-label], .issue-collection table')";
  await waitFor(`${issueTable}?.innerText.includes('Keep the form open')`, "issue in project list");
  const filters = "form[aria-label='Filter issues']";
  const assigneeFilter = `document.querySelector(${JSON.stringify(filters + " select[name=assignee]")})`;
  assert.equal(await evaluate(`${assigneeFilter}.querySelector('option[value=me]').disabled`), true);
  await fill(`${filters} [name=assignee]`, "assigned");
  await submit(filters);
  await waitFor(bodyHas("No matching issues."), "no assigned issues in the fixture");
  await fill(`${filters} [name=assignee]`, "unassigned");
  await submit(filters);
  await waitFor(`${issueTable}?.innerText.includes('Keep the form open')`, "unassigned issues shown");
  await fill(`${filters} [name=q]`, "unknown phrase");
  await submit(filters);
  await waitFor(bodyHas("No matching issues."), "filtered empty state");
  await fill(`${filters} [name=q]`, "save may fail");
  await fill(`${filters} [name=status]`, "in_progress");
  await fill(`${filters} [name=priority]`, "urgent");
  await fill(`${filters} [name=due]`, "overdue");
  await submit(filters);
  await waitFor(`${issueTable}?.innerText.includes('Urgent')`, "filtered issue rows");
  assert.equal(await evaluate(`${issueTable}.querySelector('.issue-due[data-overdue]')?.dateTime`), "2021-03-01");
  assert.equal(await evaluate("new URLSearchParams(location.search).get('status')"), "in_progress");
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
  assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
  await send("Emulation.clearDeviceMetricsOverride");
  await click("document.querySelector('.issue-row-link')");
  await waitFor(bodyHas("Description"), "issue opened from filtered list");
  await evaluate("history.back()");
  await waitFor(`${issueTable}?.innerText.includes('Urgent')`, "browser Back restores filtered issue list");
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${filters} [name=priority]`)}).value`), "urgent");
  assert.equal(await evaluate(`${assigneeFilter}.value`), "unassigned");
  const boardIssue = `/v1/projects/${project}/issues/board-fixture`;
  const boardTitle = "Verify board movement";
  const boardDraft = { title: boardTitle, description: "Verify that status changes preserve concurrent edits.", criteria: "Confirm both move controls.", status: "todo", priority: "normal", dueDate: "2030-08-09" };
  const original = await central(boardIssue, boardDraft, token);
  await click("document.querySelector('.issue-view-tabs a[href*=\"/-/board\"]')");
  await waitFor("document.querySelector('[data-board-status=in_progress]')?.innerText.includes('Keep the form open')", "board shares list filters");
  assert.equal(await evaluate("document.querySelectorAll('.issue-board-column').length"), 1);
  assert.equal(await evaluate("new URLSearchParams(location.search).get('priority')"), "urgent");
  assert.equal(await evaluate("new URLSearchParams(location.search).get('due')"), "overdue");
  assert.equal(await evaluate("document.querySelector('.issue-board-card .issue-due')?.dateTime"), "2021-03-01");
  await click("[...document.querySelectorAll('form[aria-label=\"Filter issues\"] button')].find((button) => button.textContent === 'Clear all')");
  const boardCard = (status) => `document.querySelector('[data-board-status=${status}] a[href$="/board-fixture"]')`;
  await waitFor(`Boolean(${boardCard("todo")})`, "unfiltered board card");
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
  await waitFor("document.documentElement.clientWidth === 320 && document.documentElement.scrollWidth <= 320 && document.querySelector('.issue-board').scrollWidth > document.querySelector('.issue-board').clientWidth", "board columns scroll inside a 320px viewport");
  await send("Emulation.clearDeviceMetricsOverride");
  const freshTitle = boardTitle + " after an edit";
  const simultaneousEdit = await fetch(origin + boardIssue, {
    method: "PATCH", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ ...boardDraft, title: freshTitle, version: original.version }),
  });
  assert.ok(simultaneousEdit.ok);
  await fill(`select[aria-label="Change status for ${boardTitle}"]`, "in_progress");
  await waitFor(bodyHas("The issue changed while the board was open."), "stale board rejects a conflicting move");
  await waitFor(`${boardCard("todo")}?.textContent === ${JSON.stringify(freshTitle)}`, "board refreshes the concurrently edited title");
  const moveSelect = `select[aria-label="Change status for ${freshTitle}"]`;
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(moveSelect)}).value`), "todo");
  await fill(moveSelect, "in_progress");
  await waitFor(`Boolean(${boardCard("in_progress")}) && !${boardCard("todo")}`, "status picker moves the issue between columns");
  assert.equal(await evaluate("document.activeElement.id"), "issue-board-in_progress");
  await evaluate(`(() => {
    const card = (${boardCard("in_progress")}).closest("li");
    const destination = document.querySelector('[data-board-status="done"]');
    const dataTransfer = new DataTransfer();
    card.dispatchEvent(new DragEvent("dragstart", { dataTransfer, bubbles: true }));
    destination.dispatchEvent(new DragEvent("dragover", { dataTransfer, bubbles: true, cancelable: true }));
    destination.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
  })()`);
  await waitFor(`Boolean(${boardCard("done")})`, "drag and drop moves the issue to Done");
  const boardSaved = await central(boardIssue, undefined, token);
  assert.equal(boardSaved.status, "done");
  assert.equal(boardSaved.title, freshTitle);
  assert.equal(boardSaved.due_date, "2030-08-09");
  assert.equal(boardSaved.criteria, boardDraft.criteria);
  await click("document.querySelector('.issue-view-tabs a:not([aria-current])')");
  await waitFor(`${issueTable}?.innerText.includes('Keep the form open')`, "returned to the issue list");
  await click("document.querySelector('.issue-row-link[href$=\"/file-stays-open\"]')");
  await openIssueSection("Reviews");

  await writeFile(patch, "diff --git a/settings b/settings\n--- a/settings\n+++ b/settings\n@@ -1 +1,2 @@\n old\n+new\n");
  const criteria = ["The new setting is present.", "The new setting retains the former spelling.", "A save test passes."];
  const revision = "a".repeat(40);
  const reviewForm = "form[aria-label='Submit review']";
  async function submitReview({ switchSections = false } = {}) {
    await waitFor("document.querySelector('section[aria-labelledby=central-review-title] summary') !== null", "review form");
    await click("document.querySelector('section[aria-labelledby=central-review-title] summary')");
    await fill("[name=revision]", revision);
    await fill(reviewForm + " [name=prompt]", "Review the proposed save behavior.");
    if (reviewCriteriaFixture) await fill(reviewForm + " [name=criteria]", ` ${criteria[0]} \n\n${criteria.slice(1).join("\n")}`);
    const { root } = await send("DOM.getDocument");
    const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "[name=patch]" });
    assert.ok(nodeId);
    await send("DOM.setFileInputFiles", { nodeId, files: [patch] });
    if (switchSections) {
      await openIssueSection("Overview");
      assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(reviewForm)}).closest('[hidden]'))`), true);
      await openIssueSection("Reviews");
      const sourceOnly = "document.querySelector('[name=sourceOnly]')";
      const snapshot = "b".repeat(64);
      await fill(reviewForm + " [name=sourceSnapshot]", snapshot);
      await click(sourceOnly);
      await click(`document.querySelector('nav[aria-label="Workspace"] a[href="${attentionPath}"]')`);
      await waitFor("location.pathname.endsWith('/work/attention') && !document.querySelector('#central-review-title')", "review composer unmounted");
      await evaluate("history.back()");
      await waitFor(`${sourceOnly}?.checked`, "source-only mode restored after workspace navigation");
      const reviewField = (name) => `document.querySelector(${JSON.stringify(reviewForm + " [name=" + name + "]")}).value`;
      assert.equal(await evaluate(reviewField("prompt")), "Review the proposed save behavior.");
      assert.equal(await evaluate(reviewField("revision")), revision);
      assert.equal(await evaluate(reviewField("sourceSnapshot")), snapshot);
      if (reviewCriteriaFixture) assert.equal(await evaluate(reviewField("criteria")), ` ${criteria[0]} \n\n${criteria.slice(1).join("\n")}`);
      await fill(reviewForm + " [name=sourceSnapshot]", "");
      await click(sourceOnly);
      await waitFor(bodyHas("Selected patch changes.patch"), "patch restored after switching out of source-only mode");
    }
    await submit(reviewForm);
  }
  await evaluate(`(() => {
    const fetchTask = window.fetch.bind(window);
    window.fetch = async (url, options) => {
      const response = await fetchTask(url, options);
      if (url === "/v1/tasks" && options?.method === "POST" && response.ok) {
        throw new TypeError("Review acknowledgement lost");
      }
      return response;
    };
  })()`);
  await submitReview({ switchSections: true });
  await waitFor(bodyHas("Review acknowledgement lost"), "lost review acknowledgement");
  assert.equal(await evaluate(bodyHas("Selected patch changes.patch")), true);
  const query = new URLSearchParams({ project, issue: "file-stays-open" });
  const accepted = (await central(`/v1/tasks?${query}`, undefined, token)).tasks;
  assert.equal(accepted.length, 1);
  assert.match(accepted[0].id, /^task-/);
  await send("Page.enable");
  const pageReloaded = new Promise((resolve) => {
    const loaded = ({ data }) => {
      if (JSON.parse(data).method !== "Page.loadEventFired") return;
      socket.removeEventListener("message", loaded);
      resolve();
    };
    socket.addEventListener("message", loaded);
  });
  await send("Page.reload");
  await pageReloaded;
  await signIn();
  await submitReview();
  await waitFor(bodyHas("Cancel review"), "submitted review");
  assert.equal(await evaluate(bodyHas("Selected patch changes.patch")), false);
  const { tasks } = await central(`/v1/tasks?${query}`, undefined, token);
  assert.deepEqual(tasks.map(({ id }) => id), [accepted[0].id]);
  assert.equal(await evaluate("location.pathname"), `/workspace/${project}/file-stays-open/review/${accepted[0].id}`);
  const reviewActivity = `${activity}?.querySelector('[data-activity-kind=review] .issue-activity-task')`;
  await openIssueSection("Activity");
  await waitFor(`${reviewActivity}?.getAttribute('href')?.endsWith(${JSON.stringify("/review/" + accepted[0].id)})`, "review Activity links to its detail");
  await openIssueSection("Reviews");
  assert.equal(await evaluate("location.pathname"), `/workspace/${project}/file-stays-open/review/${accepted[0].id}`);
  await openIssueSection("Activity");
  await click(reviewActivity);
  await waitFor(bodyHas("Cancel review"), "activity link reopens selected review");
  const queuePath = `/workspace/-/-/work/queued?${new URLSearchParams({ project, kind: "review" })}`;
  const implementationQueuePath = `/workspace/-/-/work/queued?${new URLSearchParams({ project, kind: "implementation" })}`;
  await click(`document.querySelector('nav[aria-label="Workspace"] a[href="${runtimePath}"]')`);
  const queueLink = `document.querySelector('main a[href="${queuePath}"]')`;
  await waitFor(`Boolean(${queueLink})`, "queued reviews link in Devices");
  assert.equal(await evaluate(`document.querySelector('main a[href="${implementationQueuePath}"]')?.textContent`), "View queued implementations");
  await click(queueLink);
  const taskEntry = `document.querySelector('.work-inbox-list a[href$="/review/${accepted[0].id}"]')`;
  await waitFor(`Boolean(${taskEntry})`, "submitted review in the project queue");
  const workFilters = "form[aria-label='Filter work']";
  const queueWorkers = 'section[aria-label="Review worker status"]';
  const queueExecutor = 'section[aria-label="Project executor status"]';
  assert.equal(await evaluate("document.querySelector('nav[aria-label=\"Work views\"] [aria-current=page]')?.textContent"), "Queued");
  assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(workFilters + " [name=state]")}))`), false);
  const reviewSetupPath = `/workspace/${project}/-/devices/review-workers`;
  assert.equal(await evaluate(`document.querySelector('main a[href="${reviewSetupPath}"]')?.textContent`), "Configure review workers");
  assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(queueExecutor)}))`), false);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(workFilters)}).elements.kind.value`), "review");
  await fill(workFilters + " [name=kind]", "implementation");
  await submit(workFilters);
  await waitFor(bodyHas("No queued tasks match these filters."), "implementation filter excludes the review");
  assert.equal(await evaluate("location.pathname"), "/workspace/-/-/work/queued");
  assert.equal(await evaluate("new URLSearchParams(location.search).get('kind')"), "implementation");
  assert.equal(await evaluate(`document.querySelector('main a[href="/workspace/${project}/-/devices/executor"]')?.textContent`), "Connect project executor");
  assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(queueWorkers)}))`), false);
  await chooseWorkProject("Another project", searchProject, true);
  assert.equal(await evaluate("new URLSearchParams(location.search).get('project')"), project);
  await fill(workFilters + " [name=kind]", "");
  await submit(workFilters);
  await waitFor(`document.querySelector(${JSON.stringify(queueExecutor)})?.querySelector('[data-executor-state=unconfigured]') !== null &&
    document.querySelector(${JSON.stringify(queueExecutor)})?.textContent.includes('Not configured')`, "executor status scoped to the selected project");
  const workerStatus = `document.querySelector(${JSON.stringify(queueWorkers + ' [role=status]')})?.textContent`;
  await waitFor(`${workerStatus} === 'No Devices registered for this project.'`, "queue shows that the selected project has no Device");
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(queueWorkers + ` a[href="/workspace/${searchProject}/-/devices/register"]`)})?.textContent`), "Register Device");
  if (admin) {
    const queueDeviceId = `${searchProject}-queue-worker`;
    const enrollment = randomBytes(32).toString("hex");
    const credential = randomBytes(32).toString("hex");
    await central(`/v1/admin/devices/${queueDeviceId}`, {
      enrollment_token: enrollment, projects: [searchProject], profiles: ["queue-fixture"], capacity: 1,
    });
    await waitFor(`${workerStatus} === 'Waiting for Device enrollment.'`, "queue detects the newly registered Device");
    await post(`/v1/devices/${queueDeviceId}/enroll`, { credential }, enrollment, [204]);
    await waitFor(`${workerStatus} === 'No review workers online.'`, "queue detects enrollment before the worker polls");
    await post(`/v1/devices/${queueDeviceId}/claim`, { worker: "queue-worker", profiles: ["queue-fixture"], capacity: 1 }, credential, [204]);
    await waitFor(`${workerStatus} === '1 online worker · 1 available slot'`, "queue detects the first worker poll without reloading");
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
  await waitFor("document.documentElement.clientWidth === 320 && document.documentElement.scrollWidth === 320", "queued runtime status fits at 320px");
  await send("Emulation.clearDeviceMetricsOverride");
  await chooseWorkProject(project, project);
  await fill(workFilters + " [name=kind]", "review");
  await submit(workFilters);
  await waitFor(`Boolean(${taskEntry})`, "review filter restores the queued review");
  await click(taskEntry);
  await waitFor(bodyHas("Cancel review"), "queue link reopens the same review");
  console.log("PASS: Devices links to both project queues, and the Queued view keeps task types and runtime setup links in scope");
  console.log("PASS: queued runtime status follows project and task type filters, updates in place, and fits at 320px");
  if (admin) {
    await recordUsage("review", accepted[0].id, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
    await waitFor("document.querySelector('[aria-label=\"Review model usage\"]') !== null", "review usage section");
    await click("document.querySelector('button[aria-label=\"Refresh review usage\"]')");
    await waitFor("document.querySelector('[aria-label=\"Review model usage\"]').innerText.includes('$0.03')", "review-scoped cost");
  }
  if (reviewCriteriaFixture) {
    const taskPath = `/v1/tasks/${accepted[0].id}`;
    assert.deepEqual((await central(taskPath, undefined, token)).criteria, criteria);
    const enrollment = randomBytes(32).toString("hex");
    const credential = randomBytes(32).toString("hex");
    const deviceId = `criteria-${project}`;
    const device = `/v1/devices/${deviceId}`;
    const profiles = ["orchestrator", "correctness", "tests"];
    await central(`/v1/admin/devices/${deviceId}`, { enrollment_token: enrollment, projects: [project], profiles, capacity: 1 });
    await post(device + "/enroll", { credential }, enrollment, [204]);
    const claim = (profile) => until(() => post(device + "/claim", {
      worker: profile, profiles: [profile], capacity: 1,
    }, credential, [200, 204]), `${profile} assignment`);
    const input = (assignment) => JSON.parse(Buffer.from(assignment.job.input.artifact.content_base64, "base64").toString("utf8"));
    const complete = (assignment, output) => post(device + "/complete", { key: assignment.key, result: { state: "succeeded", output: {
      revision, artifactSha256: assignment.job.input.artifact.sha256, sessionId: "browser-criteria",
      span: { spanId: "4444444444444444", traceId: input(assignment).traceId }, ...output,
    } } }, credential, [204]);
    const plan = await claim("orchestrator");
    const planInput = input(plan);
    const detail = await central(taskPath, undefined, token);
    const workers = planInput.workers ?? detail.stageOrder.filter((stage) => profiles.slice(1).includes(stage))
      .map((agent) => ({ slot: agent, agent }));
    await complete(plan, { actions: [{ type: "swarm", workflow: planInput.workflow, workers: workers.map(({ slot }) => ({
      slot, scope: "Review the proposed setting.", evidence: "Quote the changed line.", verification: "Read the diff.",
    })) }] });
    const panel = 'section[aria-label="Acceptance criteria"]';
    await waitFor(`Boolean(document.querySelector(${JSON.stringify(panel)}))`, "assigned acceptance criteria");
    const readValues = (selector) => evaluate(`[...document.querySelectorAll(${JSON.stringify(panel + " " + selector)})].map((item) => item.textContent)`);
    assert.deepEqual(await readValues("ol > li"), criteria);
    assert.deepEqual(await readValues(".status-label"), []);
    const findings = [
      { file: "settings", line: 2, evidence: "new", message: "Check the setting spelling.", severity: "warning" },
      { file: "settings", line: 2, evidence: "new", message: "Exercise the new setting in tests.", severity: "info" },
    ];
    for (const [index, { agent }] of workers.entries()) {
      const worker = await claim(agent);
      const workerCriteria = input(worker).criteria;
      assert.deepEqual(workerCriteria.map(({ criterion }) => criterion), criteria);
      const assessments = index === 0 ? ["passed", "failed"].map((status, ordinal) => ({
        criterionId: workerCriteria[ordinal].id, status,
        reason: ordinal === 0 ? "The diff adds the new setting." : "The added setting has a different spelling.",
        evidence: { file: "settings", line: 2, excerpt: "new" },
      })) : [{
        criterionId: workerCriteria[0].id, status: "passed", reason: "The expected setting is present.",
        evidence: { file: "settings", line: 2, excerpt: "new" },
      }];
      await complete(worker, { report: { profile: agent, evidence: [], findings: [findings[index]], assessments } });
    }
    await complete(await claim("orchestrator"), { actions: [{ type: "finalize", findings }] });
    await waitFor(`document.querySelectorAll(${JSON.stringify(panel + " .status-label")}).length === ${criteria.length}`, "review acceptance results");
    assert.deepEqual(await readValues(".status-label"), ["Passed", "Failed", "Unverified"]);
    assert.deepEqual(await readValues("ul[aria-label='Evidence'] pre code"), ["new", "new"]);
    assert.deepEqual(await readValues("ul[aria-label='Evidence'] .code-label"), ["settings:2", "settings:2"]);
    assert.match((await readValues("ul[aria-label='Evidence'] li p"))[0], /Correctness.*Tests|Tests.*Correctness/);
    const findingPanel = "document.querySelector('section[aria-label=Findings]')";
    await waitFor(`${findingPanel}?.querySelectorAll('pre[aria-label="settings:2"]').length === 1`, "one excerpt for two findings at the same citation");
    for (const { message } of findings) assert.equal(await evaluate(`${findingPanel}.innerText.includes(${JSON.stringify(message)})`), true);
    const inPatch = `${findingPanel}.querySelector('button[aria-label="View settings:2 in patch"]')`;
    await click(inPatch);
    const patchDialog = "document.querySelector('.review-patch-dialog[open]')";
    const citedLine = `${patchDialog}?.querySelector('[data-cited]')`;
    await waitFor(`${citedLine} && document.activeElement === ${citedLine}`, "patch opens and focuses the cited change");
    assert.equal(await evaluate(`${citedLine}.getAttribute('data-kind')`), "added");
    assert.deepEqual(await evaluate(`[...${citedLine}.querySelectorAll('.patch-code-gutter')].map(cell => cell.textContent)`), ["", "2"]);
    await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
    await waitFor("document.documentElement.clientWidth === 320 && document.documentElement.scrollWidth === 320", "patch dialog fits a 320px viewport");
    await send("Emulation.clearDeviceMetricsOverride");
    await click(`${patchDialog}.querySelector('header button')`);
    await waitFor(`!${patchDialog} && document.activeElement === ${inPatch}`, "closing the patch returns focus to the finding");
    console.log("PASS: Chrome submitted ordered acceptance criteria and displayed all three result states and their review evidence");
  } else {
    await click("[...document.querySelectorAll('button')].find((button) => button.textContent === 'Cancel review')");
    await waitFor(bodyHas("Cancelled"), "cancelled review");
    await openIssueSection("Activity");
    await waitFor(`${activity}?.querySelector('[data-activity-kind=review]')?.innerText.includes('Review · Cancelled')`, "review cancellation updates Activity without reload");
    await click(activityFilter("Work"));
    await waitFor(`${activity}?.children.length > 0 && [...${activity}.children].every(item => item.dataset.activityKind === 'review')`, "work-only activity");
    const permalink = `${activity}.querySelector('[data-activity-kind=review] time').closest('a')`;
    await click(permalink);
    await waitFor("document.activeElement.matches('.issue-activity-linked')", "shared activity event gets focus");
    const sharedEvent = await evaluate("location.search");
    assert.match(sharedEvent, /kind=work&at=review%3A/);
    await evaluate("history.back()");
    await waitFor("location.search === '?kind=work' && !document.querySelector('.issue-activity-linked')", "Back returns to the work filter");
    await send("Page.reload");
    await signIn();
    await waitFor(`(${activityFilter("Work")})?.getAttribute('aria-pressed') === 'true'`, "work filter survives reload");
    await openIssueSection("Overview");
    await waitFor("document.querySelector('.issue-recent-work .status-label[data-phase=cancelled]') !== null", "cancelled review on the issue overview");
  }
  if (admin && !reviewCriteriaFixture) {
    const id = project + "-model-diagnostics";
    const device = `/v1/devices/${id}`;
    const enrollment = randomBytes(32).toString("hex");
    const credential = randomBytes(32).toString("hex");
    await central(`/v1/admin/devices/${id}`, {
      enrollment_token: enrollment, projects: [project], profiles: ["orchestrator", "correctness"], capacity: 1,
    });
    await post(device + "/enroll", { credential }, enrollment, [204]);
    const claim = (profile = "orchestrator") => until(() => post(device + "/claim", {
      worker: "diagnostics", profiles: [profile], capacity: 1,
    }, credential, [200, 204]), "the review diagnostics attempt");
    await openIssueSection("Reviews");
    const submitDiagnostic = async (failure) => {
      const prompt = "Check model setup " + failure;
      await post("/v1/reviews", { id: failure.replaceAll("_", "-"), project, issueId: "file-stays-open", revision,
        prompt, patch: await readFile(patch, "utf8"), criteria: ["Preserve the review input."] }, token, [201]);
      const entry = `[...document.querySelectorAll('.central-review-list button')].find(button => button.textContent.includes(${JSON.stringify(prompt)}))`;
      await waitFor(`Boolean(${entry})`, "diagnostic review listed");
      await click(entry);
      return claim();
    };
    const fail = (assignment, modelFailure) => post(device + "/complete", {
      key: assignment.key, result: { state: "failed", output: {
        reason: "sandbox_command_failed", modelFailure, privateDetails: "fixture-only provider response",
      } },
    }, credential, [204]);
    const first = await submitDiagnostic("model_rate_missing");
    const reserve = await fetch(origin + device + `/projects/${project}/model-requests/diagnostic-rate/reservation`, {
      method: "PUT", headers: { authorization: "Bearer " + credential, "content-type": "application/json" },
      body: JSON.stringify({ key: first.key, provider: "fixture", model: "unregistered-model", version: "v1",
        estimate: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }),
    });
    assert.equal(reserve.status, 404);
    const { code } = await reserve.json();
    assert.equal(code, "model_rate_missing");
    await fail(first, code);
    const stages = "document.querySelector('.central-review-stages')";
    await waitFor(`${stages}?.innerText.includes('No rate is registered for the configured model version.')`, "missing model rate shown in the review");
    assert.equal(await evaluate(`${stages}.querySelector('a[href$="/-/budget"]')?.textContent`), "Model settings");
    await click("document.querySelector('details:has([aria-label=\"Review attempt history\"]) > summary')");
    const attempts = "document.querySelector('[aria-label=\"Review attempt history\"]')";
    await waitFor(`${attempts}?.innerText.includes('No rate is registered for the configured model version.')`, "failure kept in attempt history");
    assert.equal(await evaluate(bodyHas("fixture-only provider response")), false);
    await fail(await submitDiagnostic("model_provider_unauthorized"), "model_provider_unauthorized");
    await waitFor(`${stages}?.innerText.includes('The model provider rejected authentication or access.')`, "provider access rejection shown in the review");
    assert.equal(await evaluate(`${stages}.querySelector('a[href$="/-/devices/review-workers"]')?.textContent`), "Configure review workers");
    console.log("PASS: review attempts show model setup diagnostics and the corresponding settings links");

    const original = "model-provider-unauthorized";
    const originalPath = `/workspace/${project}/file-stays-open/review/${original}`;
    const originalReview = await central(`/v1/tasks/${original}`, undefined, token);
    const retryPath = `/v1/projects/${project}/issues/file-stays-open/reviews/${original}/retry`;
    await post(retryPath.replace("/issues/file-stays-open/", "/issues/missing-issue/"), {
      requestId: "wrong-issue",
    }, token, [404]);
    const retryButton = "[...document.querySelectorAll('button')].find(button => button.textContent === 'Run review again')";
    await waitFor(`Boolean(${retryButton})`, "retry a failed review");
    await evaluate(`(() => {
      const send = window.fetch;
      window.fetch = async (url, options) => {
        const response = await send(url, options);
        if (url === ${JSON.stringify(retryPath)} && options?.method === "POST" && response.ok) {
          window.retryReviewId = (await response.clone().json()).id;
          window.fetch = send;
          throw new TypeError("Review retry acknowledgement lost");
        }
        return response;
      };
    })()`);
    await click(retryButton);
    await waitFor(bodyHas("Review retry acknowledgement lost"), "lost review retry acknowledgement");
    const retryId = await evaluate("window.retryReviewId");
    assert.ok(retryId && retryId !== original);
    await click(retryButton);
    await waitFor(`location.pathname.endsWith('/review/' + ${JSON.stringify(retryId)})`, "retry opens the existing new run");
    const originalLink = `document.querySelector('main a[href="${originalPath}"]')`;
    await waitFor(`${originalLink}?.textContent.trim() === 'Original review'`, "retry links to the original review");
    const rerun = await central(`/v1/tasks/${retryId}`, undefined, token);
    assert.equal(rerun.retryOf, original);
    assert.equal(rerun.revision, originalReview.revision);
    assert.equal(rerun.prompt, originalReview.prompt);
    assert.deepEqual(rerun.criteria, originalReview.criteria);
    assert.notEqual(rerun.traceId, originalReview.traceId);
    await post(retryPath.replace(original, retryId), { requestId: "retry-an-active-run" }, token, [409]);
    const plan = await claim();
    const planInput = JSON.parse(Buffer.from(plan.job.input.artifact.content_base64, "base64").toString("utf8"));
    assert.equal(planInput.traceId, rerun.traceId);
    const slots = planInput.workers?.map(({ slot }) => slot) ?? rerun.stageOrder.slice(1, -1);
    await post(device + "/complete", { key: plan.key, result: { state: "succeeded", output: {
      revision, artifactSha256: plan.job.input.artifact.sha256, sessionId: "retry-diagnostics",
      span: { spanId: "4444444444444444", traceId: rerun.traceId },
      actions: [{ type: "swarm", workflow: planInput.workflow, workers: slots.map((slot) => ({
        slot, scope: "Review the original input.", evidence: "Quote the changed line.", verification: "Read the diff.",
      })) }],
    } } }, credential, [204]);
    const assigned = await claim("correctness");
    const rerunInput = JSON.parse(Buffer.from(assigned.job.input.artifact.content_base64, "base64").toString("utf8"));
    assert.equal(rerunInput.patch, await readFile(patch, "utf8"));
    await click(originalLink);
    await waitFor(`location.pathname === ${JSON.stringify(originalPath)}`, "original review available from retry");
    await waitFor(bodyHas("The model provider rejected authentication or access."), "original failure history preserved");
    console.log("PASS: rerunning a review survives a lost receipt, retains its input, and links back to the original failure");
  }
  await click("document.querySelector('.workspace-create-issue')");
  const draftForm = "form[aria-label='Create issue']";
  await waitFor("document.querySelector('form[aria-label=\"Create issue\"] [name=title]')?.value === ''", "saved issue draft cleared");
  await fill(draftForm + " [name=title]", "An issue submitted once");
  await fill(draftForm + " [name=description]", "Acknowledge the original issue after returning.");
  await evaluate(`(() => {
    const fetchIssue = window.fetch;
    window.fetch = async (url, options) => {
      const response = await fetchIssue(url, options);
      if (typeof url === "string" && url.startsWith("/v1/projects/${project}/issues/") && options?.method === "PUT" && response.ok) {
        window.createdIssueUrl = url;
        window.fetch = fetchIssue;
        throw new TypeError("Issue acknowledgement lost");
      }
      return response;
    };
  })()`);
  await submit(draftForm);
  await waitFor(bodyHas("Issue acknowledgement lost"), "lost issue acknowledgement");
  const originalIssueUrl = await evaluate("window.createdIssueUrl");
  assert.ok(originalIssueUrl);
  await click(`document.querySelector('nav a[href="/workspace/${project}"]')`);
  await waitFor(`location.pathname === ${JSON.stringify("/workspace/" + project)}`, "left after a lost issue acknowledgement");
  await followPath(`/workspace/${project}/-/new-issue`);
  await waitFor("document.querySelector('[name=title]')?.value === 'An issue submitted once'", "retried issue draft restored");
  await submit(draftForm);
  await waitFor(`location.pathname === ${JSON.stringify(originalIssueUrl.replace("/v1/projects/", "/workspace/").replace("/issues/", "/"))}`, "retry opens the original issue");
  await click("document.querySelector('.workspace-create-issue')");
  await waitFor("document.querySelector('[name=title]')?.value === ''", "retried draft cleared on success");
  await fill(draftForm + " [name=title]", "Temporary draft");
  await click("[...document.querySelectorAll('button')].find(button => button.textContent === 'Discard draft')");
  await waitFor("document.querySelector('[name=title]')?.value === ''", "discard resets an unsaved issue");
  console.log("PASS: issue and sub-issue drafts restore in the right context, submit once after a lost acknowledgement, and clear on save or discard");

  const originalProject = project + "-originals";
  const originalIssue = "canonical-duplicate";
  const duplicateIssue = "duplicate-source";
  const originalIssueTitle = "Canonical settings request";
  const originalIssuePath = `/workspace/${originalProject}/${originalIssue}`;
  const duplicatePath = `/workspace/${project}/${duplicateIssue}`;
  const duplicateApi = `/v1/projects/${project}/issues/${duplicateIssue}`;
  await central(`/v1/projects/${originalProject}`, { name: "Canonical issues" }, token);
  await central(`/v1/projects/${originalProject}/issues/${originalIssue}`, {
    title: originalIssueTitle, description: "The original settings request.", criteria: "", status: "todo",
  }, token);
  const otherOriginalTitle = "Alternative original request";
  await central(`/v1/projects/${originalProject}/issues/alternative-original`, {
    title: otherOriginalTitle, description: "A second possible original.", criteria: "", status: "todo",
  }, token);
  await central(duplicateApi, {
    title: "Repeated settings request", description: "Duplicate fixture description.", criteria: "",
    status: "in_progress", priority: "high",
  }, token);
  const before = admin ? await post("/v1/tasks", {
    project, issueId: duplicateIssue, requestId: "before-dup-" + randomBytes(6).toString("hex"), outcome: "Keep this queued implementation",
  }, token, [202]) : undefined;
  await send("Page.navigate", { url: origin + duplicatePath });
  await signIn();
  const markDuplicate = "[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Mark as duplicate')";
  await waitFor(`Boolean(${markDuplicate})`, "duplicate action");
  await click(markDuplicate);
  await waitFor("document.activeElement.matches('.issue-relation-picker input[type=search]')", "duplicate picker focuses issue search");
  await fill(".issue-relation-picker input[type=search]", originalIssueTitle);
  const pickOriginal = `document.querySelector('[aria-label="Mark as duplicate of ${originalIssueTitle}"]')`;
  await waitFor(`Boolean(${pickOriginal})`, "matching original across projects");
  await click(pickOriginal);
  const notice = `document.querySelector('.issue-duplicate-notice a[href="${originalIssuePath}"]')`;
  await waitFor(`(${notice})?.textContent === ${JSON.stringify(originalIssueTitle)}`, "duplicate points to canonical issue");
  const marked = await central(duplicateApi, undefined, token);
  assert.equal(marked.status, "canceled");
  assert.equal(marked.priority, "high");
  assert.equal(marked.duplicateOf.project, originalProject);
  assert.equal(marked.duplicateOf.issue, originalIssue);
  assert.equal(await evaluate("document.querySelector('[aria-label=\"Change issue status\"]').disabled"), true);
  await openIssueSection("Implementation");
  assert.equal(await evaluate("document.querySelector('form[aria-label=\"Submit implementation\"]').closest('details').hidden"), true);
  if (before) {
    await waitFor(bodyHas("Keep this queued implementation"), "existing work visible on duplicate");
    assert.equal((await central(`/v1/tasks/${before.id}`, undefined, token)).state, "queued");
    await post("/v1/tasks", {
      project, issueId: duplicateIssue, requestId: "on-dup-" + randomBytes(6).toString("hex"), outcome: "A new implementation",
    }, token, [409]);
  }
  await openIssueSection("Reviews");
  assert.equal(await evaluate("document.querySelector('form[aria-label=\"Submit review\"]').closest('details').hidden"), true);
  await openIssueSection("Activity");
  await waitFor("document.querySelector('.issue-activity-list')?.innerText.includes('Duplicate of')", "duplicate event in Activity");
  await click(notice);
  await waitFor(`location.pathname === ${JSON.stringify(originalIssuePath)}`, "canonical issue opened from duplicate banner");
  const linkBack = `document.querySelector('ul[aria-label="Duplicates"] a[href="${duplicatePath}"]')`;
  await waitFor(`Boolean(${linkBack})`, "canonical issue shows reciprocal link");
  await click(linkBack);
  const changeOriginal = "[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Change original')";
  await waitFor(`Boolean(${changeOriginal})`, "can change the original directly");
  await click(changeOriginal);
  await fill(".issue-relation-picker input[type=search]", otherOriginalTitle);
  const pickAlternative = `document.querySelector('[aria-label="Change original to ${otherOriginalTitle}"]')`;
  await waitFor(`Boolean(${pickAlternative})`, "matching alternative original");
  await click(pickAlternative);
  await waitFor(bodyHas("Original changed to " + otherOriginalTitle), "original changed atomically");
  assert.equal((await central(duplicateApi, undefined, token)).duplicateOf.issue, "alternative-original");
  await followPath(`/workspace/${project}`);
  const duplicateRow = `document.querySelector('.issue-row-link[href="${duplicatePath}"]')?.closest('tr')`;
  await waitFor(`(${duplicateRow})?.innerText.includes('Duplicate')`, "duplicate badge in issues list");
  await followPath(`/workspace/${project}/-/board`);
  const duplicateCard = `document.querySelector('[data-board-status="canceled"] a[href="${duplicatePath}"]')?.closest('li')`;
  await waitFor(`(${duplicateCard})?.querySelector('.issue-status')?.textContent === 'Duplicate'`, "duplicate badge on the board");
  assert.equal(await evaluate(`(${duplicateCard}).draggable`), false);
  await click(`(${duplicateCard}).querySelector('a')`);
  const undo = "document.querySelector('button[aria-label=\"Remove duplicate status\"]')";
  await waitFor(`Boolean(${undo})`, "duplicate can be reopened");
  await click(undo);
  await waitFor("document.querySelector('[aria-label=\"Change issue status\"]')?.value === 'in_progress'", "prior status restored after unlink");
  assert.equal((await central(duplicateApi, undefined, token)).duplicateOf, null);
  await openIssueSection("Implementation");
  assert.equal(await evaluate("document.querySelector('form[aria-label=\"Submit implementation\"]').closest('details').hidden"), false);
  console.log("PASS: a cross-project duplicate closes with both links and Activity, can change its original, and restores prior status");

  const projectHome = `/workspace/${project}`;
  const templatePath = projectHome + "/-/templates";
  const templateApi = `/v1/projects/${project}/issue-templates`;
  const templateName = "Incident follow-up";
  await click(`document.querySelector('nav a[href="${projectHome}"]')`);
  await followPath(templatePath);
  const newTemplate = "[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'New template')";
  await waitFor(`Boolean(${newTemplate})`, "template management route");
  await click(newTemplate);
  const templateForm = 'form[aria-label="New template"]';
  const defaults = {
    name: templateName, title: "Confirm incident recovery", description: "Record the mitigation.",
    criteria: "Verify the service stays healthy.", status: "todo", priority: "high",
  };
  for (const [field, value] of Object.entries(defaults)) await fill(templateForm + ` [name="${field}"]`, value);
  await evaluate(`(() => {
    const send = window.fetch;
    window.fetch = async (url, options) => {
      const response = await send(url, options);
      if (typeof url === "string" && url.startsWith(${JSON.stringify(templateApi + "/")}) && options?.method === "PUT" && response.ok) {
        window.fetch = send;
        throw new TypeError("Template acknowledgement lost");
      }
      return response;
    };
  })()`);
  await submit(templateForm);
  await waitFor(bodyHas("Template acknowledgement lost"), "template create reply lost");
  await submit(templateForm);
  await waitFor(bodyHas("Saved " + templateName), "same template save retried");
  const createdTemplates = await central(templateApi, undefined, token);
  assert.equal(createdTemplates.templates.length, 1);
  const savedTemplate = createdTemplates.templates[0];
  assert.equal(savedTemplate.version, 1);
  assert.equal(savedTemplate.description, defaults.description);
  await click(`document.querySelector('button[aria-label="Edit ${templateName}"]')`);
  const editTemplate = 'form[aria-label="Edit template"]';
  await fill(editTemplate + " [name=title]", "Verify incident recovery");
  await submit(editTemplate);
  await waitFor(bodyHas("Saved " + templateName), "template edited");
  await followPath(projectHome + "/-/new-issue");
  const picker = ".issue-template-picker select";
  await waitFor(`Boolean(document.querySelector('${picker} option[value="${savedTemplate.id}"]'))`, "shared template loaded in composer");
  await fill(draftForm + " [name=title]", "Keep my title");
  await fill(draftForm + " [name=description]", "Keep my notes.");
  await fill(draftForm + " [name=id]", "from-project-template");
  await fill(draftForm + " [name=dueDate]", "2031-04-03");
  const chooseTemplate = () => fill(picker, savedTemplate.id);
  await chooseTemplate();
  await click("[...document.querySelectorAll('button')].find(button => button.textContent === 'Fill empty fields')");
  const draftValue = (field) => evaluate(`document.querySelector(${JSON.stringify(draftForm + ' [name="' + field + '"]')}).value`);
  assert.equal(await draftValue("title"), "Keep my title");
  assert.equal(await draftValue("description"), "Keep my notes.");
  assert.equal(await draftValue("criteria"), defaults.criteria);
  assert.equal(await draftValue("status"), "backlog");
  await chooseTemplate();
  await click("[...document.querySelectorAll('button')].find(button => button.textContent === 'Replace draft fields')");
  assert.equal(await draftValue("title"), "Verify incident recovery");
  assert.equal(await draftValue("status"), defaults.status);
  assert.equal(await draftValue("priority"), defaults.priority);
  assert.equal(await draftValue("dueDate"), "2031-04-03");
  assert.equal(await draftValue("id"), "from-project-template");
  await followPath(templatePath);
  const archive = `document.querySelector('button[aria-label="Archive ${templateName}"]')`;
  await waitFor(`Boolean(${archive})`, "archive control after returning");
  await click(archive);
  await waitFor(bodyHas("Archived " + templateName), "template archived");
  await evaluate("history.back()");
  await waitFor(`document.querySelector(${JSON.stringify(draftForm + " [name=title]")})?.value === "Verify incident recovery"`, "existing draft survives template archival");
  assert.equal(await draftValue("criteria"), defaults.criteria);
  assert.equal((await central(templateApi, undefined, token)).templates.length, 0);
  await submit(draftForm);
  await waitFor(`location.pathname === ${JSON.stringify(projectHome + "/from-project-template")}`, "created issue from the template draft");
  const issueFromTemplate = await central(`/v1/projects/${project}/issues/from-project-template`, undefined, token);
  assert.equal(issueFromTemplate.title, "Verify incident recovery");
  assert.equal(issueFromTemplate.description, defaults.description);
  assert.equal(issueFromTemplate.criteria, defaults.criteria);
  assert.equal(issueFromTemplate.status, defaults.status);
  await click(`document.querySelector('nav a[href="${projectHome}"]')`);
  await followPath(templatePath);
  const restore = `document.querySelector('button[aria-label="Restore ${templateName}"]')`;
  await waitFor(`Boolean(${restore})`, "restore control for archived template");
  await click(restore);
  await waitFor(bodyHas("Restored " + templateName), "template restored");
  assert.equal((await central(templateApi, undefined, token)).templates[0].archived, false);
  console.log("PASS: shared templates can be created after a lost receipt, edited, applied without losing draft fields, archived and restored");

  const archivedIssue = projectHome + "/from-project-template";
  const archivePage = projectHome + "/-/archive";
  const issueApi = `/v1/projects/${project}/issues/from-project-template`;
  const archiveIssue = "[...document.querySelectorAll('button')].find(button => button.textContent === 'Archive issue')";
  const projectNav = `document.querySelector('nav a[href="${projectHome}"]')`;
  const issueRow = `document.querySelector('main .issue-row-link[href="${archivedIssue}"]')`;
  await click(projectNav);
  await waitFor(`Boolean(${issueRow})`, "issue created from template is listed");
  await click(issueRow);
  await waitFor(`Boolean(${archiveIssue})`, "archive issue control");
  await evaluate(`(() => {
    const send = window.fetch;
    window.fetch = async (url, options) => {
      const response = await send(url, options);
      if (url === ${JSON.stringify(issueApi + "/archive")} && options?.method === "PUT" && response.ok) {
        window.fetch = send;
        throw new TypeError("Archive acknowledgement lost");
      }
      return response;
    };
  })()`);
  await click(archiveIssue);
  await waitFor(bodyHas("Archive acknowledgement lost"), "archive acknowledgement lost");
  const archived = await central(issueApi, undefined, token);
  const peerEdit = await fetch(origin + issueApi, {
    method: "PATCH",
    headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({
      version: archived.version, title: archived.title, description: "A peer added recovery notes.", criteria: archived.criteria,
    }),
  });
  assert.equal(peerEdit.status, 200);
  await click(archiveIssue);
  await waitFor(bodyHas("This issue is archived."), "archive retry updates the detail");
  await waitFor(bodyHas("A peer added recovery notes."), "archive retry reloads the peer edit");
  assert.equal(await evaluate("location.pathname"), archivedIssue);
  await openIssueSection("Activity");
  await waitFor(bodyHas("Issue archived"), "archival is recorded in Activity");
  await click(projectNav);
  await waitFor("Boolean(document.querySelector('main [aria-label=\"Project issues\"] .issue-row-link'))", "active issue list loaded");
  assert.equal(await evaluate(`Boolean(${issueRow})`), false);
  await followPath(archivePage);
  await waitFor(`Boolean(${issueRow})`, "archived issue appears in its own list");
  await click(issueRow);
  await waitFor(bodyHas(issueFromTemplate.issue_key), "archived detail keeps its issue key");
  const restoreIssue = "[...document.querySelectorAll('button')].find(button => button.textContent === 'Restore issue')";
  await click(restoreIssue);
  await waitFor(bodyHas("Issue restored."), "issue restored from its original link");
  assert.equal(await evaluate("document.querySelector('[aria-label=\"Change issue status\"]').value"), defaults.status);
  await followPath(projectHome);
  await followPath(archivePage);
  await waitFor(bodyHas("No archived issues."), "restored issue leaves the archive");
  await followPath(projectHome);
  await waitFor(`Boolean(${issueRow})`, "restored issue returns to the active list");
  console.log("PASS: archive, lost receipt with a peer edit, Activity, original key and link, and restoration");

  const dueTargets = ["file-stays-open", "from-project-template"];
  const dueSelection = 'form[aria-label="Update selected issues"]';
  const dueRow = (id) => `document.querySelector(${JSON.stringify(`.issue-row-link[href="${projectHome}/${id}"]`)})?.closest("tr")`;
  const selectDueTargets = async () => {
    for (const id of dueTargets) {
      await waitFor(`Boolean(${dueRow(id)})`, "issue available for bulk due date edit");
      await click(`${dueRow(id)}.querySelector('input[type=checkbox]')`);
    }
    await waitFor(bodyHas("2 selected"), "two issues selected");
  };
  await selectDueTargets();
  await fill(dueSelection + " [name=dueDateAction]", "set");
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(dueSelection + ' button[type=submit]')}).disabled`), true);
  await fill(dueSelection + " [name=dueDate]", "2028-02-29");
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
  await waitFor("document.documentElement.clientWidth === 320 && document.documentElement.scrollWidth <= 320", "bulk due date controls fit at 320px");
  await submit(dueSelection);
  for (const id of dueTargets) {
    await waitFor(`Boolean(${dueRow(id)}?.querySelector('time[datetime="2028-02-29"]'))`, "issue due date refreshes in the list");
    assert.equal((await central(`/v1/projects/${project}/issues/${id}`, undefined, token)).due_date, "2028-02-29");
  }
  await selectDueTargets();
  await fill(dueSelection + " [name=dueDateAction]", "clear");
  await submit(dueSelection);
  for (const id of dueTargets) {
    await waitFor(`Boolean(${dueRow(id)}) && !${dueRow(id)}?.querySelector('.issue-due')`, "cleared due date disappears from the list");
    assert.equal((await central(`/v1/projects/${project}/issues/${id}`, undefined, token)).due_date, null);
  }
  await send("Emulation.clearDeviceMetricsOverride");
  console.log("PASS: bulk due dates can be set and cleared at 320px");

  await selectDueTargets();
  const listAction = (name) => `[...document.querySelectorAll('.issue-list-actions button')].find(button => button.textContent.trim() === ${JSON.stringify(name)})`;
  await click(listAction("Archive selected"));
  await waitFor(bodyHas("Archived 2 issues."), "bulk archival confirmation");
  for (const id of dueTargets) {
    await waitFor(`!${dueRow(id)}`, "archived issue leaves the active list");
    assert.ok((await central(`/v1/projects/${project}/issues/${id}`, undefined, token)).archived_at);
  }
  await followPath(archivePage);
  await selectDueTargets();
  assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(dueSelection)}))`), false);
  await click(listAction("Restore selected"));
  await waitFor(bodyHas("Restored 2 issues."), "bulk restoration confirmation");
  await waitFor(bodyHas("No archived issues."), "restored issues leave the archive");
  await followPath(projectHome);
  for (const id of dueTargets) {
    await waitFor(`Boolean(${dueRow(id)})`, "restored issue returns to its original URL");
    assert.equal((await central(`/v1/projects/${project}/issues/${id}`, undefined, token)).archived_at, null);
  }
  console.log("PASS: selected issues can be archived and restored from the list");

  if (pollWorkspaceExecutor) {
    const task = await post("/v1/tasks", {
      requestId: "browser-executor-features", project, issueId: "file-stays-open", outcome: "Show why this implementation waits",
      skills: { implementation: ["small-patch"] },
    }, admin, [202]);
    await pollWorkspaceExecutor();
    await reportWorkspaceExecutorModelCheck("failed");
    await send("Page.navigate", { url: origin + `${projectHome}/file-stays-open/implementation/${task.id}` });
    await signIn();
    const conversation = "document.querySelector('.implementation-conversation')";
    const activity = `${conversation}?.querySelector('.implementation-thread-progress')`;
    await waitFor(`Boolean(${activity})`, "implementation activity inside the conversation");
    assert.equal(await evaluate(`${activity}.querySelector('.implementation-thread-heading strong').textContent`), "Pi activity");
    assert.equal(await evaluate(`${activity}.querySelector('.central-progress').getAttribute('role')`), "log");
    assert.equal(await evaluate(`${conversation}.querySelector('.task-question-answer').textContent.includes('Show why this implementation waits')`), true);
    await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 750, deviceScaleFactor: 1, mobile: true });
    assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    await send("Emulation.clearDeviceMetricsOverride");
    const upgrade = bodyHas("Its last poll did not support task skills.");
    await waitFor(upgrade, "queued implementation explains missing executor capability");
    await waitFor("Boolean(document.querySelector('[aria-label=\"Implementation task details\"] [data-executor-model-check=failed]'))", "queued implementation shows a failed model check even while connected");
    await waitFor(bodyHas("View executor setup"), "queued implementation offers executor setup");
    await pollWorkspaceExecutor("?projectTaskSkills=true");
    await reportWorkspaceExecutorModelCheck("passed");
    await waitFor(`!(${upgrade}) && !document.querySelector('[aria-label="Implementation task details"] [data-executor-model-check=failed]')`, "executor update and a passing model check clear the diagnostics");
    console.log("PASS: queued implementation explains executor capability and model readiness, and refreshes after recovery");
  }
  if (admin) {
    const busyProject = `${project}-busy-review`;
    const busyDevice = `${project}-shared-slots`;
    const busyIssue = "waiting-review";
    const busyReview = `${project}-waiting-for-slot`;
    const foreignJob = `${project}-foreign-lease`;
    const enrollment = randomBytes(32).toString("hex");
    const credential = randomBytes(32).toString("hex");
    await central(`/v1/projects/${busyProject}`, { name: "Review slot availability" });
    await central(`/v1/projects/${busyProject}/issues/${busyIssue}`, {
      title: "Check review capacity", description: "Observe the matching worker queue.", criteria: "",
    });
    await central(`/v1/admin/devices/${busyDevice}`, {
      enrollment_token: enrollment, projects: [busyProject, project], profiles: ["orchestrator", "slot-fixture"], capacity: 3,
    });
    await post(`/v1/devices/${busyDevice}/enroll`, { credential }, enrollment, [204]);
    await post("/v1/jobs", { id: foreignJob, project, profile: "slot-fixture", input: {}, max_attempts: 1 }, admin, [201]);
    const claim = `/v1/devices/${busyDevice}/claim`;
    const sideJob = await post(claim, { worker: "foreign", profiles: ["slot-fixture"], capacity: 1 }, credential, [200]);
    assert.equal(sideJob.job.id, foreignJob);
    await post(claim, { worker: "review", profiles: ["orchestrator"], capacity: 1 }, credential, [204]);
    await post("/v1/reviews", {
      id: busyReview, project: busyProject, issueId: busyIssue, revision: "d".repeat(40),
      patch: "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n", prompt: "Review while the Device is full.",
    }, admin, [201]);
    await send("Page.navigate", { url: origin + `/workspace/${busyProject}/${busyIssue}/review/${busyReview}` });
    await signIn();
    await waitFor("Boolean(document.querySelector('[data-review-worker-wait=matching_workers_busy]'))", "queued review shows all matching workers busy");
    await post(`/v1/jobs/${foreignJob}/cancel`, null, admin, [204]);
    await waitFor("Boolean(document.querySelector('[data-review-worker-wait=awaiting_claim]'))", "queued review refreshes when the shared slot frees");
    const assigned = await post(claim, { worker: "review", profiles: ["orchestrator"], capacity: 1 }, credential, [200]);
    assert.equal(assigned.job.project, busyProject);
    await waitFor("!document.querySelector('[data-review-worker-wait=awaiting_claim]')", "review leaves the queue after the lease starts");
    console.log("PASS: review detail shows a busy shared Device, then recognizes its freed review capacity");
  }

  assert.equal(await evaluate("localStorage.length + sessionStorage.length"), 0);
  await click("[...document.querySelectorAll('button')].find((button) => button.textContent === 'Sign out')");
  await waitFor("document.querySelector('input[type=password]') !== null", "sign-out");
  const reopened = await fetch(origin + `/workspace/${project}/file-stays-open`);
  assert.equal(reopened.status, 200);
  assert.match(await reopened.text(), /<title>Central workspace/);
  console.log("PASS: browser sign-in, project and issue forms, Activity, review upload, lost acknowledgement retry, and " +
    (reviewCriteriaFixture ? "review completion" : "cancellation") +
    (admin ? ", project budget and run usage" : ""));
  }
} finally {
  socket?.close();
  if (browser.exitCode === null && browser.signalCode === null) {
    const exited = once(browser, "exit");
    browser.kill("SIGTERM");
    await exited;
  }
  await rm(directory, { recursive: true, force: true, maxRetries: 4 });
}
