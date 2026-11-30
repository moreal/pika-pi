import type { Device, ImplementationDetail, Issue } from "../central-api";
import type { ConversationEntry } from "../patterns/pattern-model";
import type { ImplementationRepair, ImplementationReviewRound } from "../patterns/review-timeline";

const rejectedPatch = "8fd31d9c7bdb4d13a83079a4a61c4d748fd31d9c7bdb4d13a83079a4a61c4d74";
const currentPatch = "53bd21a453bd21a453bd21a453bd21a453bd21a453bd21a453bd21a453bd21a4";

export const catalogIssue = {
  id: "issue-catalog-142",
  issue_key: "PIK-142",
  title: "Preserve repair-loop evidence across candidates and keep the implementation conversation readable on narrow screens",
  description: "Reviewers need to understand why a candidate was rejected, what changed during repair, and which evidence belongs to the current patch.",
  criteria: "Show each candidate chronologically. Keep tool output and long hashes selectable. Preserve keyboard navigation at 320 px.",
  status: "in_progress",
  priority: "high",
  version: 7,
  assigneeName: "Mina Park",
  assignmentVersion: 3,
  labels: [
    { id: "label-design-system", name: "design-system" },
    { id: "label-repair-loop", name: "repair-loop" },
  ],
  due_date: "2026-12-12",
} satisfies Issue;

export const catalogDevice: Device = {
  id: "device-studio-mac-mini",
  status: "online",
  grantVersion: 5,
  profiles: ["implementation", "correctness", "tests"],
  capacity: 4,
  activeSlots: 2,
  availableSlots: 2,
  workers: [
    {
      id: "worker-01",
      status: "online",
      active: true,
      lastSeenAtMs: 1_796_449_200_000,
      profileCapabilities: { implementation: ["skills", "sandbox", "followUp"] },
    },
    {
      id: "worker-02",
      status: "online",
      active: false,
      lastSeenAtMs: 1_796_449_140_000,
      profileCapabilities: { correctness: ["skills", "sandbox"] },
    },
  ],
  setup: {
    runtime: { mode: "workers", reportedAtMs: 1_796_449_200_000 },
    provider: { outcome: "passed", checkedAtMs: 1_796_449_180_000 },
  },
};

export const catalogImplementation = {
  kind: "implementation",
  id: "implementation-catalog-142",
  project: "pika-pi",
  issueId: catalogIssue.id,
  phase: "reviewed",
  state: "running",
  outcome: "Migrate the implementation conversation to shared product patterns.",
  patchSha256: currentPatch,
  implementationReviewRounds: [{
    round: 1,
    patchSha256: rejectedPatch,
    resultTree: "7ab645abf7f09dcad71fdcb930cd010a5ea7a531",
    implementationSummary: "Introduced the conversation pattern, but tool results overflowed at 320 px and review evidence lost its candidate association.",
    reviews: [
      { focus: "correctness", approved: false, reason: "Repair evidence is displayed outside the candidate timeline.", patchSha256: rejectedPatch, workflow: "release-review", slot: "correctness-1", sessionId: "session-review-correctness" },
      { focus: "tests", approved: false, reason: "No narrow viewport or keyboard regression covers the expandable tool result.", patchSha256: rejectedPatch, workflow: "release-review", slot: "tests-1", sessionId: "session-review-tests" },
    ],
    repairedAtMs: 1_796_448_720_000,
  }],
  implementationRepair: {
    round: 1,
    previousPatchSha256: rejectedPatch,
    feedback: [
      { focus: "correctness", approved: false, reason: "Repair evidence is displayed outside the candidate timeline.", patchSha256: rejectedPatch, workflow: "release-review", slot: "correctness-1", sessionId: "session-review-correctness" },
      { focus: "tests", approved: false, reason: "No narrow viewport or keyboard regression covers the expandable tool result.", patchSha256: rejectedPatch, workflow: "release-review", slot: "tests-1", sessionId: "session-review-tests" },
    ],
  },
} satisfies ImplementationDetail & {
  implementationReviewRounds: ImplementationReviewRound[];
  implementationRepair: ImplementationRepair;
};

export const catalogConversation = [
  {
    kind: "message",
    id: "message-user-1",
    role: "user",
    label: "You",
    content: "Keep the repair loop intact while making the implementation history readable like a conversation.",
    timestamp: "13:04",
  },
  {
    kind: "message",
    id: "message-assistant-1",
    role: "assistant",
    label: "Implementation agent",
    content: "I’ll keep event decoding at the API boundary and move only the view composition into shared patterns.",
    timestamp: "13:05",
  },
  {
    kind: "tool",
    id: "tool-read-1",
    name: "read",
    state: "succeeded",
    durationMs: 184,
    summary: "Inspected the implementation event decoder and current conversation markup.",
    request: "web/src/central-api.ts\nweb/src/implementation-conversation.tsx",
    response: "2 files · 1,248 lines inspected",
  },
  {
    kind: "tool",
    id: "tool-command-1",
    name: "command",
    state: "failed",
    durationMs: 1_482,
    summary: "The first mobile interaction check found horizontal page overflow.",
    request: "test-storybook --project=mobile320",
    response: "Expected document.scrollWidth to equal viewport width: 391 !== 320",
  },
] satisfies readonly ConversationEntry[];

export const catalogDiff = `diff --git a/web/src/implementation-conversation.tsx b/web/src/implementation-conversation.tsx
index 4f19a71..82acb34 100644
--- a/web/src/implementation-conversation.tsx
+++ b/web/src/implementation-conversation.tsx
@@ -20,6 +20,8 @@ export function ImplementationConversation(props: Props) {
-  return <section class="implementation-conversation">
+  return <Conversation aria-label="Implementation conversation">
+    <ReviewTimeline rounds={props.task.implementationReviewRounds ?? []} />
     {props.activity}
-  </section>;
+  </Conversation>;
 }`;
