import addonA11y from "@storybook/addon-a11y";
import addonDocs from "@storybook/addon-docs";
import addonVitest from "@storybook/addon-vitest";
import { createJSXDecorator, definePreview } from "storybook-solidjs-vite";
import "../src/styles.css";
import "./preview.css";

const withCatalogEnvironment = createJSXDecorator((Story, context) => {
  const theme = typeof context.globals.theme === "string" ? context.globals.theme : "light";
  const motion = typeof context.globals.motion === "string" ? context.globals.motion : "full";
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.motion = motion;
  return <div class="catalog-story"><Story /></div>;
});

export default definePreview({
  addons: [addonDocs(), addonA11y(), addonVitest()],
  tags: ["autodocs", "test"],
  initialGlobals: {
    theme: "light",
    motion: "full",
  },
  globalTypes: {
    theme: {
      description: "Semantic color theme",
      toolbar: {
        icon: "contrast",
        items: [
          { value: "light", title: "Light" },
          { value: "dark", title: "Dark" },
          { value: "system", title: "System" },
        ],
      },
    },
    motion: {
      description: "Motion preference",
      toolbar: {
        icon: "timer",
        items: [
          { value: "full", title: "Full motion" },
          { value: "reduce", title: "Reduced motion" },
        ],
      },
    },
  },
  decorators: [withCatalogEnvironment],
  parameters: {
    layout: "padded",
    a11y: { test: "error" },
    controls: { expanded: true },
    options: { storySort: { order: ["Foundations", "Components", "Patterns", "Screens", "Edge cases"] } },
    viewport: {
      options: {
        mobile320: { name: "Mobile 320", styles: { width: "320px", height: "720px" }, type: "mobile" },
        tablet768: { name: "Tablet 768", styles: { width: "768px", height: "900px" }, type: "tablet" },
        desktop1000: { name: "Desktop 1000", styles: { width: "1000px", height: "900px" }, type: "desktop" },
        desktop1440: { name: "Desktop 1440", styles: { width: "1440px", height: "1000px" }, type: "desktop" },
      },
    },
  },
});
