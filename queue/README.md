# Queue contract

Central uses the PostgreSQL implementation of `Queue`. Central checks project
access, worker capabilities, and capacity before leasing a job. The result path
uses the active lease generation to authorize writes. Lease transitions and
application data can share the same PostgreSQL transaction.

For weighted admission, serialize the capacity check and
`claim_with_resources` across competing claimers. The queue stores the selected
profile's reservation with its attempt. `occupied_resources` counts active
leases and expired or cancelled attempts awaiting cleanup. It returns
`None` while one of those attempts lacks a recorded reservation.

| Engine | Recovery and result behavior verified |
| --- | --- |
| PostgreSQL | Workers compete for leases. An expired lease can be reassigned with a higher generation. Late results from the old generation are rejected. An identical retry of an accepted completion returns the original result. The test also exercises cancellation and lease capacity. |
| Hatchet | Two jobs move to a second Device when the first Device's workers are killed or paused. Hatchet acknowledges a late completion RPC from the original worker while the replacement is running. Both final results come from the replacement. [Hatchet fixture](../hatchet/README.md) |
| Temporal | An Activity retries after a worker is killed and its heartbeat expires. The replacement receives the saved heartbeat details. Old and already completed Activity task tokens are rejected. The test also verifies cancellation at a heartbeat and duplicate Workflow ID rejection with `REJECT_DUPLICATE`. [Activity failure detection](https://docs.temporal.io/encyclopedia/detecting-activity-failures) |

An adapter for Hatchet or Temporal would need to map engine attempts to the
application's Device authorization and artifact writes. Engine result handling
does not authorize writes to pika-pi's database. Pi Durable separately handles
agent execution checkpoints.

## Verify PostgreSQL

Set `PIKA_QUEUE_TEST_DATABASE` to an empty disposable PostgreSQL database,
then run the integration tests.

```sh
cargo test --locked --manifest-path queue/Cargo.toml --test postgres -- --ignored --test-threads=1
```

## Verify Temporal

Install [Temporal CLI 1.9.1](https://github.com/temporalio/cli/releases/tag/v1.9.1)
and use Python with the pinned SDK in an isolated environment.

```sh
python -m pip install temporalio==1.33.0
python queue/verify-temporal.py "$(command -v temporal)"
```

The fixture starts a fresh loopback development server and two local worker
processes. The development server uses in-memory persistence. This exercises
worker loss while the server stays up. It does not test server restart or
production database configuration.
