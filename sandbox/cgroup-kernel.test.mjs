import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { createCgroups } from "./cgroup.mjs";

test("a delegated Linux cgroup enforces narrower per-attempt CPU, memory, and task limits", {
  skip: process.platform !== "linux" || process.env.PIKA_TEST_LINUX_RESOURCES !== "1",
}, async () => {
  const root = process.env.PIKA_CGROUP_ROOT;
  const before = await readdir(root);
  const resources = await createCgroups({ cpuPercent: 100, memoryBytes: 256 * 1024 * 1024, maxProcesses: 64 });
  const limits = { cpuPercent: 15, memoryBytes: 32 * 1024 * 1024, maxProcesses: 4 };
  async function python(source, stat) {
    return resources.run(["/usr/bin/python3", "-c", source], async ([launcher, group, ...argv]) => {
      const child = spawn(launcher, [group, ...argv], { stdio: ["ignore", "pipe", "inherit"] });
      const [[status, signal], stdout] = await Promise.all([once(child, "close"), text(child.stdout)]);
      const counters = Object.fromEntries((await readFile(join(group, stat), "utf8")).trim().split("\n")
        .map((line) => line.split(/\s+/)));
      const swap = (await readFile(join(group, "memory.swap.max"), "utf8")).trim();
      assert.equal((await readFile(join(group, "cpu.max"), "utf8")).trim(), "15000 100000");
      assert.equal(Number(await readFile(join(group, "pids.max"), "utf8")), 4);
      return { status, signal, stdout, counters, swap };
    }, undefined, undefined, limits);
  }
  const cpu = await python("import time\nend = time.monotonic() + 0.65\nwhile time.monotonic() < end: pass\n", "cpu.stat");
  assert.equal(cpu.status, 0);
  assert.ok(Number(cpu.counters.nr_throttled) > 0);
  assert.equal(cpu.swap, "0");

  const memory = await python("data = bytearray(128 * 1024 * 1024)\nfor page in range(0, len(data), 4096): data[page] = 1\n", "memory.events");
  assert.equal(memory.signal, "SIGKILL");
  assert.ok(Number(memory.counters.oom_kill) > 0);

  const tasks = await python(`import os, time
children = []
for attempt in range(8):
    try:
        pid = os.fork()
    except BlockingIOError:
        print("kernel rejected fork")
        break
    if pid == 0:
        time.sleep(0.4)
        os._exit(0)
    children.append(pid)
for pid in children:
    os.waitpid(pid, 0)
`, "pids.events");
  assert.equal(tasks.status, 0);
  assert.match(tasks.stdout, /kernel rejected fork/);
  assert.ok(Number(tasks.counters.max) > 0);

  const cancellation = new AbortController();
  const cancelled = new Error("cancel live kernel fixture");
  let reaped = false;
  const wait = ["/usr/bin/python3", "-c", 'import time\nprint("running", flush=True)\ntime.sleep(5)\n'];
  await assert.rejects(resources.run(wait, async ([launcher, group, ...argv]) => {
    const child = spawn(launcher, [group, ...argv], { stdio: ["ignore", "pipe", "inherit"] });
    const closed = once(child, "close");
    child.stdout.once("data", () => cancellation.abort(cancelled));
    const [, signal] = await closed;
    assert.equal(signal, "SIGKILL");
    reaped = true;
  }, cancellation.signal), (error) => error === cancelled);
  assert.equal(reaped, true);
  assert.deepEqual(await readdir(root), before);
});
