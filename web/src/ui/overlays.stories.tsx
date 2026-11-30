import { expect, screen, waitFor } from "storybook/test";
import preview from "../../.storybook/preview";
import { Dialog } from "./dialog";
import { Tooltip } from "./tooltip";

const meta = preview.meta({
  title: "Components/Overlays",
});

export const DialogFocusRestoration = meta.story({
  render: () => <Dialog>
    <Dialog.Trigger class="ui-action" data-variant="primary" data-size="medium">Open device details</Dialog.Trigger>
    <Dialog.Content>
      <Dialog.Title>Device details</Dialog.Title>
      <Dialog.Description>Review the device identity before changing its grant.</Dialog.Description>
      <Dialog.Close class="ui-action" data-variant="secondary" data-size="medium">Close</Dialog.Close>
    </Dialog.Content>
  </Dialog>,
  play: async ({ canvas, userEvent }) => {
    const trigger = canvas.getByRole("button", { name: "Open device details" });
    await userEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Device details" });
    await expect(dialog.getAnimations().length).toBeGreaterThan(0);
    await waitFor(() => expect(dialog).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await expect(screen.queryByRole("dialog", { name: "Device details", hidden: true })).not.toBeNull();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Device details", hidden: true })).toBeNull());
    await expect(trigger).toHaveFocus();
    await expect(trigger.closest('[aria-hidden="true"]')).toBeNull();

    await userEvent.click(trigger);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Device details" })).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await expect(screen.queryByRole("dialog", { name: "Device details", hidden: true })).not.toBeNull();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Device details", hidden: true })).toBeNull());
    await expect(trigger).toHaveFocus();
  },
});

export const SupplementaryTooltip = meta.story({
  render: () => <Tooltip content="Copy the issue URL to the clipboard">Copy issue link</Tooltip>,
  play: async ({ canvas, userEvent }) => {
    const trigger = canvas.getByText("Copy issue link");
    const startedAt = performance.now();
    await userEvent.hover(trigger);
    const tooltip = await screen.findByRole("tooltip");
    await expect(performance.now() - startedAt).toBeLessThan(450);
    await expect(tooltip.getAnimations().length).toBeGreaterThan(0);
    await userEvent.unhover(trigger);
    await waitFor(() => expect(tooltip).toHaveAttribute("data-closed"));
    await expect(document.body.contains(tooltip)).toBe(true);
    await waitFor(() => expect(document.body.contains(tooltip)).toBe(false));

    await userEvent.hover(trigger);
    const reopenedTooltip = await screen.findByRole("tooltip");
    await userEvent.unhover(trigger);
    await waitFor(() => expect(reopenedTooltip).toHaveAttribute("data-closed"));
    await expect(document.body.contains(reopenedTooltip)).toBe(true);
    await waitFor(() => expect(document.body.contains(reopenedTooltip)).toBe(false));
  },
});

export const ReducedMotionDialog = meta.story({
  globals: { motion: "reduce" },
  render: () => <Dialog>
    <Dialog.Trigger class="ui-action" data-variant="primary" data-size="medium">Open reduced motion dialog</Dialog.Trigger>
    <Dialog.Content>
      <Dialog.Title>Reduced motion dialog</Dialog.Title>
      <Dialog.Description>State changes remain visible without spatial movement.</Dialog.Description>
      <Dialog.Close class="ui-action" data-variant="secondary" data-size="medium">Close</Dialog.Close>
    </Dialog.Content>
  </Dialog>,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Open reduced motion dialog" }));
    const dialog = screen.getByRole("dialog", { name: "Reduced motion dialog" });
    const keyframes = dialog.getAnimations().flatMap((animation) =>
      animation.effect instanceof KeyframeEffect ? animation.effect.getKeyframes() : []);
    await expect(keyframes.some((frame) => frame.opacity !== undefined)).toBe(true);
    await expect(keyframes.every((frame) => frame.transform === undefined || frame.transform === "none")).toBe(true);
  },
});
