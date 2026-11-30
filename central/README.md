# Central queue and Device API

Run `nix build .#central` to build `pika-pi-central`. On NixOS, import the
[Central module](../nix/README.md). For a local launch, set
`PIKA_DATABASE_URL_FILE` and `PIKA_ADMIN_TOKEN_FILE` to readable credential
files, then run `pika-pi-central`. The default address is `127.0.0.1:8765`.

## Browser workspace

Set `PIKA_OPERATOR_TOKEN_FILE` to a file containing a separate 32-byte
hexadecimal token and open `/workspace` through the Central HTTPS origin.
The Nix package includes the web build. When running a Cargo build locally,
build the frontend with `yarn --cwd web build` and set `PIKA_CENTRAL_WEB_ROOT`
to the absolute path of `web/dist`.

The operator role permits project and issue operations, discussion, and
issue-linked reviews. Device administration and direct job operations require
their existing credentials. In token mode, the browser keeps the operator token
in memory until sign-out or reload. Configure either an operator token or OpenID
Connect to enable the workspace.

Each project has a searchable issue list and a board grouped by status. Use
the status picker on a card or drag it to another column to move an issue.
Issue status and priority are independent of implementation and review task
states. Existing issues start
in Backlog with no priority. Search and filters apply before pagination, and
the project URL keeps the selected filters when opened again.

Open **Issue templates** in a project to share defaults for recurring work.
A template can contain a title, description, completion criteria, status, and
priority. Apply it from the new issue or sub-issue form, then edit the draft
before submitting. Changes to a template apply to future uses. Archived
templates are hidden from the composer and can be restored in the project.

Use **Link issue** in an issue's **Overview** to connect related issues or record
which issue blocks another. Search across projects to find the target. Both issues
show the relationship and the linked issue's current status.
The **Dependencies** filter narrows both the issue list and board. Open issues
show a blocker count while at least one predecessor is still open.

Use **Mark as duplicate** to close an issue and link it to an original issue
in the workspace. New work starts from the original. Existing tasks and
discussion remain on the duplicate, and both issues record the relationship
in Activity. Removing the designation restores the previous issue status.
When both issues have open work, link the original as a blocker of the
duplicate's open dependents before marking it.

Each issue's **Activity** shows comments, issue edits, relationship changes, and
recorded review and implementation progress in reverse chronological order.
Use **Comments** to read the discussion and **Links** to inspect relationship
changes. Task entries link to their own detail pages.
Older task and comment records remain visible. Field changes are recorded
starting with the Activity migration.

New issue creation, edits, and comments show the authenticated operator's
display name. Authentik names come from verified UserInfo claims. Actions with
shared credentials carry the corresponding token label. Author history starts
with this migration. The workspace account label is available
through `GET /v1/operator/profile`.

An Authentik operator can claim an unassigned issue with **Assign to me** and
release their own assignment with **Unassign me**. The list and board show
the current assignee, and Activity records each assignment change. **My issues**
collects open assignments across projects. Select **Include done and canceled
issues** to see closed assignments as well. Use **Dependencies** to show
only blocked assignments or issues with no open blockers. The filter applies
across all assigned projects before pagination.

Use **Follow issue** to receive personal notifications for new comments,
edits, and review or implementation state changes on that issue. Followers
and the assignee also receive a notification when the last open blocker
is resolved or its dependency is removed. In
**Notifications**, open a notification or use **Mark read** to clear it from
the unread list. **All notifications** includes items already read.
Following starts with new events. Signing in with Authentik enables the
personal subscriptions and unread history.

Open **Search workspace** or press `⌘K` / `Ctrl+K` to find projects and issues
across the workspace or jump to a workflow. Use an issue ID or `project/issue`
to find a specific record. Start with `>` to search quick actions only, such as
`> templates`, `> new issue`, or `> register device`. Project and issue actions use the current
page's context. Arrow keys move between results and Enter opens the selection.

Use **New issue** from the workspace sidebar. When you're working in a
project, its creation form opens directly. From workspace views such as
**My issues**, choose a project by name or ID first.

On the project list, select individual issues or choose **Select visible
issues**. Set a status, a priority, or both, then select **Apply to selected**.
The update is atomic. If any selected issue changed in another session,
the list refreshes so you can review the latest versions before selecting again.

**Work inbox** shows issue-linked implementation and review tasks across
projects. **Needs an answer** lists tasks with an unanswered operator question.
**Queued** shows tasks waiting to run. Links in **Devices and workers** open
that view for the project's reviews or implementations. With a project
selected, the queue shows the executor's connection state and review worker
capacity for the selected task type. Use **All tasks** to filter by project or
status and reopen a saved task. Search for a project by name or ID in the
**Project** filter, then select **Apply filters**.

### Authentik sign-in

Create a confidential OpenID Connect application and register the exact
redirect URI `https://pika.example.org/v1/operator/oidc/callback`. Assign
the `openid` and `profile` scope mappings and restrict the application to
the group you choose for Pika Pi operators. Central independently checks
the `groups` claim returned by the provider's UserInfo endpoint.

Set `PIKA_OIDC_CONFIG_FILE` to a JSON file with these fields:

```json
{
  "issuer": "https://auth.example.org/application/o/pika-pi/",
  "origin": "https://pika.example.org",
  "clientId": "pika-pi",
  "operatorGroup": "Pika Pi Operators"
}
```

Set `PIKA_OIDC_CLIENT_SECRET_FILE` to a runtime file with the client secret.
On NixOS, use `services.pika-pi.central.oidcConfigFile` and
`oidcClientSecretFile`. Omit `operatorTokenFile` for OIDC-only sign-in.
Browser sessions expire after eight hours or on Central restart. Central
checks group membership on each sign-in and clears the local session on
sign-out.

Set `deviceManagementGroup` in the same JSON file to let signed-in members
register Devices, replace enrollment tokens for pending Devices, and revoke
specific Device grant versions across the workspace.
Use a separate group from `operatorGroup` and give device managers membership
in both groups. The Device screens use these members' same-origin sessions.
The admin bearer token continues to work for automation.

Set `modelManagementGroup` to a group distinct from `operatorGroup` and
`deviceManagementGroup`. Members who can sign in to Pika Pi can register model
rates and set project spending limits through their same-origin session.
The admin bearer token also authorizes both settings.

The browser accepts a Git revision and a UTF-8 patch for review. Use an
operator credential with Chrome and a temporary Central database to run
`node central/verify-workspace.mjs <origin> <operator-token-file>`.
Set `PIKA_CHROME_EXECUTABLE` if Chrome is installed at another path.

To also test the implementation artifact download in Chrome on macOS, build
the workspace with `yarn --cwd web build` and run
`PIKA_TEST_IMPLEMENTATION_BROWSER=1 node central/verify-implementation.mjs`
with `PIKA_TEST_IMPLEMENTATION_DATABASE_URL` set to an isolated loopback
PostgreSQL database.

Generate separate admin, enrollment, and Device tokens from 32 random bytes
encoded as hexadecimal, for example with `openssl rand -hex 32`. Send tokens
as `Authorization: Bearer <token>` over HTTPS. The Device generates its own
credential and persists it before requesting enrollment so that an interrupted
enrollment can be retried with the same credential.

Open **Devices and workers** in the workspace sidebar, choose a project, and
select **Register Device**. Enter the host ID, allowed profiles, concurrent slots, and
the Central admin token. Save the generated enrollment token in the Device
host's runtime secret file. The grant stays pending until the Device enrolls.
The registration screen shows when the Device enrolls and its Workers begin
requesting work. Select **Revoke** beside a Device to disable its grant across
all projects. A Device can enroll again after an administrator issues a fresh
grant. For implementation tasks, choose **Connect project executor**
on the same project's runtime page.
[NixOS Device configuration](../nix/README.md#device)

| Method and path | Bearer | Request and response |
| --- | --- | --- |
| `PUT /v1/admin/devices/{device}` | Admin | JSON `enrollment_token`, `projects`, `profiles`, `capacity`. Returns 201 for a new grant or 204 for an identical replay. |
| `DELETE /v1/admin/devices/{device}` | Admin | Revokes the grant and returns its active attempts to the queue if retries remain. Returns 204. |
| `DELETE /v1/admin/devices/{device}/grants/{version}` | Admin | Revokes the grant with the `grantVersion` from project Device inventory. Returns 204, or 412 if the grant version is no longer current. |
| `PUT /v1/admin/devices/{device}/grants/{version}/enrollment-token` | Admin | JSON `enrollment_token`. Replaces the token of a pending Device and advances its grant version. Returns 204 for a replacement or identical retry, 409 if enrollment is closed or the token was already used, and 412 if the grant version changed. A Device Manager session can also authorize the request. |
| `POST /v1/devices/{device}/enroll` | Enrollment | JSON `credential`. Returns 204. Re-enrollment after revocation requires a fresh grant and credential. |
| `POST /v1/jobs` | Admin | JSON `id`, `project`, `profile`, `input`, `max_attempts`, and optional `required_capabilities`. Returns the job ID with 201 for a new job or 200 for an identical replay. |
| `GET /v1/jobs/{job}` | Admin | Returns the job, state, and attempt history. |
| `GET /v1/jobs/{job}/events?after=0` | Admin | Returns up to 1,000 events after the supplied cursor. |
| `POST /v1/jobs/{job}/cancel` | Admin | Returns 204 for cancellation or an already cancelled job. |
| `POST /v1/reviews` | Admin | JSON `id`, `project`, `revision`, `patch`, `prompt` and optional `issueId`, `sourceSnapshotSha256`, and `workflow`. The snapshot must be registered for the same project and revision. Returns 201 for a new review or 200 for an identical replay. |
| `GET /v1/reviews/{id}` | Admin | Returns review phase, trace ID, findings and stage attempts. |
| `POST /v1/reviews/{id}/cancel` | Admin | Returns 202 after recording cancellation. Central cancels active child jobs and advances the review to `cancelled`. |
| `POST /v1/projects/{project}/issues/{issue}/reviews/{id}/retry` | Operator or admin | JSON `requestId`. Starts a new run from the original inputs of a failed or partial standalone review. Returns 201 with the new ID, or 200 with the same ID for an identical retry. The new run records `retryOf`. |
| `GET /v1/projects/{project}/issues/{issue}/implementations/{id}/input-artifacts/{name}` | Operator or admin | Downloads the exact UTF-8 bytes of a saved implementation input in that issue. Returns 404 when the task or named file does not belong to the issue. |
| `GET /v1/projects?after={id}` | Admin | Lists projects in ID order. The cursor is optional. |
| `PUT /v1/projects/{project}` | Admin | Registers a project with JSON `name`. Repeating the same registration returns the existing project. |
| `PUT /v1/projects/{project}/review-snapshots/{sha256}` | Admin | Registers an immutable source manifest from up to 32 MiB of raw JSON. The lowercase SHA-256 is computed over the exact request bytes. Returns 201 for a new snapshot or 200 for an identical replay. |
| `GET /v1/projects/{project}/issues?after={id}` | Operator or admin | Lists issues in ID order. The optional `blocked`, `label`, and `due` filters apply before pagination. Set `due` to `overdue`, `today`, `upcoming`, or `none`. The first three compare open issues against `on` (a date in YYYY-MM-DD format) or the current UTC date when omitted. |
| `GET /v1/projects/{project}/labels` | Operator or admin | Lists the project's reusable labels in name order. |
| `POST /v1/projects/{project}/labels` | Operator or admin | Creates a label with JSON `name`. Returns 201 with its ID, or 200 with the existing label when the same name is submitted again, ignoring case. |
| `PUT /v1/projects/{project}/issues/{issue}/labels/{label}` | Operator or admin | Adds a project label to the issue. Repeated requests return 204. |
| `DELETE /v1/projects/{project}/issues/{issue}/labels/{label}` | Operator or admin | Removes the label from the issue and keeps it available to the project. Returns 204. |
| `GET /v1/projects/{project}/saved-views` | Authentik account | Lists that account's saved views for the project. |
| `POST /v1/projects/{project}/saved-views` | Authentik account | Saves JSON `name`, `mode` (`list` or `board`), and `filters` with optional `q`, `status`, `priority`, `blocked`, `label`, and `due`. Returns 201 for a new view, 200 for an identical replay, or 409 if that name already has different settings. |
| `DELETE /v1/projects/{project}/saved-views/{view}` | Authentik account | Removes the view from that account. Returns 204 for a deleted or absent view. |
| `GET /v1/projects/{project}/issue-templates` | Operator or admin | Returns up to 100 project templates in ID order as `templates` and a nullable `nextCursor`. Pass `after={nextCursor}` for the next page or `includeArchived=true` to include archived templates. |
| `PUT /v1/projects/{project}/issue-templates/{template}` | Operator or admin | Saves `name`, `title`, `description`, `criteria`, `status`, and `priority`. Omit `version` to create a template with a stable client-generated ID. Supply the current `version` to edit it. Returns the saved template, 201 for creation, 200 for edits or matching replays, and 409 for conflicts. Names are unique within the project, ignoring case. |
| `PUT /v1/projects/{project}/issue-templates/{template}/archival` | Operator or admin | Sets `archived` using the supplied `version` and returns the template. Archived templates retain their names and fields. |
| `PUT /v1/projects/{project}/issues/{issue}` | Admin | Creates an issue with JSON `title`, `description`, `criteria`, and optional `dueDate` in YYYY-MM-DD format. |
| `GET /v1/projects/{project}/issues/{issue}/sub-issues?after={id}` | Operator or admin | Returns the parent, a page of children, and the total and completed child counts. |
| `PUT /v1/projects/{project}/issues/{parent}/sub-issues/{child}` | Operator or admin | Links an existing issue in the same project to the parent. Returns 204, or 409 if the issue already has another parent or the link would create a cycle. To create a linked issue atomically, include `parentIssueId` in the issue creation request. |
| `DELETE /v1/projects/{project}/issues/{parent}/sub-issues/{child}` | Operator or admin | Removes the link from that parent and preserves the child issue. Returns 204. |
| `GET /v1/projects/{project}/issues/{issue}` | Operator or admin | Returns the issue, current `version`, associated reviews, and `duplicateOf` when linked to an original. |
| `PATCH /v1/projects/{project}/issues/{issue}` | Admin | Updates issue fields when the supplied `version` still matches. Pass `dueDate` as a date to set it or `null` to clear it. Omitting the field preserves the current date. Returns 409 on a concurrent edit. |
| `GET /v1/projects/{project}/issues/{issue}/activity` | Operator or admin | Returns recent activity with an optional `before` cursor. Use `kind=comment` or `kind=relation` to filter the timeline. |
| `GET /v1/projects/{project}/issues/{issue}/relations` | Operator or admin | Returns linked issues with relationship kind, project, issue, title, and status. |
| `PUT /v1/projects/{project}/issues/{issue}/relations/{kind}/{target_project}/{target_issue}` | Operator or admin | Adds a `related`, `blocks`, or `blocked_by` relationship. Returns 204 for success and 409 for a circular dependency. |
| `DELETE /v1/projects/{project}/issues/{issue}/relations/{kind}/{target_project}/{target_issue}` | Operator or admin | Removes the relationship from both issues. Returns 204. |
| `PUT /v1/projects/{project}/issues/{issue}/duplicate` | Operator or admin | Uses JSON `version`, `targetProject`, and `targetIssue` to mark the issue as a duplicate. The original must have no original of its own. Returns 204 or 409 if the issue changed or the relationship would create a duplicate chain. |
| `DELETE /v1/projects/{project}/issues/{issue}/duplicate` | Operator or admin | Uses JSON `version` to clear the designation and restore the prior status. Returns 204 or 409 if the issue changed. |
| `GET /v1/projects/{project}/issues/{issue}/comments?after={cursor}` | Admin | Returns discussion entries in cursor order. |
| `POST /v1/projects/{project}/issues/{issue}/comments` | Admin | JSON `id` and `body`. Replaying the same entry returns it without duplicating it. |
| `GET /v1/projects/{project}/devices` | Operator or admin | Lists Devices granted to the project, worker presence, profile capabilities, and slot availability. |
| `GET /v1/admin/devices/{device}/workers` | Admin | Returns the Device's grant capacity and enrollment status, with granted profile capabilities and last authenticated claim or lease renewal time for up to 256 recent workers. |
| `POST /v1/devices/{device}/claim` | Device | JSON `worker`, `profiles`, `capacity`, and optional `profile_capabilities` keyed by profile ID. Returns 200 with `job`, `key`, and `lease_for_ms`, or 204 when there is no available assignment. |
| `POST /v1/devices/{device}/renew` | Device | JSON `key` object from the claim response as the top-level body. Returns 204 or 409 when the lease is no longer valid. |
| `POST /v1/devices/{device}/review-snapshots/{sha256}` | Device | The claim's top-level `key`. Returns the exact uploaded manifest when the live lease has the digest in its job input and the Device has access to the job's project and profile. |
| `POST /v1/devices/{device}/complete` | Device | JSON `key` and `result` with `state` (`succeeded`, `failed`, or `blocked`) and `output`. A budget hold uses `reason: "model_budget_exceeded"` and the reservation quote as `requiredNanoUsd`. Returns 204 for acceptance or an identical replay. |
| `POST /v1/devices/{device}/cleanup` | Device | The claim's top-level `key` after confirming the sandbox has stopped. Returns 204 for a matching cancelled or expired attempt and its replays, 409 while the lease is active, and 410 if the record cannot apply. |

A worker is online when it has claimed or renewed within one configured lease
duration, with a minimum window of three seconds for idle polling. An enrolled
Device is disconnected when all its workers are stale. Pending and revoked grants
have no available slots. Active slots count unexpired leases across the Device.
Available slots count online idle workers up to the remaining Device grant
capacity. Each worker’s active flag covers leases for the selected project.
The project view omits job and attempt identifiers.

Direct jobs accept an optional `required_capabilities` array. Central matches
every requirement against the worker's advertisement for the job's granted
profile. A capability advertised for another profile does not qualify. An older
Device can still claim jobs whose requirements are empty. See the
[Device capability labels](../device/README.md#worker-capabilities).
Upgrade all Central replicas before submitting jobs with capability requirements.
Capability advertisements come from trusted enrolled Devices within their grants.

To run the integration test, set `PIKA_CENTRAL_TEST_DATABASE` to the URL of
a fresh PostgreSQL database and run `cargo test --locked --manifest-path
central/Cargo.toml --test http -- --ignored` from the repository root.

## Review swarm

The review workflow first schedules the Pi `orchestrator`, which requests the
selected swarm and supplies the scope, evidence to return, and verification
procedure for each reviewer slot. Central validates all three fields for every
slot before scheduling reviewers and includes each brief in its assigned prompt.
For new reviews, Central checks every citation against an added or removed line
in the submitted diff. Added lines use new line numbers and removed lines use
old line numbers. A report with an unsupported citation is excluded from
synthesis. The orchestrator synthesizes the remaining reports, and Central
checks that the final findings match their deduplicated union. A review can
complete in phase `partial` with evidence from the remaining reviewers.
Review details expose a checked worker stage's `reportVerdict` as `accepted`,
`invalid_report`, or `unsupported_citation`. Attempt history records process
execution separately. Central saves the verdicts when it advances to synthesis
or fails a review with no valid reports.
The database retains the review ID, stage IDs, outputs and cancellation state
across Central restarts.

Central can load named review swarms from an operator-managed TOML catalog.
Set `PIKA_REVIEW_SWARM_CONFIG_FILE` for a local launch or
`services.pika-pi.central.reviewSwarmConfigFile` on NixOS. The
[example catalog](../nix/review-swarms.example.toml) includes the default review
and a three-slot `release-check` swarm.

```toml
[workflows.review]
coordinator = "orchestrator"
workers = [{ slot = "correctness", agent = "correctness" }, { slot = "tests", agent = "tests" }]
concurrency = 1
aggregation = "review-findings"
projects = ["pika-pi"]
```

Define each workflow under `[workflows.<name>]`. Supply one to 16 unique worker
slots in scheduling order. Slot names start with a lowercase letter and use
at most 40 lowercase letters, digits, and hyphens. Central reserves `plan`
and `synthesis`. Each slot maps to a packaged `correctness` or `tests` agent,
and several slots can use the same agent. Dispatch and Device registration
use agent profile names. Stage history uses slot names.
Set `concurrency` between one and the number of slots. An omitted `projects`
field allows the workflow in any project. An empty list disables it for new
reviews. Central stores the selected definition when it accepts a review and
uses it through completion, including after a restart.
Set `requiredCapabilities` to require the same labels from the planner,
reviewers, and synthesis profiles for this workflow. This setting is saved with
the workflow schedule.

Set `sandbox = { timeoutMs = 1500 }` on a worker slot to cap its sandbox
execution time. Choose an integer from 1 to 3600000. The Device uses the
shorter of this limit and its local profile deadline. Central saves the slot
limit with the accepted workflow and assigns that slot only to a profile
advertising `sandbox.attempt-timeout`. Upgrade Central and the Devices serving
these slots before enabling this setting. Finish or cancel affected reviews
before rolling Central back.

On Linux, `sandbox = { resources = { cpuPercent = 75, memoryBytes = 268435456,
maxProcesses = 32 } }` narrows the slot's cgroup limits. Set one or more limits
and optionally include `timeoutMs` in the same `sandbox` table. For each
dimension, the Device uses the lower of the slot limit and its profile limit.
Central assigns the slot only to profiles advertising `sandbox.attempt-resources` and the
capabilities for the dimensions in the request. `limit.cpu`, `limit.memory`,
and `limit.processes` identify the available dimensions. Finish or cancel
these reviews before reverting to a Central version that only supports timeouts.

Omit the workflow when submitting to select `review`. When the catalog omits
`[workflows.review]`, Central uses its built-in two-reviewer definition. Use
`--workflow=release-check` to select an alternative from the CLI, or choose a
workflow in the issue workspace. Central lists the workflows available to a
project at `GET /v1/projects/{project}/review-workflows`.

Update the Device's packaged `orchestrator` profile before upgrading Central.
Reviews already accepted by an older Central keep their original planner
protocol on restart. Finish or cancel reviews with structured briefs before
rolling Central back to a version that predates them.

## Review tasks

The Central workspace and CLI use `/v1/tasks` to submit, list, read, watch,
and cancel reviews. Existing review IDs also work on the task detail and
event endpoints.

```sh
pika-pi task --central submit my-project review.md review-001 \
  --revision="$revision" --patch=changes.patch --issue="$issue_id" \
  --criterion='The review cites the affected behavior'
pika-pi task --central list --project=my-project --state=running
pika-pi task --central watch task-review-001 0
pika-pi task --central status task-review-001
```

The CLI uses `PIKA_CENTRAL_URL` and `PIKA_ADMIN_TOKEN_FILE` and attaches an
immutable source snapshot of the submitted Git revision by default.
The snapshot uses that commit's repository root, even when the CLI runs
from a subdirectory or the checked-out branch has advanced. The CLI package
also provides `pika-pi-review-snapshot <checkout> <full-commit-id>` to write
the same manifest to standard output.
The browser lets operators submit a patch, a registered source snapshot,
or both, and links the task to the current issue.
Use a registered project and a request ID unique within the Central instance.
An identical request ID and payload return the original task. List pagination
uses `after` and `nextCursor` values, and the CLI follows each page.
The event feed records workflow phase changes with persistent cursors. Task
detail includes individual worker attempts, findings, source references, and
the trace ID. During planning, use the planner attempt to see lease activity.

`sourceSnapshotSha256` binds a review request to a previously uploaded
snapshot for its project and Git revision. Central attaches the snapshot to
each reviewer job and verifies the digest in its result.

The CLI submits that snapshot by default. Run from the Git checkout containing
the revision or provide `--checkout=<path>`. Use `--patch-only=true` for reviews
where only the patch is available.

For a snapshot-only review, supply `--revision=<sha>` without `--patch`, or
select **Source snapshot only** in the workspace and enter the registered digest.
All stages require `review.snapshot-only`. Findings and criterion evidence
cite text from the pinned commit by file and line. With a patch, evidence
cites the diff's added or removed lines.

Workflows with `groundedSynthesis = true` present a fixed list of accepted
findings to the review lead. The lead groups findings that cite the same
location and excerpt, selects a canonical finding from each group, and
explains differences in severity. It also records a limitation for every
failed slot and unverified criterion. The synthesis stage requires the
`review.grounded-synthesis` capability.

A source manifest contains `version` (1), `revision` (the full Git commit
ID), and `files`. Each entry has a repository-relative UTF-8 `path` and a Git
`mode`. Modes `100644`, `100755`, and `120000` carry `contentBase64` with
the Git blob bytes. Mode `160000` carries the referenced commit `objectId`.
The reviewer jobs receive the snapshot digest and echo it in their review
results. Requests that omit the digest support patch-only review.

Cancelling a review revokes its active leases and prevents new assignments.
Central waits for the affected Devices to confirm sandbox cleanup. When
confirmation is missing, the review finalizes after the affected lease
deadline and at least two seconds after revocation. The status reports that
cleanup is unconfirmed. A matching late confirmation updates the record
without changing the cancelled outcome.

## Implementation tasks

An issue can own implementation tasks as well as patch reviews. Use the issue's
Implementation panel or submit Markdown with the CLI.

```sh
pika-pi task --central submit app instructions.md request-123 --issue=issue-7 --input=example.txt
pika-pi task --central list --project=app --kind=implementation
pika-pi task --central watch implementation-request-123 0
```

The request ID is stable for retries within the implementation task kind. Central
stores the issue requirements at submission. It returns an error when a project
has no configured implementation executor. Existing patch reviews still use
`--revision` and `--patch`.

Add up to eight UTF-8 text files with the issue form or repeated `--input` flags.
Inputs share a 64 KiB limit. Each input is bound to its SHA-256 digest at
submission and sent to the configured project executor. Task detail includes
the name, digest and byte count for each input. Reusing a request ID requires
the same instructions and inputs.

Open an implementation task from its issue to see the original request and
the project operator's questions and answers. The task link can be reopened
after work resumes or finishes. The local implementation service retains the
full operator session for `pika-pi task operator-session PROJECT`.

Choose **Start follow-up** on a finished implementation to submit a new task
for the same issue. The CLI accepts
`--follow-up-of=implementation-request-123` alongside `--issue=issue-7`.
Central retains the previous outcome, result commit when present, and up to
six answered clarifications as historical context. The project service starts
from its current checkout. The new request defines the intended work.

Upgrade the Central service, project service, and project executor to use
follow-ups. Central queues these requests until the executor advertises support
for the reference context. Both tasks link to each other in the workspace.

Choose **Run implementation again** to rerun a failed, standalone
implementation from its issue. Central queues a separate task for the current
executor using the original execution instructions, issue snapshot, input
files, and execution settings. The workspace links the new task to the
original attempt. If the attempt reached application, check its result before
starting any new work.

`POST /v1/projects/{project}/issues/{issue}/implementations/{task}/retry`
accepts `{"requestId":"client-generated-id"}` and returns the task's `id`.
Reusing the request ID returns the same task. If a retry in the same lineage
is already queued, running, or waiting, the new request ID resolves to it.
A successful retry or one that reached application blocks further reruns
from earlier attempts in that lineage.

The issue composer and **Devices and workers** show project executor status.
An implementation task lists active execution sessions above its conversation.
Open a session to follow its status. Closed sessions remain in the progress
timeline. The task detail API returns active session metadata in `activeSessions`.
The session updates as calls finish and retains completed tool timings if the
attempt is interrupted. A session records up to 16 calls with their tool names,
status, and timing. Tool arguments and outputs stay on the executor.
The **Implementation result** shows the candidate summary, diff, and required
verification together. It shows **Applied** only when the task succeeds and
Central has a commit. The summary shown is tied to the result patch SHA-256.
`GET /v1/projects/{project}/executor` returns the status and last authenticated
poll time to a workspace operator or admin. A successful poll marks the
executor connected for two minutes. Configured executors can receive queued
work when they connect or resume polling. [NixOS project executor setup](../nix/README.md#project-executor)

On **Connect project executor**, an administrator or an Authentik Device
Manager can register a project executor directly with Central. The API is
`PUT /v1/projects/{project}/executor/grant` with
`{ "executorId": "machine-id", "token": "pxe_<64 hexadecimal characters>" }`.
Central stores the token digest. Repeating the same registration is safe.
`GET /v1/projects/{project}/executor/grant` returns the executor ID, version,
and whether the token can be replaced. An administrator or Device Manager can
use `PUT /v1/projects/{project}/executor/grant/{version}/token` with
`{ "token": "pxe_<64 hexadecimal characters>" }` to replace a workspace
executor token. Central rejects subsequent requests with the previous token
and waits for the same local service to poll with the new token. The local
instance binding, assigned tasks, and model reservations survive rotation.
After rotating a connected executor, keep Central on a version that supports
rotation for that executor's model accounting.

For file-managed executors, set `PIKA_IMPLEMENTATION_EXECUTORS_FILE` on
Central to a private JSON file that
maps project IDs to `{ "executorId": "machine-id", "token": "64 hexadecimal characters" }`.
The file takes precedence for a project configured there.
Use a different token for each project. The executor makes outbound requests to
Central and talks to the project's local service over numeric loopback. Load
the same executor token as a private runtime credential in the project's
[model gateway](../service/README.md#model-gateway-for-central-assigned-tasks).

Central binds an executor to its first local service database identity. Preserve
that database across restarts. A new owner needs a new executor ID and only receives
new tasks. A task already dispatched to the prior owner stays with that owner.
Central records cancellation requests until the local service reports what happened.

For completed required checks, the executor sends the verification artifacts
before publishing their references. Each artifact records the checked revision,
candidate tree, patch digest, policy, and captured output. Download an artifact
from the implementation panel or use the digest shown in task status.

```sh
pika-pi task --central verification-artifact implementation-request-123 "$sha256"
```

Workspace operators can read artifacts for issue-linked tasks. Central verifies
the exact bytes against the digest and retains them across restarts. Task events
and telemetry carry check metadata only. Upgrade Central, the project executor,
and the project service to enable transfers for new tasks.

To allow a file-managed project service to delegate a review to Central, add a
`"remoteReviewWorkflows": ["review"]` array to the project's executor
entry. Central also checks the named workflow's project grant in its review
catalog. The implementation task links to the registered review in the issue
and shares its trace ID. Requests with the same snapshot bytes reuse the link.
The parent releases its execution slot when Central registers the linked review.
Central reserves a slot again before handing the terminal result to the executor.
Cancelling the implementation cancels the linked review and Central waits
for the review's Device cleanup before confirming cancellation.

See the [NixOS settings](../nix/README.md#project-executor) and
[local implementation service settings](../service/README.md#implement-an-issue).

### Execution admission

Set `PIKA_EXECUTION_CONCURRENCY` on Central to cap implementation reservations
and Device leases together. The default is 32, and the accepted range is 1 to
1024. Replicas sharing a database must use the same limits. A Device lease
releases its slot when its queue attempt completes, cancels, or is reaped.

Set `PIKA_EXECUTION_RESOURCE_POLICY_FILE` to enable a shared CPU, memory, and
process reservation limit. On NixOS, set `executionResourcePolicyFile` on
`services.pika-pi.central`. The policy is an operator-owned JSON file. Use the
same policy on every Central replica sharing the database.

```json
{
  "limit": {"cpuPercent": 200, "memoryBytes": 1073741824, "maxProcesses": 128},
  "deviceProfiles": {
    "review-device": {
      "correctness": {"cpuPercent": 50, "memoryBytes": 268435456, "maxProcesses": 32}
    }
  },
  "projectExecutors": {
    "app": {
      "app-executor": {"cpuPercent": 150, "memoryBytes": 805306368, "maxProcesses": 96}
    }
  }
}
```

CPU is a percentage of one logical CPU. Configure each Device profile from its
enforced per-attempt limits and each project executor from the enforced limits
of its whole service unit. Central reserves these declared values and waits
until every resource fits alongside the existing execution slot limits. A
Device reserves resources for each lease. A project executor shares one
reservation across its admitted tasks and releases it when its last execution
slot is released. Each allocation is tied to the authenticated Device or
project executor identified in the policy.

An expired or cancelled Device attempt retains its resources until the matching
attempt confirms cleanup. After independently confirming that a lost or revoked
Device's attempt has stopped, an administrator can post its original lease key
to `/v1/admin/devices/{device}/execution-cleanup`. That endpoint accepts expired
or cancelled attempts. When enabling the policy, drain existing
unweighted work first. Outstanding unweighted leases, unconfirmed cleanup, or
unweighted project execution slots hold new admissions until they clear.

### Implementation task admission

Set `PIKA_IMPLEMENTATION_CONCURRENCY` on Central to limit admitted
implementation tasks across all configured project executors. The default is
8, and the accepted range is 1 to 1024. Run the same Central version and limit
on replicas that share a database. Central reserves a slot before handing a task to an
executor. The reservation survives Central restarts and executor disconnections
until the executor reconciles the task.

Central frees a slot after recording the executor's report that a task is
waiting for an answer and protected by its assignment token. Upgrade Central,
the Device executor, and the project service together to accept new assignments.
Local tasks admitted before assignment tokens keep their slot until they finish.
Central stores accepted answers immediately and reserves a slot before delivering
each answer. A task keeps its slot while that delivery is unacknowledged.
For a task waiting on model budget, Central releases the slot after the
executor synchronizes the hold. Central offers to resume it once the project
can cover the reservation quote and an execution slot is available.

Implementation progress includes attempt start and finish events for the project
operator, implementation worker, and reviewer slots. The event cursor retains
the full history. After a local service restart, the interrupted attempt retains
its session ID and the retry references it. Traces link the two spans when Central
exports the finished task.
Completed, failed, and cancelled tasks release their slots when the executor
reports the final state after cleanup. The local service limits local-only
implementation tasks. Device leases also follow their per-Device and per-worker
limits. Answer Central tasks through Central so execution can wait for a slot.

### Project task groups

Submit two to eight distinct projects through `/v1/task-groups` or the
workspace's task groups screen. Each target can supply its own outcome,
constraints, acceptance criteria, and `dependsOn` project IDs. Central
dispatches a target after every prerequisite succeeds. Independent targets
share the normal execution limits. A failed or cancelled prerequisite closes
its undispatched dependants and records their terminal events.

Set `planningProject` to an explicitly listed project to let the Pi planner
create a plan. A Device with `implementation.group.plan` must have an
orchestrator lease for that project. The planner receives the group outcome,
approved target IDs, and instructions supplied in the request. Central
validates the plan and publishes the child tasks in one transaction. A failed
or cancelled planner produces no child tasks.

The CLI accepts repeatable `--target=<project[:issue]>` values or a JSON array
of targets from `--targets=<path>`. Add `--planning-project=<project>` to use
the Pi planner.

## Workflow traces

Set `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`
in the Central process environment to export traces when tasks reach a
terminal phase. Use `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to supply the full
traces URL. `OTEL_EXPORTER_OTLP_HEADERS` and
`OTEL_EXPORTER_OTLP_TRACES_HEADERS` configure collector credentials.

Set `PIKA_TRACE_VIEWER_URL=https://jaeger.example.org/trace/{traceId}` on Central
or the local project service to enable trace links in its workspace. Use an
absolute HTTPS or loopback HTTP URL with no credentials and exactly one literal
`{traceId}` in its path, query, or fragment. The same-origin
`GET /v1/trace-viewer` endpoint returns `{"template": null}` when the setting
is absent. Central requires workspace authorization for the endpoint.

The API's `traceId` identifies the exported workflow. The trace contains
queue waits, budget waits, Device attempts (including failed, expired, or cancelled
attempts), and Pi agent and tool spans from accepted results. Reviewer
attempts share the `pika.swarm` parent span in new reviews. The queue and lease times
come from PostgreSQL. The Pi timestamps come from the Device clock.

`pika-pi review submit` sends a W3C `traceparent` from its submission span.
Central records valid context from administrators on the first submission
and forwards it through the queued review stages. Retrying the same review
keeps its original context. Configure the CLI and Central to export to the
same collector to see both sides of the submission.

With CLI tracing enabled, implementation submissions send the header from
`pika.implementation.submit`. Central allocates a trace when the request has no
context, retains the trace ID across retries, and forwards its span context to
the configured project executor. The trace contains queue and operator waits,
the implementation and reviewer attempts, and timed required checks. The issue
detail displays the trace ID.

Central sends timing, state, role, and identifiers. Patches, prompts,
findings, and tool inputs and results stay out of the trace payload.
Delivery uses a bounded in-memory buffer. A collector outage leaves
workflow processing and persisted results available.

## Device review checkpoints

Central keeps completed, settled model responses for review workflows for up
to 24 hours. A metered Device with a live lease can store a response backed by
that lease's settled model request. A later lease for the same job can replay
that response when the request matches. Each response is limited to 512 KiB,
with up to 64 responses and 8 MiB per job. Oversized or interrupted provider
streams go through a fresh provider call on the next attempt.

Reassignment starts a new sandbox and replays matching responses in call
order. The new attempt's `pika.model.recovery` span links to the producing
attempts without exporting request or response content.

## Reviewer conversations

Set `recordWorkerTranscripts = true` in the workflow catalog to archive the
conversation for accepted reports and eligible failed commands. Matching
Device profiles advertise `review.transcript`. Open the conversation from
the review attempt history. The response is scoped to the review, worker slot,
and terminal lease generation. Issue-linked operators and administrators
can access it. Patch reviews retain instructions and completed plain-text
replies. Snapshot-only reviews retain the user's instructions. Tool payloads
and hidden reasoning stay out of the archive.

## Device runtime checkpoints

A direct job opts in with `"required_capabilities": ["runtime.checkpoint"]`.
The [Device profile](../device/README.md#runtime-checkpoints) provides the
checkpoint-aware runner. Central stores one snapshot of up to 512 KiB per job
for 24 hours after its most recent save. Only a Device with a live lease,
matching project and profile grants, and an explicit job requirement may
access it. The reader receives snapshots from earlier generations only.

| Method at `/v1/devices/{device}/runtime-checkpoints` | JSON request | Result |
| --- | --- | --- |
| `POST` | `key`, `format` | 200 with `generation`, `sequence`, `format`, `sha256`, and `bodyBase64`, or 404 if no earlier snapshot is available. |
| `PUT` | `key`, `format`, `sequence`, `sha256`, `bodyBase64` | 204 on save or identical retry. Sequences must increase across saves and lease generations while the snapshot is retained. |

Central returns 409 for a stale lease, an incompatible retained format, or a
conflicting save. The queue preserves the job ID and input across reassignment
and Central verifies the SHA-256 before publishing the snapshot.

When OTLP export is configured, a recovered direct job emits a
`pika.runtime.recovery` span under the restoring Device attempt and links it
to the producing attempt. Search for the job ID in `pika.run.id`.

## Model usage and project budgets

Central stores immutable rates keyed by provider, model, and version. Amounts
are integers in nano-USD (one dollar equals one billion nano-USD). The four
token fields are independent categories. `input` counts only uncached input.

| Method and path | Bearer | Request |
| --- | --- | --- |
| `GET /v1/admin/model-rates` | Admin bearer or model manager session | Lists registered versions with optional `q` and `after`. Pass the preceding page's `nextCursor` as URL-encoded JSON to continue. |
| `PUT /v1/admin/model-rates` | Admin bearer or model manager session | `provider`, `model`, `version` and `nanoUsdPerToken` with `input`, `output`, `cacheRead`, `cacheWrite`. |
| `PUT /v1/projects/{project}/budget` | Admin bearer or model manager session | `limitNanoUsd` as an integer or explicit `null` for an uncapped project. |
| `PUT /v1/projects/{project}/model-requests/{id}/reservation` | Admin | `run`, `provider`, `model`, `version` and `estimate` with the four token fields. A request that exceeds the budget returns 402 with `requiredNanoUsd` as a decimal string. |
| `PUT /v1/projects/{project}/model-requests/{id}/settlement` | Admin | `usage` with the four token fields, or explicit `null` when usage was unreported. |
| `GET /v1/projects/{project}/budget?run={run}` | Admin or operator | Project-wide spent, reserved and available amounts. Omitting `run` also aggregates usage across the project. Monetary and token totals are decimal strings. |

An unreported request keeps its reservation until exact usage can be
settled. Actual cost can exceed the estimate. The remaining balance then
reflects the difference and subsequent reservations are rejected once
the project's limit is exhausted.

In the browser workspace, open a project to see its budget and aggregate
usage. Enter a run ID to scope usage to that run. Selecting a review on
an issue also shows the usage recorded under the review ID.

An enrolled Device uses
`PUT /v1/devices/{device}/projects/{project}/model-requests/{id}/reservation`
and the corresponding `/settlement` path. Both requests carry the queue lease
`key`. Central derives the job or parent review ID from the assigned job.
If a client sends `run`, it must match that ID.
New reservations require an active lease. The same Device credential and
attempt key can settle its reservation after the lease ends. An administrator
can reconcile reservations through the project settlement endpoint.
If the exact provider, model, and rate version is missing, Central returns
HTTP 404 with `code: "model_rate_missing"`. Review attempt history displays
this error and provider authentication rejections as fixed messages.

### Implementation model gateway

The gateway runs on the project-service host. Central prices usage and
authorizes each request, and the gateway streams the model response directly
between the provider and Codex. Register the exact `provider`, `model`, and
`version` from the [gateway configuration](../service/README.md#model-gateway-for-central-assigned-tasks)
with `PUT /v1/admin/model-rates`. Set `limitNanoUsd` for the project or choose
`null` for an uncapped project. Uncapped projects still require a matching rate.

Both gateway endpoints authenticate with the configured project executor token.
Each body carries `executorId`, the bound `localInstance`, and `localRequestId`
from the assignment. The gateway also sends `sessionId`, the worker attempt
that initiated the request. Central derives the run ID from the assigned task.

| Method and path | Additional fields and result |
| --- | --- |
| `PUT /v1/project-executor/{project}/model-requests/{id}/reservation` | `provider`, `model`, `version`, `estimate`. Returns 204 for a reservation or identical retry, 402 with `requiredNanoUsd` when over budget, or 409 when the task has no live execution slot. |
| `PUT /v1/project-executor/{project}/model-requests/{id}/settlement` | `usage` as the four unit fields, or `null` when unknown. Optional `telemetry` records provider timing for the attempt trace. Returns 204 for a matching reservation, including after the task leaves its execution slot. |

Only a confirmed reservation permits an upstream request. A budget denial
places the task in a waiting state. The budget summary groups reservations
and settlements under the Central implementation task ID. Responses cached
input counts toward `cacheRead`, the remaining input counts toward `input`,
and the gateway reports zero `cacheWrite`. If exact usage is unavailable,
the reservation remains charged against available budget until an
administrator reconciles it.

To manage Central issues with the CLI, set `PIKA_CENTRAL_URL` and
`PIKA_ADMIN_TOKEN_FILE`. Issue JSON contains `title`, `description` and
`criteria`. For `issue edit`, include the current `version` as well.

```sh
pika-pi project register my-project 'My project'
pika-pi issue create my-project save-errors issue.json
pika-pi issue comment my-project save-errors note-1 'Keep the form editable.'
git diff --no-ext-diff --no-textconv --no-color "$base" "$revision" -- > changes.patch
pika-pi review submit my-project "$revision" changes.patch 'Check save errors.' review-001 save-errors
pika-pi issue status my-project save-errors
```

New issue-linked reviews require the issue to exist in the specified project.
Reviews created before workspace storage was introduced remain available by ID.
