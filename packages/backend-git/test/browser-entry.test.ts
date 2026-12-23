// `@molat/backend-git/github` is what a page imports: nothing it imports, directly or not, may be a Node built-in.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

function nodeImportsFrom(entry: URL, seen = new Set<string>()): string[] {
  if (seen.has(entry.href)) return [];
  seen.add(entry.href);
  const found: string[] = [];
  for (const [, specifier] of readFileSync(entry, "utf8").matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)"([^"]+)"/g)) {
    if (specifier!.startsWith("node:")) found.push(`${entry.pathname.split("/").pop()}: ${specifier}`);
    else if (specifier!.startsWith(".")) found.push(...nodeImportsFrom(new URL(specifier!, entry), seen));
  }
  return found;
}

test("the GitHub store's own entry imports no Node built-in, and the package root does", () => {
  const { exports } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, string> };
  const from = (name: string): string[] => nodeImportsFrom(new URL(`../${exports[name]!}`, import.meta.url));
  expect(from("./github")).toEqual([]);
  expect(from(".")).not.toEqual([]);
});
