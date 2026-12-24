// @vitest-environment happy-dom
// A paste made before what reads it has loaded goes in once it has, as if it had been there all along.
import type { Block, Doc, Selection } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, type EditorView, type PasteLoss, type ViewOptions } from "../src/index.ts";
import { createTestEditor, docText, paragraphs, type TestEditor } from "./editor.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

const range = (blockId: string, from: number, to: number): Selection => ({ kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } });
const at = (blockId: string, offset: number): Selection => range(blockId, offset, offset);

function mount(doc: Doc, selection: Selection, options: ViewOptions = {}) {
  const el = document.createElement("div");
  document.body.append(el);
  const controller = createTestEditor(doc, selection);
  const losses: PasteLoss[] = [];
  let settle = { load: () => {}, fail: () => {} };
  let isLoaded = false;
  const loadPasteReader = vi.fn(() =>
    isLoaded
      ? null
      : new Promise<void>((resolve, reject) => {
          settle = { load: () => ((isLoaded = true), resolve()), fail: () => reject(new Error("offline")) };
        }),
  );
  const readPastedHtml = (html: string): Block[] => html.split("|").map((text, i) => ({ id: `r${i}`, type: "paragraph", content: [{ text }] }));
  view = mountView(el, controller, { input: "contenteditable", readPastedHtml, loadPasteReader, onPasteLoss: (loss) => losses.push(loss), ...options });
  controller.view = view;
  const settled = async (how: "load" | "fail") => {
    settle[how]();
    await new Promise((done) => setTimeout(done));
  };
  return { el, controller, losses, loadPasteReader, load: () => settled("load"), fail: () => settled("fail") };
}

function paste(el: HTMLElement, data: Record<string, string>): void {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
  el.dispatchEvent(event);
}
const pasteHtml = (el: HTMLElement, html: string, text = "plain") => paste(el, { "text/html": html, "text/plain": text });
const type = (controller: TestEditor, text: string) => controller.run("insertText", { text });

const history = (el: HTMLElement, inputType: string) => el.dispatchEvent(new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true }));
const undo = (el: HTMLElement) => history(el, "historyUndo");
const redo = (el: HTMLElement) => history(el, "historyRedo");

/** Someone else's edit. */
const remote = (controller: TestEditor, ...ops: Parameters<TestEditor["applyRemote"]>[0]["ops"][number][]) => controller.applyRemote({ ops, actor: { kind: "user", id: "other" } });

describe("a paste that waits for its reader", () => {
  it("goes in when it is loaded, in one undo step, with the caret at its end; the next one goes in at once", async () => {
    const { el, controller, load, losses } = mount(paragraphs("ab"), at("p1", 1));
    pasteHtml(el, "one|two");
    expect(docText(controller.doc)).toBe("ab");
    await load();
    expect(docText(controller.doc)).toBe("aone\ntwob");
    expect(controller.selection).toEqual(at(controller.doc.blocks[1]!.id, 3));
    pasteHtml(el, "!");
    expect(docText(controller.doc)).toBe("aone\ntwo!b");
    controller.run("undo");
    controller.run("undo");
    expect(docText(controller.doc)).toBe("ab");
    expect(losses).toEqual([]);
  });

  it("asks only for what a reader reads: not for plain lines, nor in code", () => {
    const code: Doc = { blocks: [{ id: "c1", type: "code_block", content: [{ text: "ab" }] }] };
    const { el, controller, loadPasteReader } = mount(code, at("c1", 1), { readPastedText: () => null });
    pasteHtml(el, "<b>x</b>", "x\ty");
    expect(docText(controller.doc)).toBe("ax\tyb");
    view!.destroy();
    const text = mount(paragraphs("ab"), at("p1", 1), { readPastedText: () => null, loadPasteReader });
    paste(text.el, { "text/plain": "x" });
    expect(docText(text.controller.doc)).toBe("axb");
    expect(loadPasteReader).not.toHaveBeenCalled();
    paste(text.el, { "text/plain": "x\ty" });
    expect(loadPasteReader).toHaveBeenCalledWith("text");
  });

  it("leaves what is typed meanwhile where it was typed, with the caret", async () => {
    const { el, controller, load } = mount(paragraphs("ab"), at("p1", 1));
    pasteHtml(el, "one|two");
    type(controller, "xy");
    await load();
    expect(docText(controller.doc)).toBe("aone\ntwoxyb");
    expect(controller.selection).toEqual(at(controller.doc.blocks[1]!.id, 5));
    type(controller, "z");
    expect(docText(controller.doc)).toBe("aone\ntwoxyzb");
  });

  it("leaves the caret where the person went", async () => {
    const { el, controller, load } = mount(paragraphs("ab", "cd"), at("p1", 1));
    pasteHtml(el, "one");
    controller.select(at("p2", 1));
    await load();
    expect(docText(controller.doc)).toBe("aoneb\ncd");
    expect(controller.selection).toEqual(at("p2", 1));
  });

  it("keeps the order of pastes at one place, over a selection, and around typing", async () => {
    const same = mount(paragraphs("abc"), range("p1", 1, 2));
    pasteHtml(same.el, "1");
    pasteHtml(same.el, "2|3");
    await same.load();
    // Each paste asked for its own promise here, and only the second is settled: the first goes first all the same.
    expect(docText(same.controller.doc)).toBe("abc");
    view!.destroy();

    let load = () => {};
    const loading = new Promise<void>((resolve) => (load = resolve));
    const shared = mount(paragraphs("abc"), range("p1", 1, 2), { loadPasteReader: () => loading });
    pasteHtml(shared.el, "1");
    pasteHtml(shared.el, "2|3");
    type(shared.controller, "x");
    pasteHtml(shared.el, "4");
    load();
    await new Promise((done) => setTimeout(done));
    expect(docText(shared.controller.doc)).toBe("a12\n3x4c");
  });

  it("replaces what was selected if it is as it was, wherever it went, and leaves it if it isn't", async () => {
    const same = mount(paragraphs("abcd"), range("p1", 1, 3));
    pasteHtml(same.el, "X");
    remote(same.controller, { type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: ">>" }] });
    await same.load();
    expect(docText(same.controller.doc)).toBe(">>aXd");
    view!.destroy();

    const changed = mount(paragraphs("abcd"), range("p1", 1, 3));
    pasteHtml(changed.el, "X");
    remote(changed.controller, { type: "insert_inline", blockId: "p1", offset: 2, inlines: [{ text: "new" }] });
    await changed.load();
    expect(docText(changed.controller.doc)).toBe("aXbnewcd");
    view!.destroy();

    const typedOver = mount(paragraphs("abcd"), range("p1", 1, 3));
    pasteHtml(typedOver.el, "X");
    type(typedOver.controller, "t");
    await typedOver.load();
    expect(docText(typedOver.controller.doc)).toBe("aXtd");
  });

  it("goes in at the caret when the line it was made in is gone", async () => {
    const { el, controller, load } = mount(paragraphs("ab", "cd"), at("p1", 1));
    pasteHtml(el, "X");
    controller.select(at("p2", 1));
    remote(controller, { type: "remove_block", blockId: "p1" });
    await load();
    expect(docText(controller.doc)).toBe("cXd");
  });

  it("replaces a selected block only if it is as it was, and says when it can't go in", async () => {
    const doc: Doc = { blocks: [...paragraphs("ab").blocks, { id: "i", type: "image", attrs: { src: "https://a.example/a.png", alt: "one" } }] };
    const same = mount(doc, { kind: "blocks", blockIds: ["i"] });
    pasteHtml(same.el, "X");
    await same.load();
    expect(docText(same.controller.doc)).toBe("ab\nX");
    view!.destroy();
    const changed = mount(doc, { kind: "blocks", blockIds: ["i"] });
    pasteHtml(changed.el, "X");
    remote(changed.controller, { type: "set_block", blockId: "i", attrs: { src: "https://a.example/a.png", alt: "two" } });
    await changed.load();
    expect(changed.controller.doc.blocks[1]).toMatchObject({ type: "image", attrs: { alt: "two" } });
    expect(changed.losses).toEqual(["refused"]);
  });

  it("is a suggestion while suggesting", async () => {
    const { el, controller, load } = mount(paragraphs("ab"), at("p1", 1));
    expect(controller.run("setSuggesting", { on: true }).ok).toBe(true);
    pasteHtml(el, "X");
    await load();
    expect(controller.doc.blocks[0]!.content!.find((inline) => "text" in inline && inline.text === "X")?.marks?.map((mark) => mark.type)).toEqual(["insertion"]);
  });

  it("waits for a composition to end", async () => {
    const { el, controller, load } = mount(paragraphs("ab"), at("p1", 1));
    view!.focus();
    pasteHtml(el, "X");
    el.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    await load();
    expect(docText(controller.doc)).toBe("ab");
    const text = document.createTreeWalker(el.querySelector('[data-block-id="p1"]')!, NodeFilter.SHOW_TEXT).nextNode() as Text;
    text.data = "aéb";
    document.getSelection()!.collapse(text, 2);
    el.dispatchEvent(Object.assign(new Event("compositionend", { bubbles: true }), { data: "é" }));
    await new Promise((done) => setTimeout(done, 5));
    expect(docText(controller.doc)).toBe("aXéb");
  });

  it("is dropped when the editor becomes read-only or goes away", async () => {
    const { el, controller, load } = mount(paragraphs("ab"), at("p1", 1));
    pasteHtml(el, "X");
    view!.setReadOnly(true);
    view!.setReadOnly(false);
    await load();
    expect(docText(controller.doc)).toBe("ab");
    const gone = mount(paragraphs("ab"), at("p1", 1));
    pasteHtml(gone.el, "X");
    view!.destroy();
    await gone.load();
    expect(docText(gone.controller.doc)).toBe("ab");
  });

  it("is taken back by undo right after it, but an edit made since is undone first", async () => {
    const { el, controller, load } = mount(paragraphs("ab", "cd"), at("p2", 1));
    type(controller, "1");
    controller.select(at("p1", 1));
    pasteHtml(el, "X");
    undo(el);
    pasteHtml(el, "Y");
    type(controller, "2");
    undo(el);
    await load();
    expect(docText(controller.doc)).toBe("aYb\nc1d");
  });

  it("goes in as plain text when loading fails, says so, and the next paste tries again", async () => {
    const { el, controller, fail, load, losses } = mount(paragraphs("ab"), at("p1", 1));
    pasteHtml(el, "<b>X</b>", "t\nu");
    await fail();
    expect(docText(controller.doc)).toBe("at\nub");
    expect(losses).toEqual(["formatting not loaded"]);
    pasteHtml(el, "<b>X</b>", "");
    await fail();
    expect(docText(controller.doc)).toBe("at\nub");
    expect(losses).toEqual(["formatting not loaded", "not loaded"]);
    pasteHtml(el, "X");
    await load();
    expect(docText(controller.doc)).toBe("at\nuXb");
  });

  it("goes in as plain text when loading takes too long, once, also when what reads it comes later", async () => {
    vi.useFakeTimers();
    try {
      let load = () => {};
      const loading = new Promise<void>((resolve) => (load = resolve));
      const { el, controller, losses } = mount(paragraphs("ab"), at("p1", 1), { loadPasteReader: () => loading });
      pasteHtml(el, "<b>X</b>", "1");
      await vi.advanceTimersByTimeAsync(1000);
      pasteHtml(el, "<b>Y</b>", "2");
      expect(docText(controller.doc)).toBe("ab");
      await vi.advanceTimersByTimeAsync(600);
      expect(docText(controller.doc)).toBe("a1b");
      expect(losses).toEqual(["formatting not loaded"]);
      load();
      await vi.advanceTimersByTimeAsync(5000);
      expect(docText(controller.doc)).toBe("a1<b>Y</b>b");
      expect(losses).toEqual(["formatting not loaded"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("comes back with redo after undo took it back, loaded meanwhile or not", async () => {
    const { el, controller, load } = mount(paragraphs("ab"), at("p1", 1));
    pasteHtml(el, "X");
    undo(el);
    redo(el);
    await load();
    expect(docText(controller.doc)).toBe("aXb");
    view!.destroy();

    const late = mount(paragraphs("ab"), at("p1", 1));
    pasteHtml(late.el, "X");
    undo(late.el);
    remote(late.controller, { type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: ">" }] });
    await late.load();
    expect(docText(late.controller.doc)).toBe(">ab");
    redo(late.el);
    expect(docText(late.controller.doc)).toBe(">aXb");
    view!.destroy();

    const typed = mount(paragraphs("ab"), at("p1", 1));
    pasteHtml(typed.el, "X");
    undo(typed.el);
    type(typed.controller, "t");
    redo(typed.el);
    await typed.load();
    expect(docText(typed.controller.doc)).toBe("atb");
  });
});
