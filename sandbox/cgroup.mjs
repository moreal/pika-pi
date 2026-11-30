import { constants } from "node:fs";
import { access, mkdtemp, open, realpath, rmdir, stat, statfs } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const cgroupMagic = 0x63677270n;
const joinExecutable = /^\/nix\/store\/[a-z0-9]{32}-[A-Za-z0-9+._?=-]+\/bin\/[A-Za-z0-9._-]+$/;
const cpuPeriod = 100_000;
class CgroupError extends Error {}

function protectedError(error, message) {
  return error instanceof CgroupError ? error : new CgroupError(message, { cause: error });
}

async function control(path, value) {
  const handle = await open(path, (value === undefined ? constants.O_RDONLY : constants.O_WRONLY) | constants.O_NOFOLLOW);
  try {
    if (value === undefined) return (await handle.readFile("utf8")).trim();
    await handle.writeFile(value);
  } finally {
    await handle.close();
  }
}

const system = { platform: process.platform, mount: "/sys/fs/cgroup", access, mkdtemp, realpath, rmdir, stat, statfs, control };

function settingsFor({ cpuPercent, memoryBytes, maxProcesses }) {
  for (const value of [cpuPercent, memoryBytes, maxProcesses]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      throw new Error("Sandbox resource limits must be positive integers");
    }
  }
  const settings = [];
  if (cpuPercent !== undefined) {
    const quota = cpuPercent * (cpuPeriod / 100);
    if (!Number.isSafeInteger(quota)) throw new Error("Sandbox CPU limit is too large");
    settings.push({ controller: "cpu", file: "cpu.max", value: `${quota} ${cpuPeriod}` });
  }
  if (memoryBytes !== undefined) {
    settings.push(
      { controller: "memory", file: "memory.max", value: String(memoryBytes), maximum: memoryBytes },
      { controller: "memory", file: "memory.swap.max", value: "0" },
    );
  }
  if (maxProcesses !== undefined) {
    settings.push({ controller: "pids", file: "pids.max", value: String(maxProcesses) });
  }
  if (settings.length === 0) throw new Error("Expected a sandbox resource limit");
  return settings;
}

function narrowedLimits(base, override) {
  if (override === null || typeof override !== "object" || Array.isArray(override)) {
    throw new Error("Invalid sandbox cgroup limit override");
  }
  const limits = Object.entries(override);
  if (!limits.length || limits.some(([key, value]) => !Object.hasOwn(base, key) || base[key] === undefined ||
      !Number.isSafeInteger(value) || value < 1 || value > base[key])) {
    throw new Error("Invalid sandbox cgroup limit override");
  }
  return { ...base, ...Object.fromEntries(limits) };
}

async function configure(group, settings, host, signal) {
  await host.access(join(group, "cgroup.kill"), constants.W_OK);
  await host.access(join(group, "cgroup.procs"), constants.W_OK);
  if (await populated(group, host)) throw new CgroupError("New sandbox cgroup is populated");
  for (const { file, value, maximum } of settings) {
    signal?.throwIfAborted();
    const path = join(group, file);
    await host.control(path, value);
    const actual = await host.control(path);
    const tightened = maximum !== undefined && /^\d+$/.test(actual) && Number(actual) > 0 && Number(actual) <= maximum;
    if (actual !== value && !tightened) throw new CgroupError(`Could not verify sandbox cgroup limit ${file}`);
  }
}

async function populated(group, host) {
  const events = await host.control(join(group, "cgroup.events"));
  const value = /^populated ([01])$/m.exec(events)?.[1];
  if (value === undefined) throw new CgroupError("Could not read sandbox cgroup population");
  return value === "1";
}

async function removeGroup(group, host) {
  const deadline = performance.now() + 2_000;
  do {
    await host.control(join(group, "cgroup.kill"), "1");
    if (!await populated(group, host)) {
      try {
        await host.rmdir(group);
        return;
      } catch (error) {
        if (error.code !== "EBUSY") throw error;
      }
    }
    await delay(10);
  } while (performance.now() < deadline);
  throw new CgroupError("Sandbox cgroup did not become empty");
}

async function waitForExecution(execution, signal) {
  if (!signal) return execution;
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  if (signal.aborted) abort();
  try {
    return await Promise.race([cancelled, execution]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function createCgroups(baseLimits, env = process.env, host = system) {
  if (host.platform !== "linux") throw new Error("Sandbox resource limits require Linux cgroup v2");
  const { cpuPercent, memoryBytes, maxProcesses } = baseLimits;
  const limits = { cpuPercent, memoryBytes, maxProcesses };
  const settings = settingsFor(limits);
  const { PIKA_CGROUP_ROOT: root, PIKA_CGROUP_JOIN: helper } = env;
  try {
    if (typeof root !== "string" || !root.startsWith(host.mount + "/") || root === host.mount + "/" ||
        await host.realpath(root) !== root || !(await host.stat(root)).isDirectory() ||
        (await host.statfs(root, { bigint: true })).type !== cgroupMagic) {
      throw new CgroupError("PIKA_CGROUP_ROOT must be a canonical delegated cgroup v2 subtree");
    }
    if (typeof helper !== "string" || !joinExecutable.test(helper) ||
        await host.realpath(helper) !== helper || !(await host.stat(helper)).isFile()) {
      throw new CgroupError("PIKA_CGROUP_JOIN must be the packaged Linux cgroup helper");
    }
    await host.access(root, constants.W_OK | constants.X_OK);
    await host.access(helper, constants.X_OK);
    const controllers = new Set((await host.control(join(root, "cgroup.subtree_control"))).split(/\s+/));
    for (const { controller } of settings) {
      if (!controllers.has(controller)) throw new CgroupError(`Sandbox cgroup controller ${controller} is not delegated`);
    }
  } catch (error) {
    throw protectedError(error, "Sandbox cgroup delegation is unavailable");
  }

  return {
    async run(argv, execute, signal, confirmCleanup, override) {
      if (!Array.isArray(argv) || !argv.length || !argv.every((arg) => typeof arg === "string" && !arg.includes("\0")) ||
          !isAbsolute(argv[0]) || typeof execute !== "function") throw new Error("Invalid sandbox cgroup invocation");
      const effective = override === undefined ? settings : settingsFor(narrowedLimits(limits, override));
      let group;
      let execution;
      try {
        signal?.throwIfAborted();
        try {
          group = await host.mkdtemp(join(root, "pika-tool-"));
          await configure(group, effective, host, signal);
        } catch (error) {
          signal?.throwIfAborted();
          throw protectedError(error, "Could not configure sandbox cgroup");
        }
        execution = Promise.resolve().then(() => {
          signal?.throwIfAborted();
          return execute([helper, group, ...argv]);
        });
        return await waitForExecution(execution, signal);
      } finally {
        try {
          if (execution) await removeGroup(group, host);
          else if (group) await host.rmdir(group);
        } catch (error) {
          throw protectedError(error, "Could not clean up sandbox cgroup");
        } finally {
          await execution?.catch(() => {});
        }
        confirmCleanup?.();
      }
    },
  };
}
