import { defineMain } from "storybook-solidjs-vite";

export default defineMain({
  framework: {
    name: "storybook-solidjs-vite",
    options: { docgen: false },
  },
  stories: ["../src/**/*.stories.@(js|jsx|ts|tsx)"],
});
