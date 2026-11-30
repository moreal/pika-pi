import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createSandbox } from "../device/sandbox.mjs";
import { createCgroups } from "../sandbox/cgroup.mjs";
import { withEgressSocket } from "./foreground-egress.mjs";
import { runLimaForeground } from "./foreground-lima.mjs";
import { createWebFetch } from "./foreground-webfetch.mjs";
import { runForegroundShell } from "./foreground-shell.mjs";
import { committedProjectSnapshot } from "./review-snapshot.mjs";

const maxReadBytes = 128 * 1024;
const maxSelectedSkillBytes = 1024 * 1024;

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function snapshotSkill(path, limit) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw new Error("Expected a canonical skill path");
  const expected = await lstat(path, { bigint: true });
  if (!expected.isFile() || expected.nlink !== 1n || expected.size > BigInt(limit)) {
    throw new Error("Expected a bounded regular skill file without hard links");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  function unchanged(actual) {
    return actual.isFile() && actual.nlink === 1n && sameIdentity(actual, expected) &&
      actual.size === expected.size && actual.mtimeNs === expected.mtimeNs && actual.ctimeNs === expected.ctimeNs;
  }
  async function verify() {
    if (await realpath(path) !== path || !unchanged(await lstat(path, { bigint: true })) ||
        !unchanged(await file.stat({ bigint: true }))) throw new Error("Skill file changed while it was open");
  }
  try {
    await verify();
    const size = Number(expected.size);
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error("Skill file changed during the read");
    await verify();
    return bytes.subarray(0, size);
  } finally {
    await file.close();
  }
}

async function sandboxProfile(timeoutMs, env) {
  if (process.platform === "darwin") {
    return { argv: ["/bin/cat", "@PIKA_SANDBOX_INPUT@"], runtimeDirs: [], runtimeFiles: [], timeoutMs };
  }
  if (process.platform !== "linux") throw new Error("No foreground tool sandbox is available on this host");
  const cat = env.PIKA_FOREGROUND_CAT ?? "";
  const closure = env.PIKA_SANDBOX_PROBE_CLOSURE ?? "";
  if (!isAbsolute(cat) || !isAbsolute(closure)) throw new Error("Linux foreground tools require a Nix sandbox reader");
  const paths = (await readFile(closure, "utf8")).trim().split("\n");
  if (!paths.some((path) => cat.startsWith(path + "/"))) throw new Error("Foreground reader is outside its Nix sandbox closure");
  return { argv: [cat, "/input/artifact"], paths, timeoutMs };
}

async function snapshotProject(projectRoot, signal) {
  if (!isAbsolute(projectRoot) || await realpath(projectRoot) !== projectRoot) {
    throw new Error("Expected a canonical project root for the read-only workspace");
  }
  const root = await lstat(projectRoot, { bigint: true });
  if (!root.isDirectory()) throw new Error("Read-only workspace requires a project directory");
  const snapshot = await committedProjectSnapshot(projectRoot, maxReadBytes, signal);
  if (await realpath(projectRoot) !== projectRoot || !sameIdentity(await lstat(projectRoot, { bigint: true }), root)) {
    throw new Error("Project root changed during the read-only workspace snapshot");
  }
  if (!snapshot) throw new Error("Read-only workspace requires a committed Git project snapshot");
  return new Map(JSON.parse(snapshot).files.map(({ path, contentBase64 }) => [path, contentBase64]));
}

export function createForegroundTools(turnSignal) {
  let projectRoot;
  let snapshot;
  return async (profile, signal) => {
    if (projectRoot !== undefined && profile.projectRoot !== projectRoot) {
      throw new Error("Foreground delegation requires the same project root");
    }
    projectRoot ??= profile.projectRoot;
    const openProject = () => snapshot ??= snapshotProject(projectRoot, turnSignal ?? signal);
    const lifetime = AbortSignal.any([turnSignal, signal].filter(Boolean));
    return openTools(profile, openProject, lifetime);
  };
}

async function openTools({ skills, sandbox, role }, openProject, signal) {
  if (!["none", "allowlisted"].includes(sandbox?.network) || !["none", "read-only"].includes(sandbox.workspace) ||
      !Number.isSafeInteger(sandbox.timeoutMs) || sandbox.timeoutMs < 1 || sandbox.timeoutMs > 3_600_000) {
    throw new Error("Invalid foreground sandbox policy");
  }
  const controller = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  lifetime.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "pika-foreground-"));
  const pending = new Set();
  let cleanup;
  function close() {
    cleanup ??= (async () => {
      controller.abort();
      await Promise.allSettled(pending);
      await rm(directory, { recursive: true, force: true });
    })();
    return cleanup;
  }

  try {
    const env = process.env;
    const useLima = process.platform === "darwin" && Boolean(sandbox.resources);
    const shell = (role ?? "orchestrator") === "orchestrator" && sandbox.tools?.includes("bash");
    const webTool = sandbox.tools?.includes("webfetch");
    const origins = (shell || webTool) && sandbox.network === "allowlisted" && sandbox.webOrigins?.length
      ? sandbox.webOrigins : undefined;
    const remote = (operation, timeoutMs, args, invocation) => runLimaForeground({
      version: 1, operation, resources: sandbox.resources, timeoutMs, ...args,
    }, invocation, env);
    const resources = !useLima && sandbox.resources ? await createCgroups(sandbox.resources, env) : undefined;
    let readInput;
    if (useLima) {
      const probe = await remote("probe", Math.min(sandbox.timeoutMs, 5_000),
        { shell: Boolean(shell), origins }, lifetime);
      if (probe?.ready !== true) throw new Error("Foreground Lima sandbox did not confirm readiness");
      readInput = (contentBase64, invocation) =>
        remote("read", sandbox.timeoutMs, { contentBase64 }, invocation);
    } else {
      const sandboxedRead = await createSandbox(directory, env, lifetime, resources);
      const profile = await sandboxProfile(sandbox.timeoutMs, env);
      readInput = async (contentBase64, invocation) => {
        const artifact = Buffer.from(JSON.stringify({ contentBase64 }));
        const result = await sandboxedRead(profile, {
          artifact: {
            content_base64: artifact.toString("base64"),
            sha256: createHash("sha256").update(artifact).digest("hex"),
          },
        }, invocation);
        return result.state === "succeeded" ? result.output : undefined;
      };
    }
    async function transfer(contentBase64, invocation = lifetime) {
      const output = await readInput(contentBase64, invocation);
      if (output?.contentBase64 !== contentBase64) throw new Error("Foreground sandbox could not read the declared input");
      return Buffer.from(contentBase64, "base64");
    }
    if (!useLima) await transfer("");

    let remaining = maxSelectedSkillBytes;
    const selected = new Map();
    for (const { name, path } of skills) {
      lifetime.throwIfAborted();
      if (selected.has(path)) continue;
      try {
        const bytes = await snapshotSkill(path, Math.min(maxReadBytes, remaining));
        remaining -= bytes.length;
        selected.set(path, bytes.toString("base64"));
      } catch (error) {
        throw new Error(`Cannot read selected skill ${name}`, { cause: error });
      }
    }

    const project = sandbox.workspace === "read-only" ? await openProject() : undefined;
    const projectEntries = useLima && project ? [...project] : undefined;
    lifetime.throwIfAborted();
    const egress = !useLima && origins ? createWebFetch({ origins, timeoutMs: sandbox.timeoutMs }) : undefined;
    function executeShell(command, timeoutMs, signal) {
      if (useLima) return remote("shell", timeoutMs, { command, project: projectEntries, origins }, signal);
      function launch(egressSocket) {
        return runForegroundShell({ command, directory, project, timeoutMs, signal, env, resources, egressSocket });
      }
      return egress ? withEgressSocket(egress, signal, launch) : launch();
    }
    if (shell && !useLima) {
      const command = egress
        ? `test "$(curl -sS --max-time 2 --unix-socket "$PIKA_EGRESS_SOCKET" -o /dev/null -w '%{http_code}' http://pika/v1/fetch)" = 400`
        : "exit 0";
      const probe = await executeShell(command, 5_000, lifetime);
      if (probe.exitCode !== 0) throw new Error(`Foreground Bash sandbox startup check failed (${probe.stderr.trim() || probe.exitCode})`);
    }

    async function track(operation) {
      pending.add(operation);
      try {
        return await operation;
      } finally {
        pending.delete(operation);
      }
    }
    async function read(contents, path, error) {
      lifetime.throwIfAborted();
      const value = contents?.get(path);
      if (value === undefined) throw new Error(error);
      return track(transfer(value));
    }
    function runShell(command, signal) {
      const invocation = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
      return track(executeShell(command, sandbox.timeoutMs, invocation));
    }
    async function fetchWeb(url, signal) {
      const deadline = AbortSignal.timeout(sandbox.timeoutMs);
      const invocation = AbortSignal.any(signal ? [lifetime, deadline, signal] : [lifetime, deadline]);
      if (useLima) return remote("fetch", sandbox.timeoutMs, { url, origins }, invocation);
      const response = await egress(url, invocation);
      const body = await transfer(Buffer.from(response.body, "utf8").toString("base64"), invocation);
      return { ...response, body: body.toString("utf8") };
    }
    return {
      readSkill: (path) => read(selected, path, "Read requires a selected skill"),
      readProject: (path) => read(project, path, "File is unavailable in the committed project snapshot"),
      ...(shell ? { runShell } : {}),
      ...(origins && webTool ? { fetchWeb: (url, signal) => track(fetchWeb(url, signal)) } : {}),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
