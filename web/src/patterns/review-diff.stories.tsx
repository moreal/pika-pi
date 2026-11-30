import preview from "../../.storybook/preview";
import { catalogDiff, catalogImplementation } from "../fixtures/catalog";
import { Diff } from "./diff";
import { ReviewTimeline } from "./review-timeline";

const meta = preview.meta({
  title: "Patterns/Review timeline and diff",
});

const renderRepair = () => <div class="catalog-stack">
  <ReviewTimeline rounds={catalogImplementation.implementationReviewRounds ?? []}
    repair={catalogImplementation.implementationRepair} />
  <Diff source={catalogDiff} filename="pika-pi-candidate.patch" checksum={catalogImplementation.patchSha256} />
</div>;

export const RepairInProgress = meta.story({
  render: renderRepair,
});

export const Mobile320 = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: renderRepair,
});

export const Dark = meta.story({ globals: { theme: "dark" }, render: renderRepair });
