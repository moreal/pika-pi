import preview from "../../.storybook/preview";
import { catalogConversation, catalogDiff, catalogImplementation, catalogIssue } from "../fixtures/catalog";
import { Conversation, Diff, ReviewTimeline } from "../patterns";
import { ActionButton, Field, Status, Surface, Text, TextArea } from "../ui";
import { IssueDetailScreen } from "./issue-detail-screen";

const meta = preview.meta({ title: "Screens/Implementation and review" });

const implementationNavigation = () => <nav class="ui-tabs-list" aria-label="Issue sections">
  <a href="#overview">Overview</a><a href="#implementation" aria-current="page">Implementation</a><a href="#reviews">Reviews</a>
</nav>;

const renderRepair = () => <IssueDetailScreen title={catalogIssue.title} navigation={implementationNavigation()}
  properties={<Status phase="running" label="Applying review feedback" />}>
  <ReviewTimeline rounds={catalogImplementation.implementationReviewRounds ?? []}
    repair={catalogImplementation.implementationRepair} />
  <Conversation entries={catalogConversation} label="Repair conversation" />
</IssueDetailScreen>;

const renderCompleted = () => <IssueDetailScreen title={catalogIssue.title} navigation={implementationNavigation()}
  properties={<Status phase="completed" label="Applied" />}>
  <Surface as="section" bordered>
    <Text role="section">Implementation result</Text>
    <Text>Applied the verified candidate and recorded the resulting commit.</Text>
    <Text role="code">7ab645abf7f09dcad71fdcb930cd010a5ea7a531</Text>
  </Surface>
  <Diff source={catalogDiff} filename="completed.patch" checksum={catalogImplementation.patchSha256} />
</IssueDetailScreen>;

export const Running = meta.story({
  render: () => <IssueDetailScreen title={catalogIssue.title} navigation={implementationNavigation()}
    properties={<Status phase="running" label="Implementing" />}>
    <Conversation entries={catalogConversation.slice(0, 3)} label="Running implementation conversation" />
  </IssueDetailScreen>,
});

export const QuestionPending = meta.story({
  render: () => <IssueDetailScreen title={catalogIssue.title} navigation={implementationNavigation()}
    properties={<Status phase="waiting" label="Waiting for input" />}>
    <Conversation entries={catalogConversation.slice(0, 2)} label="Implementation conversation" />
    <Surface as="section" variant="subtle" bordered>
      <Text role="section">The agent needs a decision</Text>
      <Text>Should the catalog keep inherited pine as the default brand layer?</Text>
      <Field><Field.Label>Your answer</Field.Label><TextArea rows={3} /></Field>
      <ActionButton variant="primary">Send answer</ActionButton>
    </Surface>
  </IssueDetailScreen>,
});

export const RejectedCandidateAndActiveRepair = meta.story({
  render: renderRepair,
});

export const CompletedResult = meta.story({
  render: renderCompleted,
});

export const ApprovedReview = meta.story({
  render: () => <IssueDetailScreen title={catalogIssue.title}
    navigation={<nav class="ui-tabs-list" aria-label="Issue sections"><a href="#implementation">Implementation</a><a href="#reviews" aria-current="page">Reviews</a></nav>}
    properties={<Status phase="completed" label="Review approved" />}>
    <Surface as="section" bordered>
      <div class="catalog-row"><Status phase="completed" label="Correctness: Approved" /><Status phase="completed" label="Tests: Approved" /></div>
      <Text>The candidate preserves route and API behavior and includes browser interaction coverage for the repaired layout.</Text>
    </Surface>
  </IssueDetailScreen>,
});

export const Mobile320LongCode = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: renderCompleted,
});

export const DarkReducedMotion = meta.story({
  globals: { viewport: { value: "desktop1440", isRotated: false }, theme: "dark", motion: "reduce" },
  render: renderRepair,
});
