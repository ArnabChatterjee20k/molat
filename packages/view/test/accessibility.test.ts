// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { FakeController, paragraphs } from "./fake-controller.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function mount() {
  const el = document.createElement("div");
  document.body.append(el);
  view = mountView(el, new FakeController(paragraphs("hello")), { input: "contenteditable" });
  return el;
}

describe("the editing surface's role", () => {
  it("is a multi-line text box", () => {
    const el = mount();
    expect(el.getAttribute("role")).toBe("textbox");
    expect(el.getAttribute("aria-multiline")).toBe("true");
  });

  it("stops being a text box once the view is destroyed", () => {
    const el = mount();
    view!.destroy();
    view = undefined;
    expect(el.hasAttribute("role")).toBe(false);
    expect(el.hasAttribute("aria-multiline")).toBe(false);
    expect(el.hasAttribute("contenteditable")).toBe(false);
  });
});
