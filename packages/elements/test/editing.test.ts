// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import "../src/editing.ts";

test("the elements for writing are every one the playground's first page has, without slides, history and the review of suggestions", () => {
  const page = readFileSync(join(import.meta.dirname, "../../../apps/playground/index.html"), "utf8");
  const used = [...new Set(Array.from(page.matchAll(/<(molat-[a-z-]+)/g), ([, tag]) => tag!))];
  expect(used).toContain("molat-editor");
  expect(used.filter((tag) => !customElements.get(tag))).toEqual([]);
  for (const tag of ["molat-presentation", "molat-presenter", "molat-history-panel", "molat-suggestions-panel"]) expect(customElements.get(tag), tag).toBeUndefined();
});
