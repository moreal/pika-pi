import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { errorMessage, requestOperatorSession } from "./api";
import { runLink } from "./routes";

const decisionLabels = { delegate: "Delegated", swarm: "Started swarm", ask: "Requested input" };

export function ProjectOperatorSession(props: { project: string; sessionId: string; phase: string; turnCount?: number }) {
  const [open, setOpen] = createSignal(false);
  const turnCount = createMemo(() => props.turnCount);
  const phase = createMemo(() => props.phase);
  const [session, { refetch }] = createResource(
    () => open() && { project: props.project, id: props.sessionId, phase: phase(), turnCount: turnCount() },
    async ({ project, id }) => {
      try {
        return { kind: "loaded", session: await requestOperatorSession(project, id) } as const;
      } catch (error) {
        return { kind: "error", message: errorMessage(error, "Could not load the project operator session.") } as const;
      }
    },
  );
  const current = () => {
    if (session.loading || !open()) return undefined;
    return session();
  };
  const turns = () => {
    const result = current();
    return result?.kind === "loaded" ? result.session.turns : undefined;
  };
  const failure = () => {
    const result = current();
    return result?.kind === "error" && result.message;
  };

  return (
    <details class="profile-source" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Project operator session</summary>
      <dl class="metadata">
        <dt>Session ID</dt><dd><code>{props.sessionId}</code></dd>
      </dl>
      <Show when={session.loading}><p role="status">Loading project operator decisions…</p></Show>
      <Show when={failure()}>{(message) => (
        <>
          <p class="error" role="alert">{message()}</p>
          <button type="button" onClick={() => void refetch()}>Retry</button>
        </>
      )}</Show>
      <Show when={turns()}>{(decisions) => (
        <div class="findings">
          <For each={decisions()} fallback={<p>No operator decisions yet.</p>}>{(turn) => {
            const decision = turn.decision;
            const finished = new Date(turn.finishedAtMs);
            return (
              <article class="finding">
                <h3 class="implementation-summary">{decision.summary}</h3>
                <dl class="metadata">
                  <dt>Task</dt><dd><a href={runLink(turn.taskId)}>{turn.taskId}</a></dd>
                  <dt>Decided</dt><dd><time datetime={finished.toISOString()}>{finished.toLocaleString()}</time></dd>
                  <dt>Decision</dt><dd>{decisionLabels[decision.action]}</dd>
                  {decision.action === "swarm" && <><dt>Workflow</dt><dd><code>{decision.workflow}</code></dd></>}
                  <Show when={turn.taskPhase}>{(phase) => <><dt>Task status</dt><dd>{phase()}</dd></>}</Show>
                </dl>
                {decision.action === "ask"
                  ? <><h4>{decision.question}</h4><p class="implementation-summary">{decision.reason}</p></>
                  : <>
                    <h4>Scope</h4><p class="implementation-summary">{decision.scope}</p>
                    <Show when={decision.evidence?.trim()}>{(evidence) =>
                      <><h4>Evidence to return</h4><p class="implementation-summary">{evidence()}</p></>
                    }</Show>
                    <Show when={decision.verification?.trim()}>{(verification) =>
                      <><h4>Verification procedure</h4><p class="implementation-summary">{verification()}</p></>
                    }</Show>
                  </>}
                <Show when={turn.answer}>{(answer) => (
                  <><h4>Answer</h4><p class="implementation-summary">{answer()}</p></>
                )}</Show>
              </article>
            );
          }}</For>
        </div>
      )}</Show>
    </details>
  );
}
