// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import "../src/editing.ts";

test("the elements for writing are every one the playground's first page has, without slides, history and the review of suggestions", () => {
  const page = readFileSync(join(import.meta.dirname, "../../../apps/playground/index.html"), "utf8");
  const used = [...new Set(Array.from(page.matchAll(/<(molat-[a-z-]+)/g), ([, tag]) => tag!))];
  expect(used).toContain("molat-editor");
  // The chart panel is loaded with the first chart, and the other two with the first suggestion.
  expect(used.filter((tag) => !customElements.get(tag))).toEqual(["molat-suggestion-card", "molat-suggestions-panel", "molat-chart-panel"]);
  for (const tag of ["molat-presentation", "molat-presenter", "molat-history-panel", "molat-suggestions-panel"]) expect(customElements.get(tag), tag).toBeUndefined();
});

test("the panel that edits charts loads with the first chart in an editor, and Edit chart pressed before that is heard once it is there", async () => {
  const chart = () => Object.assign(document.createElement("molat-chart"), { id: "c" });
  document.body.append(chart());
  await new Promise((done) => setTimeout(done));
  expect(customElements.get("molat-chart-panel"), "a chart outside an editor").toBeUndefined();

  const surface = document.createElement("div");
  surface.className = "molat-editor-surface";
  document.body.append(surface);
  const asked: (string | undefined)[] = [];
  surface.addEventListener("molat-chart-edit", () => asked.push(customElements.get("molat-chart-panel")?.name));
  const shown = chart();
  shown.setAttribute("data-block-id", "c");
  surface.append(shown);
  shown.shadowRoot!.querySelector<HTMLElement>(".edit")!.click();
  expect(asked).toEqual([]);
  await customElements.whenDefined("molat-chart-panel");
  await expect.poll(() => asked).toEqual(["MolatChartPanel"]);
  shown.shadowRoot!.querySelector<HTMLElement>(".edit")!.click();
  expect(asked).toHaveLength(2);
});
