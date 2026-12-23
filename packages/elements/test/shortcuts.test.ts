// @vitest-environment happy-dom
// The shortcuts the toolbar shows are the ones that work: Mod+K opens the link popover, and
// every other hint is bound in the view's default keymap.
import { createEditor, type Editor } from "@molat/engine";
import { defaultKeymap } from "@molat/view";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatEditor, MolatLinkPopover } from "../src/index.ts";
import { toolbarHints } from "../src/toolbar.ts";
import { button, cleanup, mount, settle } from "./dom.ts";
import { createTestEditor, paragraph, range } from "./editor.ts";

afterEach(cleanup);

function editorWith(text: string): Editor {
  const editor = createEditor({
    doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text }] }] },
    selection: { kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p1", offset: text.length } },
  });
  // happy-dom lays nothing out; the popover needs a box to open beside, as the demo page gives it.
  return Object.assign(editor, { rectOf: () => ({ x: 10, y: 10, width: 40, height: 16 }) });
}

/** Two panes, as on the demo page: each editor with its own link popover, neither named. */
async function twoPanes() {
  const root = document.createElement("div");
  root.innerHTML = `
    <section><molat-editor aria-label="A"></molat-editor><molat-link-popover></molat-link-popover></section>
    <section><molat-editor aria-label="B"></molat-editor><molat-link-popover></molat-link-popover></section>`;
  document.body.append(root);
  const [a, b] = [...root.querySelectorAll<MolatEditor>("molat-editor")];
  const [linksA, linksB] = [...root.querySelectorAll<MolatLinkPopover>("molat-link-popover")];
  const editorA = editorWith("first");
  const editorB = editorWith("second");
  a!.controller = linksA!.controller = editorA;
  b!.controller = linksB!.controller = editorB;
  await settle();
  return { a: a!, b: b!, linksA: linksA!, linksB: linksB! };
}

/** Ctrl and the key that gives `key` at `code`: k at KeyK on US, л at KeyK on Russian, k at KeyV on Dvorak. */
function pressModK(target: HTMLElement, key = "k", code = "KeyK"): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, code, ctrlKey: true, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

describe("Mod+K", () => {
  test("in the text box opens the link popover that edits the same document", async () => {
    const { b, linksA, linksB } = await twoPanes();
    const surface = b.view!.dom;
    surface.focus();
    const event = pressModK(surface);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(linksB.isEditing).toBe(true);
    expect(linksA.isEditing).toBe(false);
  });

  test("on Dvorak, the key labelled K opens it, not the key at QWERTY's K (which gives t)", async () => {
    const { b, linksB } = await twoPanes();
    const surface = b.view!.dom;
    surface.focus();
    expect(pressModK(surface, "t", "KeyK").defaultPrevented).toBe(false);
    await settle();
    expect(linksB.isEditing).toBe(false);
    expect(pressModK(surface, "k", "KeyV").defaultPrevented).toBe(true);
    await settle();
    expect(linksB.isEditing).toBe(true);
  });

  test("on a Russian layout, the key at K (л) opens it", async () => {
    const { b, linksB } = await twoPanes();
    const surface = b.view!.dom;
    surface.focus();
    expect(pressModK(surface, "л", "KeyK").defaultPrevented).toBe(true);
    await settle();
    expect(linksB.isEditing).toBe(true);
  });

  test("opens the popover named by the editor's link-popover attribute", async () => {
    const root = document.createElement("div");
    root.innerHTML = `<molat-editor link-popover="named"></molat-editor><molat-link-popover></molat-link-popover><molat-link-popover id="named"></molat-link-popover>`;
    document.body.append(root);
    const editor = editorWith("text");
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    element.controller = editor;
    const popovers = [...root.querySelectorAll<MolatLinkPopover>("molat-link-popover")];
    for (const popover of popovers) popover.controller = editor;
    await settle();
    pressModK(element.view!.dom);
    await settle();
    expect(popovers.map((popover) => popover.isEditing)).toEqual([false, true]);
  });

  test("is left alone when it comes from a field inside the document (a custom block's input)", async () => {
    const { b, linksB } = await twoPanes();
    const holder = document.createElement("span");
    holder.contentEditable = "false";
    const field = document.createElement("input");
    holder.append(field);
    b.view!.dom.append(holder);
    field.focus();
    const event = pressModK(field);
    await settle();
    expect(event.defaultPrevented).toBe(false);
    expect(linksB.isEditing).toBe(false);
  });

  test("with no link popover for the editor, leaves the key to the browser", async () => {
    const root = document.createElement("div");
    root.innerHTML = `<molat-editor></molat-editor>`;
    document.body.append(root);
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    element.controller = editorWith("text");
    const event = pressModK(element.view!.dom);
    expect(event.defaultPrevented).toBe(false);
  });
});

describe("toolbar hints", () => {
  /** "mod+shift+8" written as the view keymap writes it, in the same canonical order. */
  const asKeymapName = (shortcut: string) => {
    const parts = shortcut.split("+");
    const key = parts.pop()!;
    const mods = ["alt", "ctrl", "meta", "mod", "shift"].filter((mod) => parts.includes(mod));
    return [...mods, key].join("-");
  };
  const bound = new Set(
    Object.keys(defaultKeymap).map((name) => {
      const parts = name.split("-");
      const key = parts.pop()!.toLowerCase();
      const mods = ["alt", "ctrl", "meta", "mod", "shift"].filter((mod) => parts.map((part) => part.toLowerCase()).includes(mod));
      return [...mods, key].join("-");
    }),
  );

  test("every shortcut a tooltip shows is bound: in the view's keymap, or Mod+K, Mod+Alt+M and Mod+F by <molat-editor>", () => {
    for (const [name, hint] of Object.entries(toolbarHints)) {
      for (const shortcut of (hint.shortcut ?? "").split(" ").filter(Boolean)) {
        if (["mod+k", "mod+alt+m", "mod+f"].includes(shortcut)) continue; // bound by <molat-editor>: the Mod+K, comment and find bar tests
        expect(bound.has(asKeymapName(shortcut)), `${name}: ${shortcut}`).toBe(true);
      }
    }
  });

  test("buttons say their shortcuts with aria-keyshortcuts, every binding included", async () => {
    const controller = createTestEditor({ doc: { blocks: [paragraph("Hello", undefined, "p1")] }, selection: range("p1", 0, 5) });
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    expect(button(root, "Bold").getAttribute("aria-keyshortcuts")).toBe("Control+B");
    expect(button(root, "Strikethrough").getAttribute("aria-keyshortcuts")).toBe("Control+Shift+X");
    expect(button(root, "Redo").getAttribute("aria-keyshortcuts")).toBe("Control+Shift+Z Control+Y");
    expect(button(root, "Bulleted list").getAttribute("aria-keyshortcuts")).toBe("Control+Shift+8");
    expect(button(root, "Numbered list").getAttribute("aria-keyshortcuts")).toBe("Control+Shift+7");
    expect(button(root, "To-do list").getAttribute("aria-keyshortcuts")).toBe("Control+Shift+9");
    expect(button(root, "Link").getAttribute("aria-keyshortcuts")).toBe("Control+K");
  });
});

describe("the Link button and Mod+K agree", () => {
  test("over a text range, with the real engine, the Link button is enabled", async () => {
    const editor = editorWith("text");
    const root = await mount(`<molat-toolbar></molat-toolbar>`, editor);
    const link = root.querySelector('ui-toolbar-button[data-action="link"]')!;
    expect(link.hasAttribute("disabled")).toBe(false);
  });
});

describe("the Link button and Mod+K pick the same popover", () => {
  test("with no ids, each pane's Link button opens the popover that edits its document, as Mod+K does", async () => {
    const { b, linksA, linksB } = await twoPanes();
    const toolbar = document.createElement("molat-toolbar");
    b.after(toolbar);
    toolbar.controller = b.controller;
    await settle();
    button(toolbar, "Link").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await settle();
    expect(linksB.isEditing).toBe(true);
    expect(linksA.isEditing).toBe(false);
  });
});
