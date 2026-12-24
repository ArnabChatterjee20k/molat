// @vitest-environment happy-dom
// Callouts in the UI, on the real engine: the slash menu puts one in, and its options menu sets the tone or takes it away.
import { createEditor, defaultSchema, type Block, type Doc } from "@molat/engine";
import { fromHTML } from "@molat/format";
import { renderReadOnly } from "@molat/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { slashChoices, type MolatBlockMenu, type MolatEditor } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

afterEach(cleanup);

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const doc: Doc = {
  blocks: [
    paragraph("before", "before"),
    { id: "outer", type: "callout", attrs: { tone: "tip" }, children: [paragraph("in-outer", "one"), { id: "inner", type: "callout", children: [paragraph("in-inner", "two")] }] },
  ],
};
const types = (blocks: readonly Block[]): unknown[] => blocks.map((block) => (block.children ? [block.type, block.attrs?.tone ?? null, types(block.children)] : block.type));

async function page(shown = doc) {
  const editor = createEditor({ doc: shown });
  const root = document.createElement("div");
  root.innerHTML = `<molat-editor id="text"></molat-editor><molat-block-menu></molat-block-menu>`;
  document.body.append(root);
  const element = root.querySelector<MolatEditor>("molat-editor")!;
  const menu = root.querySelector<MolatBlockMenu>("molat-block-menu")!;
  element.controller = editor;
  menu.controller = editor;
  await settle();
  element.view!.focus();
  const putCaret = async (blockId: string) => {
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId, offset: 1 }, head: { blockId, offset: 1 } }, addToHistory: false });
    await settle();
  };
  const anchor = menu.querySelector<HTMLElement>(".molat-block-menu-anchor")!;
  const isShown = () => vi.waitFor(() => expect(anchor.hidden).toBe(false));
  const entry = (label: string) => [...document.querySelectorAll<HTMLElement>("ui-menu-radio-item, ui-menu-item")].find((item) => item.textContent!.trim() === label)!;
  const isChosen = (label: string) => entry(label).getAttribute("aria-checked");
  return { editor, element, menu, anchor, putCaret, isShown, entry, isChosen };
}

describe("<molat-block-menu>", () => {
  test("Alt+F10 opens it before the next frame has drawn its button", async () => {
    const { editor, element, anchor, isShown, isChosen } = await page();
    const at = { blockId: "in-outer", offset: 1 };
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: at, head: at }, addToHistory: false });
    expect(anchor.hidden).toBe(true);
    element.view!.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true }));
    await isShown();
    await settle();
    expect(document.querySelector("ui-menu-content")!.contains(document.activeElement)).toBe(true);
    expect(isChosen("Tip")).toBe("true");
  });

  test("shows only while the caret is in a callout, and names the inner one's tone", async () => {
    const { menu, anchor, putCaret, isShown, isChosen } = await page();
    expect(anchor.hidden).toBe(true);
    expect(menu.focusFloatingMenu()).toBe(false);
    await putCaret("in-outer");
    await isShown();
    expect(menu.focusFloatingMenu()).toBe(true);
    await settle();
    expect([isChosen("Tip"), isChosen("Note")]).toEqual(["true", "false"]);
    await putCaret("in-inner");
    await isShown();
    menu.focusFloatingMenu();
    await settle();
    expect([isChosen("Tip"), isChosen("Note")]).toEqual(["false", "true"]);
    await putCaret("before");
    expect(anchor.hidden).toBe(true);
  });

  test("sets how deep a selected table of contents goes, and removes it", async () => {
    const { editor, menu, anchor, isShown, entry, isChosen } = await page();
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "toc", type: "table_of_contents" } }], actor: editor.actor, selectionAfter: { kind: "blocks", blockIds: ["toc"] } });
    await settle();
    await isShown();
    menu.focusFloatingMenu();
    await settle();
    expect(isChosen("Headings 1 to 3")).toBe("true");
    entry("Heading 1").click();
    await settle();
    expect(editor.doc.blocks[1]!.attrs).toEqual({ depth: 1 });
    menu.focusFloatingMenu();
    await settle();
    entry("Remove table of contents").click();
    await settle();
    expect(types(editor.doc.blocks)).toEqual(types(doc.blocks));
    expect(anchor.hidden).toBe(true);
    editor.run("undo");
    expect(editor.doc.blocks[1]).toMatchObject({ id: "toc", attrs: { depth: 1 } });
  });

  test("sets the tone of the callout the caret is in, in one undo step, and gives the focus back to the text", async () => {
    const { editor, element, menu, putCaret, isShown, entry, isChosen } = await page();
    await putCaret("in-inner");
    await isShown();
    menu.focusFloatingMenu();
    await settle();
    entry("Warning").click();
    await settle();
    expect(types(editor.doc.blocks)).toEqual(["paragraph", ["callout", "tip", ["paragraph", ["callout", "warning", ["paragraph"]]]]]);
    expect(document.activeElement).toBe(element.view!.dom);
    menu.focusFloatingMenu();
    await settle();
    expect(isChosen("Warning")).toBe("true");
    expect(editor.run("undo").ok).toBe(true);
    await settle();
    expect(editor.doc).toEqual(doc);
    expect(isChosen("Note")).toBe("true");
  });

  test("takes the callout away and keeps its text", async () => {
    const { editor, menu, putCaret, isShown, entry } = await page();
    await putCaret("in-inner");
    await isShown();
    menu.focusFloatingMenu();
    await settle();
    entry("Remove callout, keep text").click();
    await settle();
    expect(types(editor.doc.blocks)).toEqual(["paragraph", ["callout", "tip", ["paragraph", "paragraph"]]]);
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc).toEqual(doc);
  });

  test("is hidden while the text is read-only", async () => {
    const { element, menu, anchor, putCaret, isShown } = await page();
    await putCaret("in-outer");
    await isShown();
    element.readOnly = true;
    expect(anchor.hidden).toBe(true);
    expect(menu.focusFloatingMenu()).toBe(false);
  });
});

describe("a code block's language", () => {
  const code = (language?: string): Block => ({ id: "code", type: "code_block", ...(language === undefined ? {} : { attrs: { language } }), content: [{ text: "let a" }] });
  async function codePage(language?: string) {
    const editor = createEditor({ doc: { blocks: [code(language), paragraph("after", "after")] } });
    const root = document.createElement("div");
    root.innerHTML = `<molat-editor></molat-editor><molat-block-menu></molat-block-menu>`;
    document.body.append(root);
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    const menu = root.querySelector<MolatBlockMenu>("molat-block-menu")!;
    element.controller = editor;
    menu.controller = editor;
    await settle();
    element.view!.focus();
    const button = menu.querySelector<HTMLElement>(".molat-block-search-button")!;
    const anchor = menu.querySelector<HTMLElement>(".molat-block-menu-anchor")!;
    await vi.waitFor(() => expect(anchor.hidden).toBe(false));
    const open = async () => {
      expect(menu.focusFloatingMenu()).toBe(true);
      await settle();
      return document.querySelector<HTMLInputElement>(".molat-block-search-input")!;
    };
    const type = async (input: HTMLInputElement, text: string) => {
      input.value = text;
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      await settle();
    };
    const press = async (input: HTMLInputElement, key: string) => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      await settle();
    };
    return { editor, element, anchor, button, open, type, press };
  }

  test("is found by typing a name for it and set with Enter, in one undo step, with the focus back in the text", async () => {
    const { editor, element, button, open, type, press } = await codePage();
    expect(button.textContent!.trim()).toBe("Plain text");
    for (const [typed, label, language] of [["py", "Python", "python"], ["js", "JavaScript", "javascript"], ["ts", "TypeScript", "typescript"], ["sh", "Shell", "bash"], ["C", "C", "c"], ["c++", "C++", "cpp"], ["go", "Go", "go"]] as const) {
      const before = editor.doc;
      const input = await open();
      await type(input, typed);
      await press(input, "Enter");
      expect(editor.doc.blocks[0]!.attrs).toEqual({ language });
      expect(button.textContent!.trim()).toBe(label);
      expect(document.activeElement).toBe(element.view!.dom);
      editor.run("undo");
      expect(editor.doc).toEqual(before);
      editor.run("redo");
    }
    const input = await open();
    await type(input, "plain");
    await press(input, "Enter");
    expect(editor.doc.blocks[0]!.attrs?.language).toBeUndefined();
  });

  test("shows under its own name when nobody here knows it, and stays until another is chosen", async () => {
    const { editor, button, open, press } = await codePage("<b>mermaid</b>");
    expect(button.getAttribute("aria-label")).toBe("Code language: <b>mermaid</b>");
    const input = await open();
    await press(input, "Enter");
    expect(editor.doc.blocks[0]).toEqual(code("<b>mermaid</b>"));
  });

  test("shows a language by its label, whatever name the document has for it, and leaves that name alone", async () => {
    const { editor, element, button, open, press } = await codePage("JS");
    expect(button.textContent!.trim()).toBe("JavaScript");
    const input = await open();
    await press(input, "Escape");
    expect(document.activeElement).toBe(element.view!.dom);
    await press(await open(), "Enter");
    expect(editor.doc.blocks[0]).toEqual(code("JS"));
    editor.apply({ ops: [{ type: "set_block", blockId: "code", attrs: { language: "go" } }], actor: { kind: "user", id: "ben" } });
    await settle();
    expect(button.textContent!.trim()).toBe("Go");
  });

  test("can't be set while the text is read-only", async () => {
    const { element, anchor, open } = await codePage("js");
    await open();
    element.readOnly = true;
    await settle();
    expect(anchor.hidden).toBe(true);
    expect(document.querySelector("ui-combobox")!.open).toBe(false);
  });
});

describe("columns", () => {
  const column = (id: string, ...children: Block[]): Block => ({ id, type: "layout_column", children });
  const layout: Doc = { blocks: [{ id: "l", type: "column_layout", children: [column("c1", paragraph("a", "one")), column("c2", paragraph("b", "two"))] }, paragraph("after", "after")] };
  const texts = (blocks: readonly Block[]): unknown[] => blocks.map((block) => (block.children ? texts(block.children) : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")));

  test("the menu adds and removes columns and takes them away, one undo step each, and keeps the text", async () => {
    const { editor, menu, putCaret, isShown, entry, isChosen } = await page(layout);
    await putCaret("a");
    await isShown();
    const pick = async (label: string) => {
      menu.focusFloatingMenu();
      await settle();
      entry(label).click();
      await settle();
    };
    await pick("4 columns");
    expect(texts(editor.doc.blocks)).toEqual([[["one"], ["two"], [""], [""]], "after"]);
    menu.focusFloatingMenu();
    await settle();
    expect(isChosen("4 columns")).toBe("true");
    await pick("2 columns");
    expect(texts(editor.doc.blocks)).toEqual([[["one"], ["two"]], "after"]);
    await pick("Remove columns, keep text");
    expect(texts(editor.doc.blocks)).toEqual(["one", "two", "after"]);
    for (let i = 0; i < 3; i++) editor.run("undo");
    expect(editor.doc).toEqual(layout);
  });

  test("the slash menu's 2 columns starts in the first, and in columns sets how many there are", () => {
    const editor = createEditor({ doc: { blocks: [paragraph("a", "one")] } });
    const choice = (value: string) => slashChoices.find((entry) => entry.value === value)!;
    editor.run(choice("columns-2").command, choice("columns-2").args);
    expect(texts(editor.doc.blocks)).toEqual([[["one"], [""]], ""]);
    expect(editor.selection).toMatchObject({ kind: "text", head: { blockId: "a" } });
    editor.run(choice("columns-3").command, choice("columns-3").args);
    expect(texts(editor.doc.blocks)).toEqual([[["one"], [""], [""]], ""]);
  });

  test("columns read back from what is drawn are the same columns", () => {
    const drawn = document.createElement("div");
    renderReadOnly(drawn).update(layout.blocks);
    const read = fromHTML(drawn.innerHTML, defaultSchema.spec);
    expect(read.ok && types(read.value.blocks)).toEqual([["column_layout", null, [["layout_column", null, ["paragraph"]], ["layout_column", null, ["paragraph"]]]], "paragraph"]);
  });
});

test("the slash menu's Callout puts the caret's block in a callout, and one undo takes it out", () => {
  const choice = slashChoices.find((entry) => entry.value === "callout")!;
  const editor = createEditor({ doc: { blocks: [paragraph("a", "one")] } });
  expect(editor.run(choice.command, choice.args).ok).toBe(true);
  expect(types(editor.doc.blocks)).toEqual([["callout", null, ["paragraph"]]]);
  expect(editor.isActive("callout")).toBe(true);
  editor.run("undo");
  expect(types(editor.doc.blocks)).toEqual(["paragraph"]);
});

test("the slash menu's Callout has the tone it was found by", () => {
  const { argsFor } = slashChoices.find((entry) => entry.value === "callout")!;
  const toneOf = (typed: string) => (argsFor!(typed)?.attrs as { tone: string } | undefined)?.tone;
  expect(["warning", "Warn", "tip", "caut", "important"].map(toneOf)).toEqual(["warning", "warning", "tip", "caution", "important"]);
  expect(["", "c", "ca", "call", "callout", "alert", "warnings"].map(toneOf)).toEqual(Array(7).fill(undefined));
});

test("a callout read back from what is drawn is the same callout, with no extra blocks", () => {
  for (const tone of ["caution", "danger"]) {
    const drawn = document.createElement("div");
    renderReadOnly(drawn).update([{ id: "c", type: "callout", attrs: { tone }, children: [paragraph("a", "one"), paragraph("b", "two")] }]);
    const read = fromHTML(drawn.innerHTML, defaultSchema.spec);
    expect(read.ok && types(read.value.blocks)).toEqual([["callout", tone, ["paragraph", "paragraph"]]]);
  }
});
