// @vitest-environment happy-dom
// Toolbar buttons pressed with the pointer on a real <molat-editor>: the text gets focus back, so the change is announced.
import type { Doc } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatEditor } from "../src/index.ts";
import { button, cleanup, settle } from "./dom.ts";

afterEach(cleanup);

const doc: Doc = { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "Hello world" }] }] };

async function page() {
  const root = document.createElement("div");
  root.innerHTML = `<molat-toolbar></molat-toolbar><molat-editor id="text"></molat-editor>`;
  document.body.append(root);
  const element = root.querySelector<MolatEditor>("molat-editor")!;
  element.doc = doc;
  await settle();
  const editor = element.controller!;
  root.querySelector<HTMLElement & { controller: unknown }>("molat-toolbar")!.controller = editor;
  await settle();
  const selection = { kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p1", offset: 5 } } as const;
  editor.apply({ ops: [], actor: editor.actor, selectionAfter: selection, addToHistory: false });
  element.view!.focus();
  await settle();
  const region = element.querySelector<HTMLElement>(".molat-format-announcements")!;
  return { editor, root, element, region };
}

/** A pointer press as a browser delivers it: the button is focused, then mousedown (which the toolbar cancels) and click. */
async function pointerPress(target: HTMLElement): Promise<void> {
  target.focus();
  target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 1 }));
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  await settle();
}

describe("a pointer press on the toolbar", () => {
  test("Bold says Bold on, then Bold off, from the text", async () => {
    const { editor, root, element, region } = await page();
    await pointerPress(button(root, "Bold"));
    expect(editor.isActive("bold")).toBe(true);
    expect(document.activeElement).toBe(element.view!.dom);
    expect(region.textContent).toBe("Bold on");
    await pointerPress(button(root, "Bold"));
    expect(region.textContent).toBe("Bold off");
  });

  test("Italic is announced the same way", async () => {
    const { root, region } = await page();
    await pointerPress(button(root, "Italic"));
    expect(region.textContent).toBe("Italic on");
  });

  test("Undo says Bold off, and Redo says Bold on", async () => {
    const { editor, root, element, region } = await page();
    await pointerPress(button(root, "Bold"));
    expect(region.textContent).toBe("Bold on");
    await pointerPress(button(root, "Undo"));
    expect(editor.isActive("bold")).toBe(false);
    expect(document.activeElement).toBe(element.view!.dom);
    expect(region.textContent).toBe("Bold off");
    await pointerPress(button(root, "Redo"));
    expect(editor.isActive("bold")).toBe(true);
    expect(region.textContent).toBe("Bold on");
  });
});
