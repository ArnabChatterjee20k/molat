// @vitest-environment happy-dom
// Quote on the real engine: the toolbar toggle and the slash menu run toggleContainer.
import { createEditor, type Block, type Doc } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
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
