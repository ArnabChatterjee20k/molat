// @vitest-environment happy-dom
import { MAX_INSERT_BLOCKS, type Block, type Doc, type Selection } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, type EditorView, type PasteLoss, type ViewOptions } from "../src/index.ts";
import { createTestEditor, docText, paragraphs } from "./editor.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

function mount(doc: Doc, selection: Selection, options: ViewOptions) {
  const el = document.createElement("div");
  document.body.append(el);
  const controller = createTestEditor(doc, selection);
  view = mountView(el, controller, { input: "contenteditable", ...options });
  controller.view = view;
  return { el, controller };
}

function paste(el: HTMLElement, data: Record<string, string>): void {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
  el.dispatchEvent(event);
}

const read = (text: string): Block[] => [
  { id: "r1", type: "paragraph", content: [{ text }] },
  { id: "r2", type: "paragraph", content: [{ text: "end" }] },
];

describe("paste with readPastedHtml", () => {
  it("reads the HTML and runs insertContent with the blocks", () => {
    const readPastedHtml = vi.fn(read.bind(null, "mid"));
    const { el, controller } = mount(paragraphs("ab"), at("p1", 1), { readPastedHtml });
    paste(el, { "text/html": "<p>mid</p>", "text/plain": "ignored" });
    expect(readPastedHtml).toHaveBeenCalledWith("<p>mid</p>");
    expect(controller.calls.map((call) => call.command)).toEqual(["insertContent"]);
    expect(docText(controller.doc)).toBe("amid\nendb");
  });

  it("pastes the plain text when there is no HTML, and never calls the reader", () => {
    const readPastedHtml = vi.fn(read.bind(null, "mid"));
    const { el, controller } = mount(paragraphs("ab"), at("p1", 1), { readPastedHtml });
    paste(el, { "text/plain": "x\ny" });
    expect(readPastedHtml).not.toHaveBeenCalled();
    expect(docText(controller.doc)).toBe("ax\nyb");
  });

  it("pastes the plain text when the reader returns null, nothing, or throws", () => {
    for (const readPastedHtml of [() => null, () => [], () => { throw new Error("no"); }]) {
      const { el, controller } = mount(paragraphs("ab"), at("p1", 1), { readPastedHtml });
      paste(el, { "text/html": "<p>x</p>", "text/plain": "t" });
      expect(docText(controller.doc)).toBe("atb");
      expect(controller.calls.map((call) => call.command)).toEqual(["insertText"]);
      view?.destroy();
      document.body.replaceChildren();
    }
  });

  it("pastes the plain text when insertContent refuses the blocks, leaving no trace of them", () => {
    const readPastedHtml = () => [{ id: "x", type: "no_such_block" }] as Block[];
    const { el, controller } = mount(paragraphs("ab"), at("p1", 1), { readPastedHtml });
    paste(el, { "text/html": "<p>x</p>", "text/plain": "t" });
    expect(docText(controller.doc)).toBe("atb");
    expect(controller.calls.map((call) => call.command)).toEqual(["insertContent", "insertText"]);
  });

  it("leaves the HTML alone in code, where the plain text is pasted as it is", () => {
    const readPastedHtml = vi.fn(read.bind(null, "mid"));
    const doc: Doc = { blocks: [{ id: "c1", type: "code_block", content: [{ text: "ab" }] }] };
    const { el, controller } = mount(doc, at("c1", 1), { readPastedHtml });
    paste(el, { "text/html": "<p>mid</p>", "text/plain": "x" });
    expect(readPastedHtml).not.toHaveBeenCalled();
    expect(docText(controller.doc)).toBe("axb");
  });

  it("pastes plain text only, as before, when no reader is set", () => {
    const { el, controller } = mount(paragraphs("ab"), at("p1", 1), {});
    paste(el, { "text/html": "<p>x</p>", "text/plain": "t" });
    expect(docText(controller.doc)).toBe("atb");
  });
});

describe("a paste that is too large", () => {
  const tooLargeBlocks = (): Block[] => Array.from({ length: MAX_INSERT_BLOCKS + 1 }, (_, i) => ({ id: `b${i}`, type: "paragraph", content: [{ text: "x" }] }));

  it("says the text went in without its formatting when the HTML can't be read or holds too many blocks", () => {
    for (const readPastedHtml of [() => null, () => { throw new Error("no"); }, tooLargeBlocks]) {
      const onPasteLoss = vi.fn();
      const { el, controller } = mount(paragraphs("ab"), at("p1", 1), { readPastedHtml, onPasteLoss });
      paste(el, { "text/html": "<p>x</p>", "text/plain": "x\ny" });
      expect(docText(controller.doc)).toBe("ax\nyb");
      expect(onPasteLoss.mock.calls).toEqual([["formatting"]]);
      view?.destroy();
      document.body.replaceChildren();
    }
  });

  it("says nothing went in when the plain text is too large too, or missing", () => {
    for (const text of ["\n".repeat(MAX_INSERT_BLOCKS), ""]) {
      const onPasteLoss = vi.fn();
      const { el, controller } = mount(paragraphs("ab"), at("p1", 1), { readPastedHtml: () => null, onPasteLoss });
      paste(el, { "text/html": "<p>x</p>", "text/plain": text });
      expect(docText(controller.doc)).toBe("ab");
      expect(onPasteLoss.mock.calls).toEqual([["too large"]]);
      view?.destroy();
      document.body.replaceChildren();
    }
  });

  it("says nothing about a paste that fits, or HTML that holds nothing to paste", () => {
    for (const readPastedHtml of [read.bind(null, "mid"), () => []]) {
      const onPasteLoss = vi.fn();
      const { el } = mount(paragraphs("ab"), at("p1", 1), { readPastedHtml, onPasteLoss });
      paste(el, { "text/html": "<p>x</p>", "text/plain": "t" });
      expect(onPasteLoss).not.toHaveBeenCalled();
      view?.destroy();
      document.body.replaceChildren();
    }
  });
});

describe("pasting plain text of many lines", () => {
  it("is one command and one undo step, in a paragraph, a list, a cell and code", () => {
    const table: Block = { id: "t", type: "table", children: [{ id: "r", type: "table_row", children: [{ id: "c", type: "table_cell", children: [{ id: "x", type: "paragraph", content: [{ text: "ab" }] }] }] }] };
    const docs: [name: string, block: Block, after: string][] = [
      ["paragraph", { id: "x", type: "paragraph", content: [{ text: "ab" }] }, "aone\ntwo\n\nthreeb"],
      ["list", { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [{ id: "x", type: "paragraph", content: [{ text: "ab" }] }] }] }, "aone\ntwo\n\nthreeb"],
      ["cell", table, "aone\ntwo\n\nthreeb"],
      ["code", { id: "x", type: "code_block", content: [{ text: "ab" }] }, "aone\ntwo\n\nthreeb"],
    ];
    for (const [name, block, after] of docs) {
      const doc: Doc = { blocks: [block] };
      const { el, controller } = mount(doc, at("x", 1), {});
      paste(el, { "text/plain": "one\r\ntwo\r\n\r\nthree" });
      expect(docText(controller.doc), name).toBe(after);
      expect(controller.calls.map((call) => call.command), name).toEqual(["insertText"]);
      expect(controller.run("undo").ok).toBe(true);
      expect(controller.doc, name).toEqual(doc);
      expect(controller.can("undo"), name).toBe(false);
      view?.destroy();
      document.body.replaceChildren();
    }
  });
});

describe("readPastedText", () => {
  it("pastes the lines when the reader fails or finds nothing, and tells of a failure", () => {
    const cases: [ViewOptions["readPastedText"], PasteLoss[]][] = [[() => { throw new Error("no"); }, ["formatting"]], [() => [], []], [() => null, []]];
    for (const [readPastedText, losses] of cases) {
      const onPasteLoss = vi.fn();
      const { el, controller } = mount(paragraphs("ab"), at("p1", 1), { readPastedText: readPastedText!, onPasteLoss });
      paste(el, { "text/plain": "x\ty\nz" });
      expect(docText(controller.doc)).toBe("ax\ty\nzb");
      expect(onPasteLoss.mock.calls.flat()).toEqual(losses);
      view?.destroy();
      document.body.replaceChildren();
    }
  });
});
