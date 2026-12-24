// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import "../src/editing.ts";

test("the elements for writing are every one the playground's first page has, without slides, history and the review of suggestions", () => {
  const page = readFileSync(join(import.meta.dirname, "../../../apps/playground/index.html"), "utf8");
  const used = [...new Set(Array.from(page.matchAll(/<(molat-[a-z-]+)/g), ([, tag]) => tag!))];
  expect(used).toContain("molat-editor");
  // The chart panel is loaded with the first Edit chart (see chart-panel-on-demand.test.ts), the other two with the first suggestion.
  expect(used.filter((tag) => !customElements.get(tag))).toEqual(["molat-suggestion-card", "molat-suggestions-panel", "molat-chart-panel"]);
  for (const tag of ["molat-presentation", "molat-presenter", "molat-history-panel", "molat-branch-bar", "molat-suggestions-panel"]) expect(customElements.get(tag), tag).toBeUndefined();
});
