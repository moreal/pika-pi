import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const maxRequestBytes = 40 * 1024 * 1024;
const maxResponseBytes = 1024 * 1024;
const shutdownGraceMs = 6_000;
const framingError = "Invalid foreground Lima response";
const configurationError = "Expected a private, provisioned foreground Lima instance with pinned SSH keys";
const ssh = "/usr/bin/ssh";
const guestCommand = "/usr/local/libexec/pika-pi-foreground-connect";

async function privateDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new Error(configurationError);
  }
}

async function trustFile(path, limit, secret = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 ||
        (info.mode & (secret ? 0o077 : 0o022)) !== 0 || info.size < 1 || info.size > limit) {
      throw new Error(configurationError);
    }
    if (secret) return;
    const data = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > limit || offset !== info.size) throw new Error(configurationError);
    return data.subarray(0, offset);
  } finally {
    await file.close();
  }
}

function sshFields(config) {
  const fields = new Map();
  const selected = new Set([
    "host", "hostname", "hostkeyalias", "identityfile", "port",
    "stricthostkeychecking", "user", "userknownhostsfile",
  ]);
  for (const line of config.toString("utf8").split("\n")) {
    const match = /^\s*([A-Za-z][A-Za-z0-9]*)\s+("[^"]*"|[^"#]*?)\s*$/.exec(line);
    if (!match) continue;
    const name = match[1].toLowerCase();
    if (!selected.has(name)) continue;
    if (fields.has(name)) throw new Error(configurationError);
    const value = match[2];
    fields.set(name, value.startsWith('"') ? value.slice(1, -1) : value);
  }
  return fields;
}

export async function foregroundLimaSshArgs(env = process.env) {
  const configured = env.PIKA_FOREGROUND_LIMA_HOME ?? join(homedir(), ".local/state/pika-pi/foreground-lima");
  const instance = env.PIKA_FOREGROUND_LIMA_INSTANCE ?? "foreground";
  const unsafePath = /[%$"\\\x00-\x1f]/;
  if (!isAbsolute(configured) || unsafePath.test(configured) ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(instance)) throw new Error(configurationError);
  try {
    const state = await realpath(configured);
    if (unsafePath.test(state)) throw new Error(configurationError);
    const configDir = join(state, "_config");
    const instanceDir = join(state, instance);
    await Promise.all([state, configDir, instanceDir].map(privateDirectory));
    const identity = join(configDir, "user");
    const knownHosts = join(instanceDir, "ssh.known_hosts");
    const [yaml, receipt, config, pins] = await Promise.all([
      trustFile(join(instanceDir, "lima.yaml"), 256 * 1024),
      trustFile(join(instanceDir, "pika-foreground-profile.sha256"), 65),
      trustFile(join(instanceDir, "ssh.config"), 8 * 1024),
      trustFile(knownHosts, 8 * 1024),
      trustFile(identity, 8 * 1024, true),
    ]);
    if (receipt.toString("ascii").trimEnd() !== createHash("sha256").update(yaml).digest("hex")) {
      throw new Error(configurationError);
    }

    const alias = `lima-${instance}`;
    const fields = sshFields(config);
    const user = fields.get("user") ?? "";
    const port = fields.get("port") ?? "";
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(user) ||
        !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535 ||
        fields.get("host") !== alias || fields.get("hostkeyalias") !== alias ||
        fields.get("hostname") !== "127.0.0.1" || fields.get("stricthostkeychecking") !== "yes" ||
        fields.get("identityfile") !== identity || fields.get("userknownhostsfile") !== knownHosts) {
      throw new Error(configurationError);
    }
    const [pinHost, pinType, pinKey, trailing] = pins.toString("ascii").trimEnd().split(/ +/);
    if (pinHost !== `${alias},[127.0.0.1]:${port}` || pinType !== "ssh-ed25519" ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(pinKey ?? "") || trailing !== undefined) {
      throw new Error(configurationError);
    }

    return [
      "-F", "/dev/null", "-S", "none", "-T", "-a", "-x", "-e", "none",
      "-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes",
      "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
      "-o", "GlobalKnownHostsFile=/dev/null", "-o", `UserKnownHostsFile="${knownHosts}"`,
      "-o", "PermitLocalCommand=no", "-o", "IdentityAgent=none",
      "-o", "IdentitiesOnly=yes", "-o", "PreferredAuthentications=publickey",
      "-o", `HostKeyAlias=${alias}`, "-o", "ConnectTimeout=5",
      "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2",
      "-i", identity, "-p", port, "-l", user, "127.0.0.1", guestCommand,
    ];
  } catch (error) {
    if (error.message === configurationError) throw error;
    throw new Error(configurationError, { cause: error });
  }
}

function parseResponse(buffer) {
  if (buffer.indexOf(10) !== buffer.length - 1 || buffer.length < 2) throw new Error(framingError);
  let response;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, -1));
    response = JSON.parse(text);
  } catch {
    throw new Error(framingError);
  }
  if (!response || typeof response !== "object" || Array.isArray(response) ||
      Object.keys(response).length !== 1 || !Object.hasOwn(response, "result") ||
      !response.result || typeof response.result !== "object" || Array.isArray(response.result)) {
    throw new Error(framingError);
  }
  return response.result;
}

export async function exchangeLimaForeground(child, payload, timeoutMs, signal) {
  const chunks = [];
  let bytes = 0;
  let replyEnded = false;
  let failure;
  let stopped;
  let hardStop;

  function stop(error) {
    if (stopped) return;
    failure = error;
    child.stdin.destroy();
    stopped = setTimeout(() => {
      child.kill("SIGTERM");
      hardStop = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout.destroy();
      }, 500);
    }, shutdownGraceMs);
  }

  child.stdin.on("error", () => {
    if (!replyEnded) stop(new Error("Could not send the foreground request to Lima"));
  });
  child.stdout.on("error", () => stop(new Error(framingError)));
  child.stdout.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > maxResponseBytes) {
      stop(new Error(framingError));
      return;
    }
    chunks.push(chunk);
    if (!replyEnded && chunk.includes(10)) {
      replyEnded = true;
      child.stdin.end();
    }
  });
  const complete = new Promise((resolve) => {
    child.once("error", () => stop(new Error("Could not start SSH for foreground Lima")));
    child.once("close", (status) => resolve(status));
  });
  const abort = () => stop(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => stop(new Error("Foreground Lima request timed out")), timeoutMs + 10_000);
  try {
    if (signal.aborted) abort();
    else child.stdin.write(payload);
    const status = await complete;
    signal.throwIfAborted();
    if (stopped) throw failure;
    if (status !== 0) throw new Error("Foreground Lima connection failed");
    return parseResponse(Buffer.concat(chunks, bytes));
  } finally {
    clearTimeout(timer);
    clearTimeout(stopped);
    clearTimeout(hardStop);
    signal.removeEventListener("abort", abort);
    child.stdin.destroy();
  }
}

export async function runLimaForeground(request, signal, env = process.env) {
  signal.throwIfAborted();
  if (process.platform !== "darwin") throw new Error("Foreground Lima requires macOS");
  if (request.version !== 1 || !["probe", "read", "shell", "fetch"].includes(request.operation) ||
      !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 3_600_000) {
    throw new Error("Invalid foreground Lima request");
  }
  const payload = Buffer.from(JSON.stringify(request) + "\n");
  if (payload.length > maxRequestBytes) throw new Error("Foreground Lima request exceeds 40 MiB");
  const args = await foregroundLimaSshArgs(env);
  signal.throwIfAborted();
  const child = spawn(ssh, args, { cwd: "/", env: { LANG: "C" }, stdio: ["pipe", "pipe", "ignore"] });
  return exchangeLimaForeground(child, payload, request.timeoutMs, signal);
}
