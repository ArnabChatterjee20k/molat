// @vitest-environment happy-dom
// Roles, names and states of the editor and its elements, and the formatting announcements.
import { createEditor, type Doc, type Editor } from "@molat/engine";
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import type { MolatEditor } from "../src/index.ts";
import { button, cleanup, isPressed, mount, settle } from "./dom.ts";
import { caret, createTestEditor, paragraph, range } from "./editor.ts";

afterEach(async () => {
  vi.useRealTimers();
  await cleanup();
});

const doc: Doc = {
  blocks: [
    { id: "p1", type: "paragraph", content: [{ text: "Hello world" }] },
    { id: "p2", type: "paragraph", content: [{ text: "bold", marks: [{ type: "bold" }] }] },
  ],
};

function editorElement(attributes = ""): { element: MolatEditor; editor: Editor; surface: HTMLElement; region: HTMLElement } {
  const holder = document.createElement("div");
  holder.innerHTML = `<molat-editor ${attributes}></molat-editor>`;
  const element = holder.firstElementChild as MolatEditor;
  const editor = createEditor({ doc });
  element.controller = editor;
  document.body.append(holder);
  const surface = element.view!.dom;
  return { element, editor, surface, region: element.querySelector<HTMLElement>(".molat-format-announcements")! };
}

const select = (editor: Editor, from: number, to: number, blockId = "p1") =>
  editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } } });

describe("<molat-editor>'s text box", () => {
  test("has a name even when the page gives it none", () => {
    const { surface } = editorElement();
    expect(surface.getAttribute("role")).toBe("textbox");
    expect(surface.getAttribute("aria-multiline")).toBe("true");
    expect(surface.getAttribute("aria-label")).toBe("Editor");
  });

  test("takes its name from aria-labelledby without a default label beside it", () => {
    const { surface } = editorElement(`aria-labelledby="title"`);
    expect(surface.getAttribute("aria-labelledby")).toBe("title");
    expect(surface.hasAttribute("aria-label")).toBe(false);
  });

  test("drops the default name once the page names it with aria-labelledby", () => {
    const { element, surface } = editorElement();
    element.setAttribute("aria-labelledby", "title");
    expect(surface.getAttribute("aria-labelledby")).toBe("title");
    expect(surface.hasAttribute("aria-label")).toBe(false);
    element.removeAttribute("aria-labelledby");
    expect(surface.getAttribute("aria-label")).toBe("Editor");
  });

  test("treats an empty or blank aria-label as no name, and keeps the default", () => {
    const { element, surface } = editorElement(`aria-label=""`);
    expect(surface.getAttribute("aria-label")).toBe("Editor");
    element.setAttribute("aria-label", "  ");
    expect(surface.getAttribute("aria-label")).toBe("Editor");
    element.setAttribute("aria-label", "Notes");
    expect(surface.getAttribute("aria-label")).toBe("Notes");
  });

  test("treats a blank aria-labelledby as no name, and keeps the default", () => {
    const { element, surface } = editorElement(`aria-labelledby=" "`);
    expect(surface.getAttribute("aria-label")).toBe("Editor");
    element.setAttribute("aria-labelledby", "");
    expect(surface.getAttribute("aria-label")).toBe("Editor");
    element.setAttribute("aria-labelledby", "title");
    expect(surface.hasAttribute("aria-label")).toBe(false);
  });

  test("goes back to the default name when the page's label is removed", () => {
    const { element, surface } = editorElement(`aria-label="Notes"`);
    expect(surface.getAttribute("aria-label")).toBe("Notes");
    element.removeAttribute("aria-label");
    expect(surface.getAttribute("aria-label")).toBe("Editor");
  });
});

describe("formatting announcements", () => {
  test("a polite, atomic status beside the text box, outside the editable content", () => {
    const { surface, region } = editorElement();
    expect(region).not.toBeNull();
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.getAttribute("aria-atomic")).toBe("true");
    expect(surface.contains(region)).toBe(false);
    expect(region.textContent).toBe("");
    // Visually hidden even on a page without the elements' stylesheet.
    expect(region.style.position).toBe("absolute");
    expect(region.style.clipPath).toBe("inset(50%)");
  });

  test("Mod+B in the text box says Bold on, then Bold off", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    select(editor, 0, 5);
    const pressModB = () => surface.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true }));
    pressModB();
    expect(editor.isActive("bold")).toBe(true);
    expect(region.textContent).toBe("Bold on");
    pressModB();
    expect(region.textContent).toBe("Bold off");
  });

  test("undo and redo of a toggle say the marks as they now are", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    select(editor, 0, 5);
    editor.run("toggleMark", { type: "bold" });
    editor.run("undo");
    expect(region.textContent).toBe("Bold off");
    editor.run("redo");
    expect(region.textContent).toBe("Bold on");
  });

  test("Mod+Shift+8 says Bulleted list on, Mod+Shift+7 then switches it, and pressing again turns it off", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    select(editor, 2, 2);
    const press = (digit: number, key: string) =>
      surface.dispatchEvent(new KeyboardEvent("keydown", { key, code: `Digit${digit}`, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    press(8, "*");
    expect(editor.isActive("bullet_list")).toBe(true);
    expect(region.textContent).toBe("Bulleted list on");
    press(7, "&");
    expect(region.textContent).toBe("Bulleted list off, Numbered list on");
    press(7, "&");
    expect(region.textContent).toBe("Numbered list off");
    press(9, "(");
    expect(region.textContent).toBe("To-do list on");
  });

  test("a list made by typing - at the start of a block is announced too", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    editor.apply({ ops: [{ type: "remove_inline", blockId: "p1", offset: 0, length: 11 }], actor: { kind: "user", id: "local" }, selectionAfter: { kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p1", offset: 0 } } });
    for (const data of "- ") surface.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data, bubbles: true, cancelable: true }));
    expect(editor.isActive("bullet_list")).toBe(true);
    expect(region.textContent).toBe("Bulleted list on");
  });

  test("a list chosen from the slash menu is announced once, like the toolbar and keyboard toggles", async () => {
    const { editor, surface, region } = editorElement('id="pane"');
    surface.id = "pane-surface";
    const menuElement = document.createElement("molat-slash-menu");
    menuElement.setAttribute("surface", "pane-surface");
    menuElement.controller = editor;
    document.body.append(menuElement);
    await settle();
    surface.focus();
    select(editor, 11, 11);
    for (const text of " /bul") {
      editor.run("insertText", { text });
      await settle();
    }
    const menu = menuElement.querySelector("ui-trigger-menu") as HTMLElement & { open: boolean; api: { choose(value: string): boolean } };
    expect(menu.open).toBe(true);
    const said: string[] = [];
    const writes = new MutationObserver(() => said.push(region.textContent!));
    writes.observe(region, { childList: true, characterData: true, subtree: true });
    expect(menu.api.choose("bullet_list")).toBe(true);
    await settle();
    writes.disconnect();
    expect(editor.isActive("bullet_list")).toBe(true);
    expect(JSON.stringify(editor.doc.blocks[0])).toContain('"text":"Hello world "');
    expect(region.textContent).toBe("Bulleted list on");
    expect(said).toEqual(["Bulleted list on"]);
  });

  test("bold text inserted before the caret says nothing: the edit moved the caret, nothing was toggled", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    select(editor, 11, 11);
    editor.apply({
      ops: [{ type: "insert_inline", blockId: "p1", offset: 11, inlines: [{ text: "!!", marks: [{ type: "bold" }] }] }],
      actor: { kind: "user", id: "local" },
      selectionAfter: { kind: "text", anchor: { blockId: "p1", offset: 13 }, head: { blockId: "p1", offset: 13 } },
    });
    expect(editor.isActive("bold")).toBe(true);
    expect(region.textContent).toBe("");
  });

  test("a toggle at a caret, for the text typed next, is announced too", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    select(editor, 3, 3);
    editor.run("toggleMark", { type: "italic" });
    expect(region.textContent).toBe("Italic on");
  });

  test("moving into formatted text says nothing: nothing was toggled", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    select(editor, 0, 4, "p2");
    expect(editor.isActive("bold")).toBe(true);
    expect(region.textContent).toBe("");
  });

  test("the same words twice still change the region's text, so they're read again", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    select(editor, 0, 5);
    editor.run("toggleMark", { type: "bold" });
    const first = region.textContent;
    select(editor, 6, 11);
    editor.run("toggleMark", { type: "bold" });
    expect(region.textContent!.trim()).toBe("Bold on");
    expect(region.textContent).not.toBe(first);
  });

  test("says nothing while focus is outside the text box (a toolbar toggle says its own state)", () => {
    const { editor, region } = editorElement();
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    elsewhere.focus();
    select(editor, 0, 5);
    editor.run("toggleMark", { type: "bold" });
    expect(editor.isActive("bold")).toBe(true);
    expect(region.textContent).toBe("");
  });

  test("a collaborator's formatting, arriving through sync, isn't announced", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    select(editor, 0, 5);
    editor.applyRemote({ ops: [{ type: "add_mark", blockId: "p1", from: 0, to: 5, mark: { type: "bold" } }], actor: { kind: "user", id: "ana" }, addToHistory: false });
    expect(editor.isActive("bold")).toBe(true);
    expect(region.textContent).toBe("");
  });

  test("one toggle that swaps marks says both", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    select(editor, 0, 4, "p2");
    editor.run("toggleMark", { type: "code" });
    expect(region.textContent).toBe("Bold off, Code on");
  });

  test("beside the unknown-content notice, one toggle is said once, by the announcer alone", () => {
    vi.useFakeTimers();
    const holder = document.createElement("div");
    document.body.append(holder);
    const element = document.createElement("molat-editor");
    holder.append(element);
    element.doc = {
      blocks: [
        { id: "p1", type: "paragraph", content: [{ text: "Hello world" }] },
        { id: "c", type: "callout_v9", children: [{ id: "cp", type: "paragraph", content: [{ text: "inside" }] }] },
      ],
    } as Doc;
    const surface = element.view!.dom;
    const notice = element.querySelector<HTMLElement>(".molat-unknown-notice")!;
    const region = element.querySelector<HTMLElement>(".molat-format-announcements")!;
    expect(notice).not.toBe(region);
    // The notice, the announcer, the message for refused edits, and the paste notice, empty here.
    expect(element.querySelectorAll("[role=status]")).toHaveLength(4);
    vi.advanceTimersByTime(1000);
    const noticeText = notice.textContent;
    expect(noticeText).not.toBe("");

    // Any write to the notice, even of the same words, can make a screen reader say it again.
    const writes = new MutationObserver(() => {});
    writes.observe(notice, { childList: true, characterData: true, subtree: true });
    surface.focus();
    select(element.controller as Editor, 0, 5);
    surface.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true }));
    vi.advanceTimersByTime(1000);
    expect(region.textContent).toBe("Bold on");
    expect(writes.takeRecords()).toEqual([]);
    writes.disconnect();
    expect(notice.textContent).toBe(noticeText);
  });

  test("an agent's formatting isn't announced as the person's own", () => {
    const { editor, surface, region } = editorElement();
    surface.focus();
    select(editor, 0, 5);
    editor.apply({ ops: [{ type: "add_mark", blockId: "p1", from: 0, to: 5, mark: { type: "bold" } }], actor: { kind: "agent", id: "a1" } });
    expect(editor.isActive("bold")).toBe(true);
    expect(region.textContent).toBe("");
  });
});

describe("toolbar", () => {
  test("is one tab stop: arrow keys move between its controls", async () => {
    const controller = createTestEditor({ doc: { blocks: [paragraph("Hello", undefined, "p1")] }, selection: range("p1", 0, 5) });
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const controls = [...root.querySelectorAll<HTMLElement>("ui-toolbar button")];
    const tabStops = controls.filter((control) => control.tabIndex === 0);
    expect(tabStops).toHaveLength(1);
    expect(controls.filter((control) => control.tabIndex === -1).length).toBe(controls.length - 1);
  });

  test("mark toggles say whether they're pressed, and keep their name", async () => {
    const controller = createTestEditor({ doc: { blocks: [paragraph("bold", [{ type: "bold" }], "p1")] }, selection: range("p1", 0, 4) });
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const bold = button(root, "Bold");
    expect(isPressed(bold)).toBe(true);
    expect(button(root, "Italic").getAttribute("aria-pressed")).toBe("false");
    expect(bold.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("popups", () => {
  test("the bubble menu, once open, is a named dialog holding a named toolbar", async () => {
    const controller = createTestEditor({ doc: { blocks: [paragraph("Hello", undefined, "p1")] }, selection: caret("p1", 0) });
    controller.rectOf = () => ({ x: 200, y: 300, width: 60, height: 18 });
    await mount(`<molat-bubble-menu></molat-bubble-menu>`, controller);
    controller.select(range("p1", 0, 5));
    await settle();
    const content = document.querySelector(".molat-bubble-menu-content")!;
    expect(content.getAttribute("role")).toBe("dialog");
    expect(content.getAttribute("aria-label")).toBe("Text formatting");
    expect(content.querySelector("ui-toolbar")!.getAttribute("role")).toBe("toolbar");
  });

  test("the link popover, once open, is a named dialog with a labelled address field", async () => {
    const controller = createTestEditor({ doc: { blocks: [paragraph("Hello", undefined, "p1")] }, selection: range("p1", 0, 5) });
    controller.rectOf = () => ({ x: 200, y: 300, width: 60, height: 18 });
    const root = await mount(`<molat-link-popover></molat-link-popover>`, controller);
    (root.querySelector("molat-link-popover") as HTMLElement & { edit(): void }).edit();
    await settle();
    const content = document.querySelector(".molat-link-popover-content")!;
    expect(content.getAttribute("role")).toBe("dialog");
    expect(content.getAttribute("aria-label")).toBe("Link");
    expect(content.querySelector("input")!.getAttribute("aria-label")).toBe("Link address");
  });

  test("the slash menu's list is a listbox of options the text box controls, with a polite status", async () => {
    const controller = createTestEditor({ doc: { blocks: [paragraph("", undefined, "p1")] }, selection: caret("p1", 0) });
    const root = await mount(`<div id="surface" role="textbox" aria-multiline="true" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, controller);
    const surface = root.querySelector<HTMLElement>("#surface")!;
    surface.focus();
    controller.run("insertText", { text: "/" });
    await settle();
    const list = document.querySelector("ui-trigger-menu-list")!;
    expect(list.getAttribute("role")).toBe("listbox");
    expect(list.getAttribute("aria-label")).toBe("Blocks");
    expect(list.querySelector("ui-trigger-menu-item")!.getAttribute("role")).toBe("option");
    expect(surface.getAttribute("role")).toBe("textbox");
    expect(surface.getAttribute("aria-controls")).toBe(list.id);
    expect(document.querySelector("ui-trigger-menu-status")!.getAttribute("aria-live")).toBe("polite");

    surface.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await settle();
    const active = surface.getAttribute("aria-activedescendant");
    expect(active).toBeTruthy();
    expect(document.getElementById(active!)!.getAttribute("aria-selected")).toBe("true");
  });
});
