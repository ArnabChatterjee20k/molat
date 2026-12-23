// @vitest-environment happy-dom
// <molat-editor readonly>: the attribute and property, and the toolbar and menus that follow it.
import { chartBlock } from "@molat/charts";
import { createEditor, type Block, type Doc, type Editor, type Operation, type Selection } from "@molat/engine";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/index.ts";
import type { MolatChartPanel, MolatEditor, MolatLinkPopover, MolatSlashMenu, MolatSuggestionCard, MolatTablePicker } from "../src/index.ts";
import { button, cleanup, settle } from "./dom.ts";

afterEach(cleanup);

const user = { kind: "user", id: "ana" } as const;
const agent = { kind: "agent", id: "writer" } as const;
const at = (blockId: string, from: number, to = from): Selection => ({ kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } });
const text = (id: string, content: string, marks: { type: string; attrs?: Record<string, string> }[] = []): Block => ({ id, type: "paragraph", content: [{ text: content, ...(marks.length ? { marks } : {}) }] });
const cell = (id: string, column: string): Block => ({ id, type: "table_cell", attrs: { column }, children: [text(`p${id}`, id)] });
const doc: Doc = {
  blocks: [
    text("p1", "Hello world"),
    text("link", "example", [{ type: "link", attrs: { href: "https://example.com" } }]),
    { id: "t", type: "table", children: [{ id: "ca", type: "table_column" }, { id: "cb", type: "table_column" }, { id: "r", type: "table_row", children: [cell("a", "ca"), cell("b", "cb")] }] },
    { id: "chart", type: "chart", attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"], title: "Sales" }, csv: "Region,Sales\nNorth,10\n" } },
  ],
};

const controls = ["toolbar", "bubble-menu", "link-popover", "table-menu", "block-menu", "suggestion-card", "suggestions-panel"];

async function page(attributes = ""): Promise<{ editor: Editor; element: MolatEditor; root: HTMLElement; select(selection: Selection): Promise<void> }> {
  const editor = createEditor({ doc, blocks: [chartBlock], actor: user });
  const root = document.createElement("div");
  root.innerHTML = `${controls.map((name) => `<molat-${name}></molat-${name}>`).join("")}
    <molat-editor id="notes" ${attributes}></molat-editor>
    <molat-slash-menu surface="notes"></molat-slash-menu><molat-chart-panel surface="notes"></molat-chart-panel>`;
  document.body.append(root);
  for (const element of root.querySelectorAll<HTMLElement & { controller: Editor }>("molat-editor, molat-slash-menu, molat-chart-panel, " + controls.map((name) => `molat-${name}`).join(", "))) element.controller = editor;
  await settle();
  const element = root.querySelector("molat-editor")!;
  element.view!.focus();
  return {
    editor,
    element,
    root,
    select: async (selection) => {
      editor.apply({ ops: [], actor: user, selectionAfter: selection, addToHistory: false });
      await settle();
    },
  };
}

const isDisabled = (root: ParentNode, name: string) => button(root, name).getAttribute("aria-disabled") === "true" || button(root, name).disabled;
const popover = (tag: string) => document.querySelector(`${tag} ui-popover`) as HTMLElement & { open: boolean };
const inPopup = (className: string, selector: string) => document.querySelector(`.${className} ${selector}`) as HTMLElement;

/** Suggests " there" at the end of p1, as an agent. */
function suggest(editor: Editor): void {
  const op: Operation = { type: "insert_inline", blockId: "p1", offset: 11, inlines: [{ text: " there", marks: [{ type: "insertion", attrs: { suggestion: "s1", author: agent } as never }] }] };
  const result = editor.apply({ ops: [op], actor: agent });
  if (!result.ok) throw new Error(result.error.message);
}

describe("the readonly attribute", () => {
  it("reflects the readOnly property, and marks the text box", async () => {
    const { element } = await page("readonly");
    const surface = element.view!.dom;
    expect(element.readOnly).toBe(true);
    expect(surface.getAttribute("aria-readonly")).toBe("true");
    expect(surface.getAttribute("role")).toBe("textbox");
    element.readOnly = false;
    expect(element.hasAttribute("readonly")).toBe(false);
    expect(surface.hasAttribute("aria-readonly")).toBe(false);
    element.toggleAttribute("readonly", true);
    expect(element.view!.dom).toBe(surface);
    expect(element.view!.isReadOnly).toBe(true);
  });

  it("keeps the selection and the focus when it is switched, and stays read-only over a new controller", async () => {
    const { editor, element, select } = await page();
    await select(at("p1", 2, 6));
    element.readOnly = true;
    expect(editor.selection).toEqual(at("p1", 2, 6));
    expect(element.view!.selectionFromDOM()).toEqual(at("p1", 2, 6));
    expect(document.activeElement).toBe(element.view!.dom);
    element.controller = createEditor({ doc });
    expect(element.view!.isReadOnly).toBe(true);
  });

  it("is also asked for by viewOptions", async () => {
    const element = document.createElement("molat-editor");
    element.viewOptions = { readOnly: true };
    element.doc = doc;
    document.body.append(element);
    expect(element.view!.isReadOnly).toBe(true);
    expect(element.readOnly).toBe(false);
  });

  it("is on while the element is locked, and then as readOnly says, which the lock never changes", async () => {
    const { element, root } = await page();
    const isEditable = () => element.view!.dom.getAttribute("aria-readonly") !== "true";
    element.isLocked = true;
    await settle();
    expect([isEditable(), isDisabled(root, "Bold"), element.readOnly]).toEqual([false, true, false]);
    element.readOnly = true;
    element.isLocked = false;
    expect(isEditable()).toBe(false);
    element.readOnly = false;
    await settle();
    expect([isEditable(), isDisabled(root, "Bold")]).toEqual([true, false]);
  });

  it("leaves the controller to the app, whose changes show", async () => {
    const { editor, element, select } = await page("readonly");
    await select(at("p1", 0, 5));
    expect(editor.run("toggleMark", { type: "bold" }).ok).toBe(true);
    expect(element.querySelector("strong")?.textContent).toBe("Hello");
  });
});

describe("the toolbar and menus of a read-only editor", () => {
  it("disables every toolbar command, and enables them again", async () => {
    const { editor, element, root, select } = await page();
    editor.run("insertText", { text: "x" });
    await select(at("p1", 0, 5));
    const toolbar = root.querySelector("molat-toolbar")!;
    const names = ["Undo", "Bold", "Bulleted list", "Quote", "Link", "Insert table", "Suggest changes"].filter((name) => toolbar.querySelector(`button[aria-label="${name}"]`));
    expect(names).toContain("Bold");
    expect(names.filter((name) => isDisabled(toolbar, name))).toEqual([]);
    element.readOnly = true;
    await settle();
    expect(names.filter((name) => !isDisabled(toolbar, name))).toEqual([]);
    expect([...toolbar.querySelectorAll("ui-select-item")].every((item) => item.hasAttribute("disabled"))).toBe(true);
    element.readOnly = false;
    await settle();
    expect(names.filter((name) => isDisabled(toolbar, name))).toEqual([]);
  });

  it("hides the bubble menu and the table tools, and brings the bubble menu back", async () => {
    const { element, select, root } = await page();
    await select(at("p1", 0, 5));
    expect(popover("molat-bubble-menu").open).toBe(true);
    element.readOnly = true;
    await settle();
    expect(popover("molat-bubble-menu").open).toBe(false);
    element.readOnly = false;
    await settle();
    expect(popover("molat-bubble-menu").open).toBe(true);
    const table = root.querySelector("molat-table-menu")!;
    await select(at("pa", 0));
    await vi.waitFor(() => expect(table.querySelector<HTMLElement>(".molat-table-tools")!.hidden).toBe(false));
    element.readOnly = true;
    expect(table.querySelector<HTMLElement>(".molat-table-tools")!.hidden).toBe(true);
    expect(table.focusFloatingMenu()).toBe(false);
  });

  it("previews a link with only Open link, and closes the link field when it becomes read-only, with focus back in the text", async () => {
    const { editor, element, select } = await page();
    const link = document.querySelector("molat-link-popover") as MolatLinkPopover;
    await select(at("link", 3));
    link.edit();
    await settle();
    inPopup("molat-link-popover-content", "input").focus();
    const before = editor.doc;
    element.readOnly = true;
    await settle();
    expect(link.isEditing).toBe(false);
    expect(document.activeElement).toBe(element.view!.dom);
    expect(inPopup("molat-link-popover-content", '[data-action="open"]').hidden).toBe(false);
    for (const action of ["edit", "remove"]) expect(inPopup("molat-link-popover-content", `[data-action="${action}"]`).hidden).toBe(true);
    link.edit();
    expect(link.isEditing).toBe(false);
    // A form that was still on its way.
    inPopup("molat-link-popover-content", "form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(editor.doc).toBe(before);
  });

  it("disables accepting and rejecting, in the card, the panel and by shortcut, and still shows where a suggestion is", async () => {
    const { editor, element, root, select } = await page();
    suggest(editor);
    await select(at("p1", 13));
    const card = root.querySelector("molat-suggestion-card") as MolatSuggestionCard;
    const panel = root.querySelector("molat-suggestions-panel")!;
    const accept = panel.querySelector<HTMLButtonElement>('[data-action="accept"]')!;
    accept.focus();
    const before = editor.doc;
    element.readOnly = true;
    await settle();
    // The focused button can't be pressed any more: focus is on the same suggestion, not lost to the page.
    expect(document.activeElement).toBe(panel.querySelector('[data-suggestion="s1"] [data-action="show"]'));
    const actions = [...panel.querySelectorAll<HTMLButtonElement>("button[data-action]")];
    expect(actions.filter((action) => !action.disabled).map((action) => action.dataset.action)).toEqual(["show"]);
    await select(at("p1", 2));
    await select(at("p1", 13));
    expect(card.suggestion).toBe("s1");
    expect([...document.querySelectorAll<HTMLButtonElement>(".molat-suggestion-card-body button")].every((action) => action.disabled)).toBe(true);
    expect(card.focusFloatingMenu()).toBe(false);
    for (const code of ["Enter", "Backspace", "KeyS"]) element.view!.dom.dispatchEvent(new KeyboardEvent("keydown", { key: code, code, ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    expect(editor.doc).toBe(before);
    expect(editor.isActive("suggesting")).toBe(false);
    element.readOnly = false;
    await settle();
    panel.querySelector<HTMLButtonElement>('[data-action="accept"]')!.click();
    expect(editor.doc).not.toBe(before);
  });

  it("closes the slash menu's table grid and the chart panel, and doesn't open them", async () => {
    const { editor, element, root } = await page();
    const panel = root.querySelector("molat-chart-panel") as MolatChartPanel;
    const slash = root.querySelector("molat-slash-menu") as MolatSlashMenu;
    const picker = slash.querySelector("molat-table-picker") as MolatTablePicker;
    const before = editor.doc;
    for (const [open, isOpen] of [[() => picker.openAt(), () => picker.isOpen], [() => panel.edit("chart"), () => panel.isEditing]] as const) {
      element.readOnly = false;
      open();
      await settle();
      expect(isOpen()).toBe(true);
      element.readOnly = true;
      await settle();
      expect(isOpen()).toBe(false);
      expect(document.activeElement).toBe(element.view!.dom);
    }
    expect(panel.edit("chart")).toBe(false);
    expect((slash.querySelector("ui-trigger-menu") as HTMLElement & { editor?: unknown }).editor).toBeUndefined();
    expect(editor.doc).toBe(before);
    element.readOnly = false;
    await settle();
    expect((slash.querySelector("ui-trigger-menu") as HTMLElement & { editor?: unknown }).editor).toBeDefined();
  });

  it("has no control that runs a command past the read-only check", () => {
    const sources = join(import.meta.dirname, "../src");
    const direct = readdirSync(sources).filter((name) => name.endsWith(".ts") && name !== "read-only.ts" && /\b(controller|editor)\.(run|can)\(/.test(readFileSync(join(sources, name), "utf8")));
    expect(direct).toEqual([]);
  });

  it("follows the editor in use when a read-only and an editable one show the same controller", async () => {
    const { editor, element, root, select } = await page();
    const reader = document.createElement("molat-editor");
    reader.readOnly = true;
    reader.controller = editor;
    root.append(reader);
    await select(at("p1", 0, 5));
    const toolbar = root.querySelector("molat-toolbar")!;
    element.view!.focus();
    await settle();
    expect(isDisabled(toolbar, "Bold")).toBe(false);
    reader.view!.focus();
    await settle();
    expect(isDisabled(toolbar, "Bold")).toBe(true);
    reader.remove();
    await settle();
    expect(isDisabled(toolbar, "Bold")).toBe(false);
  });
});
