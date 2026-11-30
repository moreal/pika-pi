import { expect, fn } from "storybook/test";
import preview from "../../.storybook/preview";
import { ActionButton, ActionLink } from "./action";
import { IconButton } from "./icon-button";

const meta = preview.meta({
  title: "Components/Action",
  component: ActionButton,
});

export const Hierarchy = meta.story({
  render: () => <div class="catalog-row">
    <ActionButton variant="primary">Create issue</ActionButton>
    <ActionButton variant="secondary">Save draft</ActionButton>
    <ActionButton variant="tertiary">Cancel</ActionButton>
    <ActionButton variant="danger">Revoke device</ActionButton>
    <ActionLink href="#action-link" variant="secondary">Open issue</ActionLink>
    <IconButton label="Copy issue link">⌘</IconButton>
  </div>,
  play: async ({ canvas, canvasElement }) => {
    const controlProbe = document.createElement("span");
    controlProbe.style.background = "var(--color-bg-control)";
    canvasElement.append(controlProbe);
    const controlTone = getComputedStyle(controlProbe).backgroundColor;
    controlProbe.remove();

    const secondary = canvas.getByRole("button", { name: "Save draft" });
    await expect(getComputedStyle(secondary).backgroundColor).toBe(controlTone);
    await expect(Math.round(secondary.getBoundingClientRect().height)).toBe(32);
    const pressProbe = document.createElement("span");
    pressProbe.style.transform = "scale(var(--component-action-press-scale))";
    canvasElement.append(pressProbe);
    await expect(getComputedStyle(pressProbe).transform).toBe("matrix(0.96, 0, 0, 0.96, 0, 0)");
    pressProbe.remove();
  },
});

export const Disabled = meta.story({
  args: { children: "Unavailable", disabled: true },
});

export const BusyRejectsRepeatedActivation = meta.story({
  args: { children: "Save changes", busy: true, busyLabel: "Saving…", onClick: fn() },
  play: async ({ args, canvas, userEvent }) => {
    const action = canvas.getByRole("button", { name: "Saving…" });
    await expect(action).toHaveAttribute("aria-busy", "true");
    await userEvent.click(action);
    await expect(args.onClick).not.toHaveBeenCalled();
  },
});

export const KeyboardFocus = meta.story({
  args: { children: "Keyboard action", variant: "primary" },
  play: async ({ canvas, userEvent }) => {
    await userEvent.tab();
    const action = canvas.getByRole("button", { name: "Keyboard action" });
    await expect(action).toHaveFocus();
    await expect(getComputedStyle(action).outlineStyle).not.toBe("none");
  },
});

export const MobileTargets = meta.story({
  globals: { viewport: { value: "mobile320", isRotated: false } },
  render: () => <ActionButton variant="secondary">Touch action</ActionButton>,
  play: async ({ canvas }) => {
    const target = canvas.getByRole("button", { name: "Touch action" });
    await expect(target.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  },
});
