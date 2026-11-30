import { For } from "solid-js";
import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { catalogIssue } from "../fixtures/catalog";
import { ActionLink } from "../ui";
import { Collection } from "./collection";
import { AppShell } from "./app-shell";
import { IssueRow } from "./issue-row";

const issues = Array.from({ length: 18 }, (_, index) => ({
  ...catalogIssue,
  id: `${catalogIssue.id}-${index + 1}`,
  issue_key: `PIK-${142 - index}`,
  title: index === 2 ? `${catalogIssue.title} /nix/store/3p5jv2as54j0pjmxf0k9v4xj8r4xw6g8-pika-pi-design-catalog` : catalogIssue.title,
}));

const meta = preview.meta({
  title: "Patterns/Collection",
});

const renderPopulated = () => <Collection title="Issues" count={issues.length} description="Plan and follow repository work."
  actions={<ActionLink variant="primary" href="#new-issue">New issue</ActionLink>}>
  <div><For each={issues}>{(issue, index) => <IssueRow issue={issue} href={`#${issue.issue_key}`} updated={`${index() + 1}m ago`} />}</For></div>
</Collection>;

const renderNarrowLongData = () => <Collection title="Issues" count={1} description="Plan and follow repository work.">
  <IssueRow issue={{ ...issues[2], assigneeName: "alexandria-montgomery-johnson@example.test" }} href="#long-data" updated="12,482m ago" />
</Collection>;

export const Populated = meta.story({
  globals: { viewport: { value: "desktop1440", isRotated: false } },
  render: renderPopulated,
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.tab();
    await expect(canvas.getByRole("link", { name: "New issue" })).toHaveFocus();
    await userEvent.tab();
    await expect(canvas.getAllByRole("link")[1]).toHaveFocus();
    const firstRow = canvasElement.querySelector<HTMLElement>(".pattern-issue-row");
    if (!firstRow) throw new globalThis.Error("Expected an issue row");
    await expect(Math.round(firstRow.getBoundingClientRect().height)).toBeLessThanOrEqual(40);
    await expect(canvas.getAllByRole("link")[1]).toHaveAttribute("title", catalogIssue.title);
  },
});

export const Loading = meta.story({ render: () => <Collection title="Issues" state={{ kind: "loading" }}><span /></Collection> });
export const Empty = meta.story({ render: () => <Collection title="Issues" count={0} state={{ kind: "empty", label: "No issues yet" }}
  emptyAction={<ActionLink variant="primary" href="#new">Create issue</ActionLink>}><span /></Collection> });
export const Error = meta.story({ render: () => <Collection title="Issues" state={{ kind: "error", label: "Check the Central connection and try again." }}><span /></Collection> });
export const StaleRefreshError = meta.story({ render: () => <Collection title="Issues" count={1} state={{ kind: "error", label: "Refresh failed. Showing the last known issues.", stale: true }}>
  <IssueRow issue={catalogIssue} href="#PIK-142" />
</Collection> });

export const NarrowLongData = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: renderNarrowLongData,
  play: async ({ canvas, canvasElement }) => {
    const root = canvasElement.ownerDocument.documentElement;
    await expect(root.scrollWidth).toBe(root.clientWidth);
    const firstRow = canvasElement.querySelector<HTMLElement>(".pattern-issue-row");
    if (!firstRow) throw new globalThis.Error("Expected an issue row");
    await expect(firstRow.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    await expect(canvas.getByText("design-system")).toBeVisible();
    await expect(canvas.getByText("repair-loop")).toBeVisible();
  },
});

export const MobileShortRow = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: () => <Collection title="Issues" count={1}>
    <IssueRow issue={{ ...catalogIssue, title: "Fix login focus", labels: [] }} href="#short-row" />
  </Collection>,
  play: async ({ canvas }) => {
    const link = canvas.getByRole("link", { name: /PIK-142.*Fix login focus/ });
    await expect(link.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  },
});

export const TabletSelectableRow = meta.story({
  parameters: { layout: "fullscreen" },
  globals: { viewport: { value: "tablet768", isRotated: false } },
  render: () => <AppShell navigation={[]}>
    <Collection title="Issues" count={1}>
      <IssueRow issue={{ ...catalogIssue, issue_key: "search-north-1", assigneeName: "Mina Park" }} href="#tablet-row" checked={false} onChecked={() => undefined}
        actions={<><span>2 blockers</span><span>Overdue · Dec 3, 2026</span></>} updated="4m ago" />
    </Collection>
  </AppShell>,
  play: async ({ canvasElement }) => {
    const root = canvasElement.ownerDocument.documentElement;
    await expect(root.scrollWidth).toBe(root.clientWidth);
    const row = canvasElement.querySelector<HTMLElement>(".pattern-issue-row");
    const title = canvasElement.querySelector<HTMLElement>(".pattern-issue-row .ui-entity-title > a > span:last-child");
    if (!row || !title) throw new globalThis.Error("Expected a selectable issue row");
    const coarsePointer = matchMedia("(pointer: coarse)").matches;
    await expect(Math.round(row.getBoundingClientRect().height)).toBeLessThanOrEqual(coarsePointer ? 45 : 40);
    await expect(title.getBoundingClientRect().width).toBeGreaterThan(80);
  },
});

export const ConstrainedDesktopRow = meta.story({
  parameters: { layout: "fullscreen" },
  globals: { viewport: { value: "desktop1000", isRotated: false } },
  render: () => <AppShell navigation={[]}>
    <Collection title="Issues" count={1}>
      <IssueRow issue={{
        ...catalogIssue,
        issue_key: "search-north-1",
        assigneeName: "Alexandria Montgomery-Johnson",
        labels: [...catalogIssue.labels, { id: "label-customer-escalation", name: "customer-escalation" }],
      }} href="#desktop-boundary" checked={false} onChecked={() => undefined}
        actions={<><span>2 blockers</span><span>Overdue · Dec 3, 2026</span></>} updated="12,482m ago" />
    </Collection>
  </AppShell>,
  play: async ({ canvasElement }) => {
    const root = canvasElement.ownerDocument.documentElement;
    const row = canvasElement.querySelector<HTMLElement>(".pattern-issue-row");
    const title = canvasElement.querySelector<HTMLElement>(".pattern-issue-row .ui-entity-title > a > span:last-child");
    if (!row || !title) throw new globalThis.Error("Expected a constrained desktop issue row");
    await expect(root.scrollWidth).toBe(root.clientWidth);
    const coarsePointer = matchMedia("(pointer: coarse)").matches;
    await expect(Math.round(row.getBoundingClientRect().height)).toBeLessThanOrEqual(coarsePointer ? 45 : 40);
    await expect(title.getBoundingClientRect().width).toBeGreaterThan(80);
  },
});
