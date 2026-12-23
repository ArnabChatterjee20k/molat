// @vitest-environment happy-dom
// An image's options, on the real engine: its menu, its caption and alt text fields, its width from the keyboard, and another picture for it.
import { createEditor, type Attrs, type Block } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { fitWidth } from "../src/image-upload.ts";
import type { MolatBlockMenu, MolatEditor, MolatSlashMenu } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

afterEach(cleanup);

const p: Block = { id: "p", type: "paragraph", content: [{ text: "text" }] };
const picture = (attrs: Attrs = {}): Block => ({ id: "i", type: "image", attrs: { src: "https://example.com/a.png", width: 300, height: 150, ...attrs } });

async function page(attrs?: Attrs, { withSlashMenu = true } = {}) {
  const editor = createEditor({ doc: { blocks: [picture(attrs), { ...picture(), id: "j" }, p] } });
  const root = document.createElement("div");
  root.innerHTML = `<molat-editor></molat-editor><molat-block-menu></molat-block-menu>${withSlashMenu ? "<molat-slash-menu></molat-slash-menu>" : ""}`;
  document.body.append(root);
  const element = root.querySelector<MolatEditor>("molat-editor")!;
  const menu = root.querySelector<MolatBlockMenu>("molat-block-menu")!;
  element.controller = editor;
  menu.controller = editor;
  const slashMenu = root.querySelector<MolatSlashMenu>("molat-slash-menu");
  if (slashMenu) slashMenu.controller = editor;
  await settle();
  // No layout here: every picture is as wide as its width, in a column 600 px wide.
  for (const img of element.querySelectorAll("img")) {
    Object.defineProperty(img.parentElement!, "clientWidth", { value: 600 });
    img.getBoundingClientRect = () => {
      const width = parseFloat(img.style.width) || Number(img.getAttribute("width"));
      return new DOMRect(10, 10, width, width / 2);
    };
  }
  element.view!.focus();
  const select = async (...blockIds: string[]) => {
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "blocks", blockIds }, addToHistory: false });
    await settle();
  };
  await select("i");
  const tool = <E extends HTMLElement>(selector: string) => vi.waitFor(() => {
    const found = menu.querySelector<E>(selector);
    expect(found).not.toBeNull();
    return found!;
  });
  const slider = await tool("[role=slider]");
  const entry = (label: string) => [...document.querySelectorAll<HTMLElement>("ui-menu-item, ui-menu-radio-item")].find((item) => item.textContent!.trim() === label);
  const choose = async (label: string) => {
    menu.focusFloatingMenu();
    await settle();
    entry(label)!.click();
    await settle();
  };
  const press = (target: HTMLElement, key: string, init: KeyboardEventInit = {}) => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  const attrsNow = () => editor.doc.blocks.find((block) => block.id === "i")?.attrs;
  return { editor, element, menu, select, slider, tool, entry, choose, press, attrsNow };
}

describe("an image's options", () => {
  test("show for one selected image only, and name what it has", async () => {
    const { menu, select, slider, entry } = await page({ caption: "Hills" });
    const anchor = menu.querySelector<HTMLElement>(".molat-block-menu-anchor")!;
    expect(anchor.hidden).toBe(false);
    menu.focusFloatingMenu();
    await settle();
    expect(entry("Edit caption")).toBeDefined();
    expect(entry("Left")!.getAttribute("aria-checked")).toBe("true");
    await select("j");
    menu.focusFloatingMenu();
    await settle();
    expect(entry("Add caption")).toBeDefined();
    await select("i", "j");
    expect(anchor.hidden).toBe(true);
    expect(slider.closest<HTMLElement>(".molat-image-frame")!.hidden).toBe(true);
  });

  test("the width changes with the keyboard, is saved once, and Escape takes it back", async () => {
    const { editor, element, choose, slider, press, attrsNow } = await page();
    await choose("Resize");
    expect(document.activeElement).toBe(slider);
    const img = element.querySelector("img")!;
    press(slider, "ArrowLeft");
    press(slider, "ArrowLeft", { shiftKey: true });
    expect(img.style.width).toBe("240px");
    expect(slider.getAttribute("aria-valuenow")).toBe("240");
    expect(attrsNow()).toMatchObject({ width: 300 });
    press(slider, "Escape");
    expect(img.style.width).toBe("");
    expect(attrsNow()).toMatchObject({ width: 300, height: 150 });

    press(slider, "End");
    expect(img.style.width).toBe("600px");
    press(slider, "Home");
    expect(img.style.width).toBe("48px");
    press(slider, "Enter");
    expect(attrsNow()).toMatchObject({ width: 48, height: 24 });
    editor.run("undo");
    expect(attrsNow()).toMatchObject({ width: 300, height: 150 });
    expect(editor.run("undo").ok).toBe(false);
  });

  test("a caption is saved as one line, only when it changed", async () => {
    const { editor, choose, tool, press, attrsNow } = await page();
    await choose("Add caption");
    const field = await tool<HTMLTextAreaElement>(".molat-image-caption");
    expect(document.activeElement).toBe(field);
    field.value = " A low\n sun ";
    field.dispatchEvent(new Event("input"));
    press(field, "Enter", { isComposing: true });
    expect(attrsNow()).not.toHaveProperty("caption");
    press(field, "Enter");
    expect(attrsNow()).toMatchObject({ caption: "A low sun" });
    expect(field.hidden).toBe(true);
    const saved = editor.doc;
    await choose("Edit caption");
    press(field, "Escape");
    expect(editor.doc).toBe(saved);
  });

  test("what is typed in a caption is let go when the image is removed, and refused when the editor turned read-only", async () => {
    const { editor, element, choose, tool, attrsNow } = await page();
    await choose("Add caption");
    const field = await tool<HTMLTextAreaElement>(".molat-image-caption");
    field.value = "Hills";
    element.readOnly = true;
    await settle();
    field.dispatchEvent(new Event("blur"));
    expect(field.hidden).toBe(true);
    expect(attrsNow()).not.toHaveProperty("caption");
    element.readOnly = false;
    await settle();
    editor.apply({ ops: [{ type: "remove_block", blockId: "i" }], actor: { id: "ben" } as never });
    await settle();
    expect(attrsNow()).toBeUndefined();
  });

  test("a caption someone else changed meanwhile is shown when nothing was typed", async () => {
    const { editor, element, choose, tool, press, attrsNow } = await page({ caption: "Hills" });
    await choose("Edit caption");
    const field = await tool<HTMLTextAreaElement>(".molat-image-caption");
    editor.run("setBlockAttrs", { blockId: "i", attrs: { caption: "Ben's" } });
    await settle();
    press(field, "Escape");
    expect(attrsNow()).toMatchObject({ caption: "Ben's" });
    expect(element.querySelector("figcaption")!.textContent).toBe("Ben's");
  });

  test("alt text is written in a small field; none takes it off", async () => {
    const { choose, attrsNow } = await page({ alt: "Old" });
    await choose("Alt text");
    const input = await vi.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>("input[aria-label='Alt text']");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(input.value).toBe("Old");
    input.value = " Green hills ";
    input.form!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(attrsNow()).toMatchObject({ alt: "Green hills" });
    await choose("Alt text");
    input.value = "";
    input.form!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(attrsNow()).not.toHaveProperty("alt");
  });

  test("Replace is offered with a slash menu on the page, and Remove takes the image out in one step", async () => {
    const without = await page(undefined, { withSlashMenu: false });
    without.menu.focusFloatingMenu();
    await settle();
    expect(without.entry("Replace")!.hidden).toBe(true);
    await cleanup();
    const { editor, menu, entry, choose, attrsNow } = await page();
    menu.focusFloatingMenu();
    await settle();
    expect(entry("Replace")!.hidden).toBe(false);
    await choose("Remove image");
    expect(attrsNow()).toBeUndefined();
    editor.run("undo");
    expect(attrsNow()).toBeDefined();
  });
});

test("another picture is shown no wider than the one before, in its own shape", () => {
  expect(fitWidth({ width: 1000, height: 500 }, 300)).toEqual({ width: 300, height: 150 });
  expect(fitWidth({ width: 200, height: 500 }, 300)).toEqual({ width: 200, height: 500 });
  expect(fitWidth({ width: 200, height: 500 })).toEqual({ width: 200, height: 500 });
  expect(fitWidth({ width: 100_000, height: 1 }, 300)).toEqual({ width: 300, height: 1 });
});
