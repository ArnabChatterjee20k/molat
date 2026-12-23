// @vitest-environment happy-dom
// A large document's first render draws only the blocks near the viewport (#515): the rest wait behind
// placeholders until they come near the viewport or something needs their DOM.
import type { Block, Doc, Operation } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { BLOCKS_TYPE } from "../src/copied-blocks.ts";
import { mountView, type EditorView } from "../src/index.ts";
import { BlockTree, DEFERRED_ATTR, defaultAtomRenderers, defaultBlockRenderers, defaultMarkRenderers, estimatedHeight } from "../src/render.ts";
import { SelectionMapping } from "../src/selection.ts";
import { createTestEditor } from "./editor.ts";

const BLOCK_COUNT = 3000;

/** An IntersectionObserver the tests drive: `near` reports elements as near the viewport. */
class FakeObserver {
  static instances: FakeObserver[] = [];
  readonly observed = new Set<Element>();
  isDisconnected = false;
  readonly #callback: (entries: { isIntersecting: boolean; target: Element }[]) => void;
  constructor(callback: (entries: { isIntersecting: boolean; target: Element }[]) => void) {
    this.#callback = callback;
    FakeObserver.instances.push(this);
  }
  observe(target: Element): void {
    this.observed.add(target);
  }
  unobserve(target: Element): void {
    this.observed.delete(target);
  }
  disconnect(): void {
    this.isDisconnected = true;
    this.observed.clear();
  }
  near(...targets: Element[]): void {
    this.#callback(targets.map((target) => ({ isIntersecting: true, target })));
  }
}

const win = document.defaultView as unknown as Record<string, unknown>;
let view: EditorView | undefined;

beforeEach(() => {
  FakeObserver.instances = [];
  win.IntersectionObserver = FakeObserver;
});

afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
  document.getSelection()?.removeAllRanges();
  delete win.IntersectionObserver;
});

function words(count: number): Doc {
  return { blocks: Array.from({ length: count }, (_, i): Block => ({ id: `p${i + 1}`, type: "paragraph", content: [{ text: `w${i + 1}` }] })) };
}

const allWords = (count: number): string[] => Array.from({ length: count }, (_, i) => `w${i + 1}`);

function mount(doc: Doc) {
  const el = document.createElement("div");
  document.body.append(el);
  const controller = createTestEditor(doc);
  view = mountView(el, controller, { input: "contenteditable" });
  controller.view = view;
  return { el, controller, view };
}

const drawnIds = (el: HTMLElement): string[] => [...el.querySelectorAll("[data-block-id]")].map((block) => block.getAttribute("data-block-id")!);
const placeholders = (el: HTMLElement): HTMLElement[] => [...el.querySelectorAll<HTMLElement>(`[${DEFERRED_ATTR}]`)];
const isDrawn = (el: HTMLElement, id: string): boolean => drawnIds(el).includes(id);
const textNodeOf = (el: HTMLElement, id: string): Node => el.querySelector(`[data-block-id="${id}"]`)!.firstChild!;

/** Draws every placeholder, as scrolling through the whole document would. */
function drawAll(): void {
  const observer = FakeObserver.instances[0]!;
  for (let rounds = 0; observer.observed.size > 0; rounds++) {
    if (rounds > 100) throw new Error("placeholders never ran out");
    observer.near(...observer.observed);
  }
}

/** Dispatches a copy or cut event and returns what the view put on the clipboard (nothing when it left it to the browser). */
function clipboardEvent(el: HTMLElement, type: "copy" | "cut"): { data: Record<string, string>; event: Event } {
  const data: Record<string, string> = {};
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { setData: (kind: string, value: string) => (data[kind] = value), getData: (kind: string) => data[kind] ?? "" } });
  el.dispatchEvent(event);
  return { data, event };
}

describe("first render of a large document", () => {
  it("draws the blocks near the top and the last few, with sized placeholders for the rest", () => {
    const { el } = mount(words(BLOCK_COUNT));
    const drawn = drawnIds(el);
    expect(drawn.length).toBeGreaterThan(10);
    expect(drawn.length).toBeLessThan(100);
    expect(drawn.slice(0, 3)).toEqual(["p1", "p2", "p3"]);
    expect(drawn.slice(-3)).toEqual([`p${BLOCK_COUNT - 2}`, `p${BLOCK_COUNT - 1}`, `p${BLOCK_COUNT}`]);
    const held = placeholders(el);
    expect(held.length).toBeGreaterThan(0);
    for (const placeholder of held) {
      expect(placeholder.style.height).toMatch(/^[\d.]+em$/);
      expect(parseFloat(placeholder.style.height)).toBeGreaterThan(0);
      expect(placeholder.getAttribute("contenteditable")).toBe("false");
      // Each holds the place of a run of blocks, named by the first of them.
      expect(isDrawn(el, placeholder.getAttribute(DEFERRED_ATTR)!)).toBe(false);
    }
    // Every placeholder is watched for coming near the viewport.
    expect([...FakeObserver.instances[0]!.observed]).toEqual(held);
  });

  it("draws a small document whole, with no placeholders and no observer", () => {
    const { el } = mount(words(50));
    expect(drawnIds(el)).toHaveLength(50);
    expect(placeholders(el)).toHaveLength(0);
    expect(FakeObserver.instances).toHaveLength(0);
  });

  it("draws a large document whole where there is no IntersectionObserver to draw the rest later", () => {
    win.IntersectionObserver = undefined;
    const { el } = mount(words(BLOCK_COUNT));
    expect(drawnIds(el)).toHaveLength(BLOCK_COUNT);
    expect(placeholders(el)).toHaveLength(0);
  });

  it("draws a block once the selection moves into it, with its neighbours, before the selection is mapped", () => {
    const { el, controller, view } = mount(words(BLOCK_COUNT));
    expect(isDrawn(el, "p1500")).toBe(false);
    controller.select({ kind: "text", anchor: { blockId: "p1500", offset: 1 }, head: { blockId: "p1500", offset: 2 } });
    for (const id of ["p1498", "p1499", "p1500", "p1501", "p1502"]) expect(isDrawn(el, id), id).toBe(true);
    const dom = view.domFromPoint({ blockId: "p1500", offset: 1 })!;
    expect(dom).not.toBeNull();
    expect(el.querySelector('[data-block-id="p1500"]')!.contains(dom.node)).toBe(true);
    expect(view.pointFromDOM(dom.node, dom.offset)).toEqual({ blockId: "p1500", offset: 1 });
    // Drawn in document order, between placeholders.
    const ids = drawnIds(el).map((id) => Number(id.slice(1)));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  it("draws both ends of a selection across undrawn blocks, not every block between", () => {
    const { el, controller } = mount(words(BLOCK_COUNT));
    controller.select({ kind: "text", anchor: { blockId: "p1000", offset: 1 }, head: { blockId: "p2000", offset: 2 } });
    expect(isDrawn(el, "p1000")).toBe(true);
    expect(isDrawn(el, "p2000")).toBe(true);
    expect(isDrawn(el, "p1500")).toBe(false);
  });

  it("draws an undrawn block on demand for domFromPoint and rectOf (a collaborator's caret)", () => {
    const { el, view } = mount(words(BLOCK_COUNT));
    expect(isDrawn(el, "p2000")).toBe(false);
    const dom = view.domFromPoint({ blockId: "p2000", offset: 2 });
    expect(dom).not.toBeNull();
    expect(dom!.node.textContent).toBe("w2000");
    expect(isDrawn(el, "p2500")).toBe(false);
    expect(view.rectOf("p2500")).not.toBeNull();
    expect(isDrawn(el, "p2500")).toBe(true);
    expect(view.rectOf({ kind: "blocks", blockIds: ["p2600"] })).not.toBeNull();
    expect(isDrawn(el, "p2600")).toBe(true);
  });

  it("measures someone else's selection without drawing anything (drawnRangeOf)", () => {
    const { el, view } = mount(words(BLOCK_COUNT));
    const before = drawnIds(el);
    const at = (blockId: string, offset = 0) => ({ blockId, offset });
    expect(view.drawnRangeOf({ kind: "text", anchor: at("p2000", 1), head: at("p2000", 1) })).toBeNull();
    expect(view.drawnRangeOf({ kind: "text", anchor: at("p1501"), head: at("p1502") })).toBeNull();
    expect(view.drawnRangeOf({ kind: "blocks", blockIds: ["p2000"] })).toBeNull();
    expect(view.drawnRangeOf({ kind: "text", anchor: at("gone"), head: at("p1") })).toBeNull();
    // From drawn text to a block that isn't: up to the placeholder standing for it, whichever end comes first.
    for (const [anchor, head] of [[at("p2", 1), at("p2000", 1)], [at("p2000", 1), at("p2", 1)]] as const) {
      const range = view.drawnRangeOf({ kind: "text", anchor, head })!;
      expect([range.startContainer, range.startOffset]).toEqual([textNodeOf(el, "p2"), 1]);
      const placeholder = range.endContainer.childNodes[range.endOffset - 1] as Element;
      const first = Number(placeholder.getAttribute(DEFERRED_ATTR)!.slice(1));
      expect(first).toBeLessThanOrEqual(2000);
      expect(first).toBeGreaterThan(1900);
    }
    expect(String(view.drawnRangeOf({ kind: "text", anchor: at("p2", 2), head: at("p2", 0) }))).toBe("w2".slice(0, 2));
    expect(String(view.drawnRangeOf({ kind: "blocks", blockIds: ["p1"] }))).toBe("w1");
    expect(drawnIds(el)).toEqual(before);
  });

  it("selects the whole document through the model on Mod+A, drawing its ends", () => {
    const { el, controller } = mount(words(BLOCK_COUNT));
    const event = new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(controller.selection).toEqual({ kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: `p${BLOCK_COUNT}`, offset: `w${BLOCK_COUNT}`.length } });
    expect(isDrawn(el, "p1")).toBe(true);
    expect(isDrawn(el, `p${BLOCK_COUNT}`)).toBe(true);
    expect(placeholders(el).length).toBeGreaterThan(0);
  });

  it("selects the whole document through the model on Mod+A once every block is drawn, too", () => {
    const { el, controller } = mount(words(BLOCK_COUNT));
    drawAll();
    const event = new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(controller.selection).toMatchObject({ anchor: { blockId: "p1", offset: 0 }, head: { blockId: `p${BLOCK_COUNT}` } });
  });

  it("copies the whole text of a DOM selection across placeholders, reading undrawn blocks from the document", () => {
    const { el } = mount(words(BLOCK_COUNT));
    document.getSelection()!.setBaseAndExtent(textNodeOf(el, "p1"), 1, textNodeOf(el, `p${BLOCK_COUNT}`), 2);
    const { data, event } = clipboardEvent(el, "copy");
    expect(event.defaultPrevented).toBe(true);
    const expected = allWords(BLOCK_COUNT);
    expected[0] = expected[0]!.slice(1);
    expected[BLOCK_COUNT - 1] = expected[BLOCK_COUNT - 1]!.slice(0, 2);
    expect(data["text/plain"]!.split("\n")).toEqual(expected);
    const html = document.createElement("div");
    html.innerHTML = data["text/html"]!;
    expect(html.querySelectorAll(`[${DEFERRED_ATTR}]`)).toHaveLength(0);
    expect([...html.querySelectorAll("[data-block-id]")].map((block) => block.textContent)).toEqual(expected);
    // The blocks themselves are on the clipboard too, drawn or not.
    const { blocks } = JSON.parse(data[BLOCKS_TYPE]!) as { blocks: Block[] };
    expect(blocks.map((block) => (block.content![0] as { text: string }).text)).toEqual(expected);
    // Copying draws nothing: the blocks were drawn outside the document.
    expect(placeholders(el).length).toBeGreaterThan(0);
  });

  it("writes the same plain text for a copy that covers no placeholder: one line per block", () => {
    const { el } = mount(words(BLOCK_COUNT));
    document.getSelection()!.setBaseAndExtent(textNodeOf(el, "p1"), 0, textNodeOf(el, "p3"), 1);
    const { data, event } = clipboardEvent(el, "copy");
    expect(event.defaultPrevented).toBe(true);
    expect(data["text/plain"]).toBe("w1\nw2\nw");
  });

  it("copies the whole of several blocks when the browser's text leaves some out, as it does with those off screen (#1017)", () => {
    const { el } = mount(words(100));
    expect(placeholders(el)).toHaveLength(0);
    document.getSelection()!.setBaseAndExtent(el, 0, el, el.childNodes.length);
    const skipping = vi.spyOn(document.getSelection()!, "toString").mockReturnValue("w1\n\nw2");
    try {
      const { data, event } = clipboardEvent(el, "copy");
      expect(event.defaultPrevented).toBe(true);
      expect(data["text/plain"]!.split("\n")).toEqual(allWords(100));
      expect(data["text/html"]!.match(/<p[ >]/g)).toHaveLength(100);
    } finally {
      skipping.mockRestore();
    }
  });

  it("cuts a DOM selection across placeholders: the clipboard holds all of it and the document loses it", () => {
    const { el, controller } = mount(words(BLOCK_COUNT));
    document.getSelection()!.setBaseAndExtent(textNodeOf(el, "p2"), 0, textNodeOf(el, `p${BLOCK_COUNT - 1}`), `w${BLOCK_COUNT - 1}`.length);
    const { data, event } = clipboardEvent(el, "cut");
    expect(event.defaultPrevented).toBe(true);
    expect(data["text/plain"]!.split("\n")).toEqual(allWords(BLOCK_COUNT).slice(1, BLOCK_COUNT - 1));
    const texts = controller.doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));
    expect(texts.length).toBeLessThanOrEqual(3);
    expect(texts[0]).toBe("w1");
    expect(texts[texts.length - 1]).toBe(`w${BLOCK_COUNT}`);
    expect(texts.slice(1, -1).join("")).toBe("");
  });

  it("reads a DOM position at or in a placeholder as the start of the first block behind it", () => {
    const { el, view } = mount(words(BLOCK_COUNT));
    const placeholder = placeholders(el)[0]!;
    const firstBehind = placeholder.getAttribute(DEFERRED_ATTR)!;
    expect(view.pointFromDOM(placeholder, 0)).toEqual({ blockId: firstBehind, offset: 0 });
    const index = [...el.childNodes].indexOf(placeholder);
    expect(view.pointFromDOM(el, index)).toEqual({ blockId: firstBehind, offset: 0 });
  });

  it("draws the blocks behind a placeholder that comes near the viewport", () => {
    const { el } = mount(words(BLOCK_COUNT));
    const placeholder = placeholders(el)[1]!;
    const observer = FakeObserver.instances[0]!;
    observer.near(placeholder);
    expect(placeholder.isConnected).toBe(false);
    expect(observer.observed.has(placeholder)).toBe(false);
    const ids = drawnIds(el).map((id) => Number(id.slice(1)));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    // A whole run of 100 blocks came in.
    expect(ids.length).toBeGreaterThanOrEqual(100);
  });

  it("stops watching once every block is drawn", () => {
    const { el, controller } = mount(words(BLOCK_COUNT));
    drawAll();
    expect(placeholders(el)).toHaveLength(0);
    expect(drawnIds(el)).toEqual(controller.doc.blocks.map((block) => block.id));
    expect(FakeObserver.instances[0]!.isDisconnected).toBe(true);
  });

  it("shows others' edits to undrawn blocks once drawn, and forgets undrawn blocks that are removed", () => {
    const { el, controller } = mount(words(BLOCK_COUNT));
    const result = controller.apply({
      ops: [
        { type: "insert_inline", blockId: "p2000", offset: 5, inlines: [{ text: " edited" }] },
        { type: "remove_block", blockId: "p2001" },
      ],
      actor: { kind: "user", id: "someone-else" },
    });
    expect(result.ok).toBe(true);
    expect(isDrawn(el, "p2000")).toBe(false);
    drawAll();
    expect(el.querySelector('[data-block-id="p2000"]')!.textContent).toBe("w2000 edited");
    expect(isDrawn(el, "p2001")).toBe(false);
    expect(drawnIds(el)).toHaveLength(BLOCK_COUNT - 1);
  });

  it("does not draw while an input method composes, and draws what came near once it ends", async () => {
    const { el } = mount(words(BLOCK_COUNT));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const placeholder = placeholders(el)[0]!;
    FakeObserver.instances[0]!.near(placeholder);
    expect(placeholder.isConnected).toBe(true);
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
    // The composition is committed on a timeout after compositionend.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(placeholder.isConnected).toBe(false);
  });

  it("stops watching when the view is destroyed", () => {
    mount(words(BLOCK_COUNT));
    view!.destroy();
    view = undefined;
    expect(FakeObserver.instances[0]!.isDisconnected).toBe(true);
  });
});

const textsOf = (doc: Doc): string[] => doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));

describe("reading and editing across undrawn blocks", () => {
  it("cuts exactly the blocks of a block selection across placeholders, after some of them were drawn", () => {
    const blocks = [...words(BLOCK_COUNT).blocks];
    blocks[1] = { id: "hr", type: "horizontal_rule" };
    const { el, controller } = mount({ blocks });
    el.focus();
    // An atom and the 498 paragraphs after it, as blocks (an agent's selection, or a range between blocks).
    const selected = blocks.slice(1, 500).map((block) => block.id);
    controller.select({ kind: "blocks", blockIds: selected });
    const inSelection = (placeholder: HTMLElement) => Number(placeholder.getAttribute(DEFERRED_ATTR)!.slice(1)) < 500;
    // Scrolling draws one placeholder inside the selection; others in it stay undrawn.
    FakeObserver.instances[0]!.near(placeholders(el).find(inSelection)!);
    expect(placeholders(el).some(inSelection)).toBe(true);
    // The browser's live range now runs from the atom to past p500, around the newly drawn blocks.
    const children = [...el.childNodes];
    const start = children.indexOf(el.querySelector('[data-block-id="hr"]')!);
    const end = children.indexOf(el.querySelector('[data-block-id="p500"]')!) + 1;
    document.getSelection()!.setBaseAndExtent(el, start, el, end);
    expect(view!.selectionFromDOM()).toEqual({ kind: "blocks", blockIds: selected });

    const { data, event } = clipboardEvent(el, "cut");
    expect(event.defaultPrevented).toBe(true);
    // The atom is an empty line, then p3…p500.
    expect(data["text/plain"]!.split("\n")).toEqual(["", ...allWords(500).slice(2)]);
    // The document loses exactly what was copied: the atom goes too, and p501 is left whole.
    expect(controller.doc.blocks.map((block) => block.id)).toEqual(["p1", ...Array.from({ length: BLOCK_COUNT - 500 }, (_, i) => `p${i + 501}`)]);
    expect(textsOf(controller.doc).slice(0, 2)).toEqual(["w1", "w501"]);
  });

  it.each([
    ["locally", null],
    ["by a collaborator", { kind: "user", id: "someone-else" } as const],
  ])("keeps placeholders right when top-level blocks are inserted, split and moved inside undrawn runs (%s)", (_, collaborator) => {
    const { el, controller, view } = mount(words(BLOCK_COUNT));
    const result = controller.apply({
      ops: [
        { type: "insert_block", parentId: null, index: 1200, block: { id: "inserted", type: "paragraph", content: [{ text: "new" }] } },
        { type: "split_block", blockId: "p1500", offset: 2, newBlockId: "p1500b" },
        { type: "move_block", blockId: "p2500", parentId: null, index: 1300 },
      ],
      actor: collaborator ?? controller.actor,
    });
    expect(result.ok).toBe(true);
    const ids = controller.doc.blocks.map((block) => block.id);
    expect(ids.indexOf("p2500")).toBe(1300);
    // New blocks are drawn where they are; the moved block stays undrawn in its new place.
    expect(isDrawn(el, "inserted")).toBe(true);
    expect(isDrawn(el, "p1500b")).toBe(true);
    expect(isDrawn(el, "p1500")).toBe(false);
    expect(isDrawn(el, "p2500")).toBe(false);
    // Drawn blocks and placeholders are in document order, and each placeholder reads as its first block.
    const order = new Map(ids.map((id, index) => [id, index]));
    const sequence: number[] = [];
    for (const child of el.children) {
      const first = child.getAttribute(DEFERRED_ATTR);
      const id = first ?? child.getAttribute("data-block-id");
      if (id === null) continue;
      if (first !== null) expect(view.pointFromDOM(child, 0)).toEqual({ blockId: first, offset: 0 });
      sequence.push(order.get(id)!);
    }
    expect(sequence).toEqual([...sequence].sort((a, b) => a - b));
    // A copy across all of it is the document's text, in order.
    document.getSelection()!.setBaseAndExtent(textNodeOf(el, "p1"), 0, textNodeOf(el, `p${BLOCK_COUNT}`), `w${BLOCK_COUNT}`.length);
    const { data } = clipboardEvent(el, "copy");
    expect(data["text/plain"]!.split("\n")).toEqual(textsOf(controller.doc));
    expect(textsOf(controller.doc)[ids.indexOf("p1500b")]).toBe("500");
    // Scrolling through draws every block once, in document order.
    drawAll();
    expect(drawnIds(el)).toEqual(ids);
  });

  it("reads each placeholder as its own blocks after blocks above all of them are added and removed", () => {
    const { el, controller, view } = mount(words(BLOCK_COUNT));
    const held = placeholders(el);
    const added: Block[] = ["n1", "n2", "n3"].map((id) => ({ id, type: "paragraph", content: [{ text: id }] }));
    const edits: Operation[][] = [added.map((block, index) => ({ type: "insert_block", parentId: null, index, block })), ["n1", "n2", "n3", "p1"].map((blockId) => ({ type: "remove_block", blockId }))];
    for (const ops of edits) {
      expect(controller.apply({ ops, actor: controller.actor }).ok).toBe(true);
      expect(placeholders(el)).toEqual(held);
      for (const placeholder of held) expect(view.pointFromDOM(placeholder, 0)).toEqual({ blockId: placeholder.getAttribute(DEFERRED_ATTR), offset: 0 });
      document.getSelection()!.setBaseAndExtent(el, 0, el, el.childNodes.length);
      expect(view.selectionFromDOM()).toEqual({ kind: "blocks", blockIds: controller.doc.blocks.map((block) => block.id) });
    }
  });

  it("reads a block selection of 100,000 blocks across thousands of placeholders in linear time", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const { blocks } = words(100_000);
    const tree = new BlockTree(root, { blocks: defaultBlockRenderers, marks: defaultMarkRenderers, atoms: defaultAtomRenderers }, undefined);
    // One block in ten is drawn, as after reading here and there, so each run between has its own placeholder.
    tree.defer(blocks.filter((_, i) => i % 10 !== 0).map((block) => block.id));
    tree.update(blocks);
    expect(placeholders(root)).toHaveLength(10_000);
    const mapping = new SelectionMapping(root, tree);
    document.getSelection()!.setBaseAndExtent(root, 0, root, root.childNodes.length);
    const read = () => mapping.selectionFromDOM();
    read();
    const { ms, value } = timeFastest(read);
    expect(value).toEqual({ kind: "blocks", blockIds: blocks.map((block) => block.id) });
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("draws undrawn images for a copy in a document with no window, so they don't start loading", () => {
    const blocks = [...words(BLOCK_COUNT).blocks];
    blocks[1499] = { id: "img", type: "image", attrs: { src: "https://example.test/a.png", alt: "" } };
    const { el } = mount({ blocks });
    expect(isDrawn(el, "img")).toBe(false);
    document.getSelection()!.setBaseAndExtent(textNodeOf(el, "p1"), 0, textNodeOf(el, `p${BLOCK_COUNT}`), 1);
    const createElement = vi.spyOn(document, "createElement");
    const { data } = clipboardEvent(el, "copy");
    const created = createElement.mock.calls.map(([tag]) => String(tag).toLowerCase());
    createElement.mockRestore();
    expect(created).not.toContain("img");
    expect(data["text/html"]).toContain('src="https://example.test/a.png"');
    expect(isDrawn(el, "img")).toBe(false);
  });

  it("ignores near-viewport entries the observer delivers after the view is destroyed", () => {
    const { el } = mount(words(BLOCK_COUNT));
    const observer = FakeObserver.instances[0]!;
    const placeholder = placeholders(el)[0]!;
    view!.destroy();
    view = undefined;
    // An entry queued before disconnect() still reaches the callback.
    observer.near(placeholder);
    expect(placeholder.isConnected).toBe(true);
  });

  it("reads the DOM selection before Mod+A, so a caret in a table cell selects the cell first", () => {
    const blocks = [...words(BLOCK_COUNT).blocks];
    blocks[1] = {
      id: "t",
      type: "table",
      children: [
        { id: "c0", type: "table_column" },
        { id: "r0", type: "table_row", children: [{ id: "a", type: "table_cell", attrs: { column: "c0" }, children: [{ id: "pa", type: "paragraph", content: [{ text: "cell" }] }] }] },
      ],
    };
    const el = document.createElement("div");
    document.body.append(el);
    const controller = createTestEditor({ blocks });
    view = mountView(el, controller, { input: "contenteditable", schema: controller.schema.spec });
    controller.view = view;
    el.focus();
    expect(placeholders(el).length).toBeGreaterThan(0);
    // The caret is put in the cell, and Mod+A comes before the selectionchange that would report it.
    // A browser sends that event later; happy-dom sends it at once, so it is kept from the view.
    const before = controller.selection;
    window.addEventListener("selectionchange", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    document.getSelection()!.setBaseAndExtent(textNodeOf(el, "pa"), 1, textNodeOf(el, "pa"), 1);
    expect(controller.selection).toEqual(before);
    const event = new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(controller.selection).toEqual({ kind: "text", anchor: { blockId: "pa", offset: 0 }, head: { blockId: "pa", offset: 4 } });
  });
});

describe("estimatedHeight", () => {
  it("grows with text and blocks", () => {
    const short: Block = { id: "a", type: "paragraph", content: [{ text: "x" }] };
    const long: Block = { id: "b", type: "paragraph", content: [{ text: "x".repeat(800) }] };
    const quote: Block = { id: "q", type: "blockquote", children: [short, long] };
    expect(estimatedHeight(long)).toBeGreaterThan(estimatedHeight(short));
    expect(estimatedHeight(quote)).toBe(estimatedHeight(short) + estimatedHeight(long));
  });

  it("handles very deep nesting without recursion, and stops counting at its cap", () => {
    let deep: Block = { id: "leaf", type: "paragraph", content: [{ text: "x" }] };
    for (let i = 0; i < 200_000; i++) deep = { id: `q${i}`, type: "blockquote", children: [deep] };
    const wide: Block = { id: "wide", type: "blockquote", children: Array.from({ length: 200_000 }, (_, i): Block => ({ id: `w${i}`, type: "paragraph", content: [{ text: "x" }] })) };
    expect(Number.isFinite(estimatedHeight(deep))).toBe(true);
    expect(estimatedHeight(wide)).toBeLessThan(200_000 * 2.5);
  });
});
