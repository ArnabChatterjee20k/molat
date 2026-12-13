// @vitest-environment happy-dom
import type { Block, Doc, Selection } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, type EditorView, type ViewOptions } from "../src/index.ts";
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
