import { spawn } from "node:child_process";
import { constants, writeSync } from "node:fs";
import { mkdir, mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import { Socket } from "node:net";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sourceSnapshotLimit, stageInput } from "./inputs.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const launcher = "/usr/bin/sandbox-exec";

function parseArgs(args) {
  const options = { runtimeDirs: [], runtimeFiles: [], runtimeExecutables: [], timeoutMs: 120_000 };
  let index = 0;
  while (index < args.length && args[index] !== "--") {
    const option = args[index++];
    if (option === "--shell") {
      options.shell = true;
      continue;
    }
    const value = args[index++];
    if (!value || value === "--") throw new Error(`Missing value for ${option}`);
    switch (option) {
      case "--artifact":
      case "--source-snapshot": {
        const field = option === "--artifact" ? "artifact" : "snapshot";
        const digest = args[index++];
        if (options[field] || !/^[a-f0-9]{64}$/.test(digest ?? "")) {
          throw new Error(`Expected one ${field} source and its lowercase SHA-256`);
        }
        options[field] = { source: resolve(value), digest };
        break;
      }
      case "--runtime-dir":
        options.runtimeDirs.push(value);
        break;
      case "--runtime-file":
        options.runtimeFiles.push(value);
        break;
      case "--runtime-executable":
        if (!isAbsolute(value)) throw new Error("Expected an absolute runtime executable path");
        options.runtimeExecutables.push(value);
        break;
      case "--workspace":
        if (options.workspace || !isAbsolute(value)) throw new Error("Expected one absolute workspace path");
        options.workspace = value;
        break;
      case "--sdk-dir":
        options.sdkDir = value;
        break;
      case "--cleanup-fd":
        if (value !== "3") throw new Error("Expected cleanup file descriptor 3");
        options.cleanup = true;
        break;
      case "--owner-fd":
        if (value !== "4" || options.ownerFd) throw new Error("Expected one owner file descriptor 4");
        options.ownerFd = true;
        break;
      case "--timeout-ms":
        options.timeoutMs = Number(value);
        if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 2_147_483_647) {
          throw new Error("Expected a supported positive timeout in milliseconds");
        }
        break;
      default:
        throw new Error(`Unknown option ${option}`);
    }
  }
  const [command, ...commandArgs] = args.slice(index + 1);
  if (!command || !isAbsolute(command)) {
    throw new Error("Expected -- followed by an absolute executable path");
  }
  if (options.shell && !options.ownerFd) {
    throw new Error("Shell mode requires owner file descriptor 4");
  }
  if (options.ownerFd && !options.cleanup) {
    const mode = options.shell ? "Shell mode" : "Device owner";
    throw new Error(`${mode} requires cleanup file descriptor 3`);
  }
  return { ...options, command, commandArgs };
}

function contains(directory, path) {
  const child = relative(directory, path);
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep));
}

async function trustedDirectory(path, protectedPaths, label = "runtime directory") {
  const directory = await realpath(path);
  const home = await realpath(process.env.HOME || "/var/empty");
  const project = await realpath(projectRoot);
  if (!(await stat(directory)).isDirectory() || contains(directory, home) ||
      contains(directory, project) || protectedPaths.some((input) => contains(directory, input))) {
    throw new Error(`Refusing overly broad ${label}: ${directory}`);
  }
  return directory;
}

async function trustedFile(path, protectedPaths, executable = false) {
  const file = await realpath(path);
  const info = await stat(file);
  if (protectedPaths.includes(file) || !info.isFile() || (executable && !(info.mode & 0o111))) {
    throw new Error(`Expected a trusted runtime ${executable ? "executable" : "file"}: ${path}`);
  }
  return file;
}

async function stageDeclaredInput(directory, input, name, limit) {
  let file;
  try {
    file = await open(input.source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) throw new Error("expected a regular file");
  } catch (error) {
    await file?.close();
    throw new Error(`Invalid ${name} source: ${error.message}`);
  }

  const path = join(directory, name);
  try {
    await stageInput(file.createReadStream({ autoClose: false }), path, input.digest, { limit });
  } finally {
    await file.close();
  }
  return path;
}

function profile(command, work, inputs, { runtimeDirs, runtimeFiles, runtimeExecutables, shell, workspace, egress }) {
  const literal = (path) => `(literal ${JSON.stringify(path)})`;
  const subpath = (path) => `(subpath ${JSON.stringify(path)})`;
  const executables = [command, ...runtimeExecutables];
  const readable = [...executables, ...runtimeFiles];
  const ancestors = [work, workspace, ...runtimeDirs, ...readable].filter(Boolean)
    .map((path) => `(path-ancestors ${JSON.stringify(path)})`);
  const system = ["/System/Library", "/usr/lib", "/usr/share/icu", "/usr/share/zoneinfo"];
  const devices = ["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"];
  return [
    "(version 1)",
    "(deny default)",
    '(import "dyld-support.sb")',
    "(allow sysctl-read)",
    `(allow process-exec ${executables.map(literal).join(" ")})`,
    ...(shell ? ["(allow process-fork)"] : []),
    ...(egress ? [
      "(allow system-socket (socket-domain AF_UNIX))",
      `(allow network-outbound (remote unix-socket ${literal(egress.socket)}))`,
    ] : []),
    `(allow file-read* file-map-executable ${[...system, ...runtimeDirs].map(subpath).join(" ")} ${readable.map(literal).join(" ")})`,
    `(allow file-read* ${devices.map(literal).join(" ")})`,
    '(allow file-write-data (literal "/dev/null"))',
    `(allow file-read-metadata file-test-existence ${ancestors.join(" ")})`,
    `(allow file-read* file-write* ${subpath(work)})`,
    ...(workspace ? [`(allow file-read* ${subpath(workspace)})`] : []),
    ...Object.values(inputs).filter(Boolean).map((input) => `(allow file-read* ${literal(input)})`),
  ].join("\n");
}

async function execute(command, commandArgs, work, policy, inputs, sdkDir, { timeoutMs, cleanup, shell, workspace, egress }, shutdown) {
  if (shutdown.aborted) return shutdown.reason;
  const env = { HOME: work, TMPDIR: work, PATH: "/usr/bin:/bin", LANG: "C" };
  for (const [name, value] of Object.entries(inputs)) {
    if (value) env[name] = value;
  }
  if (sdkDir) env.PI_SDK_DIR = sdkDir;
  if (workspace) env.PIKA_SANDBOX_WORKSPACE = workspace;
  if (egress) {
    env.PATH = dirname(egress.curl) + ":" + env.PATH;
    env.PIKA_EGRESS_SOCKET = egress.socket;
  }
  const supervisor = cleanup || shell ? undefined : process.env.PIKA_LOCAL_WORKER_SUPERVISOR;
  const fence = cleanup || shell ? undefined : process.env.PIKA_LOCAL_WORKER_FENCE;
  if ((supervisor !== undefined || fence !== undefined) && !(isAbsolute(supervisor ?? "") && isAbsolute(fence ?? ""))) {
    throw new Error("Expected absolute local worker supervisor and fence paths");
  }
  const sandboxArgs = ["-p", policy, command, ...commandArgs];
  const child = spawn(supervisor ?? launcher, supervisor
    ? ["__supervise", "--stream", fence, launcher, ...sandboxArgs]
    : sandboxArgs, {
    cwd: work,
    detached: !shell,
    env,
    stdio: ["inherit", "inherit", "inherit", "ignore", ...(shell ? ["ignore"] : supervisor ? ["pipe"] : [])],
  });
  const lifetime = child.stdio[4];

  let forcedStatus;
  const signalGroup = (signal) => {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      return false;
    }
  };
  const terminate = (status) => {
    forcedStatus ??= status;
    if (shell) child.kill("SIGKILL");
    else if (lifetime) lifetime.destroy();
    else signalGroup("SIGKILL");
  };
  const stop = () => terminate(shutdown.reason);
  const timer = setTimeout(() => terminate(124), timeoutMs);
  shutdown.addEventListener("abort", stop, { once: true });

  try {
    return await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (status, signal) => {
        if (signal && !forcedStatus) {
          reject(new Error(`Sandbox command terminated by ${signal}`));
          return;
        }
        resolve(forcedStatus ?? status ?? 1);
      });
    });
  } finally {
    clearTimeout(timer);
    shutdown.removeEventListener("abort", stop);
    if (lifetime) lifetime.destroy();
    else if (!shell) signalGroup("SIGKILL");
    if (cleanup && !shell) {
      const deadline = performance.now() + 250;
      while (signalGroup(0)) {
        if (performance.now() >= deadline) throw new Error("Sandbox process group did not terminate");
        await sleep(10);
      }
    }
  }
}

function watchOwner(onLost) {
  const owner = new Socket({ fd: 4, readable: true, writable: false });
  owner.on("data", onLost);
  owner.on("end", onLost);
  owner.on("error", onLost);
  return owner;
}

function watchShellOwner(shutdown) {
  try { process.kill(-process.pid, 0); }
  catch { throw new Error("Shell launcher must own its process group"); }
  const killGroup = () => process.kill(-process.pid, "SIGKILL");
  let deadline;
  let notify;
  const closed = new Promise((resolve) => { notify = resolve; });
  const abort = () => {
    if (deadline) return;
    deadline = setTimeout(killGroup, 500);
    shutdown.abort(143);
    notify();
  };
  watchOwner(abort);
  return async (status) => {
    try {
      if (!deadline) writeSync(3, `1:${status}\n`);
      await closed;
    } finally {
      if (deadline) clearTimeout(deadline);
      killGroup();
    }
  };
}

async function verifyShell(command, work, options, shutdown) {
  const probe = { ...options, cleanup: false, workspace: undefined, egress: undefined, runtimeFiles: [], runtimeExecutables: [],
    timeoutMs: Math.min(options.timeoutMs, 5_000) };
  const policy = profile(command, work, {}, { ...probe, shell: false });
  const status = await execute(command, ["--noprofile", "--norc", "-c",
    'set -m 2>/dev/null || :; case $- in *m*) exit 41;; esac; ' +
    'enable -f /usr/lib/libSystem.B.dylib __pika_disabled_probe 2>/dev/null; [ "$?" -eq 2 ] || exit 42',
  ], work, policy, {}, undefined, probe, shutdown);
  if (status === 41) throw new Error("Foreground Bash must have job control disabled");
  if (status === 42) throw new Error("Foreground Bash must have dynamic builtin loading disabled");
  if (status !== 0) throw new Error("Could not verify foreground Bash isolation");
}

async function main(args, shutdown) {
  if (process.platform !== "darwin") throw new Error("macOS sandbox is unavailable on this host");
  const options = parseArgs(args);
  const finishShell = options.shell ? watchShellOwner(shutdown) : undefined;
  let ownerLost = false;
  const owner = options.ownerFd && !options.shell ? watchOwner(() => {
    ownerLost = true;
    shutdown.abort(143);
  }) : undefined;
  let status;
  try {
    status = await launch(options, shutdown.signal);
    if (!finishShell && options.cleanup && !ownerLost) writeSync(3, "1");
  } catch (error) {
    if (!finishShell) throw error;
    console.error(`pika sandbox: ${error.message}`);
    status = 1;
  } finally {
    owner?.destroy();
  }
  if (finishShell) return finishShell(status);
  return status;
}

async function launch(options, shutdown) {
  const command = await realpath(options.command);
  if (options.shell && (command !== process.env.PIKA_FOREGROUND_BASH || !/^\/nix\/store\/[^/]+\/bin\/bash$/.test(command))) {
    throw new Error("Expected the packaged foreground Bash executable");
  }
  const scratchRoot = options.shell ? process.env.TMPDIR : "/private/tmp";
  if (!scratchRoot || !isAbsolute(scratchRoot)) throw new Error("Expected an absolute shell scratch root");
  const scratch = options.shell ? await trustedDirectory(scratchRoot, [], "scratch directory") : scratchRoot;
  const directory = await mkdtemp(join(scratch, "pika-sandbox-"));
  try {
    const input = options.artifact && await stageDeclaredInput(directory, options.artifact, "artifact");
    const snapshot = options.snapshot && await stageDeclaredInput(directory, options.snapshot, "source-snapshot", sourceSnapshotLimit);
    const protectedPaths = await Promise.all([options.artifact, options.snapshot].filter(Boolean).map(({ source }) => realpath(source)));
    const workspace = options.workspace && await trustedDirectory(options.workspace, protectedPaths, "workspace");
    if (workspace && (contains(directory, workspace) || contains(workspace, directory))) {
      throw new Error("Workspace must be separate from the sandbox scratch directory");
    }
    const runtimeDirs = await Promise.all(options.runtimeDirs.map((path) => trustedDirectory(path, protectedPaths)));
    const sdkDir = options.sdkDir && await trustedDirectory(options.sdkDir, protectedPaths);
    if (sdkDir) runtimeDirs.push(sdkDir);
    const commandArgs = options.commandArgs.map((arg) => {
      if (arg !== "@PIKA_SANDBOX_INPUT@") return arg;
      if (!input) throw new Error("The artifact marker requires --artifact");
      return input;
    });
    const work = join(directory, "work");
    await mkdir(work, { mode: 0o700 });
    const runtimeFiles = await Promise.all(options.runtimeFiles.map((path) => trustedFile(path, protectedPaths)));
    const runtimeExecutables = await Promise.all(options.runtimeExecutables.map((path) => trustedFile(path, protectedPaths, true)));
    const egressSocket = options.shell ? process.env.PIKA_FOREGROUND_EGRESS_SOCKET : undefined;
    let egress;
    if (egressSocket !== undefined) {
      const curl = await trustedFile(process.env.PIKA_FOREGROUND_CURL ?? "", protectedPaths, true);
      if (!/^\/nix\/store\/[^/]+\/bin\/curl$/.test(curl)) throw new Error("Expected the packaged foreground curl executable");
      runtimeExecutables.push(curl);
      egress = { socket: egressSocket, curl };
    }
    const inputs = { PIKA_SANDBOX_INPUT: input, PIKA_SANDBOX_SOURCE_SNAPSHOT: snapshot };
    const profileOptions = { ...options, workspace, runtimeDirs, runtimeFiles, runtimeExecutables, egress };
    if (options.shell) await verifyShell(command, work, profileOptions, shutdown);
    const policy = profile(command, work, inputs, profileOptions);
    return await execute(command, commandArgs, work, policy, inputs, sdkDir, profileOptions, shutdown);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const shutdown = new AbortController();
const interrupt = () => shutdown.abort(130);
const terminate = () => shutdown.abort(143);
process.on("SIGINT", interrupt);
process.on("SIGTERM", terminate);
try {
  process.exitCode = await main(process.argv.slice(2), shutdown);
} catch (error) {
  console.error(`pika sandbox: ${error.message}`);
  process.exitCode = 1;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", terminate);
}
