import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../sandbox/launch.mjs", import.meta.url));
const maxCommandBytes = 32 * 1024;
const maxCaptureBytes = 128 * 1024 - 128;
const storePath = /^\/nix\/store\/[a-z0-9]{32}-[A-Za-z0-9+._?=-]+$/;
const utilities = [
  "/bin/cat", "/bin/cp", "/bin/ls", "/bin/mkdir", "/bin/mv", "/bin/rm", "/bin/sleep",
  "/usr/bin/cut", "/usr/bin/diff", "/usr/bin/find", "/usr/bin/grep", "/usr/bin/head", "/usr/bin/sed",
  "/usr/bin/sort", "/usr/bin/tail", "/usr/bin/touch", "/usr/bin/tr", "/usr/bin/uniq", "/usr/bin/wc",
];

async function packagedRuntime(executable, closure) {
  if (![executable, closure].every(isAbsolute)) throw new Error("Foreground Bash requires its Nix sandbox runtime");
  const paths = (await readFile(closure, "utf8")).trim().split("\n");
  if (paths.length > 500 || !paths.every((path) => storePath.test(path)) ||
      !paths.includes(dirname(dirname(executable))) || await realpath(executable) !== executable) {
    throw new Error("Invalid foreground Bash runtime closure");
  }
  return paths;
}

async function sandboxCommand(workspace, timeoutMs, env, resources, egress) {
  const bashArgs = ["--noprofile", "--norc"];
  const bash = env.PIKA_FOREGROUND_BASH ?? "";
  if (!bash.endsWith("/bin/bash")) throw new Error("Foreground Bash requires its Nix sandbox runtime");
  const shellPaths = await packagedRuntime(bash, env.PIKA_FOREGROUND_SHELL_CLOSURE ?? "");
  const paths = egress ? [...new Set([...shellPaths, ...egress.paths])] : shellPaths;
  if (process.platform === "darwin") {
    const args = [launcher, "--shell", "--cleanup-fd", "3", "--owner-fd", "4", "--timeout-ms", String(timeoutMs)];
    for (const path of paths) args.push("--runtime-dir", path);
    for (const executable of utilities) args.push("--runtime-executable", executable);
    if (workspace) args.push("--workspace", workspace);
    return [process.execPath, ...args, "--", bash, ...bashArgs];
  }
  if (process.platform !== "linux") throw new Error("No foreground shell sandbox is available on this host");
  const bwrap = env.PIKA_BWRAP ?? "";
  const binaries = (env.PIKA_FOREGROUND_SHELL_PATH ?? "").split(":");
  const binPaths = new Set(shellPaths.map((path) => path + "/bin"));
  if (!isAbsolute(bwrap) || !binaries.every((path) => binPaths.has(path))) {
    throw new Error("Invalid foreground Bash runtime paths");
  }
  if (egress) binaries.push(dirname(egress.curl));
  const args = ["--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session",
    "--cap-drop", "ALL", "--clearenv", "--proc", "/proc", "--dev", "/dev",
    "--size", "67108864", "--tmpfs", "/work", "--chdir", "/work",
    "--setenv", "HOME", "/work", "--setenv", "TMPDIR", "/work", "--setenv", "LANG", "C",
    "--setenv", "PATH", binaries.join(":")];
  if (resources) args.push("--unshare-cgroup");
  for (const path of paths) args.push("--ro-bind", path, path);
  if (workspace) args.push("--ro-bind", workspace, "/input/workspace", "--setenv", "PIKA_SANDBOX_WORKSPACE", "/input/workspace");
  if (egress) args.push("--ro-bind", egress.socket, "/input/egress.sock", "--setenv", "PIKA_EGRESS_SOCKET", "/input/egress.sock");
  return [bwrap, ...args, "--", bash, ...bashArgs];
}

async function egressRuntime(socket, env) {
  if (!isAbsolute(socket) || await realpath(socket) !== socket) throw new Error("Expected a canonical Bash egress socket");
  const parent = await lstat(dirname(socket));
  const endpoint = await lstat(socket);
  if (!endpoint.isSocket() || endpoint.uid !== process.geteuid() || !parent.isDirectory() ||
      parent.uid !== endpoint.uid || (parent.mode & 0o077) !== 0) {
    throw new Error("Expected a private Bash egress socket");
  }
  const curl = env.PIKA_FOREGROUND_CURL ?? "";
  if (!curl.endsWith("/bin/curl")) throw new Error("Foreground Bash egress requires its Nix curl runtime");
  return { socket, curl, paths: await packagedRuntime(curl, env.PIKA_FOREGROUND_EGRESS_CLOSURE ?? "") };
}

async function stageWorkspace(directory, project, signal) {
  const workspace = join(directory, "workspace");
  await mkdir(workspace, { mode: 0o700 });
  for (const [path, base64] of project) {
    signal.throwIfAborted();
    const target = join(workspace, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, Buffer.from(base64, "base64"), { flag: "wx", mode: 0o400, signal });
  }
  return workspace;
}

async function execute([executable, ...args], command, directory, timeoutMs, signal, env, egress) {
  signal.throwIfAborted();
  const mac = process.platform === "darwin";
  const child = spawn(executable, args, {
    cwd: dirname(executable),
    env: mac ? {
      LANG: "C", TMPDIR: directory, PIKA_FOREGROUND_BASH: env.PIKA_FOREGROUND_BASH,
      ...(egress && { PIKA_FOREGROUND_EGRESS_SOCKET: egress.socket, PIKA_FOREGROUND_CURL: egress.curl }),
    } : { LANG: "C" },
    detached: true,
    stdio: ["pipe", "pipe", "pipe", ...(mac ? ["pipe", "pipe"] : [])],
  });
  const stdout = [];
  const stderr = [];
  let captured = 0;
  let receipt = "";
  let shellStatus;
  let interrupted;
  let timeout;
  let hardStop;
  let closeTimer;
  let drainFailed = false;
  function signalGroup(name) {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, name);
      return true;
    } catch (error) {
      if (mac && error.code === "EPERM") return true;
      if (error.code !== "ESRCH") throw error;
      return false;
    }
  }
  function stop(reason) {
    if (interrupted) return;
    interrupted = reason;
    signalGroup("SIGTERM");
    hardStop = setTimeout(() => signalGroup("SIGKILL"), 500);
  }
  function capture(stream, chunks) {
    stream.on("data", (chunk) => {
      const available = maxCaptureBytes - captured;
      if (available > 0) chunks.push(chunk.subarray(0, available));
      captured += Math.min(chunk.length, available);
      if (chunk.length > available) stop("output");
    });
  }
  capture(child.stdout, stdout);
  capture(child.stderr, stderr);
  child.stdio[3]?.on("data", (chunk) => {
    if (shellStatus !== undefined) return;
    receipt = (receipt + chunk.subarray(0, 16)).slice(0, 16);
    const match = /^1:(\d{1,3})\n$/.exec(receipt);
    if (match && Number(match[1]) <= 255) {
      shellStatus = Number(match[1]);
      clearTimeout(timeout);
      child.stdio[4]?.destroy();
      signalGroup("SIGKILL");
    } else if (receipt.includes("\n") || receipt.length === 16) {
      stop("protocol");
    }
  });
  child.stdio[4]?.on("error", () => {});
  child.stdin.on("error", () => {});

  const finished = new Promise((resolve) => {
    let error;
    child.once("error", (cause) => { error = cause; });
    child.once("exit", () => {
      signalGroup("SIGKILL");
      child.stdio[4]?.destroy();
      closeTimer = setTimeout(() => {
        drainFailed = true;
        for (const stream of child.stdio) stream?.destroy();
      }, 500);
    });
    child.once("close", (status, exitSignal) => resolve({ status, exitSignal, error }));
  });
  const abort = () => stop("cancelled");
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  timeout = setTimeout(() => stop("timeout"), timeoutMs);
  child.stdin.end(command);

  let status;
  let exitSignal;
  try {
    const result = await finished;
    if (result.error) throw result.error;
    ({ status, exitSignal } = result);
  } finally {
    clearTimeout(timeout);
    clearTimeout(hardStop);
    clearTimeout(closeTimer);
    signal.removeEventListener("abort", abort);
    signalGroup("SIGKILL");
    const deadline = performance.now() + 1_000;
    while (signalGroup(0)) {
      if (performance.now() >= deadline) throw new Error("Foreground shell process group did not terminate");
      await delay(10);
    }
  }
  signal.throwIfAborted();
  if (drainFailed) throw new Error("Foreground shell output streams did not close");
  let note = "";
  let exitCode = shellStatus ?? status ?? 128 + (constants.signals[exitSignal] ?? 0);
  if (interrupted === "timeout") {
    note = "\nForeground shell timed out.\n";
    exitCode = 124;
  } else if (interrupted === "output") {
    note = "\nForeground shell exceeded its output limit.\n";
    exitCode = 125;
  } else if (mac && shellStatus === undefined) {
    note = "\nForeground shell sandbox did not confirm cleanup.\n";
    exitCode = 125;
  }
  return { stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") + note, exitCode };
}

export async function runForegroundShell({ command, directory, project, timeoutMs, signal, env, resources, egressSocket }) {
  if (typeof command !== "string" || command.includes("\0") || Buffer.byteLength(command) > maxCommandBytes) {
    throw new Error("Foreground Bash requires a script of at most 32 KiB without null bytes");
  }
  signal.throwIfAborted();
  const run = await mkdtemp(join(directory, "shell-"));
  try {
    const scratch = await realpath(run);
    const workspace = project && await stageWorkspace(scratch, project, signal);
    const egress = egressSocket === undefined ? undefined : await egressRuntime(egressSocket, env);
    const invocation = await sandboxCommand(workspace, timeoutMs, env, resources, egress);
    const launch = (argv) => execute(argv, command, scratch, timeoutMs, signal, env, egress);
    return resources ? await resources.run(invocation, launch, signal) : await launch(invocation);
  } finally {
    await rm(run, { recursive: true, force: true });
  }
}
