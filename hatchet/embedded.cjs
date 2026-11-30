const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const { homedir, tmpdir } = require('node:os');
const { join, relative } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { HatchetClient } = require('@hatchet-dev/typescript-sdk/v1');
const { startEmbeddedSidecar } = require('@hatchet-dev/typescript-sdk/v1/embedded');

const engineVersion = 'v0.120.24';

async function withEmbeddedHatchet(run, timeoutMs = 120_000) {
  const runDir = await mkdtemp(join(tmpdir(), 'pika-hatchet-'));
  const workerProcesses = [];
  const deadline = new AbortController();
  const timeout = setTimeout(() => deadline.abort(new Error(`Hatchet run exceeded ${timeoutMs} ms`)), timeoutMs);
  const interrupt = () => deadline.abort(new Error('Hatchet run interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);

  let sidecar;
  try {
    process.env.HATCHET_CLI_PROFILE_FILE_NAME = relative(join(homedir(), '.hatchet'), join(runDir, 'profiles.yaml'));
    sidecar = await startEmbeddedSidecar({
      version: engineVersion,
      postgresDataDir: join(runDir, 'postgres'),
      readyTimeoutMs: 45_000,
    });
    const config = {
      token: sidecar.token,
      tenant_id: sidecar.tenantId,
      host_port: sidecar.grpcAddress,
      api_url: sidecar.apiUrl,
      tls_config: { tls_strategy: 'none' },
    };
    const client = HatchetClient.init(config);

    function startWorker(script, workerId, args, environment = {}, shutdownSignal = 'SIGKILL') {
      const child = fork(join(__dirname, script), args, {
        stdio: ['ignore', process.stderr, process.stderr, 'ipc'],
        env: { ...process.env, ...environment, PIKA_HATCHET_CONFIG: JSON.stringify(config) },
      });
      const messages = [];
      child.on('message', (message) => messages.push(message));
      const stopped = new Promise((resolve) => {
        child.once('error', resolve);
        child.once('exit', resolve);
      });
      workerProcesses.push({ child, stopped, shutdownSignal });
      return { child, messages, workerId };
    }

    async function waitForMessage(worker, matches) {
      while (true) {
        deadline.signal.throwIfAborted();
        const message = worker.messages.find(matches);
        if (message) return message;
        assert.equal(worker.child.exitCode, null, worker.workerId + ' exited');
        assert.equal(worker.child.signalCode, null, worker.workerId + ' was stopped');
        await delay(100, undefined, { signal: deadline.signal });
      }
    }

    return await run({ client, startWorker, waitForMessage, signal: deadline.signal });
  } finally {
    clearTimeout(timeout);
    deadline.abort();
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    await Promise.all(workerProcesses.map(async ({ child, stopped, shutdownSignal }) => {
      child.kill(shutdownSignal);
      const force = setTimeout(() => child.kill('SIGKILL'), 12_000);
      try {
        await stopped;
      } finally {
        clearTimeout(force);
      }
    }));
    const shutdown = new AbortController();
    try {
      if (sidecar) {
        await Promise.race([
          sidecar.stop(),
          delay(35_000, undefined, { signal: shutdown.signal }).then(() => {
            throw new Error('Hatchet shutdown exceeded 35 seconds');
          }),
        ]);
      }
      await rm(runDir, { recursive: true, force: true });
    } finally {
      shutdown.abort();
    }
  }
}

module.exports = { withEmbeddedHatchet };
