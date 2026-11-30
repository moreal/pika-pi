import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const command = fileURLToPath(new URL("./device-subscription.mjs", import.meta.url));
const provider = "openai-codex";
const userCode = "ABCD-EFGH";
const model = "gpt-6.2-sol";
const token = "fixture." + Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
})).toString("base64url") + ".fixture";
const authFixture = `
  Object.defineProperty(process.stdin, "isTTY", { value: true });
  Object.defineProperty(process.stdout, "isTTY", { value: true });
  globalThis.fetch = async (url, request) => {
    const { origin, pathname } = new URL(url);
    if (origin === "https://chatgpt.com" && pathname === "/backend-api/codex/responses") {
      if (new Headers(request.headers).get("authorization") !== "Bearer " + ${JSON.stringify(token)}) {
        throw new Error("Unexpected model credential");
      }
      const event = { type: "response.completed", response: {
        id: "resp_fixture", model: ${JSON.stringify(model)}, status: "completed", output: [],
        usage: { input_tokens: 8, output_tokens: 1, total_tokens: 9 },
      } };
      return new Response("data: " + JSON.stringify(event) + "\\n\\n", {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (origin !== "https://auth.openai.com" || request.method !== "POST") {
      throw new Error("Unexpected request");
    }
    if (pathname.endsWith("/usercode")) {
      return Response.json({ device_auth_id: "fixture-device", user_code: ${JSON.stringify(userCode)}, interval: 0 });
    }
    if (pathname.endsWith("/deviceauth/token")) {
      return Response.json({ authorization_code: "fixture-code", code_verifier: "fixture-verifier" });
    }
    if (pathname === "/oauth/token" && request.body.get("code") === "fixture-code") {
      return Response.json({ access_token: ${JSON.stringify(token)}, refresh_token: "fixture-refresh", expires_in: 3600 });
    }
    throw new Error("Unexpected OAuth operation");
  };
`;

test("Model discovery lists the packaged Codex catalog without accessing local credentials or the network", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pika-codex-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authPath = join(directory, "auth.json");
  const fixture = 'globalThis.fetch = () => { throw new Error("Model discovery tried to use the network"); };';
  await writeFile(authPath, "invalid credential file", { mode: 0o600 });

  const { stdout } = await exec(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(fixture), command, "models",
  ], { env: { ...process.env, PI_CODING_AGENT_DIR: directory, TMPDIR: directory }, timeout: 12_000 });

  const catalog = JSON.parse(stdout);
  assert.equal(catalog.provider, provider);
  const selected = catalog.models.find((entry: { id: string }) => entry.id === model);
  assert(Number.isInteger(selected?.contextWindow) && selected.contextWindow > 0);
  assert(Number.isInteger(selected.maxOutputTokens) && selected.maxOutputTokens > 0);
  assert.deepEqual(await readdir(directory), ["auth.json"]);
  assert.equal(await readFile(authPath, "utf8"), "invalid credential file");
});

test("Device subscription credentials are created by Pi, shown only as status, and removed by logout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pika-device-subscription-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "subscription");
  const authPath = join(directory, "auth.json");
  const run = (action: string, path = directory, fixture?: string, ...operands: string[]) => exec(process.execPath, [
    ...(fixture ? ["--import", "data:text/javascript," + encodeURIComponent(fixture)] : []),
    command, action, path, ...operands,
  ], { timeout: 12_000 });

  await assert.rejects(run("status"), { stdout: "No ChatGPT subscription sign-in is stored for this Device.\n" });
  await assert.rejects(run("login"), /Start subscription login from a private terminal/);
  const authorized = await run("login", directory, authFixture);
  assert.match(authorized.stdout, /Open https:\/\/auth\.openai\.com\/codex\/device in your browser and enter ABCD-EFGH\./);
  assert.match(authorized.stdout, /sign-in is stored/);
  assert.doesNotMatch(authorized.stdout + authorized.stderr, /fixture-refresh|fixture-verifier|fixture-code|fixture-account/);
  const entries = JSON.parse(await readFile(authPath, "utf8"));
  assert.equal(entries[provider].type, "oauth");
  assert.equal(entries[provider].access, token);
  assert.equal((await lstat(directory)).mode & 0o777, 0o700);
  assert.equal((await lstat(authPath)).mode & 0o777, 0o600);
  assert.match((await run("status")).stdout, /sign-in is stored/);
  assert.match((await run("probe", directory, authFixture, model)).stdout, /returned a response with usage/);
  await assert.rejects(run("probe", directory, authFixture, "not-a-model"), /Choose a model/);
  assert.match((await run("login", directory, authFixture)).stdout, /sign-in is stored/);
  await chmod(authPath, 0o644);
  await assert.rejects(run("status"), /Use a private subscription file/);
  await chmod(authPath, 0o600);
  const linked = join(root, "linked");
  await symlink(directory, linked);
  await assert.rejects(run("status", linked), /Use a private subscription directory/);
  const sharedParent = join(root, "shared");
  await mkdir(sharedParent);
  await chmod(sharedParent, 0o777);
  await assert.rejects(run("login", join(sharedParent, "subscription"), authFixture), /protected from changes by other users/);
  const saved = await readFile(authPath, "utf8");
  await writeFile(authPath, "{fixture-private-value");
  await assert.rejects(run("status"), ({ stderr }) => {
    assert.match(stderr, /could not read the Device subscription credential/);
    assert.doesNotMatch(stderr, /fixture-private-value/);
    return true;
  });
  await writeFile(authPath, saved);
  assert.match((await run("logout")).stdout, /No ChatGPT subscription sign-in is stored/);
  await assert.rejects(run("status"), { stdout: "No ChatGPT subscription sign-in is stored for this Device.\n" });
  assert.match((await run("logout")).stdout, /No ChatGPT subscription sign-in is stored/);
});
