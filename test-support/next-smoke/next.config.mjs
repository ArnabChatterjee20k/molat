// CI-only smoke test: an App Router app that renders <molat-editor> from a server component, and
// imports @molat/elements in a client component, with StrictMode on. Not built locally (see the
// next-smoke CI job).
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

export default {
  reactStrictMode: true,
  transpilePackages: ["@molat/elements", "@molat/view", "@molat/engine"],
  turbopack: { root },
  outputFileTracingRoot: root,
};
