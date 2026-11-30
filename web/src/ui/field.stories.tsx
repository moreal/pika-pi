import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { Field } from "./field";
import { Input, TextArea } from "./input";

const meta = preview.meta({
  title: "Components/Field",
});

const renderStates = () => <div class="catalog-grid">
    <Field>
      <Field.Label>Issue title</Field.Label>
      <Input placeholder="Describe the outcome" />
      <Field.Description>Use a short, scannable title.</Field.Description>
    </Field>
    <Field validationState="invalid">
      <Field.Label>Repository path</Field.Label>
      <Input value="outside/workspace" />
      <Field.Error>Choose a path inside the registered project.</Field.Error>
    </Field>
    <Field disabled>
      <Field.Label>Worker profile</Field.Label>
      <Input value="release-reviewer" />
      <Field.Description>This field is locked while the run is active.</Field.Description>
    </Field>
  </div>;

export const States = meta.story({
  render: renderStates,
  play: async ({ canvas, userEvent }) => {
    const input = canvas.getByPlaceholderText("Describe the outcome");
    const description = canvas.getByText("Use a short, scannable title.");
    await expect(getComputedStyle(input, "::placeholder").color).toBe(getComputedStyle(description).color);
    const invalid = canvas.getByDisplayValue("outside/workspace");
    const invalidBorder = getComputedStyle(invalid).borderColor;
    await userEvent.hover(invalid);
    await expect(getComputedStyle(invalid).borderColor).toBe(invalidBorder);
  },
});

export const DarkStates = meta.story({
  globals: { theme: "dark" },
  render: renderStates,
  play: async ({ canvas }) => {
    const input = canvas.getByPlaceholderText("Describe the outcome");
    const description = canvas.getByText("Use a short, scannable title.");
    await expect(getComputedStyle(input, "::placeholder").color).toBe(getComputedStyle(description).color);
  },
});

export const LongContent = meta.story({
  render: () => <Field>
    <Field.Label>Implementation instructions</Field.Label>
    <TextArea rows={5} value="Verify that extremely long paths such as /nix/store/3p5jv2as54j0pjmxf0k9v4xj8r4xw6g8-pika-pi-design-catalog/share/storybook-static never force the page itself beyond a 320px viewport." />
    <Field.Description>Long prose wraps; code and paths remain selectable.</Field.Description>
  </Field>,
});

export const KeyboardAndLabel = meta.story({
  render: () => <Field>
    <Field.Label>Search issues</Field.Label>
    <Input type="search" />
  </Field>,
  play: async ({ canvas, userEvent }) => {
    const input = canvas.getByRole("searchbox", { name: "Search issues" });
    await userEvent.click(canvas.getByText("Search issues"));
    await expect(input).toHaveFocus();
    await userEvent.type(input, "repair loop");
    await expect(input).toHaveValue("repair loop");
    const focusBorder = getComputedStyle(input).borderColor;
    await userEvent.hover(input);
    await expect(Math.round(input.getBoundingClientRect().height)).toBe(32);
    await expect(getComputedStyle(input).borderColor).toBe(focusBorder);
    await expect(getComputedStyle(input).boxShadow).not.toBe("none");
  },
});
