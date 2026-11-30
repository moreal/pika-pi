# Verify Hatchet worker failover

Run from the repository root on macOS or Linux with Node.js 22 or newer. The fixture uses POSIX process signals and a loopback network. The embedded engine uses TCP port 28243 for its API. The first run downloads the pinned sidecar from GitHub and initializes bundled PostgreSQL. Yarn needs registry access to install the pinned SDK and its dependencies.

```sh
nix develop
yarn --cwd hatchet install --immutable
yarn --cwd hatchet verify
```

The fixture uses Hatchet TypeScript SDK `1.49.1` and embedded engine `v0.120.24`. Each invocation starts with a fresh database. The SDK caches the engine under `~/.hatchet/embedded`. The fixture directs CLI profile registration to its per-run temporary directory. On completion or interruption, it stops the worker processes and engine and removes the temporary PostgreSQL data and profile.

The check submits two jobs and holds them on two one-slot worker processes with the same Device A ID. It sends `SIGKILL` to one worker and `SIGSTOP` to the other. A two-slot worker on Device B must start both jobs with the same run and task IDs and retry count 1.

The fixture holds Device B's replacement for the paused job while it resumes the original worker. The dispatcher must acknowledge the old completion RPC and the run must remain unfinished during the hold. After the replacement completes, both Hatchet run records must contain exactly the expected Device B output. A failed assertion exits nonzero.

Both Devices run on one host. The fixture verifies Hatchet's result selection through its API. The Rust service will need its own check for the transaction that authorizes an attempt to commit artifacts.

On macOS arm64 with Node.js 26.13.1, one run observed both Device B task starts 27,879 ms after the runner began signaling Device A. The interval includes Device B startup and the runner's polling for worker messages. The stale completion check and temporary directory cleanup passed in the same run.

## Run two reviews through Hatchet

Send one request to `node hatchet/review-bridge.cjs` on stdin. Each job uses its own `command` when supplied and the top-level `command` otherwise. Each command starts with an absolute executable path followed by its arguments. The bridge passes each job's `input` to its command as JSON on stdin. The command must write one JSON value to stdout and can write diagnostics to stderr.

```json
{
  "command": ["/bin/cat"],
  "jobs": [
    {"jobId": "review-1", "input": {"aspect": "correctness"}},
    {
      "jobId": "review-2",
      "input": {"aspect": "coverage"},
      "command": ["/usr/bin/env", "REVIEW_ENV=coverage", "/bin/cat"]
    }
  ]
}
```

The bridge registers two one-slot Hatchet worker processes under `device-a`. Each worker registers one review task, and the bridge submits both tasks after both workers are ready. The response is a JSON object with a `results` array in request order. Each entry comes from a completed Hatchet run and contains `jobId`, `deviceId`, `workerId`, `runId`, `taskId`, `attemptId`, `retryCount`, and `result`. The worker generates a fresh `attemptId` for each invocation. The bridge exits nonzero if a review fails.

The local service can set `completionDirectory` to an existing absolute path owned by the service user with no group or other access. The bridge then accepts one or two jobs. Each job can specify `slot` as 1 or 2 to keep its worker ID across retries. Slots must be distinct and default to request order. Each worker atomically publishes its successful `<jobId>.json` before acknowledging completion to Hatchet. The file contains the same object as its `results` entry. For a terminal reviewer failure, the bridge publishes `jobId`, available worker and run identifiers, and `error.message`. An interrupted review remains eligible for redispatch. The final response includes successful `results` in request order and includes `errors` when any reviewer failed.

Pass the sandbox launcher as `command` when running a Pi review. The runner must handle `SIGTERM` and clean up its child processes. The worker sends that signal on cancellation or after 125 seconds and waits for the runner to exit. Each bridge invocation starts a fresh Hatchet database, so repeating a request can dispatch new Hatchet runs with the same logical job IDs.
