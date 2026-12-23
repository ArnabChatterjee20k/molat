// @vitest-environment happy-dom
// The find bar's own logic. Marks, scrolling and undrawn blocks need a real browser: apps/playground/e2e/find.spec.ts.
import type { Actor, Block, Doc } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import type { MolatEditor, MolatFindBar } from "../src/index.ts";
import { button, cleanup, settle } from "./dom.ts";
import { createTestEditor, paragraph, range, type TestEditor } from "./editor.ts";

const other: Actor = { kind: "user", id: "ben" };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
  vi.useRealTimers();
  await cleanup();
});

async function show(...blocks: Block[]): Promise<{ editor: TestEditor; element: MolatEditor; bar: MolatFindBar }> {
  const editor = createTestEditor({ doc: { blocks } });
  document.body.innerHTML = "<molat-find-bar></molat-find-bar><molat-editor></molat-editor>";
  const bar = document.querySelector<MolatFindBar>("molat-find-bar")!;
  const element = document.querySelector<MolatEditor>("molat-editor")!;
  element.controller = bar.controller = editor;
  vi.useRealTimers();
  await settle();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  element.view!.focus();
  return { editor, element, bar };
}

function press(target: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

const field = (bar: MolatFindBar, name: string) => bar.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
const count = (bar: MolatFindBar) => bar.querySelector(".molat-find-count")!.textContent;
const message = (bar: MolatFindBar) => bar.querySelector(".molat-find-message")!.textContent;
const texts = (doc: Doc) => doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));

function type(input: HTMLInputElement, text: string): void {
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("<molat-find-bar>", () => {
  test("opens on Mod+F in the text, and takes no key while it is closed", async () => {
    const { element, bar } = await show(paragraph("one", undefined, "a"));
    expect(press(element.view!.dom, "g", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press(element.view!.dom, "f", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(bar.isOpen).toBe(true);
    expect(document.activeElement).toBe(field(bar, "query"));
  });

  test("leaves Mod+F to the browser when no bar has this editor", async () => {
    const { element, bar } = await show(paragraph("one", undefined, "a"));
    bar.controller = createTestEditor();
    expect(press(element.view!.dom, "f", { ctrlKey: true }).defaultPrevented).toBe(false);
  });

  test("starts at the caret, goes on typing from the same match, and wraps around", async () => {
    const { editor, bar } = await show(paragraph("ab abc", undefined, "a"), paragraph("abc", undefined, "b"));
    editor.select(range("a", 2, 2));
    bar.open();
    type(field(bar, "query"), "a");
    expect(count(bar)).toBe("2 of 3");
    type(field(bar, "query"), "abc");
    expect(count(bar)).toBe("1 of 2");
    press(field(bar, "query"), "Enter");
    press(field(bar, "query"), "Enter");
    expect(count(bar)).toBe("1 of 2");
    press(field(bar, "query"), "Enter", { shiftKey: true });
    expect(count(bar)).toBe("2 of 2");
  });

  test("closing selects the match and leaves nothing to undo", async () => {
    const { editor, element, bar } = await show(paragraph("one two", undefined, "a"));
    bar.open();
    type(field(bar, "query"), "two");
    press(field(bar, "query"), "Escape");
    expect(bar.isOpen).toBe(false);
    expect(document.activeElement).toBe(element.view!.dom);
    expect(editor.selection).toEqual(range("a", 4, 7));
    expect(editor.can("undo")).toBe(false);
  });

  test("stays on its match through someone else's edits, and near it when its block is removed", async () => {
    const { editor, bar } = await show(paragraph("x", undefined, "a"), paragraph("x", undefined, "b"), paragraph("x", undefined, "c"));
    bar.open();
    type(field(bar, "query"), "x");
    bar.step(1);
    editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "x x " }] }], actor: other });
    vi.runAllTimers();
    expect(count(bar)).toBe("4 of 5");
    editor.apply({ ops: [{ type: "remove_block", blockId: "b" }], actor: other });
    vi.runAllTimers();
    expect(count(bar)).toBe("4 of 4");
  });

  test("replaces what is there now, not what was found before an edit it hasn't searched yet", async () => {
    const { editor, bar } = await show(paragraph("one cat", undefined, "a"));
    bar.open();
    type(field(bar, "query"), "cat");
    field(bar, "replacement").value = "dog";
    editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "just " }] }], actor: other });
    button(bar, "Show replace").click();
    press(field(bar, "replacement"), "Enter");
    expect(texts(editor.doc)).toEqual(["just one dog"]);
    expect(count(bar)).toBe("No results");
  });

  test("says why nothing was replaced when the editor refuses it, and stays on the match", async () => {
    const { editor, bar } = await show(paragraph("cat cat", undefined, "a"));
    bar.open();
    type(field(bar, "query"), "cat");
    editor.refused.add("replaceText");
    press(field(bar, "replacement"), "Enter");
    expect(message(bar)).toBe("Couldn't replace this here.");
    expect(count(bar)).toBe("1 of 2");
    editor.refused.clear();
    press(field(bar, "replacement"), "Enter");
    expect(message(bar)).toBe("");
    expect(texts(editor.doc)).toEqual([" cat"]);
  });

  test("hides replacing when the text becomes read-only while it is open", async () => {
    const { element, bar } = await show(paragraph("one", undefined, "a"));
    bar.open();
    button(bar, "Show replace").click();
    const row = bar.querySelector<HTMLElement>(".molat-find-replace")!;
    expect(row.hidden).toBe(false);
    element.readOnly = true;
    expect(row.hidden).toBe(true);
    element.readOnly = false;
    expect(row.hidden).toBe(false);
  });

  test("does not find text in a block this editor can't display", async () => {
    const { bar, element } = await show(paragraph("word", undefined, "a"));
    element.controller = null;
    element.doc = { blocks: [paragraph("word", undefined, "a"), { id: "n", type: "newer_box", children: [paragraph("word", undefined, "b")] }] };
    bar.controller = element.controller;
    bar.open();
    type(field(bar, "query"), "word");
    expect(count(bar)).toBe("1 of 1");
  });
});
