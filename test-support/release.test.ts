import { expect, test } from "vitest";
import { type Manifest, readPackages, undeclaredImports, unexpectedFiles, versionProblems } from "./release/manifests.ts";
import { publishedManifest } from "./release/pack.ts";

const packageOf = (name: string, more: Partial<Manifest> = {}): Manifest => ({ name, version: "1.2.0", exports: { ".": "./src/index.ts" }, ...more });

test("the packages can be released together", () => {
  expect(readPackages().length).toBeGreaterThan(0);
  expect(versionProblems(readPackages().map(({ manifest }) => manifest))).toEqual([]);
});

test("a package at another version, or with a range of its own, is a problem", () => {
  expect(
    versionProblems([
      packageOf("@molat/engine", { dependencies: { fflate: "^0.8.2" } }),
      packageOf("@molat/view", { version: "1.3.0", dependencies: { "@molat/engine": "^1.0.0", fflate: "^0.7.0" } }),
      packageOf("@molat/sync", { dependencies: { "@molat/engine": "*", "@molat/server": "*", yjs: "~13.6.9" } }),
    ]),
  ).toEqual([
    "@molat/view is 1.3.0, but @molat/engine is 1.2.0",
    '@molat/view asks for @molat/engine ^1.0.0: write "*"',
    "@molat/view asks for fflate ^0.7.0, but @molat/engine asks for ^0.8.2",
    "@molat/sync brings its own yjs: ask for it in peerDependencies",
    "@molat/sync asks for @molat/server, which is not in packages/",
  ]);
});

test("an installed package points at the built files and asks for the others at its own version", () => {
  const manifest = packageOf("@molat/view", {
    exports: { ".": "./src/index.ts", "./react": "./src/frameworks/react.ts", "./styles.css": "./styles.css" },
    dependencies: { "@molat/engine": "*", fflate: "^0.8.2" },
    devDependencies: { "fast-check": "^4.0.0" },
  });
  expect(publishedManifest(manifest)).toEqual({
    name: "@molat/view",
    version: "1.2.0",
    exports: {
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./react": { types: "./dist/frameworks/react.d.ts", default: "./dist/frameworks/react.js" },
      "./styles.css": "./styles.css",
    },
    dependencies: { "@molat/engine": "1.2.0", fflate: "^0.8.2" },
  });
});

test("a package that code imports without asking for it is found, also in types", () => {
  const manifest = packageOf("@molat/view", { dependencies: { "@molat/engine": "*" }, peerDependencies: { "@types/react": ">=19" } });
  const code = `import { a } from "@molat/engine";\nimport "./near.js";\nimport fs from "node:fs";\nconst lazy = import("fflate/node");\nconst text = 'import x from "nothing"';`;
  const types = `import type { Ref } from "react";\nexport declare const doc: import("yjs").Doc;`;
  expect(undeclaredImports(manifest, [code, types])).toEqual(["fflate", "yjs"]);
});

test("tests, sources, benches and source maps are found among the packed files", () => {
  const wanted = ["package.json", "README.md", "styles.css", "skills/adapter/SKILL.md", "dist/index.js", "dist/index.d.ts", "dist/server/index.js"];
  const unwanted = ["src/index.ts", "test/view.test.ts", "tsconfig.json", "dist/index.js.map", "dist/view.test.js", "dist/paint.bench.js", "demo/index.html"];
  expect(unexpectedFiles([...wanted, ...unwanted])).toEqual(unwanted);
});
