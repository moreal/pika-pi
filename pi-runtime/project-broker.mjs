import { spawn } from "node:child_process";
import { once } from "node:events";
import { withEgressSocket } from "../cli/foreground-egress.mjs";
import { createWebFetch } from "../cli/foreground-webfetch.mjs";
import { createCgroups } from "../sandbox/cgroup.mjs";
import { readFrames, exchangeModelFrames, writeFrame } from "./model-pipe.mjs";

async function execute([launcher, ...args], input, stopped) {
  const { endpoint, token, model } = input.gateway;
  const signal = stopped.signal;
  signal.throwIfAborted();
  const child = spawn(launcher, args, { env: {}, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(child, "close");
  closed.catch(() => stopped.abort());
  child.stdin.on("error", () => stopped.abort());
  const terminate = () => child.kill("SIGTERM");
  signal.addEventListener("abort", terminate, { once: true });
  try {
    const { stdout, projectCheckpoint } = await exchangeModelFrames(child, {
      descriptor: model,
      projectRequest: input.request,
      projectSession: input.projectSession,
      ...(input.liveToolActivity === true && {
        onProjectTool: (tool) => writeFrame(process.stdout, { kind: "project_tool", tool }),
      }),
      request: (body, signal) => fetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        redirect: "error",
        body: JSON.stringify(body),
        signal,
      }),
    }, signal, 256 * 1024, () => {});
    child.stdin.end();
    const [code] = await closed;
    if (code !== 0 || !stdout) throw new Error("Project Pi sandbox returned no result");
    return { result: JSON.parse(stdout), ...(projectCheckpoint && { projectCheckpoint }) };
  } finally {
    signal.removeEventListener("abort", terminate);
    terminate();
    await closed.catch(() => {});
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv[0]?.startsWith("/")) throw new Error("Missing project sandbox launcher");
  const frames = readFrames(process.stdin);
  const input = (await frames.next()).value;
  if (!input || !(await frames.next()).done || !input.request || !input.gateway?.model) {
    throw new Error("Invalid project sandbox request");
  }
  const { endpoint, token } = input.gateway;
  if (typeof endpoint !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/v1\/responses$/.test(endpoint) ||
      typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error("Invalid project model route");
  }
  const { egress, resources } = input;
  if (egress !== undefined && (!egress || typeof egress.directory !== "string" ||
      !Array.isArray(egress.origins) || egress.origins.length === 0)) {
    throw new Error("Invalid project egress policy");
  }
  if (resources !== undefined && (!resources || typeof resources !== "object" || Array.isArray(resources) ||
      Object.keys(resources).some((name) => !["cpuPercent", "memoryBytes", "maxProcesses"].includes(name)))) {
    throw new Error("Invalid project resource limits");
  }
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    const run = async () => {
      const cgroup = resources === undefined ? undefined : await createCgroups(resources);
      const launch = (command) => execute(command, input, stopped);
      return cgroup ? await cgroup.run(argv, launch, stopped.signal) : await launch(argv);
    };
    const receipt = egress === undefined
      ? await run()
      : await withEgressSocket(createWebFetch(egress), stopped.signal, run, egress.directory);
    stopped.signal.throwIfAborted();
    process.stdout.write(JSON.stringify(receipt) + "\n");
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}

try {
  await main();
} catch {
  process.stderr.write("Project Pi sandbox could not finish its turn.\n");
  process.exitCode = 1;
}
