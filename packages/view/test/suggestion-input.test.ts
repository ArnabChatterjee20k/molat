// @vitest-environment happy-dom
// Every input path of the view while the editor is in suggestion mode: inserted text goes after the
// struck text, and the caret ends where the next key continues.
import { findSuggestions, type Doc, type Selection } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { createTestEditor, docText, paragraphs } from "./editor.ts";

let view: EditorView | undefined;
afterEach(() => {
  vi.useRealTimers();
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });
const span = (blockId: string, from: number, to: number): Selection => ({ kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } });

/** The view on `doc` with suggestion mode on. */
function suggesting(doc: Doc, selection: Selection) {
  const el = document.createElement("div");
  document.body.append(el);
  const controller = createTestEditor(doc, selection);
  view = mountView(el, controller, { input: "contenteditable" });
  controller.view = view;
  el.focus();
  view.focus();
  expect(controller.run("setSuggesting", { on: true }).ok).toBe(true);
  return { el, controller, view };
}

function beforeInput(el: HTMLElement, inputType: string, init: InputEventInit = {}) {
  const event = new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event;
}

/** A beforeinput that names the text the browser means to act on, as word deletes and autocorrect do. */
function beforeInputOver(el: HTMLElement, inputType: string, from: number, to: number, init: InputEventInit = {}) {
  const text = el.firstElementChild!.firstChild!;
  const range = document.createRange();
  range.setStart(text, from);
  range.setEnd(text, to);
  const event = new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "getTargetRanges", { value: () => [range] });
  el.dispatchEvent(event);
  return event;
}

function paste(el: HTMLElement, data: Record<string, string>) {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
  el.dispatchEvent(event);
  return event;
}

/** What the composition and EditContext paths call to commit a replacement. Not public API. */
const commitReplacement = (view: EditorView, blockId: string, change: { from: number; to: number; text: string }) =>
  (view as unknown as { replaceInBlock(blockId: string, change: { from: number; to: number; text: string }): void }).replaceInBlock(blockId, change);

const textOf = (el: HTMLElement, selector: string) => el.querySelector(selector)?.textContent;

describe("typing in suggestion mode", () => {
  it("marks the typed text as an insertion and keeps the caret after it", () => {
    const { el, controller } = suggesting(paragraphs("one"), at("p1", 3));
    beforeInput(el, "insertText", { data: "X" });
    beforeInput(el, "insertText", { data: "Y" });
    expect(docText(controller.doc)).toBe("oneXY");
    expect(textOf(el, "ins")).toBe("XY");
    expect(findSuggestions(controller.doc)).toHaveLength(1);
    expect(controller.selection).toEqual(at("p1", 5));
  });

  it("Backspace strikes the character before the caret and steps left", () => {
    const { el, controller } = suggesting(paragraphs("one"), at("p1", 3));
    beforeInput(el, "deleteContentBackward");
    expect(docText(controller.doc)).toBe("one");
    expect(textOf(el, "del")).toBe("e");
    expect(controller.selection).toEqual(at("p1", 2));
  });

  it("Delete strikes the character after the caret and steps over it", () => {
    const { el, controller } = suggesting(paragraphs("one"), at("p1", 0));
    beforeInput(el, "deleteContentForward");
    expect(docText(controller.doc)).toBe("one");
    expect(textOf(el, "del")).toBe("o");
    expect(controller.selection).toEqual(at("p1", 1));
  });

  it("typing over a selection strikes it and puts the new text after it, as one suggestion", () => {
    const { el, controller } = suggesting(paragraphs("hello world"), span("p1", 6, 11));
    beforeInput(el, "insertText", { data: "there" });
    expect(docText(controller.doc)).toBe("hello worldthere");
    expect(textOf(el, "del")).toBe("world");
    expect(textOf(el, "ins")).toBe("there");
    expect(findSuggestions(controller.doc)).toHaveLength(1);
    expect(controller.selection).toEqual(at("p1", 16));
  });
});

describe("deleting a word in suggestion mode", () => {
  it("strikes the word and steps back over it, as Backspace does, so the next press and typing go on from there", () => {
    const { el, controller } = suggesting(paragraphs("hello world"), at("p1", 11));
    beforeInputOver(el, "deleteWordBackward", 6, 11);
    expect(docText(controller.doc)).toBe("hello world");
    expect(textOf(el, "del")).toBe("world");
    expect(controller.selection).toEqual(at("p1", 6));

    beforeInput(el, "insertText", { data: "there" });
    expect(docText(controller.doc)).toBe("hello thereworld");
    expect(textOf(el, "ins")).toBe("there");
    expect(textOf(el, "del")).toBe("world");
    expect(controller.selection).toEqual(at("p1", 11));
  });

  it("with only struck text before the caret, goes on as Backspace does", () => {
    const { el, controller } = suggesting(paragraphs("one", "two"), span("p2", 0, 3));
    controller.run("deleteSelection");
    expect(controller.selection).toEqual(at("p2", 3));
    const text = el.querySelector("del")!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 3);
    const event = new InputEvent("beforeinput", { inputType: "deleteWordBackward", bubbles: true, cancelable: true });
    Object.defineProperty(event, "getTargetRanges", { value: () => [range] });
    el.dispatchEvent(event);
    expect(controller.doc.blocks[1]!.suggestion).toMatchObject({ kind: "join" });
    expect(controller.selection).toEqual(at("p1", 3));
  });

  it("with suggesting off, deletes the struck word the browser picked, not the word before it", () => {
    const { el, controller } = suggesting(paragraphs("hello world"), span("p1", 6, 11));
    controller.run("deleteSelection");
    controller.run("setSuggesting", { on: false });
    const text = el.querySelector("del")!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 5);
    const event = new InputEvent("beforeinput", { inputType: "deleteWordBackward", bubbles: true, cancelable: true });
    Object.defineProperty(event, "getTargetRanges", { value: () => [range] });
    el.dispatchEvent(event);
    expect(docText(controller.doc)).toBe("hello ");
  });

  it("deleteWordForward strikes the word after the caret and leaves the caret after it", () => {
    const { el, controller } = suggesting(paragraphs("hello world"), at("p1", 6));
    beforeInputOver(el, "deleteWordForward", 6, 11);
    expect(textOf(el, "del")).toBe("world");
    expect(controller.selection).toEqual(at("p1", 11));
  });
});

describe("replacement edits in suggestion mode", () => {
  it("an autocorrect replacement strikes the old text and puts the new text after it", () => {
    const { el, controller } = suggesting(paragraphs("teh cat"), at("p1", 3));
    beforeInputOver(el, "insertReplacementText", 0, 3, { data: "the" });
    expect(docText(controller.doc)).toBe("tehthe cat");
    expect(textOf(el, "del")).toBe("teh");
    expect(textOf(el, "ins")).toBe("the");
    expect(controller.selection).toEqual(at("p1", 6));
    expect(findSuggestions(controller.doc)).toHaveLength(1);
  });

  it("text an IME or the browser commits over a range goes the same way", () => {
    const { el, controller, view } = suggesting(paragraphs("teh cat"), at("p1", 3));
    commitReplacement(view, "p1", { from: 0, to: 3, text: "the" });
    expect(docText(controller.doc)).toBe("tehthe cat");
    expect(textOf(el, "del")).toBe("teh");
    expect(textOf(el, "ins")).toBe("the");
    expect(controller.selection).toEqual(at("p1", 6));
  });

  it("a replacement then more typing carries on in the same suggestion", () => {
    const { el, controller, view } = suggesting(paragraphs("teh cat"), at("p1", 3));
    commitReplacement(view, "p1", { from: 0, to: 3, text: "the" });
    beforeInput(el, "insertText", { data: "!" });
    expect(docText(controller.doc)).toBe("tehthe! cat");
    expect(textOf(el, "ins")).toBe("the!");
    expect(findSuggestions(controller.doc)).toHaveLength(1);
  });
});

describe("pasting in suggestion mode", () => {
  it("pasted text over a selection goes after the struck text, with the caret after it", () => {
    const { el, controller } = suggesting(paragraphs("hello world"), span("p1", 6, 11));
    paste(el, { "text/plain": "there" });
    expect(docText(controller.doc)).toBe("hello worldthere");
    expect(textOf(el, "del")).toBe("world");
    expect(textOf(el, "ins")).toBe("there");
    expect(controller.selection).toEqual(at("p1", 16));
  });

  it("pasted text at a caret is an insertion", () => {
    const { el, controller } = suggesting(paragraphs("ab"), at("p1", 1));
    paste(el, { "text/plain": "XY" });
    expect(docText(controller.doc)).toBe("aXYb");
    expect(textOf(el, "ins")).toBe("XY");
    expect(controller.selection).toEqual(at("p1", 3));
  });
});

describe("composing in suggestion mode (contenteditable)", () => {
  it("the composed text is one insertion, with the caret after it", () => {
    vi.useFakeTimers();
    const { el, controller } = suggesting(paragraphs("ab"), at("p1", 1));
    const p = el.firstElementChild!;
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    (p.firstChild as Text).data = "a日本b";
    document.getSelection()!.collapse(p.firstChild!, 3);
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "日本", bubbles: true }));
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("a日本b");
    expect(textOf(el, "ins")).toBe("日本");
    expect(findSuggestions(controller.doc)).toHaveLength(1);
    expect(controller.selection).toEqual(at("p1", 3));
  });
});
