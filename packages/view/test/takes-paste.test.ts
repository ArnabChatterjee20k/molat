// @vitest-environment happy-dom
// What UI around the view asks before it handles a paste itself.
import { createEditor, defineBlock, type Block } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { mountView, takesPaste, type EditorView, type ViewOptions } from "../src/index.ts";

const widget = defineBlock({ type: "widget", spec: { kind: "atom" }, element: "test-paste-widget" });
customElements.define("test-paste-widget", class extends HTMLElement {});

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

function mount(parent: Element = document.body, options: ViewOptions = {}) {
  const blocks: Block[] = [{ id: "p", type: "paragraph", content: [{ text: "ab" }] }, { id: "w", type: "widget" }];
  const at = { blockId: "p", offset: 1 };
  const editor = createEditor({ blocks: [widget], doc: { blocks }, selection: { kind: "text", anchor: at, head: at } });
  const el = document.createElement("div");
  parent.append(el);
  const view = mountView(el, editor, { input: "contenteditable", customBlocks: [widget], ...options });
  views.push(view);
  return { el, view, widgetEl: el.querySelector("test-paste-widget")! };
}

/** What `takesPaste` says, asked by a listener on `surface`, as the slash menu asks. */
function asked(surface: Element, target: Element): boolean | undefined {
  let answer: boolean | undefined;
  const listener = (event: Event) => (answer = takesPaste(surface, event));
  surface.addEventListener("paste", listener, true);
  target.dispatchEvent(new Event("paste", { bubbles: true, composed: true, cancelable: true }));
  surface.removeEventListener("paste", listener, true);
  return answer;
}

describe("takesPaste", () => {
  it("is true in the view's text, asked of the view's element or one around it", () => {
    const { el } = mount();
    const text = el.querySelector('[data-block-id="p"]')!;
    expect(asked(el, text)).toBe(true);
    expect(asked(document.body, text)).toBe(true);
  });

  it("is false for any control in a custom block's shadow root", () => {
    const { el, widgetEl } = mount();
    const root = widgetEl.attachShadow({ mode: "open" });
    for (const tag of ["input", "button", "div"]) {
      const control = root.appendChild(document.createElement(tag));
      expect(asked(el, control), tag).toBe(false);
    }
  });

  it("is false while composing and while read-only, and true again after", () => {
    const { el, view } = mount();
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    expect(asked(el, el)).toBe(false);
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
    expect(asked(el, el)).toBe(true);
    view.setReadOnly(true);
    expect(asked(el, el)).toBe(false);
  });

  it("answers for the outer editor when a custom block has one of its own in it, and for the inner one when asked about that", () => {
    const outer = mount();
    const inner = mount(outer.widgetEl);
    expect(asked(outer.el, inner.el)).toBe(false);
    expect(asked(inner.el, inner.el)).toBe(true);
  });

  it("is false where there is no view, or no longer one", () => {
    const { el, view } = mount();
    view.destroy();
    expect(asked(el, el)).toBe(false);
    const plain = document.body.appendChild(document.createElement("div"));
    expect(asked(plain, plain)).toBe(false);
  });
});
