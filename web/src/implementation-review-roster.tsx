import { For } from "solid-js";
import type { ImplementationReview, ImplementationReviewPlan } from "./api";
import { DataTable, StatusLabel, textColumn } from "./data-table";

interface ReviewRosterProps {
  plan: ImplementationReviewPlan;
  reviews?: ImplementationReview[] | null;
  patchSha256?: string | null;
  finished: boolean;
  heading?: "h2" | "h3";
}

const labels: Record<ImplementationReview["focus"], string> = {
  correctness: "Correctness review",
  tests: "Test coverage review",
};

export function ImplementationReviewRoster(props: ReviewRosterProps) {
  function status(slot: ImplementationReviewPlan["slots"][number]) {
    const evidence = props.reviews?.find((review) =>
      review.workflow === props.plan.name && review.slot === slot.id && review.focus === slot.role &&
      review.patchSha256 === props.patchSha256);
    if (evidence) return evidence.approved
      ? { phase: "completed", label: "Approved" }
      : { phase: "failed", label: "Changes requested" };
    return props.finished
      ? { phase: "cancelled", label: "No review recorded" }
      : { phase: "queued", label: "Pending" };
  }

  return <section aria-label="Implementation review plan">
    {props.heading === "h2" ? <h2>Review plan</h2> : <h3>Review plan</h3>}
    <dl class="issue-properties">
      <div><dt>Workflow</dt><dd><code>{props.plan.name}</code></dd></div>
      <div><dt>Max concurrent reviews</dt><dd>{props.plan.concurrency}</dd></div>
    </dl>
    <DataTable label="Planned reviewers" columns={[
      textColumn("Slot"), textColumn("Role"), textColumn("Approval"),
    ]} density="high">
      <For each={props.plan.slots}>{(slot) =>
        <tr>
          <th scope="row"><code>{slot.id}</code></th>
          <td>{labels[slot.role]}</td>
          <td><StatusLabel {...status(slot)} /></td>
        </tr>
      }</For>
    </DataTable>
  </section>;
}
