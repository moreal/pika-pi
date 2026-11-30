import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const provider = "openai-codex";

async function subscriptionDirectory(path) {
  const normalized = resolve(path);
  const parent = await realpath(dirname(normalized));
  const ancestors = [parent];
  while (dirname(ancestors[0]) !== ancestors[0]) ancestors.unshift(dirname(ancestors[0]));
  for (const ancestor of ancestors) {
    const metadata = await lstat(ancestor);
    if (!metadata.isDirectory() || (metadata.uid !== 0 && metadata.uid !== process.getuid()) ||
        ((metadata.mode & 0o022) !== 0 && (metadata.mode & 0o1000) === 0)) {
      throw new Error("Use a subscription path protected from changes by other users.");
    }
  }
  return join(parent, basename(normalized));
}

async function privatePath(path, kind) {
  const metadata = await lstat(path).catch((error) => {
    if (error.code === "ENOENT") return;
    throw error;
  });
  if (!metadata) return false;
  if (!(kind === "file" ? metadata.isFile() : metadata.isDirectory()) ||
      metadata.uid !== process.getuid() || (metadata.mode & 0o077) !== 0) {
    throw new Error(`Use a private subscription ${kind} owned by the Device service account.`);
  }
  return true;
}

async function hasSubscription(runtime, signal) {
  const credentials = await runtime.listCredentials({ signal }).catch(() => {
    signal.throwIfAborted();
    throw new Error("Pi could not read the Device subscription credential.");
  });
  return credentials.some((credential) => credential.providerId === provider && credential.type === "oauth");
}

function openRuntime(authPath) {
  return ModelRuntime.create({
    authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
  }).catch(() => { throw new Error("Pi could not open the Device subscription credential."); });
}

async function listModels(signal) {
  const scratch = await mkdtemp(join(tmpdir(), "pika-subscription-models-"));
  try {
    const runtime = await openRuntime(join(scratch, "auth.json"));
    signal.throwIfAborted();
    const models = runtime.getModels(provider)
      .map(({ id, contextWindow, maxTokens }) => ({ id, contextWindow, maxOutputTokens: maxTokens }))
      .sort((left, right) => left.id.localeCompare(right.id));
    console.log(JSON.stringify({ provider, models }, null, 2));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function openDeviceSubscription(path) {
  const directory = await subscriptionDirectory(path);
  const authPath = join(directory, "auth.json");
  if (!(await privatePath(directory, "directory")) || !(await privatePath(authPath, "file"))) {
    throw new Error("Authorize a ChatGPT subscription on this Device first.");
  }
  const runtime = await openRuntime(authPath);
  return async (signal) => {
    if (!(await hasSubscription(runtime, signal))) throw new Error("Authorize a ChatGPT subscription on this Device first.");
    let authorization;
    try { authorization = await runtime.getAuth(provider, { signal }); }
    finally { await runtime.settleCredentialWrites(); }
    const token = authorization?.auth?.apiKey;
    const jwt = typeof token === "string" && /^[-_a-zA-Z0-9]+\.([-_a-zA-Z0-9]+)\.[-_a-zA-Z0-9]+$/.exec(token);
    if (!jwt || token.length > 32_768) throw new Error("Pi did not return a valid ChatGPT subscription credential.");
    const claims = JSON.parse(Buffer.from(jwt[1], "base64url").toString("utf8"));
    const account = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (typeof account !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(account)) {
      throw new Error("Pi did not return a valid ChatGPT account.");
    }
    return { token, account };
  };
}

async function probe(runtime, modelId, signal) {
  if (!(await hasSubscription(runtime, signal))) throw new Error("Authorize a ChatGPT subscription on this Device first.");
  const model = runtime.getModel(provider, modelId);
  if (!model) throw new Error("Choose a model from Pi's OpenAI Codex catalog.");
  let result;
  try {
    result = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: "Reply with OK.", timestamp: Date.now() }],
    }, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      maxTokens: 64, cacheRetention: "none", transport: "sse", maxRetries: 0,
    });
  } catch {
    signal.throwIfAborted();
    throw new Error("Pi could not use the subscription to contact the model provider.");
  }
  if (!["stop", "length"].includes(result.stopReason) || !(result.usage.totalTokens > 0)) {
    throw new Error("The subscription model did not complete a response with usage.");
  }
  console.log("The ChatGPT subscription model returned a response with usage.");
}

async function run([action, path, ...extra], signal) {
  if (action === "models" && path === undefined) return listModels(signal);
  if (!["login", "status", "logout", "probe"].includes(action) || !path || !isAbsolute(path) ||
      extra.length !== (action === "probe" ? 1 : 0)) {
    throw new Error("Usage: pika-pi-device-subscription models, login|status|logout DIRECTORY, or probe DIRECTORY MODEL. Use an absolute directory.");
  }
  const directory = await subscriptionDirectory(path);
  if (action === "login") {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Start subscription login from a private terminal.");
    await mkdir(directory, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  if (!(await privatePath(directory, "directory")) && action === "login") {
    throw new Error("Could not create the Device subscription directory.");
  }
  const authPath = join(directory, "auth.json");
  if (!(await privatePath(authPath, "file")) && action !== "login") {
    console.log("No ChatGPT subscription sign-in is stored for this Device.");
    if (action !== "logout") process.exitCode = 1;
    return;
  }
  const runtime = await openRuntime(authPath);
  try {
    if (action === "probe") return await probe(runtime, extra[0], signal);
    if (action === "login") {
      await runtime.login(provider, "oauth", {
        signal,
        async prompt(request) {
          if (request.type === "select" && request.options.some(({ id }) => id === "device_code")) return "device_code";
          throw new Error("Pi did not offer device code login.");
        },
        notify(event) {
          if (event.type !== "device_code") return;
          const uri = URL.parse(event.verificationUri);
          if (uri?.href !== "https://auth.openai.com/codex/device" || !/^[A-Z0-9-]{4,32}$/i.test(event.userCode)) {
            throw new Error("Pi returned an invalid device verification prompt.");
          }
          console.log(`Open ${uri.href} in your browser and enter ${event.userCode}.`);
        },
      });
    } else if (action === "logout") {
      await runtime.logout(provider, { signal });
    }
  } catch (error) {
    signal.throwIfAborted();
    if (action === "probe" || action === "status") throw error;
    throw new Error(action === "login" ? "Pi could not complete ChatGPT subscription authorization." :
      "Pi could not remove the local subscription credential.");
  } finally {
    await runtime.settleCredentialWrites();
  }
  await privatePath(authPath, "file");
  const connected = await hasSubscription(action === "status" ? runtime : await openRuntime(authPath), signal);
  if (action === "login" && !connected) throw new Error("Pi did not persist the subscription credential.");
  if (action === "logout" && connected) throw new Error("Pi did not remove the subscription credential.");
  console.log(connected ? "ChatGPT subscription sign-in is stored for this Device." :
    "No ChatGPT subscription sign-in is stored for this Device.");
  if (action === "status" && !connected) process.exitCode = 1;
}

if (import.meta.main) {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await run(process.argv.slice(2), shutdown.signal);
  } catch (error) {
    console.error(shutdown.signal.aborted ? "Subscription operation canceled." : error.message);
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
