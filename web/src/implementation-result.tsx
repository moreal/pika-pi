import { createEffect, Show } from "solid-js";
import type { CentralClient, ImplementationDetail } from "./central-api";
import { StatusLabel } from "./data-table";
import { Markdown } from "./markdown";
import { Diff } from "./patterns/diff";
import { VerificationResults } from "./verification-results";

export function ImplementationResult(props: {
  task: ImplementationDetail;
  client: CentralClient;
  requestedFile?: string;
  fileLink: (path: string) => string;
}) {
  let diffDetails: HTMLDetailsElement | undefined;
  createEffect(() => {
    const file = props.requestedFile;
    if (file === undefined || !props.task.resultDiff) return;
    queueMicrotask(() => {
      if (props.requestedFile === file && diffDetails?.isConnected) diffDetails.querySelector("pre")?.focus();
    });
  });
  const summary = () => {
    const { resultSummary, patchSha256 } = props.task;
    return resultSummary?.patchSha256 === patchSha256 ? resultSummary?.markdown : undefined;
  };
  const finished = () => props.task.state === "succeeded" || props.task.state === "failed" || props.task.state === "cancelled";

  return <Show when={summary() || props.task.commitSha || props.task.resultDiff || props.task.implementationVerification}>
    <section class="implementation-result" aria-labelledby="implementation-result-title">
      <div class="status-row">
        <h3 id="implementation-result-title">Implementation result</h3>
        <Show when={props.task.state === "succeeded" && props.task.commitSha} fallback={
          <Show when={summary() || props.task.resultDiff}><StatusLabel phase="queued" label="Candidate" /></Show>
        }><StatusLabel phase="completed" label="Applied" /></Show>
      </div>
      <Show when={summary()}>{(markdown) => <Markdown source={markdown()} />}</Show>
      <Show when={props.task.commitSha}>{(commit) =>
        <dl class="metadata"><dt>Commit</dt><dd><code class="wrap-path">{commit()}</code></dd></dl>
      }</Show>
      <Show when={props.task.resultDiff} keyed>{(patch) => <details ref={diffDetails} open={props.requestedFile !== undefined}>
        <summary>Result diff</summary>
        <Diff source={patch} filename={`${props.task.id}.patch`} checksum={props.task.patchSha256}
          requestedFile={props.requestedFile} fileLink={props.fileLink} />
      </details>}</Show>
      <Show when={props.task.implementationVerification}>{(verification) =>
        <section aria-labelledby="central-implementation-verification">
          <h4 id="central-implementation-verification">Required verification</h4>
          <VerificationResults verification={verification()} finished={finished()} heading="h4"
            loadArtifact={(artifact, signal) => props.client.verificationArtifact(props.task.id, artifact, signal)} />
        </section>
      }</Show>
    </section>
  </Show>;
}
