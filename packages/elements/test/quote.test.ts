// @vitest-environment happy-dom
// Quote on the real engine: the toolbar toggle and the slash menu run toggleContainer.
import { createEditor, type Block, type Doc } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatEditor } from "../src/index.ts";
import { button, cleanup, isPressed, mount, settle } from "./dom.ts";

afterEach(cleanup);

const types = (blocks: readonly Block[]): unknown[] => blocks.map((block) => (block.children ? [block.type, types(block.children)] : block.type));

function editorOn(doc: Doc, blockId: string, offset = 0) {
  return createEditor({ doc, selection: { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } } });
}

const twoParagraphs: Doc = {
  blocks: [
    { id: "p1", type: "paragraph", content: [{ text: "Hello" }] },
    { id: "p2", type: "paragraph", content: [{ text: "World" }] },
  ],
};

describe("Quote in <molat-toolbar>", () => {
  test("puts the block in a quote, shows it pressed, takes it out again, and one undo reverts it", async () => {
    const editor = editorOn(twoParagraphs, "p1", 2);
    const root = await mount(`<molat-toolbar></molat-toolbar>`, editor);
    const quote = () => button(root, "Quote");
    expect(quote().closest("ui-toggle")!.hasAttribute("disabled")).toBe(false);
    expect(isPressed(quote())).toBe(false);

    quote().click();
    await settle();
    expect(types(editor.doc.blocks)).toEqual([["blockquote", ["paragraph"]], "paragraph"]);
    expect(isPressed(quote())).toBe(true);
    // The block select still names the text style inside the quote.
    expect((root.querySelector("ui-select") as HTMLElement & { value: string | null }).value).toBe("paragraph");

    expect(editor.run("undo").ok).toBe(true);
    await settle();
    expect(editor.doc).toEqual(twoParagraphs);
    expect(isPressed(quote())).toBe(false);

    quote().click();
    await settle();
    quote().click();
    await settle();
    expect(editor.doc).toEqual(twoParagraphs);
    expect(isPressed(quote())).toBe(false);
  });

  test("is pressed anywhere inside a quote, a list in a quote included", async () => {
    const doc: Doc = {
      blocks: [
        {
          id: "q",
          type: "blockquote",
          children: [{ id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [{ id: "p", type: "paragraph", content: [{ text: "x" }] }] }] }],
        },
      ],
    };
    const editor = editorOn(doc, "p");
    const root = await mount(`<molat-toolbar></molat-toolbar>`, editor);
    expect(isPressed(button(root, "Quote"))).toBe(true);
    expect(isPressed(button(root, "Bulleted list"))).toBe(true);
    // Off lifts the list out whole.
    button(root, "Quote").click();
    await settle();
    expect(types(editor.doc.blocks)).toEqual([["bullet_list", [["list_item", ["paragraph"]]]]]);
  });
});

describe("Quote in <molat-slash-menu>", () => {
  test("is offered and puts the block in a quote, without the typed /quo", async () => {
    const editor = editorOn({ blocks: [{ id: "p1", type: "paragraph", content: [] }] }, "p1");
    const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, editor);
    root.querySelector<HTMLElement>("#surface")!.focus();
    for (const char of "/quo") {
      editor.run("insertText", { text: char });
      await settle();
    }
    const item = document.querySelector<HTMLElement>('.molat-slash-menu-content ui-trigger-menu-item[value="blockquote"]')!;
    expect(item.hasAttribute("disabled")).toBe(false);
    const menu = root.querySelector("ui-trigger-menu") as HTMLElement & { api: { choose(value: string): boolean } };
    menu.api.choose("blockquote");
    await settle();
    expect(editor.doc.blocks).toEqual([{ id: editor.doc.blocks[0]!.id, type: "blockquote", children: [{ id: "p1", type: "paragraph", content: [] }] }]);
  });
});

describe("Quote on a real <molat-editor> is announced, like the list toggles beside it", () => {
  /** A pointer press as a browser delivers it: the toolbar cancels mousedown, so focus stays in the text. */
  function pointerPress(target: HTMLElement): void {
    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 1 });
    target.dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  }

  // The element's own editor, shared with the toolbar and the slash menu, as docs/frameworks.md shows.
  async function page(doc: Doc) {
    const root = document.createElement("div");
    root.innerHTML = `<molat-toolbar></molat-toolbar><molat-editor id="text"></molat-editor><molat-slash-menu surface="text"></molat-slash-menu>`;
    document.body.append(root);
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    element.doc = doc;
    await settle();
    const editor = element.controller!;
    for (const menu of root.querySelectorAll<HTMLElement & { controller: unknown }>("molat-toolbar, molat-slash-menu")) menu.controller = editor;
    await settle();
    const caret = { blockId: "p1", offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret }, addToHistory: false });
    element.view!.focus();
    await settle();
    const region = element.querySelector<HTMLElement>(".molat-format-announcements")!;
    return { editor, root, element, region };
  }

  test("a pointer press on the toolbar's Quote says Quote on, then Quote off", async () => {
    const { editor, root, element, region } = await page(twoParagraphs);
    pointerPress(button(root, "Quote"));
    await settle();
    expect(editor.isActive("blockquote")).toBe(true);
    // Focus stayed in the text, so the live region speaks.
    expect(document.activeElement).toBe(element.view!.dom);
    expect(region.textContent).toBe("Quote on");
    pointerPress(button(root, "Quote"));
    await settle();
    expect(region.textContent).toBe("Quote off");
  });

  test("choosing Quote from the slash menu is treated as choosing a list there", async () => {
    // Removing the typed "/query" moves the caret in the same change, and #281's rule says nothing when
    // the selection moved, so a list from the slash menu isn't announced either (#339). Quote matches it.
    const said: Record<string, string> = {};
    for (const [query, value] of [["/bul", "bullet_list"], ["/quo", "blockquote"]] as const) {
      const { editor, root, region } = await page({ blocks: [{ id: "p1", type: "paragraph", content: [] }] });
      for (const char of query) {
        editor.run("insertText", { text: char });
        await settle();
      }
      const menu = root.querySelector("ui-trigger-menu") as HTMLElement & { api: { choose(value: string): boolean } };
      expect(menu.api.choose(value)).toBe(true);
      await settle();
      expect(editor.isActive(value)).toBe(true);
      said[value] = region.textContent!;
      await cleanup();
    }
    expect(said.blockquote).toBe(said.bullet_list);
  });

  test("undoing it says Quote off, and Bulleted list beside it is still announced", async () => {
    const { editor, root, region } = await page(twoParagraphs);
    pointerPress(button(root, "Quote"));
    await settle();
    editor.run("undo");
    await settle();
    expect(region.textContent).toBe("Quote off");
    pointerPress(button(root, "Bulleted list"));
    await settle();
    expect(region.textContent).toBe("Bulleted list on");
  });

  test("Bold and Undo pressed with the pointer are announced too, as docs/accessibility.md says", async () => {
    const { editor, root, region } = await page(twoParagraphs);
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p1", offset: 5 } }, addToHistory: false });
    await settle();
    pointerPress(button(root, "Bold"));
    await settle();
    expect(region.textContent).toBe("Bold on");
    pointerPress(button(root, "Undo"));
    await settle();
    expect(editor.isActive("bold")).toBe(false);
    expect(region.textContent).toBe("Bold off");
  });
});

