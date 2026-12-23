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
