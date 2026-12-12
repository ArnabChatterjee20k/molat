// CI-only smoke test: an App Router app that imports @molat/react from a server component and
// renders it on the server with StrictMode on. Not built locally (see the next-smoke CI job).
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

export default {
  reactStrictMode: true,
  transpilePackages: ["@molat/react", "@molat/elements", "@molat/view", "@molat/engine"],
  turbopack: { root },
  outputFileTracingRoot: root,
};
