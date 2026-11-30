import { createSignal } from "solid-js";
import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { catalogIssue } from "../fixtures/catalog";
import { ActionButton, Field, Input, Status, Surface, Text } from "../ui";
import { IssueDetailScreen } from "./issue-detail-screen";

const meta = preview.meta({ title: "Screens/Issue detail" });

const navigation = () => <nav class="ui-tabs-list" aria-label="Issue sections"><a href="#overview" aria-current="page">Overview</a><a href="#activity">Activity</a><a href="#implementation">Implementation</a><a href="#reviews">Reviews</a></nav>;

const renderOverview = () => <IssueDetailScreen title={catalogIssue.title}
  context={<div class="catalog-row"><a href="#issues">‹ Issues</a><Text role="code" tone="secondary">{catalogIssue.issue_key}</Text></div>}
  properties={<div class="catalog-row"><Status phase={catalogIssue.status} label="In progress" /><span>High priority</span><span>{catalogIssue.assigneeName}</span></div>}
  actions={<><ActionButton variant="secondary">Follow issue</ActionButton><ActionButton variant="tertiary">Archive issue</ActionButton></>}
  navigation={navigation()}>
  <div class="catalog-grid">
    <Surface as="section" bordered><Text role="section">Description</Text><Text>{catalogIssue.description}</Text><Text role="section">Completion criteria</Text><Text>{catalogIssue.criteria}</Text></Surface>
    <Surface as="aside" variant="subtle"><Text role="section">Organization</Text><Text tone="secondary">2 labels · No parent issue · Due 12 Dec</Text></Surface>
  </div>
</IssueDetailScreen>;

export const Overview = meta.story({ render: renderOverview });
export const Error = meta.story({ render: () => <IssueDetailScreen title="PIK-142" error="The issue could not be loaded." retry={() => undefined}><span /></IssueDetailScreen> });
export const Edit = meta.story({
  render: () => {
    const [title, setTitle] = createSignal(catalogIssue.title);
    return <IssueDetailScreen title={catalogIssue.title} navigation={navigation()}>
      <Surface as="section" bordered><Field value={title()} onChange={setTitle}><Field.Label>Issue title</Field.Label><Input /></Field><ActionButton variant="primary">Save issue</ActionButton></Surface>
    </IssueDetailScreen>;
  },
  play: async ({ canvas, userEvent }) => {
    const input = canvas.getByLabelText("Issue title");
    await userEvent.clear(input);
    await userEvent.type(input, "Readable implementation history");
    await expect(input).toHaveValue("Readable implementation history");
  },
});
export const Busy = meta.story({ render: () => <IssueDetailScreen title={catalogIssue.title} actions={<ActionButton busy busyLabel="Updating issue…">Update issue</ActionButton>} navigation={navigation()}><span /></IssueDetailScreen> });
export const Mobile320 = meta.story({ globals: { viewport: { value: "mobile320", isRotated: false } }, render: renderOverview });
