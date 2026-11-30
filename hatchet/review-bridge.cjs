const assert = require('node:assert/strict');
const { Console } = require('node:console');
const { isAbsolute } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { withEmbeddedHatchet } = require('./embedded.cjs');
const { jobIdPattern, openCompletionDirectory, publicationFailure } = require('./review-completions.cjs');

global.console = new Console(process.stderr);

class ReviewFailure extends Error {}

function validateCommand(command, field) {
  assert.ok(
    Array.isArray(command) &&
      command.length > 0 &&
      command.every((arg) => typeof arg === 'string') &&
      isAbsolute(command[0]),
    `${field} must contain an absolute executable path followed by optional string arguments`,
  );
}

async function readRequest() {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) stdin += chunk;
  const request = JSON.parse(stdin);
  const { command, jobs, completionDirectory } = request;
  const incremental = Object.hasOwn(request, 'completionDirectory');
  if (Object.hasOwn(request, 'command')) validateCommand(command, 'command');
  assert.ok(Array.isArray(jobs) && (jobs.length === 2 || (incremental && jobs.length === 1)),
    incremental ? 'jobs must contain one or two entries' : 'jobs must contain exactly two entries');
  const ids = new Set();
  const slots = new Set();
  const prepared = jobs.map((job, index) => {
    assert.ok(job && typeof job.jobId === 'string' && job.jobId && Object.hasOwn(job, 'input'),
      'each job must have a jobId and input');
    const { jobId, input } = job;
    const slot = incremental && Object.hasOwn(job, 'slot') ? job.slot : index + 1;
    const idKey = incremental ? jobId.toLowerCase() : jobId;
    assert.ok(!ids.has(idKey), 'job IDs must be distinct');
    assert.ok((slot === 1 || slot === 2) && !slots.has(slot), 'job slots must be distinct and either 1 or 2');
    ids.add(idKey);
    slots.add(slot);
    if (incremental) assert.match(jobId, jobIdPattern, 'job IDs must be safe file names');
    if (Object.hasOwn(job, 'command')) {
      validateCommand(job.command, `jobs[${index}].command`);
    } else {
      assert.ok(command, `jobs[${index}] requires its own command or the top-level command`);
    }
    return { jobId, input, command: job.command ?? command, slot };
  });
  const completion = incremental ? await openCompletionDirectory(completionDirectory) : undefined;
  return { jobs: prepared, completion };
}

async function awaitReview(client, signal, { job, taskName, identity }, worker) {
  signal.throwIfAborted();
  const ref = await client.task({ name: taskName }).runNoWait(job);
  const runId = await ref.getWorkflowRunId();
  identity.runId = runId;
  let details;
  let workerExit;
  do {
    signal.throwIfAborted();
    try {
      details = await client.runs.getDetails(runId);
    } catch (error) {
      if (details || error.message !== '[not_found] workflow run not found') throw error;
    }
    const observed = Object.values(details?.taskRuns ?? {});
    if (observed.length === 1 && typeof observed[0].externalId === 'string') identity.taskId = observed[0].externalId;
    if (!details?.done) {
      if (workerExit !== undefined) throw new ReviewFailure(`${identity.workerId} exited before the review completed (${workerExit})`);
      workerExit = worker.child.signalCode ?? worker.child.exitCode ?? undefined;
      await delay(200, undefined, { signal });
    }
  } while (!details?.done);

  const taskRuns = Object.values(details.taskRuns);
  assert.equal(taskRuns.length, 1);
  const [taskRun] = taskRuns;
  identity.taskId = taskRun.externalId;
  if (taskRun.status === 'FAILED') {
    if (typeof taskRun.error === 'string' && taskRun.error.includes(publicationFailure)) throw new Error(publicationFailure);
    throw new ReviewFailure(taskRun.error ?? `Review ${job.jobId} failed`);
  }
  assert.equal(taskRun.status, 'COMPLETED', taskRun.error ?? `Review ${job.jobId} failed`);
  const accepted = taskRun.output;
  for (const [key, expected] of Object.entries(identity)) assert.equal(accepted[key], expected);
  assert.ok(accepted.attemptId);
  return accepted;
}

function reviewer({ jobId, input, command, slot }) {
  const deviceId = 'device-a';
  const workerId = `review-worker-${slot}`;
  return {
    job: { jobId, input },
    taskName: `pika-review-${slot}`,
    identity: { jobId, deviceId, workerId },
    command,
  };
}

async function recordReview(review, { client, signal, ready, completion }) {
  let outcome;
  try {
    const worker = await ready(review);
    outcome = await awaitReview(client, signal, review, worker);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ReviewFailure)) throw error;
    outcome = { ...review.identity, error: { message: (error.message || 'Review failed').slice(0, 4096) } };
  }
  await completion.publish(outcome, outcome.error ? signal : undefined);
  return outcome;
}

async function runReviews({ jobs, completion }) {
  return withEmbeddedHatchet(async ({ client, startWorker, waitForMessage, signal }) => {
    async function ready({ identity: { deviceId, workerId, jobId }, taskName, command }) {
      signal.throwIfAborted();
      const worker = startWorker('review-worker.cjs', workerId, [deviceId, workerId, taskName], {
        PIKA_HATCHET_REVIEW_COMMAND: JSON.stringify(command),
        PIKA_HATCHET_REVIEW_COMPLETION_DIRECTORY: completion?.directory,
        PIKA_HATCHET_REVIEW_JOB_ID: completion ? jobId : undefined,
      }, 'SIGTERM');
      assert.ok(worker.child.pid, `${workerId} failed to start`);
      await waitForMessage(worker, (message) => message.type === 'ready');
      return worker;
    }
    const reviews = jobs.map(reviewer);
    if (!completion) {
      const workers = await Promise.all(reviews.map(ready));
      return { results: await Promise.all(reviews.map((review, index) => awaitReview(client, signal, review, workers[index]))) };
    }
    const outcomes = await Promise.allSettled(reviews.map((review) => recordReview(review, { client, signal, ready, completion })));
    const results = [];
    const errors = [];
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') throw outcome.reason;
      (outcome.value.error ? errors : results).push(outcome.value);
    }
    return errors.length ? { results, errors } : { results };
  }, 165_000);
}

readRequest().then(runReviews).then((response) => {
  process.stdout.write(JSON.stringify(response) + '\n');
  if (response.errors?.length) process.exitCode = 1;
}, (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
