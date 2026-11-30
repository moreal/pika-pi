import { For } from "solid-js";
import { expect } from "storybook/test";
import preview from "../../.storybook/preview";
import { Surface, Text } from "../ui";

const semanticColors = [
  ["Canvas", "--color-bg-canvas"],
  ["Surface", "--color-bg-surface"],
  ["Subtle", "--color-bg-subtle"],
  ["Raised", "--color-bg-raised"],
  ["Primary text", "--color-fg-primary"],
  ["Secondary text", "--color-fg-secondary"],
  ["Accent", "--color-bg-brand-solid"],
  ["Selection", "--color-bg-selected"],
  ["Focus", "--color-stroke-focus"],
] as const;

const scaleColors = [
  ["Neutral 50", "--scale-color-neutral-50"],
  ["Neutral 100", "--scale-color-neutral-100"],
  ["Neutral 300", "--scale-color-neutral-300"],
  ["Neutral 500", "--scale-color-neutral-500"],
  ["Neutral 700", "--scale-color-neutral-700"],
  ["Neutral 900", "--scale-color-neutral-900"],
  ["Accent 100", "--scale-color-accent-100"],
  ["Accent 300", "--scale-color-accent-300"],
  ["Accent 500", "--scale-color-accent-500"],
  ["Accent 700", "--scale-color-accent-700"],
] as const;

const meta = preview.meta({
  title: "Foundations/Tokens",
});

export const SemanticColorRoles = meta.story({
  render: () => <div class="catalog-grid">
    <For each={semanticColors}>{([label, token]) =>
      <Surface bordered padding="compact">
        <div aria-hidden="true" style={{ "block-size": "4rem", "border-radius": "var(--component-control-radius)", background: `var(${token})`, border: "1px solid var(--color-stroke-subtle)" }} />
        <Text as="strong" role="label">{label}</Text>
        <Text role="code" tone="secondary">{token}</Text>
      </Surface>
    }</For>
  </div>,
});

export const ScalePalette = meta.story({
  render: () => <div class="catalog-grid">
    <For each={scaleColors}>{([label, token]) =>
      <div class="catalog-stack">
        <div aria-hidden="true" style={{ "block-size": "var(--scale-size-12)", "border-radius": "var(--component-control-radius)", background: `var(${token})`, border: "1px solid var(--color-stroke-subtle)" }} />
        <Text role="meta" tone="secondary">{label}</Text>
      </div>
    }</For>
  </div>,
});

export const Typography = meta.story({
  render: () => <div class="catalog-stack">
    <Text role="screen">Calm chrome keeps product work in focus</Text>
    <Text role="section">Compact hierarchy, every operational state</Text>
    <Text>Body text keeps implementation conversations comfortable to read at a restrained measure.</Text>
    <Text role="label">Compact labels support dense issue scanning</Text>
    <Text role="meta" tone="secondary">Updated 4 minutes ago · 12 review events</Text>
    <Text role="code">sha256:8fd31d9c7bdb4d13a83079a4a61c4d74</Text>
  </div>,
});

export const Density = meta.story({
  render: () => <div class="catalog-stack">
    <div class="catalog-row"><Text role="label">Fine-pointer control</Text><span style={{ "inline-size": "var(--scale-size-12)", "block-size": "var(--component-control-height)", background: "var(--color-bg-control)", border: "1px solid var(--color-stroke-control)", "border-radius": "var(--component-control-radius)" }} /></div>
    <div class="catalog-row"><Text role="label">Dense issue row</Text><span style={{ "inline-size": "var(--scale-size-12)", "block-size": "var(--component-row-height-dense)", background: "var(--color-bg-subtle)", border: "1px solid var(--color-stroke-subtle)" }} /></div>
    <div class="catalog-row"><Text role="label">Coarse-pointer target</Text><span style={{ "inline-size": "var(--scale-size-12)", "block-size": "var(--component-row-height-touch)", background: "var(--color-bg-brand-weak)", border: "1px solid var(--color-stroke-subtle)", "border-radius": "var(--component-control-radius)" }} /></div>
  </div>,
});

const themePanel = (theme: "light" | "dark") => <div data-theme={theme} data-testid={`linear-${theme}-theme`} style={{
  display: "grid",
  gap: "var(--scale-space-3)",
  padding: "var(--scale-space-4)",
  background: "var(--color-bg-canvas)",
  color: "var(--color-fg-primary)",
  border: "1px solid var(--color-stroke-subtle)",
  "border-radius": "var(--component-surface-radius)",
}}>
  <Text role="label">{theme === "light" ? "Light" : "Dark"}</Text>
  <div data-testid={`linear-${theme}-surface`} style={{ padding: "var(--scale-space-3)", background: "var(--color-bg-surface)", border: "1px solid var(--color-stroke-subtle)" }}>
    <Text>Work surface</Text>
  </div>
  <div data-testid={`linear-${theme}-accent`} style={{ "block-size": "var(--scale-size-8)", background: "var(--color-bg-brand-solid)", "border-radius": "var(--component-control-radius)" }} />
</div>;

export const LinearThemeModel = meta.story({
  render: () => <div class="catalog-grid">
    {themePanel("light")}
    {themePanel("dark")}
  </div>,
  play: async ({ canvas }) => {
    const resolve = (container: HTMLElement, property: "background-color" | "border-color", value: string) => {
      const probe = document.createElement("span");
      probe.style.setProperty(property, value);
      probe.style.borderStyle = "solid";
      container.append(probe);
      const resolved = getComputedStyle(probe).getPropertyValue(property);
      probe.remove();
      return resolved;
    };
    const lightTheme = canvas.getByTestId("linear-light-theme");
    const darkTheme = canvas.getByTestId("linear-dark-theme");
    const lightSurface = getComputedStyle(canvas.getByTestId("linear-light-surface")).backgroundColor;
    const darkSurface = getComputedStyle(canvas.getByTestId("linear-dark-surface")).backgroundColor;
    const lightAccent = getComputedStyle(canvas.getByTestId("linear-light-accent")).backgroundColor;
    const darkAccent = getComputedStyle(canvas.getByTestId("linear-dark-accent")).backgroundColor;

    await expect(getComputedStyle(lightTheme).backgroundColor).toBe(resolve(lightTheme, "background-color", "var(--scale-color-neutral-50)"));
    await expect(getComputedStyle(darkTheme).backgroundColor).toBe(resolve(darkTheme, "background-color", "var(--scale-color-neutral-975)"));
    await expect(lightSurface).toBe(resolve(lightTheme, "background-color", "var(--scale-color-neutral-0)"));
    await expect(darkSurface).toBe(resolve(darkTheme, "background-color", "var(--scale-color-neutral-950)"));
    await expect(lightAccent).toBe(resolve(lightTheme, "background-color", "var(--scale-color-accent-600)"));
    await expect(darkAccent).toBe(resolve(darkTheme, "background-color", "var(--scale-color-accent-400)"));
    await expect(getComputedStyle(lightTheme).color).toBe(resolve(lightTheme, "border-color", "var(--scale-color-neutral-900)"));
    await expect(getComputedStyle(darkTheme).color).toBe(resolve(darkTheme, "border-color", "var(--scale-color-neutral-100)"));
    await expect(resolve(lightTheme, "border-color", "var(--color-stroke-focus)")).toBe(resolve(lightTheme, "border-color", "var(--scale-color-accent-600)"));
    await expect(resolve(darkTheme, "border-color", "var(--color-stroke-focus)")).toBe(resolve(darkTheme, "border-color", "var(--scale-color-accent-400)"));
  },
});
