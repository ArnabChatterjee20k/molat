// @vitest-environment happy-dom
// A callout on screen: its tone's icon beside its blocks, changed in place.
import type { Block, Doc } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { createTestEditor } from "./editor.ts";

const callout = (attrs?: Block["attrs"]): Doc => ({ blocks: [{ id: "c", type: "callout", ...(attrs ? { attrs } : {}), children: [{ id: "a", type: "paragraph", content: [{ text: "Mind the gap" }] }, { id: "b", type: "paragraph", content: [{ text: "Twice" }] }] }] });

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function mount(doc: Doc) {
  const el = document.createElement("div");
  document.body.append(el);
  const editor = createTestEditor(doc);
  view = mountView(el, editor, { input: "contenteditable" });
  editor.view = view;
  return { el, editor, box: () => el.querySelector<HTMLElement>('[data-block-id="c"]')! };
}

describe("a callout", () => {
  it("is a named note with an icon that holds no text, and its blocks", () => {
    const { box } = mount(callout({ tone: "warning" }));
    expect([box().getAttribute("role"), box().getAttribute("aria-label"), box().dataset.calloutTone]).toEqual(["note", "Warning", "warning"]);
    expect(box().textContent).toBe("Mind the gapTwice");
    const icon = box().querySelector<HTMLElement>(".molat-callout-icon")!;
    expect([icon.getAttribute("aria-hidden"), icon.contentEditable]).toEqual(["true", "false"]);
  });

  it("changes its tone in the same element, and undo changes it back", () => {
    const { editor, box } = mount(callout());
    const element = box();
    const text = element.querySelector('[data-block-id="a"]');
    expect(element.dataset.calloutTone).toBe("note");
    editor.run("toggleContainer", { type: "callout", attrs: { tone: "tip" }, containerId: "c" });
    expect([box() === element, box().querySelector('[data-block-id="a"]') === text, element.dataset.calloutTone, element.getAttribute("aria-label")]).toEqual([true, true, "tip", "Tip"]);
    editor.run("undo");
    expect(element.dataset.calloutTone).toBe("note");
  });

  it("shows a tone it doesn't know as a note", () => {
    expect(mount(callout({ tone: "danger" })).box().dataset.calloutTone).toBe("note");
  });
});
