import assert from "node:assert/strict";
import { basename, dirname } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createCgroups } from "./cgroup.mjs";

const root = "/sys/fs/cgroup/scoped-tool-runs";
const helper = "/nix/store/0123456789abcdefghijklmnopqrstuv-pika-cgroup-join/bin/pika-cgroup-join";
const env = { PIKA_CGROUP_ROOT: root, PIKA_CGROUP_JOIN: helper };

function fixture({ controllers = "cpu memory pids", onKill, readbacks = {}, ...overrides } = {}) {
  const groups = new Map();
  const writes = [];
  let sequence = 0;
  const host = {
    platform: "linux",
    mount: "/sys/fs/cgroup",
    async realpath(path) { return path; },
    async stat(path) { return { isDirectory: () => path === root, isFile: () => path === helper }; },
    async statfs() { return { type: 0x63677270n }; },
    async access() {},
    async mkdtemp(prefix) {
      assert.equal(prefix, root + "/pika-tool-");
      const group = prefix + ++sequence;
      groups.set(group, { limits: new Map(), populated: false, kills: 0 });
      return group;
    },
    async rmdir(path) {
      assert.equal(groups.get(path)?.populated, false);
      groups.delete(path);
    },
    async control(path, value) {
      if (path === root + "/cgroup.subtree_control") return controllers;
      const group = groups.get(dirname(path));
      assert.ok(group);
      const file = basename(path);
      if (file === "cgroup.events") return `populated ${Number(group.populated)}\nfrozen 0`;
      if (value === undefined) return readbacks[file] ?? group.limits.get(file);
      writes.push({ file, value });
      if (file === "cgroup.kill") {
        assert.equal(value, "1");
        group.kills++;
        group.populated = false;
        await onKill?.(group);
      } else {
        group.limits.set(file, value);
      }
    },
    ...overrides,
  };
  return { host, groups, writes };
}

test("validates delegation and verifies limits before launching each independent group", async () => {
  const { host, groups, writes } = fixture();
  const runner = await createCgroups({ cpuPercent: 25, memoryBytes: 67_108_864, maxProcesses: 8 }, env, host);
  const launched = [];
  const expected = [
    ["cpu.max", "25000 100000"], ["memory.max", "67108864"], ["memory.swap.max", "0"], ["pids.max", "8"],
  ];
  const result = {};
  async function execute(argv) {
    const [selected, group, ...command] = argv;
    assert.equal(selected, helper);
    assert.deepEqual(command, ["/usr/bin/true", "--argument"]);
    assert.deepEqual([...groups.get(group).limits], expected);
    launched.push(group);
    groups.get(group).populated = true;
    return result;
  }
  const reports = await Promise.all(Array.from({ length: 2 }, () => runner.run(["/usr/bin/true", "--argument"], execute)));
  assert.equal(launched.length, new Set(launched).size);
  assert.ok(reports.every((report) => report === result));
  assert.equal(writes.filter(({ file }) => file === "cgroup.kill").length, 2);
  assert.equal(groups.size, 0);
});

test("sets per-attempt restrictions while keeping other concurrent attempts at their configured limits", async () => {
  const { host, groups } = fixture();
  const runner = await createCgroups({ cpuPercent: 25, memoryBytes: 67_108_864, maxProcesses: 8 }, env, host);
  const run = override => runner.run(["/bin/true"], async ([, group]) => {
    await setImmediate();
    return Object.fromEntries(groups.get(group).limits);
  }, undefined, undefined, override);
  const base = { "cpu.max": "25000 100000", "memory.max": "67108864", "memory.swap.max": "0", "pids.max": "8" };
  const results = await Promise.all([run(), run({ cpuPercent: 10, maxProcesses: 4 }), run({ memoryBytes: 33_554_432 })]);
  assert.deepEqual(results, [base, { ...base, "cpu.max": "10000 100000", "pids.max": "4" },
    { ...base, "memory.max": "33554432" }]);
  assert.equal(groups.size, 0);
});

test("rejects an override that widens or introduces a controller before touching the cgroup", async () => {
  const { host, groups, writes } = fixture();
  const configured = { cpuPercent: 25 };
  const runner = await createCgroups(configured, env, host);
  configured.cpuPercent = 50;
  const execute = () => assert.fail("Unexpected cgroup process");
  for (const override of [null, [], {}, { cpuPercent: 26 }, { cpuPercent: 0 }, { cpuPercent: "5" },
    { maxProcesses: 1 }, { memoryBytes: 1024 }, { diskBytes: 10 }]) {
    await assert.rejects(runner.run(["/bin/true"], execute, undefined, undefined, override), /invalid sandbox cgroup limit override/i);
  }
  assert.equal(groups.size, 0);
  assert.deepEqual(writes, []);
});

test("fails closed on unsupported host, absent controllers, unsafe roots, and private filesystem errors", async () => {
  const { host, groups } = fixture({ controllers: "cpu pids" });
  await assert.rejects(createCgroups({ memoryBytes: 4096 }, env, host), /memory is not delegated/);
  await assert.rejects(createCgroups({ cpuPercent: 25 }, env, { ...host, platform: "darwin" }), /require Linux/);
  for (const path of ["/sys/fs/cgroup", "/sys/fs/cgroup-other/tool", "/private/host-only"]) {
    await assert.rejects(createCgroups({ cpuPercent: 25 }, { ...env, PIKA_CGROUP_ROOT: path }, host), /canonical delegated/);
  }
  const denied = Object.assign(new Error("EACCES /private/operator-only"), { code: "EACCES" });
  await assert.rejects(createCgroups({ cpuPercent: 25 }, env, {
    ...host, access: async () => { throw denied; },
  }), (error) => {
    assert.equal(error.cause, denied);
    assert.doesNotMatch(error.message, /operator-only/);
    return true;
  });
  assert.equal(groups.size, 0);
});

test("blocks launch when memory readback exceeds policy or files disappear while configuring", async () => {
  const tooLarge = fixture({ readbacks: { "memory.max": "8192" } });
  const runner = await createCgroups({ memoryBytes: 4097 }, env, tooLarge.host);
  let executed = false;
  await assert.rejects(runner.run(["/bin/true"], () => { executed = true; }), /verify sandbox cgroup limit memory.max/);
  assert.equal(executed, false);
  assert.equal(tooLarge.groups.size, 0);
  const tighter = fixture({ readbacks: { "memory.max": "4096" } });
  const bounded = await createCgroups({ memoryBytes: 4097 }, env, tighter.host);
  await bounded.run(["/bin/true"], () => { executed = true; });
  assert.equal(executed, true);

  const vanished = fixture();
  const denial = Object.assign(new Error("missing /sys/fs/cgroup/private-directory"), { code: "ENOENT" });
  const withFault = await createCgroups({ maxProcesses: 8 }, env, {
    ...vanished.host,
    control(path, value) {
      if (basename(path) === "pids.max") throw denial;
      return vanished.host.control(path, value);
    },
  });
  executed = false;
  await assert.rejects(withFault.run(["/bin/true"], () => { executed = true; }), (error) => {
    assert.equal(error.message, "Could not configure sandbox cgroup");
    assert.equal(error.cause, denial);
    return true;
  });
  assert.equal(executed, false);
  assert.equal(vanished.groups.size, 0);
});

test("cleans a failed migration when the helper cannot write the common ancestor", async () => {
  const { host, groups } = fixture();
  const runner = await createCgroups({ maxProcesses: 8 }, env, host);
  const failure = new Error("join sandbox cgroup: Permission denied");
  let toolRan = false;
  await assert.rejects(runner.run(["/bin/true"], async () => {
    await Promise.reject(failure);
    toolRan = true;
  }), (error) => error === failure);
  assert.equal(toolRan, false);
  assert.equal(groups.size, 0);
});

test("aborts promptly, repeats kill for a late attachment, and awaits launcher reaping", async () => {
  const signal = new AbortController();
  let started;
  const launch = new Promise((resolve) => { started = resolve; });
  let stopped;
  const killed = new Promise((resolve) => { stopped = resolve; });
  let reap;
  const reaped = new Promise((resolve) => { reap = resolve; });
  const { host, groups, writes } = fixture({
    onKill(group) {
      if (group.kills === 1) group.populated = true;
      else stopped();
    },
  });
  const runner = await createCgroups({ maxProcesses: 8 }, env, host);
  let confirmed = false;
  const observation = runner.run(["/bin/true"], async () => {
    started();
    await reaped;
  }, signal.signal, () => { confirmed = true; }).then(() => undefined, (error) => error);
  await launch;
  signal.abort();
  await killed;
  await setImmediate();
  assert.equal(groups.size, 0);
  assert.equal(confirmed, false);
  assert.equal(await Promise.race([observation, Promise.resolve("pending")]), "pending");
  reap();
  const error = await observation;
  assert.equal(error.name, "AbortError");
  assert.equal(confirmed, true);
  assert.equal(writes.filter(({ file }) => file === "cgroup.kill").length, 2);
  assert.equal(groups.size, 0);
});

test("masks filesystem paths in cleanup errors after reaping", async () => {
  const { host } = fixture();
  const denial = Object.assign(new Error("EACCES /sys/fs/cgroup/private-directory"), { code: "EACCES" });
  const runner = await createCgroups({ cpuPercent: 25 }, env, {
    ...host,
    control(path, value) {
      if (basename(path) === "cgroup.kill") throw denial;
      return host.control(path, value);
    },
  });
  let confirmed = false;
  await assert.rejects(runner.run(["/bin/true"], () => true, undefined, () => { confirmed = true; }), (error) => {
    assert.equal(error.message, "Could not clean up sandbox cgroup");
    assert.equal(error.cause, denial);
    return true;
  });
  assert.equal(confirmed, false);
});
