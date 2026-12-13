// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from "vitest";
import "../src/index.ts";
import { button, cleanup, isPressed, mount, settle } from "./dom.ts";
import { caret, createTestEditor, paragraph, range } from "./editor.ts";

afterEach(cleanup);

function setup() {
  const first = paragraph("Hello world", undefined, "p1");
  const second = paragraph("bold", [{ type: "bold" }], "p2");
  const controller = createTestEditor({ doc: { blocks: [first, second] }, selection: caret("p1", 0) });
  return { controller };
}

describe("<molat-toolbar>", () => {
  test("registers and renders a named ui-sdk toolbar", async () => {
    const { controller } = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    expect(customElements.get("molat-toolbar")).toBeDefined();
    const toolbar = root.querySelector("ui-toolbar")!;
    expect(toolbar.getAttribute("role")).toBe("toolbar");
    expect(toolbar.getAttribute("aria-label")).toBe("Formatting");
    for (const name of ["Undo", "Redo", "Bold", "Italic", "Underline", "Strikethrough", "Code", "Bulleted list", "Numbered list", "To-do list", "Quote", "Link"]) {
      expect(button(root, name)).toBeTruthy();
    }
  });

  test("shows the marks on the selection, and follows it as it moves", async () => {
    const { controller } = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    expect(isPressed(button(root, "Bold"))).toBe(false);

    controller.select(range("p2", 0, 4));
    await settle();
    expect(isPressed(button(root, "Bold"))).toBe(true);

    controller.select(range("p1", 0, 5));
    await settle();
    expect(isPressed(button(root, "Bold"))).toBe(false);
  });

  test("pressing a mark runs toggleMark, then the editor shows the result", async () => {
    const { controller } = setup();
    controller.select(range("p1", 0, 5));
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);

    button(root, "Italic").click();
    await settle();

    expect(controller.runs).toEqual([{ command: "toggleMark", args: { type: "italic" } }]);
    expect(isPressed(button(root, "Italic"))).toBe(true);
    expect(controller.focusCount).toBe(1);
  });

  test("a refused toggleMark leaves the toggle as the editor reports it", async () => {
    const { controller } = setup();
    controller.refused.add("toggleMark");
    // The button stays enabled, as it would if the command only failed when it ran.
    vi.spyOn(controller, "can").mockReturnValue(true);
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    button(root, "Bold").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "toggleMark", args: { type: "bold" } });
    expect(isPressed(button(root, "Bold"))).toBe(false);
  });

  test("undo and redo are disabled until the editor can run them", async () => {
    const { controller } = setup();
    controller.select(range("p1", 0, 5));
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const undo = button(root, "Undo");
    expect(undo.getAttribute("aria-disabled")).toBe("true");

    controller.run("toggleMark", { type: "bold" });
    await settle();
    expect(undo.hasAttribute("aria-disabled")).toBe(false);

    undo.click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "undo", args: {} });
    expect(button(root, "Redo").hasAttribute("aria-disabled")).toBe(false);
    expect(undo.getAttribute("aria-disabled")).toBe("true");
  });

  test("the block select shows the current block and runs setBlockType", async () => {
    const { controller } = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const select = root.querySelector("ui-select") as HTMLElement & { value: string | null; api: { setValue(value: string): boolean } };
    expect(select.value).toBe("paragraph");

    select.api.setValue("heading-2");
    await settle();

    expect(controller.runs.at(-1)).toEqual({ command: "setBlockType", args: { type: "heading", attrs: { level: 2 } } });
    expect(controller.doc.blocks[0]).toMatchObject({ type: "heading", attrs: { level: 2 } });
    expect(select.value).toBe("heading-2");
  });

  test("a refused setBlockType keeps the select on the block's real type", async () => {
    const { controller } = setup();
    controller.refused.add("setBlockType");
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const select = root.querySelector("ui-select") as HTMLElement & { value: string | null; api: { setValue(value: string): boolean } };
    select.api.setValue("heading-1");
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "setBlockType", args: { type: "heading", attrs: { level: 1 } } });
    expect(select.value).toBe("paragraph");
  });

  test("list toggles run toggleList and show the current list", async () => {
    const { controller } = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    button(root, "Numbered list").click();
    await settle();
    expect(controller.runs.at(-1)).toEqual({ command: "toggleList", args: { type: "ordered_list" } });
    expect(isPressed(button(root, "Numbered list"))).toBe(true);
    expect(isPressed(button(root, "Bulleted list"))).toBe(false);
  });

  test("the link button opens the named link popover", async () => {
    const { controller } = setup();
    const root = await mount(`<molat-toolbar link-popover="links"></molat-toolbar><molat-link-popover id="links"></molat-link-popover>`, controller);
    const popover = root.querySelector("molat-link-popover")!;
    const edit = vi.spyOn(popover, "edit");
    button(root, "Link").click();
    expect(edit).toHaveBeenCalledOnce();
  });

  test("the tooltip names the hovered control and its shortcut", async () => {
    const { controller } = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const tooltip = root.querySelector("ui-tooltip") as HTMLElement & { api: { open(options: { payload: string }): Promise<unknown> } };
    void tooltip.api.open({ payload: "bold" });
    await settle();
    const content = document.querySelector("ui-tooltip-content")!;
    expect(content.textContent).toContain("Bold");
    expect(content.querySelector("kbd")?.textContent).toMatch(/B/);
  });

  test("a tooltip reached with Tab appears without animation; one reached by pointer animates", async () => {
    const { controller } = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const tooltip = root.querySelector("ui-tooltip") as HTMLElement & {
      api: { open(options: { payload: string }): Promise<unknown>; close(): boolean };
    };
    const content = () => document.querySelector("[data-tooltip-for]")!;

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    void tooltip.api.open({ payload: "bold" });
    await settle();
    expect(content().hasAttribute("data-molat-instant")).toBe(true);
    tooltip.api.close();
    await settle();

    document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    void tooltip.api.open({ payload: "italic" });
    await settle();
    expect(content().hasAttribute("data-molat-instant")).toBe(false);
  });

  test("a hovered tooltip animates even right after typing", async () => {
    const { controller } = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const tooltip = root.querySelector("ui-tooltip") as HTMLElement & {
      api: { open(options: { payload: string; reason: string }): Promise<unknown> };
    };
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    void tooltip.api.open({ payload: "bold", reason: "trigger-hover" });
    await settle();
    expect(document.querySelector("[data-tooltip-for]")!.hasAttribute("data-molat-instant")).toBe(false);
  });

  test("the block menu opened from the keyboard appears without animation", async () => {
    const { controller } = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const select = root.querySelector("ui-select") as HTMLElement & { api: { setOpen(open: boolean): boolean } };
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    select.api.setOpen(true);
    await settle();
    expect(document.querySelector(".molat-menu")!.hasAttribute("data-molat-instant")).toBe(true);
  });

  test("stops following the controller once removed from the page", async () => {
    const { controller } = setup();
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const toolbar = root.querySelector("molat-toolbar")!;
    const bold = button(root, "Bold");
    toolbar.remove();
    controller.select(range("p2", 0, 4));
    await settle();
    expect(isPressed(bold)).toBe(false);

    root.append(toolbar);
    await settle();
    expect(isPressed(bold)).toBe(true);
  });
});
