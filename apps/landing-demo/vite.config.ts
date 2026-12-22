import { resolve } from "node:path";
import { defineConfig } from "vite";

// Builds one module, live-demo.js, that site/assets/landing.js imports; the rest loads from it by relative URL,
// so the demo works from any folder the site is served from.
export default defineConfig({
  base: "./",
  build: {
    assetsDir: "_app",
    rollupOptions: {
      input: resolve(import.meta.dirname, "src/live-demo.ts"),
      // Keeps the module's export, which landing.js calls.
      preserveEntrySignatures: "strict",
      output: { entryFileNames: "live-demo.js" },
    },
  },
});
