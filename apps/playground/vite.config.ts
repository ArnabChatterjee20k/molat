import { resolve } from "node:path";
import { defineConfig } from "vite";

// molat-server, for /unfurl, /image and /assets: same-origin through this proxy, as in production behind a reverse proxy.
const server = process.env.MOLAT_SERVER_URL ?? "http://127.0.0.1:8080";

export default defineConfig({
  server: {
    port: 5199,
    strictPort: true,
    proxy: { "/unfurl": server, "/image": server, "/assets": server },
  },
  build: {
    rollupOptions: { input: { main: resolve(import.meta.dirname, "index.html"), editing: resolve(import.meta.dirname, "editing.html"), embeds: resolve(import.meta.dirname, "embeds.html"), suggestions: resolve(import.meta.dirname, "suggestions.html") } },
  },
});
