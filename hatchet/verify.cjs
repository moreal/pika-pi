const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { withEmbeddedHatchet } = require('./embedded.cjs');

withEmbeddedHatchet(async ({ client, startWorker, waitForMessage, signal }) => {
  function startDeviceWorker(deviceId, workerId, heldJobId, slots) {
    return startWorker('device-worker.cjs', workerId, [deviceId, workerId, heldJobId, String(slots)]);
  }

  const a1 = startDeviceWorker('device-a', 'a-worker-1', '*', 1);
  const a2 = startDeviceWorker('device-a', 'a-worker-2', '*', 1);
  const task = client.task({ name: 'device-recovery' });
  const ready = (message) => message.type === 'ready';
  await Promise.all([waitForMessage(a1, ready), waitForMessage(a2, ready)]);
  const jobIds = ['job-1', 'job-2'];
  const refs = await Promise.all(jobIds.map((jobId) => task.runNoWait({ jobId })));
  const refsByJob = new Map(jobIds.map((jobId, index) => [jobId, refs[index]]));
  const started = (message) => message.type === 'started';
  const [killed, paused] = (await Promise.all([waitForMessage(a1, started), waitForMessage(a2, started)]))
    .map(({ result }) => result);

  assert.deepEqual([killed.jobId, paused.jobId].sort(), jobIds);
  for (const [result, worker] of [[killed, a1], [paused, a2]]) {
    assert.equal(result.deviceId, 'device-a');
    assert.equal(result.workerId, worker.workerId);
    assert.equal(result.retryCount, 0);
    assert.equal(result.runId, await refsByJob.get(result.jobId).getWorkflowRunId());
  }
  assert.notEqual(a1.child.pid, a2.child.pid);
  console.log('PASS two Device A worker processes held distinct jobs concurrently');

  const lossAt = performance.now();
  assert.ok(a1.child.kill('SIGKILL'));
  assert.ok(a2.child.kill('SIGSTOP'));
  const b = startDeviceWorker('device-b', 'b-worker-1', paused.jobId, 2);
  await Promise.all([killed, paused].map(async (original) => {
    const { result } = await waitForMessage(b, (message) => started(message) && message.result.jobId === original.jobId);
    assert.deepEqual(result, { ...original, deviceId: 'device-b', workerId: b.workerId, retryCount: 1 });
  }));
  console.log('PASS Device B started both reassigned jobs %d ms after signaling Device A', Math.round(performance.now() - lossAt));

  assert.ok(a2.child.kill('SIGCONT'));
  a2.child.send('release');
  const staleCompletion = await waitForMessage(a2, (message) => message.type === 'completion');
  assert.equal(staleCompletion.acceptedByRpc, true, staleCompletion.error);
  const staleRef = refsByJob.get(paused.jobId);
  await delay(2500, undefined, { signal });
  assert.equal((await client.runs.getDetails(staleRef)).done, false);
  console.log('PASS the dispatcher acknowledged the stale completion and the paused job remained unfinished');

  b.child.send('release');
  for (const original of [killed, paused]) {
    const ref = refsByJob.get(original.jobId);
    let details;
    do {
      signal.throwIfAborted();
      details = await client.runs.getDetails(ref);
      if (!details.done) await delay(250, undefined, { signal });
    } while (!details.done);

    const outputs = Object.values(details.taskRuns).map((run) => run.output);
    assert.deepEqual(outputs, [{
      deviceId: 'device-b',
      workerId: 'b-worker-1',
      jobId: original.jobId,
      runId: original.runId,
      taskId: original.taskId,
      retryCount: 1,
    }]);
  }
  console.log('PASS Hatchet persisted only Device B results for both original runs');
}).then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
