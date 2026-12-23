// @vitest-environment happy-dom
// Equations in the UI, on the real engine: put in from the slash menu, changed and removed from the popover, one undo step each.
import { createEditor, type Doc, type Inline, type Selection } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import type { MolatBubbleMenu, MolatEditor, MolatMathPopover, MolatSlashMenu } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

afterEach(cleanup);

const math = (tex: string): Inline => ({ type: "math", attrs: { tex }, marks: [{ type: "bold" }] });
const doc: Doc = {
  blocks: [
    { id: "p", type: "paragraph", content: [{ text: "ab" }, math("x"), { text: "cd" }] },
    { id: "m", type: "math_block", attrs: { tex: "y" } },
  ],
};
const text = (anchor: number, head = anchor): Selection => ({ kind: "text", anchor: { blockId: "p", offset: anchor }, head: { blockId: "p", offset: head } });

async function page(hasFields = true) {
  const editor = createEditor({ doc });
  const root = document.createElement("div");
  root.innerHTML = `<molat-editor id="text"></molat-editor><molat-math-popover></molat-math-popover><molat-slash-menu surface="text"></molat-slash-menu>`;
  document.body.append(root);
  const element = root.querySelector<MolatEditor>("molat-editor")!;
  const popover = root.querySelector<MolatMathPopover>("molat-math-popover")!;
  const menu = root.querySelector<MolatSlashMenu>("molat-slash-menu")!;
  element.controller = editor;
  popover.controller = editor;
  menu.controller = editor;
  await settle();
  // As the page has them once an equation was selected and the slash menu opened.
  if (hasFields) for (const field of root.querySelectorAll<MolatMathPopover>("molat-math-popover")) await field.load();
  element.view!.focus();
  const select = async (selectionAfter: Selection) => {
    editor.apply({ ops: [], actor: editor.actor, selectionAfter, addToHistory: false });
    await settle();
  };
  const partsOf = (from: ParentNode) => {
    const content = from.querySelector<HTMLElement>(".molat-math-popover-content")!;
    const field = content.querySelector<HTMLTextAreaElement>("textarea")!;
    return {
      field,
      type: (tex: string) => {
        field.value = tex;
        field.dispatchEvent(new Event("input", { bubbles: true }));
      },
      press: async (key: string) => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        await settle();
      },
      preview: content.querySelector<HTMLElement>(".molat-math-preview")!,
      note: content.querySelector<HTMLElement>(".molat-math-field-note")!,
      remove: content.querySelector<HTMLElement>('[data-action="remove"]')!,
    };
  };
  // Taken before anything opens: without a top layer ui-sdk moves open content to <body>.
  return { editor, element, popover, menu, select, partsOf, ...(hasFields ? { parts: partsOf(popover), menuParts: partsOf(menu) } : {}) } as { editor: typeof editor; element: typeof element; popover: typeof popover; menu: typeof menu; select: typeof select; partsOf: typeof partsOf; parts: ReturnType<typeof partsOf>; menuParts: ReturnType<typeof partsOf> };
}

describe("<molat-math-popover>", () => {
  test("opens only for a selected equation, and draws what is typed", async () => {
    const { popover, select, parts } = await page();
    await select(text(1));
    expect(popover.focusFloatingMenu()).toBe(false);
    await select(text(2, 3));
    expect(popover.focusFloatingMenu()).toBe(true);
    const { field, type, preview, note } = parts;
    expect(field.value).toBe("x");
    type("\\frac{a}{b}");
    await vi.waitFor(() => expect(preview.querySelector("mfrac")).not.toBeNull());
    type("\\frac{a}{b} + \\nope");
    await vi.waitFor(() => expect(note.hidden).toBe(false));
    expect(note.textContent).toContain("\\nope");
    // What was drawn last stays while the TeX is half typed.
    expect(preview.querySelector("mfrac")).not.toBeNull();
    expect(preview.hasAttribute("data-stale")).toBe(true);
  });

  test("Alt+F10 on a selected equation opens its field, also when the bubble menu comes first in the page", async () => {
    const { editor, element, popover, select, parts } = await page();
    const bubble = document.createElement("molat-bubble-menu") as MolatBubbleMenu;
    popover.before(bubble);
    bubble.controller = editor;
    await select(text(2, 3));
    const altF10 = () => element.view!.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true }));
    altF10();
    await settle();
    expect(document.activeElement).toBe(parts.field);
    await parts.press("Escape");
    await select(text(0, 2));
    altF10();
    await settle();
    expect(document.activeElement).not.toBe(parts.field);
    expect(document.activeElement?.closest(".molat-bubble-menu, [role=toolbar]")).not.toBeNull();
  });

  test("Enter changes an inline equation in one undo step and keeps its marks", async () => {
    const { editor, element, popover, select, parts } = await page();
    await select(text(2, 3));
    popover.edit();
    const { type, press } = parts;
    type(" x^2 ");
    await press("Enter");
    expect(popover.isOpen).toBe(false);
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "ab" }, math("x^2"), { text: "cd" }]);
    expect(document.activeElement).toBe(element.view!.dom);
    editor.run("undo");
    expect(editor.doc).toEqual(doc);
    expect(editor.run("undo").ok).toBe(false);
  });

  test("changes and removes an equation on its own, and applying it unchanged adds no undo step", async () => {
    const { editor, popover, select, parts } = await page();
    const { type, press, remove } = parts;
    await select({ kind: "blocks", blockIds: ["m"] });
    popover.edit();
    await press("Enter");
    expect(editor.run("undo").ok).toBe(false);
    popover.edit();
    type("y\\\\z");
    await press("Enter");
    expect(editor.doc.blocks[1]).toEqual({ id: "m", type: "math_block", attrs: { tex: "y\\\\z" } });
    await select({ kind: "blocks", blockIds: ["m"] });
    popover.edit();
    remove.click();
    await settle();
    expect(editor.doc.blocks.some(({ type: blockType }) => blockType === "math_block")).toBe(false);
    editor.run("undo");
    editor.run("undo");
    expect(editor.doc).toEqual(doc);
  });

  test("the field is loaded once an equation is selected, and one asked for before that opens when it is there", async () => {
    const { popover, menu, select } = await page(false);
    await select(text(1));
    expect(popover.querySelector("textarea")).toBeNull();
    expect(menu.querySelector("molat-math-popover textarea")).toBeNull();
    await select({ kind: "blocks", blockIds: ["m"] });
    await vi.waitFor(() => expect(popover.querySelector("textarea")).not.toBeNull());

    const next = await page(false);
    next.editor.apply({ ops: [], actor: next.editor.actor, selectionAfter: { kind: "blocks", blockIds: ["m"] }, addToHistory: false });
    expect(next.popover.edit()).toBe(true);
    await next.popover.load();
    expect(next.popover.isOpen).toBe(true);
  });

  test("Remove takes out an equation without TeX, which a file can hold", async () => {
    const { editor, popover, select, parts } = await page();
    editor.apply({ actor: editor.actor, ops: [{ type: "set_block", blockId: "m", attrs: { tex: "" } }] });
    await select({ kind: "blocks", blockIds: ["m"] });
    popover.edit();
    parts.remove.click();
    await settle();
    expect(editor.doc.blocks.some(({ type }) => type === "math_block")).toBe(false);
  });

  test("says so when someone else removed the equation, and keeps what was typed", async () => {
    const { editor, popover, select, parts } = await page();
    await select({ kind: "blocks", blockIds: ["m"] });
    popover.edit();
    const { field, type, press, note } = parts;
    type("z");
    editor.apply({ ops: [{ type: "remove_block", blockId: "m" }], actor: { kind: "user", id: "ben" } });
    await settle();
    await press("Enter");
    expect(popover.isOpen).toBe(true);
    expect(note.textContent).toContain("Someone else");
    expect(field.value).toBe("z");
  });

  test.each([["math", "inline"], ["math_block", "block"]])("the slash menu asks for the TeX of %s and puts it in with the /query gone, in one undo step", async (choice, kind) => {
    const { editor, element, menu, select, menuParts } = await page();
    const chooser = menu.querySelector("ui-trigger-menu") as HTMLElement & { api: { choose(value: string): boolean } };
    await select(text(2));
    element.view!.focus();
    for (const char of " /eq") {
      editor.run("insertText", { text: char });
      await settle();
    }
    const before = editor.doc;
    expect(chooser.api.choose(choice)).toBe(true);
    await settle();
    const { field, type, press } = menuParts;
    expect(field.value).toBe("");
    type("e^{i\\pi}");
    await press("Enter");
    const shown = JSON.stringify(editor.doc.blocks);
    expect(shown).not.toContain("/eq");
    expect(shown).toContain('"tex":"e^{i\\\\pi}"');
    expect(editor.doc.blocks.filter(({ type: blockType }) => blockType === "math_block")).toHaveLength(kind === "block" ? 2 : 1);
    editor.run("undo");
    expect(editor.doc).toEqual(before);
  });
});
