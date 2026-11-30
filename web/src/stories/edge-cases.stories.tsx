import preview from "../../.storybook/preview";
import { catalogConversation, catalogIssue } from "../fixtures/catalog";
import { Conversation } from "../patterns/conversation";
import { IssueRow } from "../patterns/issue-row";

const meta = preview.meta({
  title: "Edge cases/Long data and 320px",
  globals: { viewport: { value: "mobile320", isRotated: false } },
});

export const UnbreakableIdentity = meta.story({
  render: () => <IssueRow issue={{ ...catalogIssue, issue_key: "PIK-123456789012345678901234567890", title: `${catalogIssue.title} sha256:8fd31d9c7bdb4d13a83079a4a61c4d748fd31d9c7bdb4d13a83079a4a61c4d74` }} href="#long" />,
});

export const ConversationOutput = meta.story({ render: () => <Conversation entries={catalogConversation} /> });
