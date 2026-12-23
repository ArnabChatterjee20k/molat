// @vitest-environment happy-dom
import type { Doc, Point, Selection } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { createTestEditor, paragraphs } from "./editor.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function mount(doc: Doc) {
  const el = document.createElement("div");
  document.body.append(el);
  const controller = createTestEditor(doc);
  view = mountView(el, controller, { input: "contenteditable" });
  controller.view = view;
  return { el, controller, view };
}

const doc: Doc = {
  blocks: [
    {
      id: "p",
      type: "paragraph",
      content: [
        { text: "ab" },
        { text: "cd", marks: [{ type: "bold" }] },
        { type: "mention", attrs: { id: "x", label: "x" } },
        { type: "mention", attrs: { id: "y", label: "y" } },
        { text: "ef", marks: [{ type: "italic" }, { type: "bold" }] },
        { type: "hard_break" },
      ],
    },
    { id: "empty", type: "paragraph", content: [] },
    { id: "atomstart", type: "paragraph", content: [{ type: "mention", attrs: { id: "z", label: "z" } }] },
    { id: "hr", type: "horizontal_rule" },
    {
      id: "q",
      type: "blockquote",
      children: [{ id: "qp", type: "paragraph", content: [{ text: "quoted" }] }],
    },
    { id: "code", type: "code_block", content: [{ text: "x = 1" }] },
  ],
};

describe("selection mapping", () => {
  it("round-trips every offset of a block with marks and atoms", () => {
    const { view } = mount(doc);
    for (let offset = 0; offset <= 9; offset++) {
      const point: Point = { blockId: "p", offset };
      const dom = view.domFromPoint(point)!;
      expect(dom, `offset ${offset}`).not.toBeNull();
      expect(view.pointFromDOM(dom.node, dom.offset), `offset ${offset}`).toEqual(point);
    }
  });

  it("counts what comes before every place in a block, without comparing the position of each leaf (#782)", () => {
    const { view, el } = mount(doc);
    const compare = vi.spyOn(Node.prototype, "compareDocumentPosition");
    const root = el.querySelector('[data-block-id="p"]')!;
    const range = document.createRange();
    range.setStart(root, 0);
    const walker = document.createTreeWalker(root);
    let places = 0;
    for (let node: Node | null = root; node; node = walker.nextNode()) {
      if ((node instanceof Element ? node : node.parentElement!).closest("[data-atom]")) continue;
      for (let offset = 0; offset <= (node instanceof Text ? node.length : node.childNodes.length); offset++) {
        range.setEnd(node, offset);
        const before = range.cloneContents();
        const atoms = before.querySelectorAll("[data-atom]");
        for (const atom of atoms) atom.textContent = "x";
        compare.mockClear();
        expect(view.pointFromDOM(node, offset), `${node.nodeName} ${offset}`).toEqual({ blockId: "p", offset: before.textContent!.length });
        expect(compare).not.toHaveBeenCalled();
        places++;
      }
    }
    compare.mockRestore();
    expect(places).toBeGreaterThan(15);
  });

  it("round-trips empty blocks, a block starting with an atom, nested and code blocks", () => {
    const { view } = mount(doc);
    for (const point of [
      { blockId: "empty", offset: 0 },
      { blockId: "atomstart", offset: 0 },
      { blockId: "atomstart", offset: 1 },
      { blockId: "qp", offset: 3 },
      { blockId: "code", offset: 5 },
    ]) {
      const dom = view.domFromPoint(point)!;
      expect(view.pointFromDOM(dom.node, dom.offset)).toEqual(point);
    }
  });

  it("prefers the end of a text node at a mark boundary", () => {
    const { view, el } = mount(doc);
    const dom = view.domFromPoint({ blockId: "p", offset: 2 })!;
    expect(dom.node.textContent).toBe("ab");
    expect(dom.offset).toBe(2);
    // The same point reached from the start of the bold text maps back too.
    const bold = el.querySelector("strong")!.firstChild!;
    expect(view.pointFromDOM(bold, 0)).toEqual({ blockId: "p", offset: 2 });
  });

  it("maps positions inside an atom to its edges", () => {
    const { view, el } = mount(doc);
    const mention = el.querySelector('[data-atom="mention"]')!;
    expect(view.pointFromDOM(mention.firstChild!, 0)).toEqual({ blockId: "p", offset: 4 });
    expect(view.pointFromDOM(mention.firstChild!, 1)).toEqual({ blockId: "p", offset: 5 });
  });

  it("maps element positions between inline nodes", () => {
    const { view, el } = mount(doc);
    const p = el.querySelector('[data-block-id="p"]')!;
    expect(view.pointFromDOM(p, 0)).toEqual({ blockId: "p", offset: 0 });
    expect(view.pointFromDOM(p, 1)).toEqual({ blockId: "p", offset: 2 });
    expect(view.pointFromDOM(p, p.childNodes.length)).toEqual({ blockId: "p", offset: 9 });
  });

  it("snaps positions between blocks and in atom blocks to the nearest text block", () => {
    const { view, el } = mount(doc);
    expect(view.pointFromDOM(el, 0)).toEqual({ blockId: "p", offset: 0 });
    expect(view.pointFromDOM(el, 3)).toEqual({ blockId: "qp", offset: 0 });
    expect(view.pointFromDOM(el, el.childNodes.length)).toEqual({ blockId: "code", offset: 5 });
    const quote = el.querySelector('[data-block-id="q"]')!;
    expect(view.pointFromDOM(quote, 0)).toEqual({ blockId: "qp", offset: 0 });
    expect(view.pointFromDOM(quote, 1)).toEqual({ blockId: "qp", offset: 6 });
    const pre = el.querySelector('[data-block-id="code"]')!;
    expect(view.pointFromDOM(pre, 0)).toEqual({ blockId: "code", offset: 0 });
    expect(view.pointFromDOM(pre, 1)).toEqual({ blockId: "code", offset: 5 });
  });

  it("returns null outside the view", () => {
    const { view } = mount(doc);
    expect(view.pointFromDOM(document.body, 0)).toBeNull();
  });

  it("round-trips text selections across blocks, both directions", () => {
    const { view, controller, el } = mount(doc);
    el.focus();
    for (const selection of [
      { kind: "text", anchor: { blockId: "p", offset: 1 }, head: { blockId: "qp", offset: 2 } },
      { kind: "text", anchor: { blockId: "qp", offset: 2 }, head: { blockId: "p", offset: 1 } },
      { kind: "text", anchor: { blockId: "empty", offset: 0 }, head: { blockId: "empty", offset: 0 } },
    ] satisfies Selection[]) {
      // happy-dom fires selectionchange from inside setBaseAndExtent, before it records the range's
      // direction, so the view would read a backward selection back as a forward one. Browsers fire it later.
      const dispatch = document.dispatchEvent.bind(document);
      document.dispatchEvent = (event) => event.type === "selectionchange" || dispatch(event);
      try {
        controller.apply({ ops: [], actor: { kind: "user", id: "t" }, selectionAfter: selection });
      } finally {
        document.dispatchEvent = dispatch;
      }
      expect(view.selectionFromDOM()).toEqual(selection);
    }
  });

  it("round-trips block selections", () => {
    const { view, controller, el } = mount(doc);
    el.focus();
    const selection: Selection = { kind: "blocks", blockIds: ["hr", "q"] };
    controller.apply({ ops: [], actor: { kind: "user", id: "t" }, selectionAfter: selection });
    expect(view.selectionFromDOM()).toEqual(selection);
    expect(el.querySelector('[data-block-id="hr"]')?.classList.contains("molat-selected")).toBe(true);
    controller.apply({ ops: [], actor: { kind: "user", id: "t" }, selectionAfter: { kind: "text", anchor: { blockId: "p", offset: 0 }, head: { blockId: "p", offset: 0 } } });
    expect(el.querySelector(".molat-selected")).toBeNull();
  });

  it("keeps a block selection across different parents when the DOM is read back", () => {
    const { view, controller, el } = mount(doc);
    el.focus();
    const selection: Selection = { kind: "blocks", blockIds: ["hr", "qp"] };
    controller.apply({ ops: [], actor: { kind: "user", id: "t" }, selectionAfter: selection });
    expect(view.selectionFromDOM()).toEqual(selection);
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(controller.selection).toEqual(selection);
  });

  it("selects an atom block on mousedown", () => {
    const { controller, el } = mount(doc);
    el.focus();
    el.querySelector('[data-block-id="hr"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(controller.selection).toEqual({ kind: "blocks", blockIds: ["hr"] });
  });

  it("reads a DOM selection the user made into the model", () => {
    const { controller, el } = mount(paragraphs("hello", "world"));
    el.focus();
    const text = el.children[1]!.firstChild!;
    document.getSelection()!.setBaseAndExtent(text, 1, text, 3);
    document.dispatchEvent(new Event("selectionchange"));
    expect(controller.selection).toEqual({ kind: "text", anchor: { blockId: "p2", offset: 1 }, head: { blockId: "p2", offset: 3 } });
  });

  it("ignores the DOM selection moving while focus is on a control outside the text", () => {
    const { controller, el } = mount(paragraphs("hello", "world"));
    const outside = document.createElement("button");
    document.body.append(outside);
    el.focus();
    const before = controller.selection;
    outside.focus();
    const text = el.children[1]!.firstChild!;
    document.getSelection()!.setBaseAndExtent(text, 1, text, 3);
    document.dispatchEvent(new Event("selectionchange"));
    expect(controller.selection).toEqual(before);
  });
});

describe("someone else's edit before selectionchange", () => {
  const sync = { kind: "system", id: "sync" } as const;
  const caretAt = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

  /** Focused, with the model's caret at the end of p1 and the DOM's moved to the start of p2 by the browser. */
  function moved() {
    const mounted = mount(paragraphs("one", "two", "three"));
    // happy-dom fires selectionchange at once; a browser fires it later.
    document.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), { capture: true, signal: quiet.signal });
    mounted.view.focus();
    mounted.controller.select(caretAt("p1", 3));
    const to = mounted.view.domFromPoint({ blockId: "p2", offset: 0 })!;
    document.getSelection()!.setBaseAndExtent(to.node, to.offset, to.node, to.offset);
    expect(mounted.controller.selection).toEqual(caretAt("p1", 3));
    return mounted;
  }
  let quiet = new AbortController();
  afterEach(() => {
    quiet.abort();
    quiet = new AbortController();
  });

  it.each(["someone else", "the same person in another tab"])("keeps the move, carried through an edit by %s", (who) => {
    const { controller, view } = moved();
    controller.applyRemote({ ops: [{ type: "insert_inline", blockId: "p2", offset: 0, inlines: [{ text: "> " }] }], actor: who === "someone else" ? sync : controller.actor, addToHistory: false });
    expect(controller.selection).toEqual(caretAt("p2", 2));
    expect(view.selectionFromDOM()).toEqual(caretAt("p2", 2));
  });

  it("falls back to the model's caret when the edit removes the block the caret moved to", () => {
    const { controller, view } = moved();
    controller.applyRemote({ ops: [{ type: "remove_block", blockId: "p2" }], actor: sync, addToHistory: false });
    expect(controller.selection).toEqual(caretAt("p1", 3));
    expect(view.selectionFromDOM()).toEqual(caretAt("p1", 3));
  });

  it("leaves the caret where this person's own edit puts it", () => {
    const { controller, view } = moved();
    controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "x" }] }], actor: controller.actor, selectionAfter: caretAt("p3", 1) });
    expect(controller.selection).toEqual(caretAt("p3", 1));
    expect(view.selectionFromDOM()).toEqual(caretAt("p3", 1));
  });

  it("doesn't take a selection the model already moved on from", () => {
    const { controller, view } = moved();
    view.readDOMSelection();
    controller.select(caretAt("p3", 2));
    controller.applyRemote({ ops: [{ type: "insert_inline", blockId: "p3", offset: 0, inlines: [{ text: "x" }] }], actor: sync, addToHistory: false });
    expect(controller.selection).toEqual(caretAt("p3", 3));
  });
});
