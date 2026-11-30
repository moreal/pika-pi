# pika-pi service

The Rust command stores a run in SQLite and advances one persisted phase per invocation. A Pi orchestrator requests two reviews. Embedded Hatchet dispatches them to two workers on one logical Device. Each worker reads a hash-checked copy of the patch inside a macOS sandbox. A new Pi orchestrator turn receives both reports and commits the final review.

Run from the repository root on macOS. Use a standalone Node.js 22.19+ binary, Pi SDK 1.7.0, Rust, and the system sqlite3. Invoke the verifier with that binary. The sandbox grants read access to the declared runtime and SDK directories, so a Homebrew Node linked to other packages can fail at startup. Run from an environment that permits applying a macOS sandbox policy.

```sh
nix develop
yarn --cwd pi-runtime install --immutable
yarn --cwd hatchet install --immutable
cargo build --locked --manifest-path service/Cargo.toml
node service/verify.mjs /absolute/path/to/pi-coding-agent
```

The verifier builds the input from an actual Rust source file and checks the two distinct worker IDs, genuine Pi tool events, persisted results across Rust process invocations, and final evidence. The verifier represents the source as an addition against an empty file. The provider is deterministic and uses no external model endpoint.

The Rust command accepts `submit DATABASE RUN_ID REVISION PATCH_SHA256 PROMPT`, `status DATABASE RUN_ID`, and `advance DATABASE RUN_ID`. The service operator supplies the absolute launcher argument arrays as JSON in `PIKA_ORCHESTRATOR`, `PIKA_WORKER`, and `PIKA_HATCHET`. See the verifier for a concrete configuration. These are trusted launch settings. Use one advancing process per run.

The embedded engine and Device membership exist for this invocation. The Rust phase checkpoint survives normal process exits. A crash before the dispatch checkpoint can redo review work. Production scheduling, arbitrary checkpoint replay, standalone sandbox parity across operating systems, and live model usage accounting remain outside this integration proof.

## Browser task interface with Nix environments

The local Rust service serves the SolidJS build and accepts Git patch reviews through its JSON API. It stores each submitted patch and run in the supplied state directory. Startup picks up phases saved before the previous service process exited. The interface uses a deterministic review fixture that reports concrete changed lines and checks for tests in the supplied patch.

From the repository root, enter the pinned development shell with `nix develop`. It provides Node.js 24, Yarn 4, Rust, Git, and SQLite. The Pi runtime, Hatchet, and web each use a Yarn lockfile and the `pnpm` node linker.

Build the three role outputs independently from the repository root. The flake ships a launcher manifest for each role. Nix builds the Pi runtime from its Yarn lockfile using a hash-pinned offline cache. After changing Pi runtime dependencies, update the cache hash in `flake.nix` along with `pi-runtime/yarn.lock`. The service grants the sandbox read access to the selected output's transitive Nix store paths. It does not grant access to the whole Nix store.

```sh
orchestrator=$(nix build --no-link --print-out-paths .#orchestrator)
correctness=$(nix build --no-link --print-out-paths .#correctness)
tests=$(nix build --no-link --print-out-paths .#tests)
yarn --cwd hatchet install --immutable
yarn --cwd web install --immutable
yarn --cwd web build
cargo build --locked --manifest-path service/Cargo.toml

state=$(mktemp -d)
node service/nix-profiles.mjs "$orchestrator" "$correctness" "$tests" > "$state/profiles.json"
PIKA_PROJECT_ROOT="$PWD" PIKA_BOOTSTRAP_SOURCE=domain/src/lib.rs \
  service/target/debug/pika-pi-service serve \
  127.0.0.1:8765 "$state" "$PWD/web/dist" "$state/profiles.json"
```

Open http://127.0.0.1:8765 or run `node service/verify-web.mjs` to submit the repository's Rust domain patch and check the result. Use the same state directory when restarting. Keep the three Nix outputs rooted for servers that must survive Nix garbage collection. The server is loopback-only, uses local state and an embedded Hatchet engine, and requires macOS sandbox policy support.

The patch review swarm saves each finished reviewer independently. After a
restart, the service reuses saved reviewer results and sends only unfinished
slots to Hatchet under their original job IDs. New runs are scoped to the
configured project. Task event replay includes
`review_progress` events with completed and failed reviewer counts. If one
reviewer fails, the lead still receives the successful report and the failed
profile. Run `node service/verify-review-recovery.mjs` after building the service
to verify recovery after a real service process kill. Set
`PIKA_TEST_HATCHET_BRIDGE` to the absolute path of `hatchet/review-bridge.cjs`
to run the same check through the embedded engine.

Use **Refine issue** on a saved issue to generate a requirements draft from the issue and optional context. The deterministic Pi fixture runs inside the orchestrator sandbox. Drafts and edits remain separate from the original issue. Adopting a draft creates a requirements version and a submitted run stores a snapshot of that version. The fixture uses the submitted context and has no repository access.


**Review patch** accepts natural-language review instructions at `/runs/new`. The service captures tracked changes against Git HEAD, the latest commit patch when the worktree is clean, or the configured bootstrap source when the repository has no commits. The agent receives a staged snapshot rather than access to the host repository. Patch reviews use the deterministic review workflow.

A saved session has its own page. New sessions keep bounded tool input and output alongside the visible conversation, session span, and tool spans. Delegated reviewers share the run trace and link back to the corresponding delegation span. These spans are stored locally. Earlier recordings retain their original level of detail.

### Run at login on macOS

Install the packaged LaunchAgent from the repository root. Run these commands as
the logged-in user. The service listens at `http://127.0.0.1:8765` and continues
running when you close the submitting terminal.

```sh
root="$HOME/Library/Application Support/pika-pi"
state="$root/project"
codex_home="$root/codex"
label=dev.moreal.pika-pi-project-service
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"

install -d -m 700 "$state" "$codex_home"
mkdir -p "$HOME/Library/LaunchAgents"
nix build .#project-service --out-link "$state/service"
nix build .#web --out-link "$state/web"
if [ ! -e "$plist" ]; then
  install -m 600 "$state/service/share/pika-pi/pika-pi-project-service.plist" "$plist"
fi
if [ ! -e "$state/profiles.json" ]; then
  (umask 077 && printf '{}\n' > "$state/profiles.json")
fi
```

Edit the installed plist before loading it. Replace `/Users/you` with your
absolute home directory in every path. Keep the Nix output links while the
service uses them so garbage collection retains the packages.

Set `PIKA_PROJECT_ROOT` to the clean Git checkout you authorize the service to
update and set `PIKA_PROJECT_ID` to its project ID. For implementation tasks,
set `PIKA_CODEX_EXECUTABLE` to an absolute path to Codex CLI 0.172.0 or later,
`PIKA_IMPLEMENTATION_MODEL` to `gpt-6.2-sol`, and `CODEX_HOME` to the private,
authenticated Codex directory. Keep the checkout, state, and Codex home in
separate runtime directories. For Central-assigned work, include the gateway
settings and credential file paths. Keep credential values in the files
outside the Nix store. [Model gateway settings](#model-gateway-for-central-assigned-tasks)

The service uses the checkout's Git identity and signing settings. For signed
commits, make the signing key available in the login session that runs the service.

An empty profiles file is sufficient for implementation tasks. For local Pi
patch reviews and issue refinement, follow the profile generation example above.
Build each role with a persistent `--out-link` and keep the Node.js runtime and
Hatchet bridge referenced by the profiles available. For Central review
snapshots, keep a persistent `--out-link` to `.#pika-pi` and set
`PIKA_REVIEW_SNAPSHOT_EXECUTABLE` to its `bin/pika-pi-review-snapshot` path.

```sh
plutil -lint "$plist"
launchctl bootstrap "$domain" "$plist"
launchctl print "$domain/$label"
```

Use `launchctl bootout "$domain/$label"` to stop the service for the session.
After editing the plist or updating its package links, load it again with
`launchctl bootstrap "$domain" "$plist"`. To remove the LaunchAgent, stop it
and remove the plist. Keep the state directory to retain tasks and results.

From the repository root, run the integration verifier with Node.js and
Python 3. It uses a temporary LaunchAgent and a fixture Git checkout.

```sh
cli=$(nix build --no-link --print-out-paths .#pika-pi)
node service/verify-launch-agent.mjs \
  "$state/service/bin/pika-pi-service" "$cli/bin/pika-pi" "$state/web" \
  "$state/service/share/pika-pi/pika-pi-project-service.plist"
```

### Implement an issue

Configure `PIKA_PROJECT_ROOT` as the clean Git worktree that pika-pi can update.
It must have a baseline commit. Keep the service state directory outside that
worktree.

Set `PIKA_PROJECT_IMPLEMENTATION_BACKEND=pi` or use `implementationBackend = "pi"`
in the NixOS module. The service package supplies the Pi runtime and its sandbox
closure. Configure the Responses model gateway with a provider URL, exact model
ID, and private credential files. Central assignments reserve and settle usage
through Central. Local-only requests use the same provider connection directly
through the project service. Accepted Pi runs keep their selected backend and
model across restarts.

The Pi project operator resumes the same project conversation after a restart
and on later issues. The local service stores its private checkpoint separately
from run output. It saves the checkpoint in the same transaction as the
operator's accepted decision. Each model attempt still has its own session ID in
the run timeline and model usage records.
The live conversation keeps recent turns intact. When it reaches its storage
or model context limit, it condenses older turns to their recorded decisions.

On Linux the Pi implementation and review roles also have a sandboxed shell.
On macOS those roles use file tools, and reviewers receive the staged diff as a
read-only file. Required checks still run separately under the verification policy.

#### Pi project role profiles

Use `projectPiProfilesFile` in the NixOS module or set
`PIKA_PROJECT_PI_PROFILES_FILE` to the trusted TOML file. A project can further
configure its roles under `projectService.roles` in `.pika-pi/config.toml` at the
task's Git revision. The trusted file uses the same settings under `roles`.
Catalog paths are relative to the TOML file. A project catalog entry can supply
its own tracked `SKILL.md`. A role can retain trusted skills already assigned to
it. An explicit `skills = []` clears the selection.

New runs give the operator the bundled `operate-project` skill when the
role has Read and no explicit skill list. The project or operator can replace
that default with a skill list. Runs already pinned to a policy resume with
that policy. Central task group planning uses the bundled `plan-implementation`
skill with the existing planning tool.

```toml
[skills]
change-review = "skills/change-review/SKILL.md"

[projectService.roles.operator]
tools = ["read"]
skills = ["change-review"]
instructions = "Delegate with a concrete scope and a verification step."

[projectService.roles.implementation]
tools = ["read", "edit", "bash"]
timeoutMs = 120000

[projectService.roles.implementation.resources]
cpuPercent = 50
memoryBytes = 402653184
maxProcesses = 32

[projectService.roles.reviewer]
workspace = "read-only"
network = "none"
```

The service resolves all roles before calling the model. Project policy can
reduce tools, workspace access, time, and resource limits. It rejects unknown
roles, unsafe Git paths, and settings that would widen permissions. Each run
pins a digest of its effective role policy. A policy change requires a new run.

With the Pi implementation backend selected, an individual implementation task
can choose skills for each project role. For example, submit a task with no
operator skills and select `change-review` for the implementation worker.

```sh
pika-pi task submit local instructions.md change-settings \
  --skills=operator: \
  --skills=implementation:change-review
```

The same flags work with `task --central submit` for an implementation task.
The API request carries `"skills": {"operator": [], "implementation": ["change-review"]}`.
Omit a role to use its configured defaults. An empty array clears that role's
selection. Each role can select up to 16 distinct names. The project service
resolves project skills from the pinned Git revision and allows trusted skills
only when granted to that role. Selecting skills leaves tool and sandbox grants
under the existing role policy.
The `reviewer` selection applies to local project review sessions. A linked
Central review still uses its Device profiles, and standalone review submissions
reject project role selections.

Use `--sandbox` to narrow a Pi implementation task's role policies through
the local service or Central.

```sh
pika-pi task submit local instructions.md change-settings \
  --sandbox='{"implementation":{"resources":{"cpuPercent":40},"timeoutMs":180000}}'
```

The request stores a `sandbox` object keyed by `operator`, `implementation`,
or `reviewer`. Each role can restrict `tools`, `workspace`, `network`,
`webOrigins`, `toolchains`, `timeoutMs`, and `resources`. Omitted fields
inherit the trusted and pinned project policy. Empty tool, origin, and
toolchain arrays remove those grants. The service checks restrictions before
starting the model and persists the request and effective policy across
restarts. Central only assigns restricted work to connectors and services
that support the policy. A linked Device review retains its own sandbox.

External network access defaults to `none`. To grant an implementation role
access to an HTTPS service, configure these settings in the trusted role file.

```toml
[roles.implementation]
tools = ["read", "edit", "bash", "webfetch"]
network = "allowlisted"
webOrigins = ["https://docs.example.com", "https://packages.example.com"]
```

The pinned project can narrow `webOrigins` to a subset or set
`network = "none"`. A role with WebFetch and a role with Bash use the same
per-attempt HTTPS policy. For Bash on Linux, use the packaged `curl` tool
with the private socket exposed to the attempt.

```sh
curl --fail --silent --show-error --unix-socket "$PIKA_EGRESS_SOCKET" \
  --get --data-urlencode 'url=https://docs.example.com/guide' \
  http://pika/v1/fetch
```

The broker supports HTTPS GET with a bounded text response. It checks exact
origins, requires public DNS addresses, validates TLS, and rejects redirects.
Direct connections from tools and their child processes stay disabled.
The macOS project backend supports WebFetch and disables the Bash tool.

On Linux, register extra packages in the NixOS module before assigning them
to a role.

```nix
services.pika-pi.project-service.projectPiToolchains = {
  rust = [ pkgs.cargo pkgs.rustc ];
  frontend = [ pkgs.nodejs_24 ];
};
```

Set `toolchains = ["rust", "frontend"]` under a trusted role that has Bash.
The pinned project role can set `toolchains = ["rust"]` to select a subset
or `toolchains = []` to clear it. Each attempt mounts only the extra
toolchains selected for its role as read-only Nix store paths. The effective
policy pins their package closures for the life of a run.

Enable `projectPiResourceLimits = true` for per-attempt Linux CPU, memory, and
process limits. The service keeps its systemd unit-wide limits as well. The
macOS backend rejects numeric resource limits for project Pi roles.

The default `codex` backend requires `PIKA_CODEX_EXECUTABLE` to point to native
Codex CLI 0.172.0 or later and `PIKA_IMPLEMENTATION_MODEL=gpt-6.2-sol`. Local-only
Codex tasks use the configured Codex authentication.

**Run issue** submits implementation work against the baseline. The project
operator can request clarification before delegating. Each new delegation
records the scope, evidence to report, and verification procedure. The
implementer edits a private checkout and reports its findings and actual check
results. Two independent reviewers inspect the same candidate patch and brief
in separate read-only checkouts. The project's operator history shows the brief.
After both reviews approve the patch and all configured required checks pass,
the service creates a local commit on the saved branch and records its SHA.
A moved baseline, dirty target, rejected review, or failed required check stops
application. If signing fails, the reviewed patch
remains staged and the run reports the error. Inspect the diff, review
decisions, verification attempts, and sessions in **Implementation run**.

Codex tools run with a named sandbox policy. The operator and reviewers
can read their own checkouts. The implementation worker can also edit its
checkout, with read-only Git and Codex metadata. Each attempt gets its own
tool home and temporary files. Direct tool networking and inherited service
environment variables are disabled. Keep Codex authentication outside the
agent work directory. Use platform tools or tools packaged in the Nix store.
On macOS, verify the policy with the real CLI and a fake model on loopback
after building the service.

```sh
python3 service/verify-agent-permissions.py service/target/debug/pika-pi-service "$(command -v codex)"
```

Add `--metered` to run the same four agent roles through the model gateway.
The fixture checks that each Codex tool round trip reserves and settles usage.

The project operator, implementation worker, and each local reviewer have a
separate execution deadline and a 16 MiB limit on stdout and on the final
response file. Set
`PIKA_IMPLEMENTATION_AGENT_TIMEOUT_MS` to a whole number between 1 and 86400000.
The default is 1800000 milliseconds (30 minutes). The supervisor cleans up the
child process group before the service records a limit failure. On Linux it
also reaps adopted descendants in other process groups. [NixOS cgroup settings](../nix/README.md#local-project-service)

Set `PIKA_IMPLEMENTATION_CHECKS` on the service to a JSON array of required
checks. For example, a repository with a required manifest can use:

```sh
export PIKA_IMPLEMENTATION_CHECKS='[{"id":"manifest","argv":["/usr/bin/grep","-q","edition","Cargo.toml"],"timeoutMs":2000}]'
```

Each check runs in its own private copy of the exact candidate tree. The service
records the base revision, candidate tree, patch digest, duration, and outcome.
A restart retains completed checks and retries an interrupted check in a fresh
copy. The service binds submitted tasks to the required check configuration.

Each completed attempt has a local JSON artifact containing the check result,
the policy used, and up to 16 KiB each of standard output and standard error.
The artifact indicates truncation and preserves binary output as Base64.
Open the download link in the local task detail or use
`pika-pi task verification-artifact <task-id> <sha256>`. The artifact digest
appears on the check in task status. Task events and telemetry carry check
metadata only.

For Central-assigned tasks the executor can transfer that same JSON to Central.
[Central verification artifact access](../central/README.md#implementation-tasks)

For a proof check, supply a `proof` object with `assumptions` and `properties`
as arrays of strings. Include at least one property. An unconditional proof
can use an empty assumptions array. Keep credentials in private runtime files.

Use absolute executables. On macOS a checker runs as a single sandboxed process.
On Linux set `PIKA_BWRAP` to the absolute Bubblewrap executable and set each
check's `runtimePaths` to the Nix store closure for its executable and tools.
Checks have a private home and temporary directory. Direct network access is
disabled.

### Model gateway for Central-assigned tasks

Central-assigned implementation tasks require a Responses gateway. The
project service supplies a loopback endpoint and a temporary credential to
each Codex operator, worker, or local reviewer invocation. The gateway
reserves model usage against the project budget in Central before sending
the request to the configured upstream provider. Local-only implementation
tasks continue to use `PIKA_IMPLEMENTATION_MODEL` and local authentication.

Write a JSON file with these fields. Use the same `executorId` as the
project's connector and the same `provider`, `model`, and `version` as the
rate registered in Central. `model` is the identifier sent to the upstream
provider. Use an HTTPS origin for `centralUrl` and an HTTPS endpoint ending
in `/v1/responses` at the root for `upstreamUrl`.

```json
{
  "centralUrl": "https://central.example.org",
  "executorId": "app-builder",
  "upstreamUrl": "https://provider.example.org/v1/responses",
  "provider": "example-provider",
  "model": "gpt-6.2-sol",
  "version": "rates-1",
  "contextWindow": 131072,
  "maxOutputTokens": 4096
}
```

`maxOutputTokens` must be at least 16 and at most `contextWindow`. Set both
for the configured model. The gateway applies `contextWindow` to the request
body byte count plus the maximum output tokens as a conservative bound. The
provider must accept streaming Responses requests and report usage on the
terminal SSE event for exact settlement.

The gateway accepts text inputs and Codex's local function and custom tools.
It rejects provider-hosted tools, external input references, and stored or
background responses. After a response ends, the project service records
settlement in its private state directory and retries it after restarts until
Central acknowledges it. Retries send usage and timing only.

Outside NixOS, set these variables on the project service to absolute file paths.

| Variable | File |
| --- | --- |
| `PIKA_IMPLEMENTATION_MODEL_GATEWAY_CONFIG_FILE` | Gateway JSON settings |
| `PIKA_IMPLEMENTATION_MODEL_GATEWAY_EXECUTOR_TOKEN_FILE` | Project executor token registered in Central |
| `PIKA_IMPLEMENTATION_MODEL_GATEWAY_UPSTREAM_TOKEN_FILE` | Upstream model provider bearer token |

See [NixOS gateway configuration](../nix/README.md#model-gateway-for-central-assigned-tasks)
for systemd credentials. See [Central model budgets](../central/README.md#model-usage-and-project-budgets)
for rates, budget waits, and settlement.

### Submit and follow tasks from the CLI

The local service represents the checkout named by `PIKA_PROJECT_ROOT`.
Set `PIKA_PROJECT_ID` on the service to name that project. The default ID is
`local`. Set `PIKA_SERVICE_URL` on the CLI if the service listens at an
address other than `http://127.0.0.1:8765`.

```sh
pika-pi task submit local instructions.md change-settings \
  --input=expected-settings.txt \
  --constraint='Keep the existing settings format' \
  --criterion='A failed write reaches the caller'
pika-pi task list --project=local --state=waiting
pika-pi task status task-change-settings
pika-pi task watch task-change-settings 0
pika-pi task answer task-change-settings "$question_id" answer.md
pika-pi task cancel task-change-settings
pika-pi task operator-session local
```

New implementation tasks begin in a read-only project operator turn. The
operator can ask a question or delegate a scope to the isolated implementation
worker. The service saves those decisions and their answers in a session
scoped to the configured project and checkout. Restarting the service with the
same database retains the conversation. A later task can use recent decisions
as context. The local run view and CLI show up to 24 recent turns.

Use `--issue=<id>` to attach a task to an existing issue and include its
accepted requirements. The service stores the Markdown outcome, constraints,
and criteria at acceptance. Repeating the same request ID and content
returns the same task. The CLI prints the ID returned by the service.

The CLI and browser use the local `/v1/tasks` endpoints for status,
answers, and cancellation. `task watch` prints persisted events as JSON
lines. During a brief service interruption it retries from the last printed
cursor. To reconnect after the command exits, pass that cursor to a new watch.
When work needs input, the task stores its question and reason. An answer
resumes the same task from its saved baseline. Once it finishes, its status
contains the verified commit and review results.

### Choose a named review swarm

Set `PIKA_IMPLEMENTATION_SWARM_CONFIG_FILE` on the project service to a TOML
file controlled by the service operator. This exposes the configured workflow
names to the operating agent for that checkout. For example:

```toml
[workflows.strict-review]
coordinator = "project-operator"
workers = [
  { slot = "correctness", agent = "correctness" },
  { slot = "tests", agent = "tests" },
  { slot = "independent-correctness", agent = "correctness" },
]
concurrency = 2
aggregation = "review-approvals"
```

The operating agent may select a workflow while delegating implementation.
Each named slot reviews the exact staged patch in a separate read-only
checkout. The service saves the plan, the result for each slot, and the session
and patch digest that produced it. Recovery reuses the saved plan and
completed results. Every configured slot must approve before required checks
and application proceed. Regular delegation uses the default correctness and
tests reviewers. Central reserves one execution slot per implementation task,
so its local reviewers run one at a time. Locally submitted tasks can run
reviewers up to the workflow's concurrency limit.

The task detail exposes the selected workflow, slots, and concurrency
before reviewer results arrive. An answer can invalidate the previous
decision, and the task detail then reflects the operating agent's new plan.

For a Central-connected project, set `remoteReview = true` in the workflow
and set `PIKA_REVIEW_SNAPSHOT_EXECUTABLE` to the absolute path of
`pika-pi-review-snapshot` from the CLI package. Allow that workflow name in
the project's Central executor configuration. The project service sends the
tracked files from the candidate's baseline commit and the candidate patch
to registered review Devices. Enable this for projects whose source can be
shared with those Devices.

The candidate waits for the linked review. A completed or partial review
supplies findings to the local approval reviewers. Failed or cancelled
reviews stop the task. Local approvals and required checks gate application.

### Recover interrupted work

Only one local service can own a state directory at a time. Use the task API
for operations on its database. When the service exits during implementation,
the supervisor ends the previous implementation and review process groups
before another service can reopen the queue. Recovery keeps the task ID. It
verifies the saved candidate against its base revision, digest, and result
tree, then reuses each completed independent review. If the service stopped
before saving a candidate, it starts that implementation attempt again in a
fresh private checkout. The legacy macOS patch-review launcher manages its own
detached sandbox processes.

Run `node service/verify-answers.mjs` after building the service and web
app to verify submission, cursor replay, cancellation, and recovery after
forcing the service process to exit during a review. The verifier uses a
temporary checkout and a deterministic runner.

### Central reviews on an issue

Set `PIKA_CENTRAL_URL` to the Central HTTPS origin, `PIKA_CENTRAL_PROJECT` to the
registered project ID and `PIKA_ADMIN_TOKEN_FILE` to a file readable by the
service. The issue page then offers **Start Central review**. The local service
captures the configured project's Git patch and its committed baseline and submits
them with the issue ID. The NixOS project-service module configures the snapshot
helper by default. For a manually started service, set `PIKA_REVIEW_SNAPSHOT_EXECUTABLE`
to the absolute path of `pika-pi-review-snapshot` from the CLI package.
Set `PIKA_CENTRAL_WEB_ALLOW_PATCH_ONLY=1` on a service with no snapshot helper
to explicitly enable patch-only submissions.
The issue shows its review history, stage attempts and findings. The browser
uses the local service and the Central credential stays on the server.
On first review submission, the service registers the project and issue in
Central if needed. Later submissions keep the issue fields edited in Central.
