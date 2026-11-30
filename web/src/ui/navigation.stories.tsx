import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { Tabs } from "./tabs";

const meta = preview.meta({
  title: "Components/Tabs",
});

export const KeyboardNavigation = meta.story({
  render: () => <Tabs defaultValue="overview">
    <Tabs.List aria-label="Issue sections">
      <Tabs.Trigger value="overview">Overview</Tabs.Trigger>
      <Tabs.Trigger value="implementation">Implementation</Tabs.Trigger>
      <Tabs.Trigger value="reviews">Reviews</Tabs.Trigger>
    </Tabs.List>
    <Tabs.Content value="overview">Issue context and properties</Tabs.Content>
    <Tabs.Content value="implementation">Implementation conversation</Tabs.Content>
    <Tabs.Content value="reviews">Review evidence and findings</Tabs.Content>
  </Tabs>,
  play: async ({ canvas, userEvent }) => {
    const overview = canvas.getByRole("tab", { name: "Overview" });
    const implementation = canvas.getByRole("tab", { name: "Implementation" });
    overview.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(implementation).toHaveFocus();
    await expect(implementation).toHaveAttribute("aria-selected", "true");
    await expect(getComputedStyle(implementation).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    await expect(getComputedStyle(implementation).borderBottomWidth).toBe("0px");
  },
});

export const LinkNavigation = meta.story({
  render: () => <nav class="ui-tabs-list" aria-label="Issue sections">
    <a href="#overview">Overview</a>
    <a href="#implementation" aria-current="page">Implementation</a>
    <a href="#reviews">Reviews</a>
  </nav>,
  play: async ({ canvas }) => {
    const current = canvas.getByRole("link", { name: "Implementation" });
    await expect(current).toHaveAttribute("aria-current", "page");
    await expect(getComputedStyle(current).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    await expect(getComputedStyle(current).textDecorationLine).toBe("none");
  },
});
