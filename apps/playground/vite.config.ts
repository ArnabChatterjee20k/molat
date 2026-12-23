import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

// molat-server, for /unfurl, /image and /assets: same-origin through this proxy, as in production behind a reverse proxy.
const server = process.env.MOLAT_SERVER_URL ?? "http://127.0.0.1:8080";

/**
 * Writes `service-worker.js` into the build: the hand-written worker (service-worker.js in this folder) preceded by
 * the list of every built file, so it can keep the app shell for offline use, and a build id taken from their
 * contents, so a new build gets a new cache and the old one is deleted when the new worker activates.
 */
function precacheServiceWorker(): Plugin {
  return {
    name: "molat-precache-service-worker",
    apply: "build",
    // After Vite's own plugins, so the HTML pages are already in the bundle.
    enforce: "post",
    generateBundle(_options, bundle) {
      const hash = createHash("sha256");
      const files: string[] = [];
      for (const fileName of Object.keys(bundle).sort()) {
        const output = bundle[fileName]!;
        if (fileName.endsWith(".map")) continue;
        files.push(fileName);
        hash.update(fileName).update(output.type === "chunk" ? output.code : output.source);
      }
      const buildId = hash.digest("hex").slice(0, 16);
      const source = readFileSync(resolve(import.meta.dirname, "service-worker.js"), "utf8");
      this.emitFile({
        type: "asset",
        fileName: "service-worker.js",
        source: `const BUILD_ID = ${JSON.stringify(buildId)};\nconst PRECACHE = ${JSON.stringify(files)};\n${source}`,
      });
    },
  };
}

/**
 * Fails the build when a page's own script holds code that another file loads: loading it would run that page's code on
 * the wrong page (#994). Load such code with `import()` in both pages.
 */
function pageScriptsStayApart(): Plugin {
  return {
    name: "molat-page-scripts-stay-apart",
    apply: "build",
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((output) => output.type === "chunk");
      for (const page of chunks) {
        if (!page.moduleIds.some((id) => id.endsWith(".html"))) continue;
        const loader = chunks.find((chunk) => [...chunk.imports, ...chunk.dynamicImports].includes(page.fileName));
        if (loader) this.error(`${loader.fileName} loads ${page.fileName}, the script of a page. Load what they share with import() in that page's code.`);
      }
    },
  };
}

/** Every page of the playground that a build holds; bench.html is for the benchmarks only. */
const pages = ["index", "editing", "suggestions", "embeds", "present", "presenter", "offline"];

/**
 * With `vite build --mode e2e`, adds what the browser tests open besides the built pages: the example backends' page, the
 * benchmark page, and two packages the tests import by address, as /_app/package-<name>.js.
 */
function inputsOfBrowserTests(): Plugin {
  return {
    name: "molat-inputs-of-browser-tests",
    apply: (_config, { command, mode }) => command === "build" && mode === "e2e",
    config: () => ({
      build: {
        rollupOptions: {
          input: {
            backends: resolve(import.meta.dirname, "backends.html"),
            bench: resolve(import.meta.dirname, "bench.html"),
            "package-embeds": resolve(import.meta.dirname, "../../packages/embeds/src/index.ts"),
            "package-engine": resolve(import.meta.dirname, "../../packages/engine/src/index.ts"),
          },
          preserveEntrySignatures: "exports-only",
          output: { entryFileNames: ({ name }) => (name.startsWith("package-") ? "_app/[name].js" : "_app/[name]-[hash].js") },
        },
      },
    }),
  };
}

// `base: "./"` keeps the built pages working from any folder, such as /molat/playground/ on GitHub Pages.
export default defineConfig({
  base: "./",
  // Every page in this folder, not only the built ones: a dependency first found when a page opens makes the dev server
  // reload every open page, which broke other e2e tests now and then (#718).
  optimizeDeps: { entries: ["*.html"] },
  plugins: [pageScriptsStayApart(), precacheServiceWorker(), inputsOfBrowserTests()],
  // Set by deploy/pages/build-site.sh, whose site is static files only. Read by src/embeds.ts.
  define: { MOLAT_WITHOUT_SERVER: JSON.stringify(process.env.MOLAT_WITHOUT_SERVER === "1") },
  server: {
    port: 5199,
    strictPort: true,
    proxy: { "/unfurl": server, "/image": server, "/assets": server },
  },
  // The preview proxies the same server routes as the dev server, /assets included, so a `#token` upload works there.
  preview: { proxy: { "/unfurl": server, "/image": server, "/assets": server } },
  build: {
    // Built files live under /_app/, never /assets/: that path is molat-server's image upload route, and a same-origin
    // deployment (or this preview) would send every built script to the server.
    assetsDir: "_app",
    rollupOptions: { input: Object.fromEntries(pages.map((page) => [page, resolve(import.meta.dirname, `${page}.html`)])) },
  },
});
