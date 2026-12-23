// @vitest-environment happy-dom
// A table of contents on screen: its lines follow the headings, and lead to them.
import type { Attrs, Block, Doc } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, renderReadOnly, type EditorView } from "../src/index.ts";
import { createTestEditor } from "./editor.ts";

const h = (id: string, level: number, text = id): Block => ({ id, type: "heading", attrs: { level }, content: [{ text }] });
const p = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
const toc = (attrs?: Attrs): Block => ({ id: "toc", type: "table_of_contents", ...(attrs ? { attrs } : {}) });
const doc = (...blocks: Block[]): Doc => ({ blocks });

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function mount(given: Doc, readOnly = false) {
  const el = document.createElement("div");
  document.body.append(el);
  const editor = createTestEditor(given);
  view = mountView(el, editor, { input: "contenteditable", readOnly });
  editor.view = view;
  const nav = () => el.querySelector<HTMLElement>('[data-block-id="toc"]')!;
  const links = () => [...nav().querySelectorAll<HTMLElement>(".molat-contents-entry")];
  return { el, editor, nav, links, lines: () => links().map((link) => `${"  ".repeat(Number(link.parentElement!.style.getPropertyValue("--molat-contents-indent")))}${link.textContent}`) };
}

const press = (target: HTMLElement, key: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

describe("a table of contents", () => {
  it("lists the headings and follows them as they change", () => {
    const { editor, lines, links, nav } = mount(doc(toc(), h("a", 1), h("b", 2), h("d", 4)));
    expect(lines()).toEqual(["a", "  b"]);
    const [first] = links();
    editor.apply({ ops: [{ type: "insert_inline", blockId: "b", offset: 1, inlines: [{ text: "ee" }] }, { type: "insert_block", parentId: null, index: 2, block: h("n", 3, "new") }], actor: editor.actor });
    expect(lines()).toEqual(["a", "  new", "  bee"]);
    expect(links()[0]).toBe(first);
    const element = nav();
    editor.run("setBlockAttrs", { blockId: "toc", attrs: { depth: 1 } });
    expect([lines(), nav() === element]).toEqual([["a"], true]);
    editor.run("setBlockAttrs", { blockId: "toc", attrs: { depth: 6 } });
    expect(lines()).toEqual(["a", "  new", "  bee", "    d"]);
  });

  it("keeps the focus on its heading while others edit, and in the list once the heading is gone", () => {
    const { el, editor, links } = mount(doc(toc(), h("a", 1), h("b", 1)));
    const other = { kind: "user", id: "ben" } as const;
    links()[1]!.focus();
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: h("n", 1) }], actor: other });
    expect(document.activeElement).toBe(links()[2]);
    expect(links()[2]!.textContent).toBe("b");
    // The list itself is what moves in the page here.
    editor.apply({ ops: [{ type: "move_block", blockId: "a", parentId: null, index: 0 }], actor: other });
    editor.apply({ ops: [{ type: "move_block", blockId: "toc", parentId: null, index: 2 }], actor: other });
    expect(document.activeElement?.textContent).toBe("b");
    editor.apply({ ops: [{ type: "move_block", blockId: "toc", parentId: null, index: 0 }, { type: "move_block", blockId: "a", parentId: null, index: 2 }], actor: other });
    expect(document.activeElement).toBe(links()[2]);
    editor.apply({ ops: [{ type: "remove_block", blockId: "b" }], actor: other });
    expect(document.activeElement).toBe(links()[1]);
    editor.apply({ ops: [{ type: "remove_block", blockId: "a" }, { type: "remove_block", blockId: "n" }], actor: other });
    expect(document.activeElement).toBe(el);
  });

  it("says what it will list while there are no headings", () => {
    const { editor, nav, lines } = mount(doc(toc(), p("x")));
    expect(nav().textContent).toBe("The headings of this document will be listed here.");
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: h("a", 1) }], actor: editor.actor });
    expect(lines()).toEqual(["a"]);
    editor.run("undo");
    expect(nav().querySelector("ul")).toBeNull();
  });

  it("leads to a heading by click, without selecting the block, and also read-only", () => {
    for (const readOnly of [false, true]) {
      const { editor, links } = mount(doc(toc(), h("a", 1), h("b", 2)), readOnly);
      const scroll = vi.fn();
      document.querySelector<HTMLElement>('[data-block-id="b"]')!.scrollIntoView = scroll;
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      links()[1]!.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      links()[1]!.click();
      expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: "b", offset: 0 }, head: { blockId: "b", offset: 0 } });
      expect(scroll).toHaveBeenCalledOnce();
      view!.destroy();
      document.body.replaceChildren();
    }
  });

  it("is entered with Tab from the selected block, and is no Tab stop until read-only", () => {
    const { el, editor, links } = mount(doc(toc(), h("a", 1), h("b", 2)));
    const stops = () => links().map((link) => link.tabIndex);
    el.focus();
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "blocks", blockIds: ["toc"] } });
    press(el, "Tab");
    expect([document.activeElement, stops()]).toEqual([links()[0], [-1, -1]]);
    view!.setReadOnly(true);
    expect(stops()).toEqual([0, -1]);
    view!.setReadOnly(false);
    expect(stops()).toEqual([-1, -1]);
  });

  it("is one Tab stop for a reader; arrows, Home and End move in it, Enter goes, Escape goes back to the text", () => {
    const { el, editor, links } = mount(doc(toc(), h("a", 1), h("b", 2), h("c", 2)), true);
    const stops = () => links().map((link) => link.tabIndex);
    expect(stops()).toEqual([0, -1, -1]);
    links()[0]!.focus();
    press(links()[0]!, "ArrowDown");
    expect([document.activeElement, stops()]).toEqual([links()[1], [-1, 0, -1]]);
    press(links()[1]!, "End");
    expect(document.activeElement).toBe(links()[2]);
    press(links()[2]!, "ArrowDown");
    expect(document.activeElement).toBe(links()[2]);
    // The line it was on goes away: the focus and the Tab stop go to the one that is last now.
    editor.apply({ ops: [{ type: "remove_block", blockId: "c" }], actor: { kind: "user", id: "ben" } });
    expect([document.activeElement, stops()]).toEqual([links()[1], [-1, 0]]);
    links()[0]!.focus();
    press(links()[0]!, "Escape");
    expect(document.activeElement).toBe(el);
    links()[1]!.focus();
    press(links()[1]!, "Enter");
    expect([document.activeElement, editor.selection]).toEqual([el, { kind: "text", anchor: { blockId: "b", offset: 0 }, head: { blockId: "b", offset: 0 } }]);
    expect(editor.doc.blocks.map((block) => block.id)).toEqual(["toc", "a", "b"]);
  });

  it("is reached and left with the arrow keys", () => {
    const { el, editor } = mount(doc(p("x"), toc(), h("a", 1)));
    el.focus();
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId: "x", offset: 1 }, head: { blockId: "x", offset: 1 } } });
    press(el, "ArrowRight");
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["toc"] });
    press(el, "ArrowRight");
    expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 0 } });
  });

  it("shows its lines as plain text where blocks are only shown", () => {
    const el = document.createElement("div");
    const shown = renderReadOnly(el);
    shown.update([toc(), h("a", 1)]);
    expect([el.querySelector("li")?.textContent, el.querySelector("[tabindex], [role=link]")]).toEqual(["a", null]);
  });
});
