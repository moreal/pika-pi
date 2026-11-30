# Device worker daemon

Run `nix build .#device` for the daemon. The [NixOS module](../nix/README.md)
generates its Linux sandbox profiles and supplies the initial enrollment
token through systemd. The daemon connects to Central over HTTPS, saves its
credential under `STATE_DIRECTORY`, and requests work for each configured slot.
Run `pika-pi-device --enroll-only` to save the Device credential and exit
before starting any workers. This mode needs the Central origin, Device ID,
state directory, and enrollment token. The regular daemon reuses that
credential when started with the same state directory.

Each profile supplies a fixed command and arguments. A Central job supplies
the input artifact as JSON with `artifact.content_base64` and `artifact.sha256`.
The daemon verifies the digest and accepts up to 1 MiB of decoded input. The
runner reads the staged, read-only file at `PIKA_SANDBOX_INPUT`, works in its
private scratch directory, and writes a single JSON object to stdout. The
daemon accepts up to 256 KiB of stdout and sends the validated object as the
attempt result. It interrupts the attempt when Central rejects renewal, its
confirmed lease expires, or the profile deadline passes.

The Device saves a cleanup receipt when it has evidence that an attempt's
sandbox stopped and its working directory was removed. The receipt includes
the original lease generation. The daemon retries delivery in the
background after a disconnect or restart. Central preserves the first
confirmation time when delivery is repeated.

For macOS, point `PIKA_DEVICE_PROFILES_FILE` at a JSON object keyed by
profile ID. Each entry has an `argv` array starting with an absolute command
path, optional `runtimeDirs` and `runtimeFiles`, and optional `timeoutMs`.
Set `PIKA_CENTRAL_URL`, `PIKA_DEVICE_ID`, and `STATE_DIRECTORY`. For first
enrollment, set `PIKA_ENROLLMENT_TOKEN_FILE` to the file containing the grant
token. The trusted runtime files and directories are opened in the macOS
sandbox policy. Linux uses `runtimePathsFile` generated from the profile's
Nix closure by the NixOS module.

Linux profiles may declare `resources` with `cpuPercent`, `memoryBytes` and
`maxProcesses`. The daemon verifies bounded profiles before enrolling or
claiming jobs. Each bounded attempt runs in its own cgroup. Cleanup is
reported after the group and launcher stop and the private workspace is
removed. The NixOS module configures systemd delegation. Standalone
deployments must provide a delegated `PIKA_CGROUP_ROOT`.
[Device resource settings](../nix/README.md#device)

On macOS, the [Lima VZ Device](../nix/README.md#macos-device-vm) provides both
service-wide and per-attempt cgroup limits inside a Linux guest.

### Worker capabilities

After the sandbox startup probes pass, each worker advertises capabilities for
each profile it can run. Central matches a job's requirements against the
advertised capabilities of that exact profile and applies the Device grant.
The daemon advertises `sandbox.bubblewrap` on Linux and `sandbox.seatbelt` on
macOS. Profiles also advertise `model.broker` when configured and `limit.cpu`,
`limit.memory`, or `limit.processes` for configured and verified cgroup controls.
A metered profile can enable `review.session` with `"reviewSession": true`.
For a runtime that handles durable review waits, also set `"reviewWait": true`
to advertise `review.wait`.
A metered reviewer can set `"reviewTranscript": true` to advertise
`review.transcript`. When Central requests that capability, the Device saves
the supported conversation for a successful review or a failed review command
while the lease is active. Patch reviews retain instructions and completed
plain-text replies. Snapshot-only reviews retain the user's instructions.
Tool activity remains in the review attempt metadata.
Set `"reviewSnapshotOnly": true` on a compatible profile to advertise
`review.snapshot-only`. The packaged Pi review profiles enable this capability.
A compatible orchestrator can set `"reviewGroundedSynthesis": true` to
advertise `review.grounded-synthesis`.

Add names such as `toolchain.rust` to a profile's `capabilities` array to declare
additional runtime tools. In NixOS the array is
`services.pika-pi.device.profiles.<profile>.capabilities`. Use `toolchain.` names
for tools included in that profile's runtime closure. Each profile may advertise
up to 32 distinct labels, including built-ins. [Central job and claim API](../central/README.md)

Run `node --test device/lease.test.mjs` for lease handling. To exercise the
real daemon, use `node device/verify.mjs <Central-origin> <admin-token-file>`
against a temporary Central database. On Linux, supply the packaged daemon
path in `PIKA_TEST_DEVICE`, a Nix Bash path in `PIKA_TEST_WORKER`, and Bash's
closure list path in `PIKA_TEST_WORKER_CLOSURE`.
Set `PIKA_TEST_DEVICE_RESOURCES=1` and run the verifier in a delegated Linux
cgroup to check resource-limited claims and cancellation.

Run `nix develop --command node --test device/sandbox-boundary.test.mjs` on a
macOS or Linux Device host with its sandbox available. The test checks private
scratch directories, verified read-only inputs, rejection of malformed output,
and denial of access to unrelated host files, TCP listeners, and service sockets.
It stops a running worker and checks that its permitted descendants are gone.

## Runtime checkpoints

Set `"runtimeCheckpoint": true` on a standalone Device profile, or set
`services.pika-pi.device.profiles.<profile>.runtimeCheckpoint = true`
in NixOS. The profile advertises `runtime.checkpoint`, and a Central job
must require that capability to use the framed runner. A checkpoint profile
needs its own entry when the profile catalog also uses the model broker.

The runner reads a `checkpoint-hello` frame from stdin, then sends one
`checkpoint-load` frame with a versioned `format` on stdout. The host replies
with a `checkpoint` frame containing `snapshot`, which is null on the initial
attempt or when no retained snapshot is available. To save, send a
`checkpoint-save` frame with the same `format`, increasing `sequence`,
`sha256`, and `bodyBase64`. Wait for `checkpoint-saved` before relying on the
save. Each frame, including the final JSON result, is a UTF-8 JSON object
followed by a newline. [Pipe framing](../pi-runtime/model-pipe.mjs)

Deploy the same runner and compatible tools on each Device assigned to the
profile. Choose a format that identifies the compatible runtime and state
schema. Persist stable IDs for external operations and use replay-safe
operations or reconcile ambiguous effects on recovery. Central stores opaque
snapshots for 24 hours, so runners should handle missing state according to
their retry policy. [Central checkpoint API](../central/README.md#device-runtime-checkpoints)

On macOS, run the handoff verifier with Node 24 or newer, the pinned Pi Durable
dependencies, and a disposable Central configured with a short lease. Pass
the same database URL file used to start that Central instance. If your Node
binary relies on Homebrew library symlinks, set `PIKA_TEST_CHECKPOINT_NODE` to
the path of a standalone Node binary for the Seatbelt worker. Set
`PIKA_TEST_DEVICE` to exercise a packaged daemon.

```sh
node device/verify-runtime-checkpoint.mjs "$origin" "$admin_token_file" \
  "$evaluation/node_modules" "$database_url_file"
```

[Pinned dependency installation](../pi-runtime/README.md#pi-durable-170-복구-검증)

## Pi review profiles

On NixOS enable `services.pika-pi.device.piReviewProfiles = [ "orchestrator" "correctness" "tests" ];`
and grant the selected profiles to one or more Devices in Central. These profiles use the
pinned Pi SDK and require a [metered provider](#metered-provider).
Test Devices can set `services.pika-pi.device.allowFixtureReviews = true`
to allow deterministic responses without a provider. Each
result includes the declared Git revision, verified input digest, Pi session ID,
tool execution and evidence. The caller supplies the revision and corresponding
patch.

When the supplied revision resolves in the submitter's Git worktree,
`pika-pi review submit` also uploads the committed tree as a source snapshot.
Central stores it by SHA-256. Each assigned reviewer gets a separate read-only
copy, and metered reviewers can list and read committed files with
`read_source`. Uncommitted changes and untracked files stay in the worktree.
Snapshot manifests are limited to 32 MiB and use UTF-8 repository paths.

Packaged NixOS review profiles include host timings for input verification,
workspace creation and writing the read-only input file. For a standalone
profile, set `"deviceTimings": true` to include those timings in attempt
results. Central adds them to the review trace as children of the Device
attempt.

Set `PIKA_CENTRAL_URL` and `PIKA_ADMIN_TOKEN_FILE` when using the Central CLI.
Submit a review once and use its stable ID to read the planner, reviewers,
synthesis and findings. Use `device-review` for individual reviewer jobs.

```sh
pika-pi review submit my-project "$revision" changes.patch 'Check the save behavior.' review-001
pika-pi review status review-001
```

`device/verify-review.mjs` checks the packaged CLI and Device against a temporary
Central database. Its arguments are the Central origin, admin token file and a
JSON file mapping `pika-pi`, `device`, `orchestrator`, `correctness`, and
`tests` to their Nix output paths.

To exercise the alternative from the [example catalog](../nix/review-swarms.example.toml),
start the test Central with that file in `PIKA_REVIEW_SWARM_CONFIG_FILE`, then
pass the workflow name and the expected slot-to-profile assignments.

```sh
PIKA_TEST_SWARM_CONCURRENCY=2 node device/verify-review.mjs "$origin" "$admin_token_file" packages.json \
  release-check behavior=correctness regression-coverage=tests second-look=correctness
```

The verifier uses a disposable project and checks the slot names, the leased
profiles, distinct sessions, and deduplicated synthesis.

## Metered provider

On NixOS, set `services.pika-pi.device.modelConfigFile` to a JSON file and
`modelTokenFile` to a runtime secret file. The packaged Pi review profiles
then use the Device's model broker. A standalone Device can set
`PIKA_DEVICE_MODEL_CONFIG_FILE`, `PIKA_DEVICE_MODEL_TOKEN_FILE`, and
`"modelBroker": true` on the selected profile.

Use `sudo systemctl start pika-pi-device-model-check.service` to check the
model connection before queuing a review. Read the result with
`journalctl -u pika-pi-device-model-check.service`. For a standalone Device,
run `pika-pi-device --check-model` with the same model configuration and
token file. The check sends a short provider request, which may incur model
charges. It uses no project context or budget reservation.

### Prepare a ChatGPT subscription sign-in

The NixOS Device module installs `pika-pi-device-subscription`. For a
standalone Device, build the tool with `nix build .#device-subscription`.
Run it as the Device service account so Pi stores credentials in a private
directory on that host.

```sh
subscription_tool="$(command -v pika-pi-device-subscription)"
sudo -u pika-pi-device "$subscription_tool" login /var/lib/pika-pi-device/subscription
sudo -u pika-pi-device "$subscription_tool" status /var/lib/pika-pi-device/subscription
sudo -u pika-pi-device "$subscription_tool" probe /var/lib/pika-pi-device/subscription MODEL
```

Complete the browser prompt from a private terminal. Replace `MODEL` with a
model from the OpenAI Codex catalog for your Pi release. The probe makes a
short model request that uses the subscription's allowance. Use `logout` with the
same directory to remove the stored credential. The command prepares a
local Pi sign-in. To use it for reviews, configure the Device's
`modelConfigFile` with the Codex Responses endpoint and explicitly list the
projects whose operators can use the subscription.
Grant this Device access to the same projects when registering it so Central
assigns it only work it can run.

```json
{
  "auth": "pi-codex",
  "endpoint": "https://chatgpt.com/backend-api/codex/responses",
  "provider": "openai-codex",
  "id": "gpt-6.2-sol",
  "version": "subscription",
  "contextWindow": 128000,
  "maxTokens": 4096,
  "allowedProjects": ["app"]
}
```

Enable `services.pika-pi.device.modelSubscription` and leave
`modelTokenFile` unset. A standalone Device instead sets
`PIKA_DEVICE_SUBSCRIPTION_DIR` to the private sign-in directory. Register the
model and version in the project's model settings so review calls can keep
the same Central reservations and usage records. Provider limits still apply
to the account's subscription. The project executor can use its own
[Pi subscription sign-in](../nix/README.md#project-executor).

Metered reviewers read the supplied diff and submit structured findings.
The runtime checks each finding against the quoted line in the artifact.
The [model observability setup](../observability/README.md) collects and
displays latency and output speed from the Device's provider connection.

For Central review workflows, the broker can replay a settled model response
from an earlier lease generation. It matches the model configuration, call
order, and request content. A hit replays the response through the assigned
sandbox so the review tools can rebuild their local state. The broker skips
a new provider call and budget reservation for that response. Review tools
read immutable inputs and keep their intermediate state inside the sandbox.

```json
{
  "endpoint": "https://provider.example.org/v1/chat/completions",
  "provider": "example-provider",
  "id": "chosen-model",
  "version": "rates-1",
  "contextWindow": 8192,
  "maxTokens": 512
}
```

Register the same provider, model, and rate version in
[Central](../central/README.md#model-usage-and-project-budgets). The Device
reserves the estimated input and maximum output before opening the provider
stream. The Device process owns the HTTPS connections and reads both credentials.
The sandbox receives the model descriptor and response bytes over standard
input. When a reservation exceeds the available project budget, the Device
reports `model_budget_exceeded` and releases its slot. Central holds the
job until the required reservation can fit, then runs a fresh attempt under
the same job ID. The Device settles the provider's reported tokens
against the lease, and keeps pending settlement records in its state directory
for replay before another metered request.
