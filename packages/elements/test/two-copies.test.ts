// @vitest-environment happy-dom
// An app can end up with two copies of this package: two bundles on a page, or two versions installed.
import { createEditor, type Doc } from "@molat/engine";
import { afterEach, expect, test, vi } from "vitest";
import type { MolatEditor, MolatSuggestionsPanel } from "../src/index.ts";

const suggested: Doc = {
  blocks: [{ id: "p", type: "paragraph", content: [{ text: "Hello " }, { text: "new", marks: [{ type: "insertion", attrs: { suggestion: "s1", author: { kind: "user", id: "ada" } } }] }] }],
};

afterEach(() => document.body.replaceChildren());

test("a panel from a second copy knows that the editor from the first is read-only, and its authors' names", async () => {
  await import("../src/editing.ts");
  const Editor = customElements.get("molat-editor");
  vi.resetModules();
  const second = await import("../src/index.ts");
  expect(second.MolatEditor).not.toBe(Editor);
  expect(customElements.get("molat-suggestions-panel")).toBe(second.MolatSuggestionsPanel);

  const controller = createEditor({ doc: suggested });
  const element = document.createElement("molat-editor") as MolatEditor;
  const panel = document.createElement("molat-suggestions-panel") as MolatSuggestionsPanel;
  element.readOnly = true;
  element.authorNames = () => "Ada Lovelace";
  document.body.append(element, panel);
  element.controller = controller;
  panel.controller = controller;
  await new Promise((resolve) => setTimeout(resolve));

  expect(panel.textContent).toContain("Ada Lovelace");
  const acceptIsDisabled = () => new Set([...panel.querySelectorAll("button")].filter((button) => button.textContent!.includes("Accept")).map((button) => button.disabled));
  expect(acceptIsDisabled()).toEqual(new Set([true]));

  element.readOnly = false;
  await new Promise((resolve) => setTimeout(resolve));
  expect(acceptIsDisabled()).toEqual(new Set([false]));
});
