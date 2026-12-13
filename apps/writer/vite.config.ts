import { defineConfig } from "vite";

// `base: "./"` keeps the built page working from any folder, such as /writer/ next to the playground.
export default defineConfig({
  base: "./",
  server: { port: 5198, strictPort: true },
  // Not the default /assets/: that path is molat-server's image upload route when both share an origin.
  build: { assetsDir: "_app" },
});
