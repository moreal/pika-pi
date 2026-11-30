const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { HatchetClient } = require('@hatchet-dev/typescript-sdk/v1');
const { openCompletionDirectory, publicationFailure } = require('./review-completions.cjs');

const [deviceId, workerId, taskName] = process.argv.slice(2);
const {
  PIKA_HATCHET_CONFIG: config,
  PIKA_HATCHET_REVIEW_COMMAND: command,
  PIKA_HATCHET_REVIEW_COMPLETION_DIRECTORY: completionDirectory,
  PIKA_HATCHET_REVIEW_JOB_ID: expectedJobId,
  HATCHET_CLIENT_TOKEN: ambientToken,
  ...runnerEnvironment
} = process.env;
const [executable, ...args] = JSON.parse(command);
const client = HatchetClient.init(JSON.parse(config));
const shutdown = new AbortController();

function runReview(input, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env: runnerEnvironment,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const stdout = [];
    let bytes = 0;
    let failure;
    let terminating = false;
    function stop(error) {
      failure ??= error;
      if (terminating) return;
      terminating = true;
      child.kill('SIGTERM');
    }
    const cancel = () => stop(new Error('Review command cancelled'));
    const timeout = setTimeout(() => stop(new Error('Review command exceeded 125 seconds')), 125_000);
    signal.addEventListener('abort', cancel, { once: true });
    child.stdout.on('data', (chunk) => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > 4 * 1024 * 1024) {
        stop(new Error('Review command stdout exceeded 4 MiB'));
        return;
      }
      stdout.push(chunk);
    });
    child.on('error', (error) => { failure ??= error; });
    child.stdin.on('error', (error) => { failure ??= error; });
    child.on('close', (status, exitSignal) => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      if (failure || status !== 0) {
        reject(failure ?? new Error(`Review command failed (${exitSignal ?? status})`));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(stdout).toString('utf8')));
      } catch {
        reject(new Error('Review command stdout must contain one JSON value'));
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

async function main() {
  const completion = completionDirectory && await openCompletionDirectory(completionDirectory);
  const publications = new Set();
  const task = client.task({
    name: taskName,
    executionTimeout: '135s',
    retries: 0,
    fn: async ({ jobId, input }, context) => {
      if (completion && jobId !== expectedJobId) throw new Error('Review job does not match its completion slot');
      const attemptId = randomUUID();
      const signal = AbortSignal.any([context.abortController.signal, shutdown.signal]);
      const result = await runReview(input, signal);
      const accepted = {
        jobId,
        deviceId,
        workerId,
        runId: context.workflowRunId(),
        taskId: context.taskRunExternalId(),
        attemptId,
        retryCount: context.retryCount(),
        result,
      };
      if (completion) {
        if (typeof input?.profile === 'string' &&
            (result?.report?.profile !== input.profile || !Array.isArray(result.report.findings))) {
          throw new Error('Review result does not match its requested profile');
        }
        const publication = completion.publish(accepted);
        publications.add(publication);
        try {
          await publication;
        } catch (error) {
          console.error(publicationFailure, error.message);
          throw new Error(publicationFailure);
        } finally {
          publications.delete(publication);
        }
      }
      return accepted;
    },
  });
  const worker = await client.worker(workerId, { workflows: [task], slots: 1 });
  const stopWorker = () => {
    Promise.allSettled([worker.stop(), ...publications]).then(([stopped]) => {
      if (stopped.status === 'rejected') console.error(stopped.reason);
      process.exit(stopped.status === 'fulfilled' ? 0 : 1);
    });
  };
  shutdown.signal.addEventListener('abort', stopWorker, { once: true });
  if (shutdown.signal.aborted) {
    stopWorker();
    return;
  }
  await Promise.all([
    worker.start(),
    worker.waitUntilReady(15_000).then(() => process.send({ type: 'ready' })),
  ]);
}

process.on('SIGTERM', () => shutdown.abort());
process.on('disconnect', () => {
  shutdown.abort();
  process.kill(process.pid, 'SIGTERM');
});
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
