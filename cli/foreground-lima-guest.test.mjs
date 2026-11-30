import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { maxRequestBytes, maxResponseBytes, serveForegroundLima } from "./foreground-lima-guest.mjs";

const probe = { version: 1, operation: "probe", resources: { maxProcesses: 30 }, timeoutMs: 2_000 };
const wire = (request) => JSON.stringify(request) + "\n";
const failure = { error: "Foreground Lima worker failed" };

function connection(execute) {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (chunk) => chunks.push(chunk));
  const done = serveForegroundLima(input, output, execute).then(() => {
    input.destroy();
    output.destroy();
    return JSON.parse(Buffer.concat(chunks));
  });
  return { input, done };
}

test("accepts a single split frame and stages only validated captured files", async () => {
  const request = {
    ...probe, operation: "shell", command: "cat input",
    project: [["src/main", "YQ=="], ["README", ""]],
  };
  let captured;
  const { input, done } = connection(async (value, signal) => {
    assert.equal(signal.aborted, false);
    captured = value;
    return { stdout: "a", stderr: "", exitCode: 0 };
  });
  const frame = wire(request);
  input.write(frame.slice(0, 17));
  input.write(frame.slice(17, -1));
  input.write("\n");
  assert.deepEqual(await done, { result: { stdout: "a", stderr: "", exitCode: 0 } });
  assert.deepEqual(captured, { ...request, project: new Map(request.project) });
});

test("rejects unsafe paths, malformed input and ambiguous framing before execution", async () => {
  const shell = { ...probe, operation: "shell", command: "exit 0" };
  const invalid = [
    wire({ ...shell, project: [["../escape", ""]] }),
    wire({ ...shell, project: [["one/.GiT/config", ""]] }),
    wire({ ...shell, project: [["foo\\bar", ""]] }),
    wire({ ...shell, project: [["foo", ""], ["foo", ""]] }),
    wire({ ...shell, project: [["foo", ""], ["foo/bar", ""]] }),
    wire({ ...probe, operation: "read", contentBase64: "YQ" }),
    wire({ ...probe, operation: "read", contentBase64: "YR==" }),
    wire({ ...probe, resources: {} }),
    wire({ ...probe, resources: { maxProcesses: 0 } }),
    wire({ ...probe, env: { HOME: "/etc" } }),
    Buffer.from([0xc0, 0x80, 10]),
    wire(probe) + wire(probe),
  ];
  for (const frame of invalid) {
    let executed = false;
    const { input, done } = connection(() => { executed = true; });
    input.write(frame);
    assert.deepEqual(await done, failure);
    assert.equal(executed, false);
  }
});

test("bounds incoming frames and outgoing responses even on intact connections", async () => {
  let executed = false;
  const first = connection(() => { executed = true; });
  const block = Buffer.alloc(1024 * 1024, 0x20);
  for (let bytes = 0; bytes < maxRequestBytes; bytes += block.length) first.input.write(block);
  first.input.write(" ");
  assert.deepEqual(await first.done, failure);
  assert.equal(executed, false);

  const second = connection(() => ({ body: "a".repeat(maxResponseBytes) }));
  second.input.write(wire(probe));
  assert.deepEqual(await second.done, failure);
});

test("writes heavily escaped shell output up to the shell capture limit", async () => {
  const stdout = "\0".repeat(128 * 1024 - 128);
  const result = { stdout, stderr: "", exitCode: 0 };
  const { input, done } = connection(() => result);
  input.write(wire({ ...probe, operation: "shell", command: "head -c 130944 /dev/zero" }));
  assert.deepEqual(await done, { result });
});

test("waits for operation cleanup on EOF or extra bytes after dispatch", async () => {
  for (const endRequest of [(input) => input.end(), (input) => input.write("x")]) {
    let cleanup;
    let started;
    const running = new Promise((resolve) => { started = resolve; });
    const abortObserved = new Promise((resolve) => { cleanup = resolve; });
    let release;
    const finishing = new Promise((resolve) => { release = resolve; });
    const { input, done } = connection(async (_request, signal) => {
      started();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      cleanup();
      await finishing;
      return { ready: true };
    });
    input.write(wire(probe));
    await running;
    endRequest(input);
    await abortObserved;
    let settled = false;
    void done.then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    release();
    assert.deepEqual(await done, failure);
  }
});
