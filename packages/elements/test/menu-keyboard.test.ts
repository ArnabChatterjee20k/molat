// @vitest-environment happy-dom
// Keyboard access to the floating menus: Alt+F10 moves focus into the bubble menu or the link
// preview, and the preview shows while the caret rests in a link without taking focus.
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatLinkPopover } from "../src/index.ts";
import { listenForMenuShortcut } from "../src/menu-shortcut.ts";
import { markAt } from "../src/doc-reading.ts";
import { button, cleanup, mount, settle } from "./dom.ts";
import { caret, createTestEditor, paragraph, range, type TestEditor } from "./editor.ts";

afterEach(cleanup);

type Popover = HTMLElement & { open: boolean; api: { setOpen(open: boolean, options?: { reason: string }): boolean } };

const href = "https://molat.dev";

function setup(linkHref = href) {
  return createTestEditor({
    doc: { blocks: [paragraph("Molat", [{ type: "link", attrs: { href: linkHref } }], "p1"), paragraph(" docs and more", undefined, "p2")] },
    selection: caret("p2", 2),
  });
}

async function mountMenus(controller: TestEditor) {
  const root = await mount(`<div id="surface" tabindex="-1"></div><molat-bubble-menu></molat-bubble-menu><molat-link-popover></molat-link-popover>`, controller);
  const surface = root.querySelector<HTMLElement>("#surface")!;
  listenForMenuShortcut(root, surface, controller);
  const bubble = root.querySelector("molat-bubble-menu ui-popover") as Popover;
  const bubbleContent = document.querySelector<HTMLElement>(".molat-bubble-menu-content")!;
  const links = root.querySelector("molat-link-popover") as MolatLinkPopover;
  const preview = document.querySelector<HTMLElement>(".molat-link-popover-content")!;
  const previewPopover = root.querySelector("molat-link-popover ui-popover") as Popover;
  return { root, surface, bubble, bubbleContent, links, preview, previewPopover };
}

function altF10(target: HTMLElement): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

describe("Alt+F10 and the bubble menu", () => {
  test("moves focus into the menu's toolbar while it shows", async () => {
    const controller = setup();
    const { surface, bubble, bubbleContent } = await mountMenus(controller);
    // The text has focus, as it does when a person selects in it.
    surface.focus();
    controller.select(range("p2", 0, 4));
    await settle();
    expect(bubble.open).toBe(true);

    const event = altF10(surface);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(bubbleContent.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.closest("ui-toolbar")).not.toBeNull();
  });

  test("does nothing when no menu is showing", async () => {
    const controller = setup();
    const { surface } = await mountMenus(controller);
    surface.focus();
    const event = altF10(surface);
    await settle();
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(surface);
  });

  test("Escape from the toolbar gives the text focus back and leaves the selection as it was", async () => {
    const controller = setup();
    const { surface, bubble } = await mountMenus(controller);
    const selection = range("p2", 0, 4);
    surface.focus();
    controller.select(selection);
    await settle();
    altF10(surface);
    await settle();
    const focusedBefore = controller.focusCount;

    bubble.api.setOpen(false, { reason: "escape-key" });
    await settle();
    expect(controller.focusCount).toBe(focusedBefore + 1);
    expect(controller.selection).toEqual(selection);
  });

  test("pressing a button from the keyboard runs its command and keeps the selection", async () => {
    const controller = setup();
    const { surface, bubbleContent } = await mountMenus(controller);
    const selection = range("p2", 0, 4);
    surface.focus();
    controller.select(selection);
    await settle();
    altF10(surface);
    await settle();

    // Enter on a focused toggle presses it with source "keyboard"; Space and Enter both become a click.
    button(bubbleContent, "Bold").click();
    await settle();
    expect(controller.runs.some((run) => run.command === "toggleMark" && run.args?.["type"] === "bold")).toBe(true);
    expect(controller.selection).toEqual(selection);
  });
});

describe("link preview", () => {
  test("opens when the caret moves into a link, without taking focus", async () => {
    const controller = setup();
    const { surface, previewPopover, preview } = await mountMenus(controller);
    surface.focus();
    expect(previewPopover.open).toBe(false);

    controller.select(caret("p1", 2));
    await settle();
    expect(previewPopover.open).toBe(true);
    expect(document.activeElement).toBe(surface);
    expect(preview.dataset["mode"]).toBe("preview");
    expect(preview.getAttribute("initial-focus")).toBe("none");
    expect(preview.querySelector(".molat-link-url")!.textContent).toBe(href);
    expect(preview.querySelector<HTMLAnchorElement>('a[data-action="open"]')!.href).toBe(`${href}/`);
  });

  test("closes when the caret leaves the link", async () => {
    const controller = setup();
    const { previewPopover } = await mountMenus(controller);
    controller.select(caret("p1", 2));
    await settle();
    expect(previewPopover.open).toBe(true);

    controller.select(caret("p2", 3));
    await settle();
    expect(previewPopover.open).toBe(false);
  });

  test("does not count as editing, so the bubble menu is free to open", async () => {
    const controller = setup();
    const { links } = await mountMenus(controller);
    controller.select(caret("p1", 2));
    await settle();
    expect(links.isEditing).toBe(false);
  });

  test("Remove takes the link off the whole link and closes the preview", async () => {
    const controller = setup();
    const { previewPopover, preview } = await mountMenus(controller);
    controller.select(caret("p1", 2));
    await settle();

    button(preview, "Remove link").click();
    await settle();
    expect(markAt(controller.doc, { blockId: "p1", offset: 2 }, "link")).toBeUndefined();
    expect(markAt(controller.doc, { blockId: "p1", offset: 0 }, "link")).toBeUndefined();
    expect(previewPopover.open).toBe(false);
  });

  test("Edit turns it into the editing popover with the address in the field", async () => {
    const controller = setup();
    const { links, preview } = await mountMenus(controller);
    controller.select(caret("p1", 2));
    await settle();

    button(preview, "Edit link").click();
    await settle();
    expect(links.isEditing).toBe(true);
    expect(preview.dataset["mode"]).toBe("edit");
    expect(preview.querySelector("input")!.value).toBe(href);
  });

  test("an address that isn't safe to open is shown as text with no way to open it", async () => {
    const controller = setup("javascript:alert(1)");
    const { previewPopover, preview } = await mountMenus(controller);
    controller.select(caret("p1", 2));
    await settle();
    expect(previewPopover.open).toBe(true);
    expect(preview.querySelector(".molat-link-url")!.textContent).toBe("javascript:alert(1)");
    const open = preview.querySelector<HTMLAnchorElement>('a[data-action="open"]')!;
    expect(open.hidden).toBe(true);
    expect(open.hasAttribute("href")).toBe(false);
    expect(preview.querySelector("a[href]")).toBeNull();
  });

  test("Alt+F10 focuses the preview's first control, and shows no animation", async () => {
    const controller = setup();
    const { surface, preview } = await mountMenus(controller);
    surface.focus();
    controller.select(caret("p1", 2));
    await settle();

    const event = altF10(surface);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(preview.querySelector('a[data-action="open"]'));
    expect(preview.hasAttribute("data-molat-instant")).toBe(true);
  });

  test("Escape closes it and it stays closed until the caret moves", async () => {
    const controller = setup();
    const { previewPopover } = await mountMenus(controller);
    controller.select(caret("p1", 2));
    await settle();
    previewPopover.api.setOpen(false, { reason: "escape-key" });
    await settle();
    expect(controller.focusCount).toBe(1);

    controller.select(caret("p1", 3));
    await settle();
    expect(previewPopover.open).toBe(true);
  });

  test("edit() while the preview shows (Mod+K, the Link button) focuses the address field", async () => {
    const controller = setup();
    const { surface, links, preview } = await mountMenus(controller);
    surface.focus();
    controller.select(caret("p1", 2));
    await settle();
    expect(links.isEditing).toBe(false);

    links.edit();
    await settle();
    expect(links.isEditing).toBe(true);
    expect(document.activeElement).toBe(preview.querySelector("input"));
  });

  test("Edit pressed from the keyboard after Alt+F10 leaves focus in the address field, not on the page", async () => {
    const controller = setup();
    const { surface, preview } = await mountMenus(controller);
    surface.focus();
    controller.select(caret("p1", 2));
    await settle();
    altF10(surface);
    await settle();

    button(preview, "Edit link").click();
    await settle();
    expect(document.activeElement).toBe(preview.querySelector("input"));
  });

  test("closing the editing popover afterwards doesn't move focus into the field", async () => {
    const controller = setup();
    const { surface, links, preview, previewPopover } = await mountMenus(controller);
    surface.focus();
    controller.select(caret("p1", 2));
    await settle();
    links.edit();
    await settle();
    surface.focus();

    previewPopover.api.setOpen(false, { reason: "outside-press" });
    await settle();
    expect(document.activeElement).toBe(surface);
    expect(document.activeElement).not.toBe(preview.querySelector("input"));
  });
});
