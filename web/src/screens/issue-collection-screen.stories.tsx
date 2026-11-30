import { For } from "solid-js";
import preview from "../../.storybook/preview";
import { catalogIssue } from "../fixtures/catalog";
import { IssueRow } from "../patterns";
import { ActionLink } from "../ui";
import { IssueCollectionScreen } from "./issue-collection-screen";

const fixtures = Array.from({ length: 24 }, (_, index) => ({ ...catalogIssue, id: `${catalogIssue.id}-${index}`, issue_key: `PIK-${142 - index}` }));

const meta = preview.meta({ title: "Screens/Issues" });

const renderPopulated = () => <IssueCollectionScreen title="pika-pi" count={fixtures.length} description="Issues"
  actions={<ActionLink variant="primary" href="#new">New issue</ActionLink>}
  navigation={<nav class="issue-view-tabs" aria-label="Issue views"><a href="#list" aria-current="page">List</a><a href="#board">Board</a><a href="#archive">Archive</a></nav>}>
  <For each={fixtures}>{(issue) => <IssueRow issue={issue} href={`#${issue.issue_key}`} updated="4m ago" />}</For>
</IssueCollectionScreen>;

export const Populated = meta.story({ render: renderPopulated });
export const Loading = meta.story({ render: () => <IssueCollectionScreen title="pika-pi" description="Issues" state={{ kind: "loading" }}><span /></IssueCollectionScreen> });
export const Empty = meta.story({ render: () => <IssueCollectionScreen title="pika-pi" count={0} state={{ kind: "empty", label: "No issues yet" }} stateAction={<ActionLink href="#new" variant="primary">Create issue</ActionLink>}><span /></IssueCollectionScreen> });
export const Error = meta.story({ render: () => <IssueCollectionScreen title="pika-pi" state={{ kind: "error", label: "Check the connection and try again." }}><span /></IssueCollectionScreen> });
export const Mobile320Long = meta.story({ globals: { viewport: { value: "mobile320", isRotated: false } }, render: renderPopulated });
export const Desktop1440Dark = meta.story({ globals: { viewport: { value: "desktop1440", isRotated: false }, theme: "dark" }, render: renderPopulated });
