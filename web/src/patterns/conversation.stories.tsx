import { expect, waitFor } from "storybook/test";
import preview from "../../.storybook/preview";
import { catalogConversation } from "../fixtures/catalog";
import { Conversation } from "./conversation";

const meta = preview.meta({
  title: "Patterns/Conversation and tool calls",
});

const renderConversation = () => <Conversation entries={catalogConversation} label="Implementation conversation" />;

export const ImplementationConversation = meta.story({
  render: renderConversation,
  play: async ({ canvas, userEvent }) => {
    const failedTool = canvas.getByText("command", { selector: "strong" }).closest("summary");
    await expect(failedTool).not.toBeNull();
    if (!failedTool) return;
    const disclosure = failedTool.querySelector<HTMLElement>(".pattern-tool-call-title");
    if (!disclosure) throw new Error("Expected a tool disclosure marker");
    const closedTransform = getComputedStyle(disclosure, "::before").transform;
    await expect(getComputedStyle(disclosure, "::before").content).not.toBe("none");
    await userEvent.click(failedTool);
    await waitFor(() => expect(getComputedStyle(disclosure, "::before").transform).not.toBe(closedTransform));
    await expect(canvas.getByText("Expected document.scrollWidth to equal viewport width: 391 !== 320")).toBeVisible();
  },
});

export const Mobile320LongCode = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: renderConversation,
  play: async ({ canvas, canvasElement, userEvent }) => {
    const tool = canvas.getByText("read", { selector: "strong" }).closest("summary");
    if (!tool) throw new Error("Expected the read tool call");
    await userEvent.click(tool);
    const output = canvasElement.querySelector<HTMLElement>("pre");
    if (!output) throw new Error("Expected opened tool output");
    const root = canvasElement.ownerDocument.documentElement;
    await expect(root.scrollWidth).toBe(root.clientWidth);
    await expect(output.scrollWidth).toBeGreaterThan(output.clientWidth);
  },
});

export const DarkReducedMotion = meta.story({
  globals: { theme: "dark", motion: "reduce" },
  render: renderConversation,
});
