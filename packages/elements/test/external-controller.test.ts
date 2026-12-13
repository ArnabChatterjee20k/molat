// @vitest-environment happy-dom
// A controller the host made itself (createEditor, e.g. to bind Yjs), set on <molat-editor> and on
// the menus: they measure and focus through the element's view, with no forwarding by the host.
import { createEditor, type Editor } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatEditor } from "../src/index.ts";
import { button, cleanup, settle } from "./dom.ts";

afterEach(cleanup);

type Popover = HTMLElement & { open: boolean };

const point = (blockId: string, offset: number) => ({ blockId, offset });

async function page(): Promise<{ editor: Editor; element: MolatEditor; root: HTMLElement }> {
  const editor = createEditor({
    doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "Hello world" }] }, { id: "p2", type: "paragraph", content: [] }] },
    selection: { kind: "text", anchor: point("p1", 0), head: point("p1", 0) },
  });
  const root = document.createElement("div");
  root.innerHTML = `
    <molat-toolbar></molat-toolbar>
    <molat-editor id="notes" aria-label="Notes"></molat-editor>
    <molat-bubble-menu></molat-bubble-menu>
    <molat-slash-menu surface="notes"></molat-slash-menu>
    <molat-link-popover></molat-link-popover>`;
  document.body.append(root);
  for (const element of root.querySelectorAll<HTMLElement & { controller: Editor }>("molat-editor, molat-toolbar, molat-bubble-menu, molat-slash-menu, molat-link-popover")) {
    element.controller = editor;
  }
  await settle();
  return { editor, element: root.querySelector("molat-editor")!, root };
}

describe("a host's own controller on <molat-editor> and the menus", () => {
  test("stays headless itself, and the menus measure through the element's view", async () => {
    const { editor, element } = await page();
    const selection = { kind: "text", anchor: point("p1", 0), head: point("p1", 5) } as const;
    // The host's object is untouched: the element doesn't patch it.
    expect(editor.rectOf(selection)).toBeNull();
    expect(element.controller).toBe(editor);

    const popover = document.querySelector("molat-bubble-menu ui-popover") as Popover;
    expect(popover.open).toBe(false);
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: selection, addToHistory: false });
    await settle();
    // Without a rectangle the bubble menu stays closed; the view supplies one.
    expect(popover.open).toBe(true);
  });

  test("applying a link gives focus back to the element's text box", async () => {
    const { editor, element } = await page();
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point("p1", 0), head: point("p1", 5) }, addToHistory: false });
    const popover = document.querySelector("molat-link-popover") as HTMLElement & { edit(): void };
    popover.edit();
    await settle();
    const content = document.querySelector(".molat-link-popover-content")!;
    content.querySelector("input")!.value = "molat.dev";
    content.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    expect(editor.doc.blocks[0]!.content![0]).toEqual({ text: "Hello", marks: [{ type: "link", attrs: { href: "https://molat.dev" } }] });
    expect(document.activeElement).toBe(element.view!.dom);
  });

  test("a toolbar press with the pointer gives focus back to the text box", async () => {
    const { element, root } = await page();
    (document.activeElement as HTMLElement | null)?.blur();
    button(root, "Bold").click();
    await settle();
    expect(document.activeElement).toBe(element.view!.dom);
  });

  test("after the element lets the controller go, the menus fall back to the controller", async () => {
    const { editor, element } = await page();
    element.remove();
    await settle();
    const popover = document.querySelector("molat-bubble-menu ui-popover") as Popover;
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point("p1", 0), head: point("p1", 5) }, addToHistory: false });
    await settle();
    expect(popover.open).toBe(false);
  });

  test("with two elements showing it, the other one takes over when one leaves", async () => {
    const { editor, element, root } = await page();
    const second = document.createElement("molat-editor");
    second.controller = editor;
    root.append(second);
    await settle();
    // The newer one leaves: the first one, still showing it, measures and focuses it again.
    second.remove();
    await settle();
    (document.activeElement as HTMLElement | null)?.blur();
    button(root, "Bold").click();
    await settle();
    expect(document.activeElement).toBe(element.view!.dom);
  });
});
