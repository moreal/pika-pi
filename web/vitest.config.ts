import path from "node:path";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config";

export default mergeConfig(viteConfig, defineConfig({
  optimizeDeps: {
    include: ["dompurify", "marked"],
  },
  test: {
    projects: [{
      extends: true,
      plugins: [storybookTest({ configDir: path.join(import.meta.dirname, ".storybook") })],
      test: {
        name: "storybook",
        browser: {
          enabled: true,
          headless: true,
          provider: playwright({}),
          instances: [{ browser: "chromium" }],
        },
      },
    }],
  },
}));
