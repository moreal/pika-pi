import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exchangeLimaForeground, foregroundLimaSshArgs } from "./foreground-lima.mjs";

async function profile(t) {
  const state = await realpath(await mkdtemp(join(tmpdir(), "pika lima ")));
  t.after(() => rm(state, { recursive: true, force: true }));
  const instance = join(state, "foreground");
  const config = join(state, "_config");
  await mkdir(instance, { mode: 0o700 });
  await mkdir(config, { mode: 0o700 });
  const identity = join(config, "user");
  const pins = join(instance, "ssh.known_hosts");
  const yaml = "plain: true\n";
  await writeFile(identity, "fixture-key", { mode: 0o600 });
  await writeFile(join(instance, "lima.yaml"), yaml, { mode: 0o600 });
  await writeFile(join(instance, "pika-foreground-profile.sha256"),
    createHash("sha256").update(yaml).digest("hex") + "\n", { mode: 0o600 });
  await writeFile(pins, "lima-foreground,[127.0.0.1]:45201 ssh-ed25519 Zml4dHVyZQ==\n", { mode: 0o600 });
  await writeFile(join(instance, "ssh.config"), `Host lima-foreground
  IdentityFile "${identity}"
  UserKnownHostsFile "${pins}"
  StrictHostKeyChecking yes
  HostName 127.0.0.1
  HostKeyAlias lima-foreground
  Port 45201
  User test-user
  PermitLocalCommand yes
  LocalCommand printf unexpected
  ProxyCommand printf unexpected
`, { mode: 0o600 });
  return { instance, pins, env: { PIKA_FOREGROUND_LIMA_HOME: state } };
}

test("pins SSH to the validated loopback guest without interpreting generated SSH directives", async (t) => {
  const { env, pins } = await profile(t);
  const args = await foregroundLimaSshArgs(env);
  assert.deepEqual(args.slice(0, 7), ["-F", "/dev/null", "-S", "none", "-T", "-a", "-x"]);
  assert.deepEqual(args.slice(-6),
    ["-p", "45201", "-l", "test-user", "127.0.0.1", "/usr/local/libexec/pika-pi-foreground-connect"]);
  assert.ok(args.includes(`UserKnownHostsFile="${pins}"`));
  assert.ok(args.includes("IdentityAgent=none"));
  assert.ok(args.includes("ClearAllForwardings=yes"));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.includes("PermitLocalCommand=no"));
  assert.doesNotMatch(args.join(" "), /printf|ProxyCommand/);
});

test("fails closed on a changed VM profile, untrusted file modes or symlinked SSH pins", async (t) => {
  const { env, instance, pins } = await profile(t);
  const yaml = join(instance, "lima.yaml");
  await writeFile(yaml, "plain: false\n");
  await assert.rejects(foregroundLimaSshArgs(env), /private, provisioned/);
  await writeFile(yaml, "plain: true\n");
  await chmod(pins, 0o666);
  await assert.rejects(foregroundLimaSshArgs(env), /private, provisioned/);
  await rm(pins);
  await symlink(yaml, pins);
  await assert.rejects(foregroundLimaSshArgs(env), /private, provisioned/);
});

function fixture(script) {
  return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] });
}

const request = Buffer.from('{"version":1,"operation":"probe"}\n');

test("waits for a single SSH reply while keeping the request pipe open", async () => {
  const child = fixture(`
    let replied = false;
    process.stdin.once('end', () => process.exit(replied ? 0 : 42));
    process.stdin.on('data', (chunk) => {
      if (chunk.toString() !== ${JSON.stringify(request.toString())}) process.exit(43);
      setTimeout(() => {
        replied = true;
        process.stdout.write('{"result":{"ready":true}}\\n');
      }, 20);
    });
  `);
  const result = await exchangeLimaForeground(child, request, 1_000, new AbortController().signal);
  assert.deepEqual(result, { ready: true });
});

test("preserves maximum shell capture that expands during JSON encoding", async () => {
  const bytes = 128 * 1024 - 128;
  const child = fixture(`
    const result = { stdout: String.fromCharCode(0).repeat(${bytes}), stderr: "", exitCode: 0 };
    process.stdout.write(JSON.stringify({ result }) + '\\n', () => process.exit(0));
  `);
  const result = await exchangeLimaForeground(child, request, 1_000, new AbortController().signal);
  assert.equal(result.stdout, "\0".repeat(bytes));
});

test("rejects an extra frame or a result over 1 MiB", async () => {
  for (const expression of [JSON.stringify('{"result":{}}\n{"result":{}}\n'), "'x'.repeat(1024 * 1024 + 1)"]) {
    const child = fixture(`
      process.stdout.write(${expression}, () => process.exit(0));
    `);
    await assert.rejects(exchangeLimaForeground(child, request, 1_000, new AbortController().signal),
      /Invalid foreground Lima response/);
  }
  const lateFrame = fixture(`
    process.stdin.once('data', () => process.stdout.write('{"result":{}}\\n'));
    process.stdin.once('end', () => process.stdout.write('{"result":{}}\\n', () => process.exit(0)));
  `);
  await assert.rejects(exchangeLimaForeground(lateFrame, request, 1_000, new AbortController().signal),
    /Invalid foreground Lima response/);
});

test("closes the transport input on abort and lets the peer finish cleanup", async () => {
  const child = fixture(`
    let request = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { request += chunk; process.stdout.write('ready'); });
    process.stdin.once('end', () => setTimeout(() => process.exit(request ? 0 : 42), 2_100));
  `);
  const signal = new AbortController();
  const pending = exchangeLimaForeground(child, request, 1_000, signal.signal);
  child.stdout.once("data", () => signal.abort(new Error("stop this request")));
  await assert.rejects(pending, /stop this request/);
  assert.equal(child.exitCode, 0);
});
