import { createUniqueId, For, Show } from "solid-js";
import type { ImplementationReview } from "../api";
import { Status, Text } from "../ui";

export interface ImplementationReviewRound {
  round: number;
  patchSha256: string;
  resultTree: string;
  implementationSummary: string;
  reviews: ImplementationReview[];
  repairedAtMs: number;
}

export interface ImplementationRepair {
  round: number;
  previousPatchSha256: string;
  feedback: ImplementationReview[];
}

export function ReviewTimeline(props: {
  rounds: readonly ImplementationReviewRound[];
  repair?: ImplementationRepair | null;
  heading?: "h2" | "h3" | "h4";
}) {
  const headingId = `review-timeline-${createUniqueId()}`;
  return <section class="pattern-review-timeline" aria-labelledby={headingId}>
    <Text as={props.heading ?? "h2"} role="section" id={headingId}>Review timeline</Text>
    <ol>
      <For each={props.rounds}>{(round) => <li>
        <div class="pattern-review-marker" aria-hidden="true" />
        <article>
          <header><Text as="strong" role="label">Candidate {round.round}</Text><Status phase="failed" label="Changes requested" /></header>
          <Text>{round.implementationSummary}</Text>
          <Text role="code" tone="secondary">{round.patchSha256}</Text>
          <ul>
            <For each={round.reviews}>{(review) => <li>
              <Status phase={review.approved ? "completed" : "failed"}
                label={`${review.focus === "correctness" ? "Correctness" : "Tests"}: ${review.approved ? "Approved" : "Changes requested"}`} />
              <Text>{review.reason}</Text>
            </li>}</For>
          </ul>
        </article>
      </li>}</For>
      <Show when={props.repair}>{(repair) => <li data-current>
        <div class="pattern-review-marker" aria-hidden="true" />
        <article>
          <header><Text as="strong" role="label">Repair {repair().round}</Text><Status phase="running" label="Applying feedback" /></header>
          <Text tone="secondary">A new candidate is being prepared from {repair().feedback.length} requested changes.</Text>
        </article>
      </li>}</Show>
    </ol>
  </section>;
}
