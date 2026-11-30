import { createMemo, createSignal, For, Show } from "solid-js";
import { errorMessage, isTerminal, phases, type Evidence, type Finding, type Run } from "./api";
import { budgetHoldMessage } from "./budget";
import { CodeBlock, languageForFile } from "./code-block";
import { StatusLabel } from "./data-table";
import { ImplementationReviewRoster } from "./implementation-review-roster";
import { ProjectOperatorSession } from "./project-operator";
import { entityLink, sessionLink } from "./routes";
import { Diff } from "./patterns/diff";
import { RunMetrics } from "./run-metrics";
import { TraceReference } from "./trace-reference";
import { VerificationResults } from "./verification-results";

const stageLabels = {
  queued: "Queued",
  delegated: "Delegated",
  reviewed: "Reviewed",
  completed: "Completed",
  failed: "Failed",
  error: "Failed",
  cancelled: "Cancelled",
  waiting: "Waiting for input",
};

const stageDescriptions = {
  queued: "Submission saved",
  delegated: "Reviewer tasks assigned",
  reviewed: "Worker reports received",
  completed: "Final findings available",
};

function profileLabel(profile: string): string {
  if (profile === "correctness") return "Correctness";
  if (profile === "tests") return "Tests";
  return profile;
}

function CodeEvidence(props: { item: Evidence }) {
  return (
    <div class="evidence">
      <CodeBlock source={props.item.evidence} language={languageForFile(props.item.file)} label={`${props.item.file}:${props.item.line}`} />
    </div>
  );
}

interface EvidenceGroup {
  item: Evidence;
  findings: Finding[];
  reviewers: Map<string, { label: string; session?: string }>;
}

function groupReviewEvidence(run: Run, findings: Finding[]) {
  const groups = new Map<string, EvidenceGroup>();
  function group(item: Evidence) {
    const key = JSON.stringify([item.file, item.line, item.evidence]);
    const existing = groups.get(key);
    if (existing) return existing;
    const created: EvidenceGroup = { item, findings: [], reviewers: new Map() };
    groups.set(key, created);
    return created;
  }

  for (const finding of findings) group(finding).findings.push(finding);
  for (const { attemptId, result } of run.results ?? []) {
    const reviewer = { label: profileLabel(result.report.profile), session: result.sessionId };
    for (const item of result.report.evidence) group(item).reviewers.set(attemptId, reviewer);
  }
  return [...groups.values()];
}

function EvidenceCitation(props: { group: EvidenceGroup; run: string }) {
  return <>
    <CodeEvidence item={props.group.item} />
    <Show when={props.group.reviewers.size}>
      <div class="evidence-reviewers">
        <span class="muted">Cited by</span>
        <For each={[...props.group.reviewers.values()]}>{(reviewer) =>
          <Show when={reviewer.session} fallback={<span>{reviewer.label}</span>}>
            {(session) => <a href={sessionLink(props.run, session())}>{reviewer.label}</a>}
          </Show>
        }</For>
      </div>
    </Show>
  </>;
}

function RunProgress(props: { run: Run }) {
  const phaseIndex = () => phases.findIndex((phase) => phase === props.run.phase);
  const assignments = () => props.run.plan?.actions?.filter((action) => action.type === "delegate") ?? [];
  const lastFinished = () => phaseIndex() >= 0
    ? phaseIndex() - 1
    : props.run.results?.length ? 2 : assignments().length ? 1 : 0;

  return (
    <>
      <div class="status-row">
        <StatusLabel phase={props.run.phase} label={stageLabels[props.run.phase]} />
        <code class="run-id" title={props.run.id}>{props.run.id}</code>
      </div>
      <div class="entity-links run-links">
        <a href={entityLink("runs", { issue: props.run.issueId ?? props.run.id })}>Issue runs</a>
        <a href={sessionLink(props.run.id)}>Run sessions</a>
        <Show when={props.run.plan?.sessionId}>
          {(id) => <a href={sessionLink(props.run.id, id())}>Planning</a>}
        </Show>
        <Show when={props.run.finalTurn?.sessionId}>
          {(id) => <a href={sessionLink(props.run.id, id())}>Synthesis</a>}
        </Show>
      </div>
      <Show when={props.run.phase === "failed" || props.run.phase === "error"}>
        <p class="error" role="alert">{errorMessage(props.run.error, "This review run failed.")}</p>
      </Show>
      <ol class="steps">
        <For each={phases}>{(phase, index) =>
          <li data-state={index() <= lastFinished() ? "done" : index() === phaseIndex() ? "current" : "pending"}
              aria-current={index() === phaseIndex() ? "step" : undefined}>
            <span class="step-marker" aria-hidden="true" />
            <div>
              <strong>{stageLabels[phase]}</strong>
              <span>{stageDescriptions[phase]}</span>
            </div>
          </li>
        }</For>
      </ol>
      <Show when={props.run.results?.length || assignments().length}>
        <div class="workers">
          <h3>Reviewers</h3>
          <Show when={props.run.results?.length} fallback={
            <For each={assignments()}>{(assignment) =>
              <div class="worker">
                <strong>{profileLabel(assignment.profile ?? "Reviewer")}</strong>
                <span>{assignment.scope}</span>
              </div>
            }</For>
          }>
            <For each={props.run.results}>{(worker) =>
              <div class="worker">
                <strong><a href={entityLink("profiles", { profile: worker.result.report.profile })}>{profileLabel(worker.result.report.profile)}</a></strong>
                <dl>
                  <dt>Device</dt><dd><a href={entityLink("devices", { device: worker.deviceId })}>{worker.deviceId}</a></dd>
                  <dt>Worker</dt><dd><a href={entityLink("workers", { device: worker.deviceId, worker: worker.workerId })}>{worker.workerId}</a></dd>
                  <Show when={worker.result.sessionId}>
                    <dt>Session</dt><dd><a href={sessionLink(props.run.id, worker.result.sessionId)}>Open conversation</a></dd>
                  </Show>
                  <dt>Attempt</dt><dd>{worker.attemptId}</dd>
                </dl>
              </div>
            }</For>
          </Show>
        </div>
      </Show>
    </>
  );
}

function ReviewReport(props: { run: Run }) {
  const findings = () => props.run.review?.findings ?? [];
  const groups = createMemo(() => groupReviewEvidence(props.run, findings()));
  const findingGroups = () => groups().filter((group) => group.findings.length > 0);
  const otherCitations = () => groups().filter((group) => group.findings.length === 0);
  return (
    <section class="card report" aria-labelledby="report-title">
      <div class="card-header">
        <div>
          <h2 id="report-title">Review report</h2>
          <p>Final findings with their cited source lines.</p>
        </div>
        <span class="count">{findings().length} {findings().length === 1 ? "finding" : "findings"}</span>
      </div>
      <div class="report-content">
        <dl class="metadata">
          <Show when={props.run.requirements?.version}>
            {(version) => <><dt>Requirements</dt><dd>v{version()}</dd></>}
          </Show>
          <dt>Base revision</dt><dd>{props.run.revision || "Unspecified"}</dd>
          <dt>Patch SHA-256</dt><dd>{props.run.patchSha256}</dd>
        </dl>
        <div class="findings">
          <For each={findingGroups()} fallback={<p class="muted">The reviewers returned no findings.</p>}>
            {(group) => (
              <article class="finding">
                <For each={group.findings}>{(finding) => <h3>{finding.message}</h3>}</For>
                <EvidenceCitation group={group} run={props.run.id} />
              </article>
            )}
          </For>
        </div>
        <Show when={otherCitations().length}>
          <details class="additional-citations">
            <summary>Other reviewer citations ({otherCitations().length})</summary>
            <ul>
              <For each={otherCitations()}>{(group) =>
                <li><EvidenceCitation group={group} run={props.run.id} /></li>
              }</For>
            </ul>
          </details>
        </Show>
      </div>
    </section>
  );
}

const implementationStages = {
  queued: "Queued",
  delegated: "Implementing and reviewing",
  reviewed: "Approved for application",
  completed: "Completed",
  failed: "Stopped",
  error: "Stopped",
  cancelled: "Cancelled",
  waiting: "Waiting for input",
};

function ImplementationResult(props: { run: Run; error: string }) {
  const status = () => {
    if (props.run.phase === "completed") return undefined;
    return props.run.budgetHold ? "Waiting for budget" : implementationStages[props.run.phase];
  };
  return (
    <div class="run-report">
      <section class="card" aria-labelledby="implementation-status">
        <div class="card-header">
          <h2 id="implementation-status">Implementation status</h2>
          <span role="status"><StatusLabel phase={props.run.phase} kind="implementation" commitSha={props.run.commitSha} label={status()} /></span>
        </div>
        <div class="report-content">
          <div class="entity-links">
            <Show when={props.run.issueId}>{(id) => <a href={entityLink("issues", { issue: id() })}>Open issue</a>}</Show>
            <Show when={props.run.implementationSessions?.length}><a href={sessionLink(props.run.id)}>Run sessions</a></Show>
          </div>
          <Show when={props.error || props.run.error}>
            <p class="error" role="alert">{errorMessage(props.error || props.run.error, "Implementation stopped.")}</p>
          </Show>
          <Show when={props.run.budgetHold}>{(hold) => <p>{budgetHoldMessage(hold())}</p>}</Show>
          <Show when={props.run.commitSha || props.run.traceId}>
            <dl class="metadata">
              <Show when={props.run.traceId}>{(trace) => <><dt>Trace ID</dt><dd><TraceReference id={trace()} /></dd></>}</Show>
              <Show when={props.run.commitSha}>{(sha) => <><dt>Commit SHA</dt><dd><code>{sha()}</code></dd></>}</Show>
            </dl>
          </Show>
          <Show when={props.run.implementationSummary}>{(summary) => <p class="implementation-summary">{summary()}</p>}</Show>
          <Show when={props.run.project}>{(project) =>
            <Show when={props.run.operatorSessionId}>{(sessionId) =>
              <ProjectOperatorSession project={project()} sessionId={sessionId()} phase={props.run.phase} turnCount={props.run.operatorTurns?.length} />
            }</Show>
          }</Show>
        </div>
      </section>
      <Show when={props.run.implementationReviewPlan}>{(plan) =>
        <div class="card report-content">
          <ImplementationReviewRoster plan={plan()} reviews={props.run.implementationReviews}
            patchSha256={props.run.patchSha256} finished={isTerminal(props.run.phase)} heading="h2" />
        </div>
      }</Show>
      <Show when={props.run.implementationReviews?.length}>
        <section class="card" aria-labelledby="implementation-reviews">
          <div class="card-header"><h2 id="implementation-reviews">Independent reviews</h2></div>
          <div class="report-content findings">
            <For each={props.run.implementationReviews}>{(review) =>
              <article class="finding">
                <h3>{profileLabel(review.focus)} · {review.approved ? "Approved" : "Changes requested"}</h3>
                <p class="implementation-summary">{review.reason}</p>
                <Show when={review.workflow !== undefined ? review : undefined}>{(assignment) =>
                  <dl class="metadata">
                    <dt>Workflow</dt><dd><code>{assignment().workflow}</code></dd>
                    <dt>Slot</dt><dd><code>{assignment().slot}</code></dd>
                    <dt>Session ID</dt><dd><a href={sessionLink(props.run.id, assignment().sessionId)}><code>{assignment().sessionId}</code></a></dd>
                    <dt>Patch SHA-256</dt><dd><code>{assignment().patchSha256}</code></dd>
                  </dl>
                }</Show>
              </article>
            }</For>
          </div>
        </section>
      </Show>
      <Show when={props.run.implementationVerification?.requiredChecks.length ? props.run.implementationVerification : undefined}>
        {(verification) => <section class="card" aria-labelledby="implementation-verification">
          <div class="card-header"><h2 id="implementation-verification">Required verification</h2></div>
          <VerificationResults
            verification={verification()}
            finished={isTerminal(props.run.phase)}
            heading="h3"
            artifactBase={`/v1/tasks/${encodeURIComponent(props.run.id)}/verification-artifacts`}
          />
        </section>}
      </Show>
      <Show when={props.run.resultDiff} keyed>{(patch) =>
        <section class="card" aria-labelledby="implementation-diff">
          <div class="card-header"><h2 id="implementation-diff">Result diff</h2></div>
          <div class="report-content">
            <Diff source={patch} filename={`${props.run.id}.patch`} checksum={props.run.patchSha256} />
          </div>
        </section>
      }</Show>
    </div>
  );
}

function AnswerQuestion(props: {
  question: NonNullable<Run["question"]>;
  onAnswer?: (answer: string) => Promise<void>;
}) {
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal("");
  return (
    <section class="card run-placeholder" aria-labelledby="pending-question">
      <h2 id="pending-question">Waiting for your answer</h2>
      <p>{props.question.question}</p>
      <p>{props.question.reason}</p>
      <Show when={props.onAnswer} fallback={<p>Answer this question in Central.</p>}>{(onAnswer) => (
        <form onSubmit={async (event) => {
          event.preventDefault();
          if (pending()) return;
          const answer = new FormData(event.currentTarget).get("answer");
          if (typeof answer !== "string" || !answer.trim()) return;
          setPending(true);
          setError("");
          try {
            await onAnswer()(answer);
          } catch (failure) {
            setError(errorMessage(failure, "Could not submit answer."));
          } finally {
            setPending(false);
          }
        }}>
          <label class="field">
            <span>Your answer</span>
            <textarea class="input" name="answer" rows={3} required maxLength={16_384} />
          </label>
          <Show when={error()}><p class="error" role="alert">{error()}</p></Show>
          <div class="form-footer">
            <button type="submit" disabled={pending()}>{pending() ? "Sending…" : "Send answer"}</button>
          </div>
        </form>
      )}</Show>
    </section>
  );
}

export function ReviewRun(props: {
  run: Run | undefined;
  error: string;
  cancelling: boolean;
  onCancel: (id: string) => void;
  onAnswer: (id: string, questionId: string, answer: string) => Promise<void>;
}) {
  const cancellable = () => {
    const run = props.run;
    return run && (run.phase === "queued" || run.phase === "delegated" || run.phase === "waiting" ||
      (run.phase === "reviewed" && run.kind !== "implementation")) ? run : undefined;
  };
  return (
    <>
      <div class="page-heading">
        <a class="back-link" href={entityLink("runs")}>‹ Run history</a>
        <h1 tabindex={-1}>{props.run?.kind === "implementation" ? "Implementation run" : "Review run"}</h1>
        <Show when={props.run?.prompt}>{(value) => <p class="run-prompt">{value()}</p>}</Show>
        <Show when={cancellable()}>{(run) =>
          <button class="review-action" type="button" disabled={props.cancelling}
            onClick={() => props.onCancel(run().id)}>{props.cancelling ? "Cancelling…" : "Cancel run"}</button>
        }</Show>
      </div>
      <Show when={props.run?.phase === "waiting" && props.run.question}>{(question) =>
        <Show when={question().id} keyed>
          {(questionId) => <AnswerQuestion question={question()}
            onAnswer={props.run?.answerViaCentral ? undefined :
              (answer) => props.run ? props.onAnswer(props.run.id, questionId, answer) : Promise.resolve()} />}
        </Show>
      }</Show>
      <Show when={props.run} fallback={
        <div class="card run-placeholder">
          <Show when={props.error} fallback={<p role="status">Loading review…</p>}>
            <p class="error" role="alert">{props.error}</p>
          </Show>
        </div>
      }>{(current) => <Show when={current().kind === "implementation"}
        fallback={<div class="run-layout">
        <section class="card progress" aria-labelledby="progress-title">
          <div class="card-header"><h2 id="progress-title">Run progress</h2></div>
          <div class="progress-content">
            <span class="visually-hidden" role="status">{`Review ${stageLabels[current().phase]}`}</span>
            <Show when={props.error}><p class="error" role="alert">{props.error}</p></Show>
            <RunProgress run={current()} />
          </div>
        </section>
        <div class="run-report">
          <Show when={current().phase === "completed"} fallback={
            <section class="card run-placeholder" aria-labelledby="result-title">
              <h2 id="result-title">Review report</h2><p>{["failed", "cancelled"].includes(current().phase) ? "The run ended before producing a report." : "The final report will appear here when the review completes."}</p>
            </section>
          }><ReviewReport run={current()} /></Show>
          <RunMetrics run={current()} />
        </div>
      </div>}>
        <ImplementationResult run={current()} error={props.error} />
      </Show>}</Show>
    </>
  );
}
