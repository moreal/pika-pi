import asyncio
import base64
import json
import sys
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

from temporalio import activity, workflow
from temporalio.client import Client, WorkflowFailureError
from temporalio.common import RetryPolicy, WorkflowIDReusePolicy
from temporalio.exceptions import CancelledError, WorkflowAlreadyStartedError
from temporalio.service import RPCError, RPCStatusCode
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker


@workflow.defn
class ReviewProbe:
    @workflow.run
    async def run(self, queue: str) -> dict:
        return await workflow.execute_activity(
            "review-probe",
            task_queue=queue,
            heartbeat_timeout=timedelta(seconds=3),
            start_to_close_timeout=timedelta(seconds=30),
            retry_policy=RetryPolicy(
                initial_interval=timedelta(milliseconds=250), maximum_attempts=2
            ),
            cancellation_type=workflow.ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
        )


def publish(path: Path, document: dict) -> None:
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(document))
    temporary.replace(path)


async def run_device(address: str, queue: str, device: str, directory: str) -> None:
    root = Path(directory)

    @activity.defn(name="review-probe")
    async def review() -> dict:
        info = activity.info()
        if device == "a":
            activity.heartbeat("checkpoint-from-a")
        key = f"{info.workflow_id}-{device}"
        observation = {
            "attempt": info.attempt,
            "device": device,
            "priorHeartbeat": list(info.heartbeat_details),
        }
        publish(
            root / (key + ".json"),
            {**observation, "token": base64.b64encode(info.task_token).decode("ascii")},
        )
        try:
            while not (root / (key + ".finish")).exists():
                if device == "b":
                    activity.heartbeat("waiting-for-probe")
                await asyncio.sleep(0.1)
        except asyncio.CancelledError:
            (root / (key + ".cancelled")).touch()
            raise
        return observation

    client = await Client.connect(address, identity=f"fixture-device-{device}")
    await Worker(
        client,
        task_queue=queue,
        activities=[review],
        max_heartbeat_throttle_interval=timedelta(milliseconds=200),
        default_heartbeat_throttle_interval=timedelta(milliseconds=200),
    ).run()


async def wait_for(predicate, timeout: float = 20):
    async with asyncio.timeout(timeout):
        while True:
            if value := await predicate():
                return value
            await asyncio.sleep(0.1)


async def read_observation(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


async def reject_completion(client: Client, observation: dict) -> None:
    token = base64.b64decode(observation["token"])
    try:
        await client.get_async_activity_handle(task_token=token).complete(
            {"invalid": True}
        )
    except RPCError as error:
        assert error.status == RPCStatusCode.NOT_FOUND, str(error)
    else:
        raise AssertionError("Temporal accepted a stale attempt token")


async def verify(client: Client, queue: str, root: Path) -> None:
    workers = []

    async def launch(device: str):
        worker = await asyncio.create_subprocess_exec(
            sys.executable,
            str(Path(__file__).resolve()),
            "device",
            client.service_client.config.target_host,
            queue,
            device,
            str(root),
        )
        workers.append(worker)
        return worker

    async def submit(identifier: str):
        return await client.start_workflow(
            ReviewProbe.run,
            queue,
            id=identifier,
            task_queue="workflows",
            id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
        )

    try:
        original = await launch("a")
        first = await submit("failover")
        old = await wait_for(lambda: read_observation(root / "failover-a.json"))
        assert old["attempt"] == 1 and old["device"] == "a", old

        async def heartbeat_recorded():
            details = (await first.describe()).raw_description.pending_activities
            return len(details) == 1 and details[0].HasField("last_heartbeat_time")

        await wait_for(heartbeat_recorded)
        original.kill()
        await original.wait()
        await launch("b")

        replacement = await wait_for(lambda: read_observation(root / "failover-b.json"))
        assert replacement["attempt"] == 2 and replacement["device"] == "b", replacement
        assert replacement["priorHeartbeat"] == ["checkpoint-from-a"], replacement
        await reject_completion(client, old)
        (root / "failover-b.finish").touch()
        assert await asyncio.wait_for(first.result(), timeout=15) == {
            "attempt": 2,
            "device": "b",
            "priorHeartbeat": ["checkpoint-from-a"],
        }
        await reject_completion(client, replacement)
        try:
            await submit("failover")
        except WorkflowAlreadyStartedError:
            pass
        else:
            raise AssertionError("Temporal accepted a duplicate completed workflow ID")
        print(
            "PASS heartbeats preserved through worker loss; stale and duplicate completions rejected"
        )

        cancelled = await submit("cancelled")
        await wait_for(lambda: read_observation(root / "cancelled-b.json"))
        await cancelled.cancel()
        try:
            await asyncio.wait_for(cancelled.result(), timeout=15)
        except WorkflowFailureError as error:
            assert isinstance(error.cause, CancelledError), str(error)
        else:
            raise AssertionError("Cancelled Temporal workflow completed normally")
        assert (root / "cancelled-b.cancelled").exists()
        print("PASS active activity observed workflow cancellation at a heartbeat")
    finally:
        for worker in workers:
            if worker.returncode is None:
                worker.kill()
            await worker.wait()


async def main(temporal: Path) -> None:
    with TemporaryDirectory(prefix="pika-temporal-") as directory:
        async with (
            await WorkflowEnvironment.start_local(
                dev_server_existing_path=str(temporal.resolve(strict=True)),
            ) as environment,
            Worker(environment.client, task_queue="workflows", workflows=[ReviewProbe]),
        ):
            await verify(environment.client, "reviews", Path(directory))


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    if sys.argv[1:2] == ["device"]:
        asyncio.run(run_device(*sys.argv[2:]))
    elif len(sys.argv) == 2:
        asyncio.run(main(Path(sys.argv[1])))
    else:
        sys.exit("Usage: python queue/verify-temporal.py /path/to/temporal")
