const { once } = require('node:events');
const { HatchetClient } = require('@hatchet-dev/typescript-sdk/v1');
const { StepActionEventType } = require('@hatchet-dev/typescript-sdk/protoc/dispatcher');

const [deviceId, workerId, heldJobId, slots] = process.argv.slice(2);
const client = HatchetClient.init(JSON.parse(process.env.PIKA_HATCHET_CONFIG));
const dispatcher = client.dispatcher;
const sendStepActionEvent = dispatcher.sendStepActionEvent.bind(dispatcher);

dispatcher.sendStepActionEvent = async (event) => {
  if (event.eventType !== StepActionEventType.STEP_EVENT_TYPE_COMPLETED) {
    return sendStepActionEvent(event);
  }
  try {
    const response = await sendStepActionEvent(event);
    process.send({ type: 'completion', acceptedByRpc: true });
    return response;
  } catch (error) {
    process.send({ type: 'completion', acceptedByRpc: false, error: error.message });
    throw error;
  }
};

const task = client.task({
  name: 'device-recovery',
  executionTimeout: '3m',
  retries: 0,
  fn: async ({ jobId }, context) => {
    const result = {
      deviceId,
      workerId,
      jobId,
      runId: context.workflowRunId(),
      taskId: context.taskRunExternalId(),
      retryCount: context.retryCount(),
    };
    const release = heldJobId === '*' || heldJobId === jobId ? once(process, 'message') : null;
    process.send({ type: 'started', result });
    if (release) await release;
    return result;
  },
});

async function main() {
  const worker = await client.worker(workerId, { workflows: [task], slots: Number(slots) });
  await Promise.all([
    worker.start(),
    worker.waitUntilReady(15_000).then(() => process.send({ type: 'ready' })),
  ]);
}

process.on('disconnect', () => process.exit(1));
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
