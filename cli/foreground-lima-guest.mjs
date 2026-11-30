import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSandbox } from "../device/sandbox.mjs";
import { createCgroups } from "../sandbox/cgroup.mjs";
import { withEgressSocket } from "./foreground-egress.mjs";
import { runForegroundShell } from "./foreground-shell.mjs";
import { createWebFetch } from "./foreground-webfetch.mjs";

export const maxRequestBytes = 40 * 1024 * 1024;
export const maxResponseBytes = 1024 * 1024;
const maxFileBytes = 128 * 1024;
const resourceMaximums = { cpuPercent: 6_400, memoryBytes: Number.MAX_SAFE_INTEGER, maxProcesses: 65_535 };
const operationFields = new Map([
  ["probe", ["shell", "origins"]],
  ["read", ["contentBase64"]],
  ["shell", ["command", "project", "origins"]],
  ["fetch", ["url", "origins"]],
]);
const commonFields = ["version", "operation", "resources", "timeoutMs"];
const errorResponse = '{"error":"Foreground Lima worker failed"}\n';

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value, limit) {
  return typeof value === "string" && value.isWellFormed() && !value.includes("\0") &&
    Buffer.byteLength(value) <= limit;
}

function validateBase64(value) {
  if (typeof value !== "string" || value.length > Math.ceil(maxFileBytes / 3) * 4) {
    throw new Error("Invalid foreground input size");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > maxFileBytes || bytes.toString("base64") !== value) {
    throw new Error("Invalid foreground input encoding");
  }
}

function parseProject(project) {
  if (project === undefined) return;
  if (!Array.isArray(project)) throw new Error("Invalid foreground project");
  const files = new Map();
  for (const entry of project) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error("Invalid foreground file");
    const [path, content] = entry;
    if (!boundedText(path, 4_096) || path.includes("\\") || files.has(path) ||
        path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
      throw new Error("Invalid foreground file path");
    }
    validateBase64(content);
    files.set(path, content);
  }
  for (const path of files.keys()) {
    let separator = path.indexOf("/");
    while (separator !== -1) {
      if (files.has(path.slice(0, separator))) throw new Error("Conflicting foreground file paths");
      separator = path.indexOf("/", separator + 1);
    }
  }
  return files;
}

function parseRequest(frame) {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(frame));
  if (!record(value) || value.version !== 1) throw new Error("Invalid foreground request");

  const { operation, resources, timeoutMs, origins } = value;
  const fields = operationFields.get(operation);
  if (!fields || Object.keys(value).some((key) => !commonFields.includes(key) && !fields.includes(key)) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000 ||
      !record(resources) || Object.keys(resources).length === 0 ||
      Object.entries(resources).some(([key, limit]) => !Object.hasOwn(resourceMaximums, key) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > resourceMaximums[key])) {
    throw new Error("Invalid foreground policy");
  }
  if (origins !== undefined && (!Array.isArray(origins) || !origins.every((origin) => boundedText(origin, 2_048)))) {
    throw new Error("Invalid foreground network policy");
  }

  switch (operation) {
    case "probe":
      if (value.shell !== undefined && typeof value.shell !== "boolean") {
        throw new Error("Invalid foreground probe");
      }
      return value;
    case "read":
      validateBase64(value.contentBase64);
      return value;
    case "fetch":
      if (!origins?.length || !boundedText(value.url, 2_048)) throw new Error("Invalid foreground URL");
      return value;
    case "shell":
      if (!boundedText(value.command, 32 * 1024)) throw new Error("Invalid foreground command");
      return { ...value, project: parseProject(value.project) };
  }
}

async function openSandboxedReader(directory, timeoutMs, limits, resources, env, signal) {
  const sandbox = await createSandbox(directory, env, signal, resources);
  const cat = env.PIKA_FOREGROUND_CAT ?? "";
  const closure = env.PIKA_SANDBOX_PROBE_CLOSURE ?? "";
  if (!isAbsolute(cat) || !isAbsolute(closure) || !cat.endsWith("/bin/cat")) {
    throw new Error("Invalid foreground reader");
  }
  const paths = (await readFile(closure, "utf8")).trim().split("\n");
  if (!paths.some((path) => cat.startsWith(path + "/"))) throw new Error("Invalid foreground reader closure");
  const profile = { argv: [cat, "/input/artifact"], paths, timeoutMs, resources: limits };
  return async (contentBase64) => {
    const bytes = Buffer.from(JSON.stringify({ contentBase64 }));
    const input = { artifact: { content_base64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") } };
    const result = await sandbox(profile, input, signal);
    if (result.state !== "succeeded" || result.output.contentBase64 !== contentBase64) {
      throw new Error("Foreground sandbox could not read its declared input");
    }
    return { contentBase64: result.output.contentBase64 };
  };
}

async function runRequest(request, lifetime) {
  const { operation, timeoutMs, resources: limits, origins, project } = request;
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(timeoutMs + 10_000)]);
  const env = process.env;
  const resources = await createCgroups(limits, env);
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "pika-foreground-"));
  try {
    const fetchWeb = origins?.length ? createWebFetch({ origins, timeoutMs }) : undefined;
    function shell(command, timeoutMs) {
      const launch = (egressSocket) =>
        runForegroundShell({ command, directory, project, timeoutMs, signal, env, resources, egressSocket });
      return fetchWeb ? withEgressSocket(fetchWeb, signal, launch) : launch();
    }
    if (operation === "shell") return await shell(request.command, timeoutMs);

    const read = await openSandboxedReader(directory, timeoutMs, limits, resources, env, signal);
    if (operation === "read") return await read(request.contentBase64);
    if (operation === "fetch") {
      const response = await fetchWeb(request.url, signal);
      const { contentBase64 } = await read(Buffer.from(response.body).toString("base64"));
      return { ...response, body: Buffer.from(contentBase64, "base64").toString("utf8") };
    }
    await read("");
    if (request.shell) {
      const check = fetchWeb
        ? `test "$(curl -sS --max-time 2 --unix-socket "$PIKA_EGRESS_SOCKET" -o /dev/null -w '%{http_code}' http://pika/v1/fetch)" = 400`
        : "exit 0";
      if ((await shell(check, 5_000)).exitCode !== 0) throw new Error("Foreground shell probe failed");
    }
    return { ready: true };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function serveForegroundLima(input, output, execute = runRequest) {
  const controller = new AbortController();
  const { signal } = controller;
  const disconnect = () => controller.abort(new Error("Foreground connection closed"));
  let chunks = [];
  let size = 0;
  let frameReceived = false;
  let accept;
  let reject;
  const frame = new Promise((resolve, failed) => { accept = resolve; reject = failed; });
  const cancel = () => reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  const admission = setTimeout(disconnect, 30_000);
  function consume(chunk) {
    if (signal.aborted) return;
    const newline = chunk.indexOf(10);
    if (frameReceived || newline !== -1 && newline !== chunk.length - 1) return disconnect();
    const bytes = newline === -1 ? chunk : chunk.subarray(0, newline);
    size += bytes.length;
    if (size > maxRequestBytes) return disconnect();
    chunks.push(bytes);
    if (newline !== -1) {
      frameReceived = true;
      clearTimeout(admission);
      accept(Buffer.concat(chunks, size));
      chunks = [];
    }
  }

  const signals = ["SIGHUP", "SIGINT", "SIGTERM"];
  for (const name of signals) process.on(name, disconnect);
  input.on("data", consume);
  input.on("end", disconnect);
  input.on("error", disconnect);
  input.on("close", disconnect);
  output.on("error", disconnect);
  output.on("close", disconnect);

  try {
    let response = errorResponse;
    try {
      const request = parseRequest(await frame);
      signal.throwIfAborted();
      const result = await execute(request, signal);
      signal.throwIfAborted();
      const encoded = JSON.stringify({ result }) + "\n";
      if (Buffer.byteLength(encoded) <= maxResponseBytes) response = encoded;
    } catch {
      response = errorResponse;
    }
    if (!output.destroyed) await new Promise((resolve) => output.write(response, resolve));
  } finally {
    clearTimeout(admission);
    input.pause();
    input.off("data", consume);
    input.off("end", disconnect);
    input.off("error", disconnect);
    input.off("close", disconnect);
    output.off("error", disconnect);
    output.off("close", disconnect);
    signal.removeEventListener("abort", cancel);
    for (const name of signals) process.off(name, disconnect);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.platform === "linux") await serveForegroundLima(process.stdin, process.stdout);
  else process.exitCode = 1;
}
