// @vitest-environment happy-dom
// A large document's first render draws only the blocks near the viewport (#515): the rest wait behind
// placeholders until they come near the viewport, the browser is idle, or something needs their DOM.
import type { Block, Doc } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { DEFERRED_ATTR, estimatedHeight } from "../src/render.ts";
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
let idleCallbacks: (() => void)[] = [];
let view: EditorView | undefined;

beforeEach(() => {
  idleCallbacks = [];
  FakeObserver.instances = [];
  win.requestIdleCallback = (callback: () => void) => idleCallbacks.push(callback);
  win.cancelIdleCallback = () => {};
  win.IntersectionObserver = FakeObserver;
});

afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
  delete win.requestIdleCallback;
  delete win.cancelIdleCallback;
  delete win.IntersectionObserver;
});

function words(count: number): Doc {
  return { blocks: Array.from({ length: count }, (_, i): Block => ({ id: `p${i + 1}`, type: "paragraph", content: [{ text: `w${i + 1}` }] })) };
}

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

/** Runs idle callbacks until none is queued; fails if they never stop. */
function runIdle(): void {
  for (let rounds = 0; idleCallbacks.length > 0; rounds++) {
    if (rounds > 1000) throw new Error("idle drawing never stopped");
    const queued = idleCallbacks;
    idleCallbacks = [];
    for (const callback of queued) callback();
  }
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
    }
    // Every placeholder is watched for coming near the viewport.
    expect([...FakeObserver.instances[0]!.observed]).toEqual(held);
  });

  it("draws a small document whole, with no placeholders and no idle work", () => {
    const { el } = mount(words(50));
    expect(drawnIds(el)).toHaveLength(50);
    expect(placeholders(el)).toHaveLength(0);
    expect(idleCallbacks).toHaveLength(0);
    expect(FakeObserver.instances).toHaveLength(0);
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

  it("draws every block on select-all, so the DOM holds the whole text", () => {
    const { el, controller } = mount(words(BLOCK_COUNT));
    controller.run("selectAll");
    expect(placeholders(el)).toHaveLength(0);
    const blocks = [...el.querySelectorAll("[data-block-id]")];
    expect(blocks.map((block) => block.textContent)).toEqual(Array.from({ length: BLOCK_COUNT }, (_, i) => `w${i + 1}`));
    // Nothing is left to draw when idle.
    runIdle();
    expect(FakeObserver.instances[0]!.isDisconnected).toBe(true);
  });

  it("selects the whole document through the model on Mod+A, drawing every block", () => {
    const { el, controller } = mount(words(BLOCK_COUNT));
    const event = new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(controller.selection).toEqual({ kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: `p${BLOCK_COUNT}`, offset: `w${BLOCK_COUNT}`.length } });
    expect(placeholders(el)).toHaveLength(0);
    expect(drawnIds(el)).toHaveLength(BLOCK_COUNT);
  });

  it("leaves Mod+A to the browser once every block is drawn", () => {
    const { el } = mount(words(BLOCK_COUNT));
    runIdle();
    const event = new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("draws the blocks a DOM selection covers when it is copied", () => {
    const { el, controller } = mount(words(BLOCK_COUNT));
    const first = el.querySelector('[data-block-id="p1"]')!.firstChild!;
    const last = el.querySelector(`[data-block-id="p${BLOCK_COUNT}"]`)!.firstChild!;
    document.getSelection()!.setBaseAndExtent(first, 0, last, 2);
    el.dispatchEvent(new Event("copy", { bubbles: true }));
    expect(placeholders(el)).toHaveLength(0);
    expect(drawnIds(el)).toHaveLength(BLOCK_COUNT);
    expect(controller.selection).toEqual({ kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: `p${BLOCK_COUNT}`, offset: 2 } });
  });

  it("reads a DOM position at or in a placeholder as the start of the first block behind it", () => {
    const { el, view } = mount(words(BLOCK_COUNT));
    const placeholder = placeholders(el)[0]!;
    const before = placeholder.previousElementSibling!.getAttribute("data-block-id")!;
    const firstBehind = `p${Number(before.slice(1)) + 1}`;
    expect(view.pointFromDOM(placeholder, 0)).toEqual({ blockId: firstBehind, offset: 0 });
    const index = [...el.childNodes].indexOf(placeholder);
    expect(view.pointFromDOM(el, index)).toEqual({ blockId: firstBehind, offset: 0 });
    // Just after a placeholder, before the next drawn block, reads as that block's start.
    const after = placeholder.nextElementSibling!;
    if (after.hasAttribute("data-block-id")) expect(view.pointFromDOM(el, index + 1)).toEqual({ blockId: after.getAttribute("data-block-id"), offset: 0 });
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

  it("draws the rest when idle until the document is whole, then stops", () => {
    const { el, controller } = mount(words(BLOCK_COUNT));
    expect(idleCallbacks).toHaveLength(1);
    runIdle();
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
    runIdle();
    expect(el.querySelector('[data-block-id="p2000"]')!.textContent).toBe("w2000 edited");
    expect(isDrawn(el, "p2001")).toBe(false);
    expect(drawnIds(el)).toHaveLength(BLOCK_COUNT - 1);
  });

  it("does not draw while an input method composes, and catches up afterwards", async () => {
    const { el } = mount(words(BLOCK_COUNT));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const queued = idleCallbacks;
    idleCallbacks = [];
    for (const callback of queued) callback();
    expect(placeholders(el).length).toBeGreaterThan(0);
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
    // The composition is committed on a timeout after compositionend.
    await new Promise((resolve) => setTimeout(resolve, 0));
    runIdle();
    expect(placeholders(el)).toHaveLength(0);
  });

  it("stops idle drawing when the view is destroyed", () => {
    mount(words(BLOCK_COUNT));
    let cancelled = 0;
    win.cancelIdleCallback = () => cancelled++;
    view!.destroy();
    view = undefined;
    expect(cancelled).toBe(1);
    expect(FakeObserver.instances[0]!.isDisconnected).toBe(true);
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
