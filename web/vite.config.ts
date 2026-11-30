import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

export default defineConfig({
  plugins: [solid()],
  esbuild: { legalComments: "inline" },
  build: { rollupOptions: { input: { local: "index.html", central: "central.html" } } },
});
