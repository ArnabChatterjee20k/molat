// The package root is the browser adapter: nothing it imports, directly or not, may be a Node built-in.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

function nodeImportsFrom(entry: URL, seen = new Set<string>()): string[] {
  if (seen.has(entry.href)) return [];
  seen.add(entry.href);
  const source = readFileSync(entry, "utf8");
  const found: string[] = [];
  // `import … from "x"`, `export … from "x"`, `import "x"` and `import("x")`.
  const specifiers = [...source.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)"([^"]+)"/g)].map((match) => match[1]);
  for (const specifier of specifiers) {
    if (specifier!.startsWith("node:")) found.push(`${entry.pathname.split("/").pop()}: ${specifier}`);
    else if (specifier!.startsWith(".")) found.push(...nodeImportsFrom(new URL(specifier!, entry), seen));
  }
  return found;
}

it("the package root imports no Node built-in, so a browser build of the adapter works", () => {
  expect(nodeImportsFrom(new URL("../src/index.ts", import.meta.url))).toEqual([]);
});
