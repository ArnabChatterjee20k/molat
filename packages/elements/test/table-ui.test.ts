// @vitest-environment happy-dom
// The table UI: the insert picker (toolbar and slash menu), the table menu and the column handles,
// on the real engine. The headless editor has no view, so `rectOf` is given table geometry by hand.
import type { Block, BlockId, Rect } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import { MIN_COLUMN_WIDTH, PICKER_COLUMNS, PICKER_ROWS, sizeAfterKey, tableMenuItems, type MolatTableMenu, type MolatTablePicker } from "../src/index.ts";
import { listenForMenuShortcut } from "../src/menu-shortcut.ts";
import { button, cleanup, mount, settle } from "./dom.ts";
import { caret, createTestEditor, paragraph, type TestEditor } from "./editor.ts";

afterEach(cleanup);

type Popover = HTMLElement & { open: boolean; api: { open(): Promise<unknown>; close(): boolean } };
type TriggerMenu = HTMLElement & { open: boolean; api: { choose(value: string): boolean } };

/** A 3 × 3 table "t": columns c0..c2, rows r0..r2, cells x<row><column> holding paragraphs p<row><column>. */
function tableBlock(): Block {
  const cell = (r: number, c: number): Block => ({
    id: `x${r}${c}`,
    type: "table_cell",
    attrs: { column: `c${c}` },
    children: [{ id: `p${r}${c}`, type: "paragraph", content: [{ text: `${r}${c}` }] }],
  });
  return {
    id: "t",
    type: "table",
    children: [
      ...[0, 1, 2].map((c): Block => ({ id: `c${c}`, type: "table_column" })),
      ...[0, 1, 2].map((r): Block => ({ id: `r${r}`, type: "table_row", children: [0, 1, 2].map((c) => cell(r, c)) })),
    ],
  };
}

function tableEditor(): TestEditor {
  return createTestEditor({ doc: { blocks: [paragraph("above", undefined, "above"), tableBlock()] }, selection: caret("p11", 0) });
}

/** Where the table and its cells are on screen: 3 columns of 100 × 30 pixels from (0, 100). */
function placeTable(controller: TestEditor): void {
  controller.rectOf = (target): Rect | null => {
    if (typeof target !== "string") return { x: 100, y: 100, width: 80, height: 20 };
    if (target === "t") return { x: 0, y: 100, width: 300, height: 90 };
    const match = /^x(\d)(\d)$/.exec(target);
    return match ? { x: Number(match[2]) * 100, y: 100 + Number(match[1]) * 30, width: 100, height: 30 } : null;
  };
}

function tableOf(controller: TestEditor): Block {
  return controller.doc.blocks.find((block) => block.type === "table")!;
}

/** The table as what a reader sees: each block's id, type, spans, header flag, width and text, with an unset attr and its default alike. */
function summary(controller: TestEditor): string[] {
  const lines: string[] = [];
  const visit = (block: Block, depth: number) => {
    const attrs = block.attrs ?? {};
    const text = (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");
    lines.push(`${" ".repeat(depth)}${block.id} ${block.type} ${attrs.colspan ?? 1}x${attrs.rowspan ?? 1} h=${Boolean(attrs.header)} w=${attrs.width ?? null} ${text}`);
    for (const child of block.children ?? []) visit(child, depth + 1);
  };
  for (const block of controller.doc.blocks) visit(block, 0);
  return lines;
}

function columnWidth(controller: TestEditor, columnId: BlockId): unknown {
  return tableOf(controller).children!.find((child) => child.id === columnId)!.attrs?.width;
}

describe("the insert picker's sizes", () => {
  test("arrow keys move the size by one and stop at 1 and at the grid's edges", () => {
    expect(sizeAfterKey({ rows: 3, columns: 3 }, "ArrowRight")).toEqual({ rows: 3, columns: 4 });
    expect(sizeAfterKey({ rows: 3, columns: 3 }, "ArrowDown")).toEqual({ rows: 4, columns: 3 });
    expect(sizeAfterKey({ rows: 1, columns: 1 }, "ArrowLeft")).toEqual({ rows: 1, columns: 1 });
    expect(sizeAfterKey({ rows: 1, columns: 1 }, "ArrowUp")).toEqual({ rows: 1, columns: 1 });
    expect(sizeAfterKey({ rows: PICKER_ROWS, columns: PICKER_COLUMNS }, "ArrowDown")).toEqual({ rows: PICKER_ROWS, columns: PICKER_COLUMNS });
    expect(sizeAfterKey({ rows: PICKER_ROWS, columns: PICKER_COLUMNS }, "ArrowRight")).toEqual({ rows: PICKER_ROWS, columns: PICKER_COLUMNS });
    const size = { rows: 2, columns: 2 };
    expect(sizeAfterKey(size, "a")).toBe(size);
  });
});

describe("<molat-table-picker> in the toolbar", () => {
  async function mountToolbar(controller: TestEditor) {
    const root = await mount(`<molat-toolbar></molat-toolbar>`, controller);
    const popover = root.querySelector("molat-table-picker ui-popover") as Popover;
    const picker = root.querySelector("molat-table-picker") as MolatTablePicker;
    const grid = () => document.querySelector<HTMLElement>(".molat-table-grid")!;
    const label = () => document.querySelector(".molat-table-size")!.textContent;
    const cell = (row: number, column: number) => grid().querySelector<HTMLElement>(`[data-row="${row}"][data-column="${column}"]`)!;
    const open = async () => {
      void popover.api.open();
      await settle();
    };
    const key = async (name: string) => {
      grid().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
      await settle();
    };
    return { root, popover, picker, grid, label, cell, open, key };
  }

  test("has an Insert table button, and opens a grid on 3 × 3", async () => {
    const controller = createTestEditor();
    const { root, popover, picker, open, label, grid } = await mountToolbar(controller);
    expect(button(root, "Insert table")).toBeTruthy();
    expect(popover.open).toBe(false);
    await open();
    expect(popover.open).toBe(true);
    expect(label()).toBe("3 × 3");
    expect(picker.size).toEqual({ rows: 3, columns: 3 });
    expect(grid().querySelectorAll("[data-row]")).toHaveLength(PICKER_ROWS * PICKER_COLUMNS);
    expect(grid().querySelectorAll("[data-active]")).toHaveLength(9);
  });

  test("hovering a cell chooses that many rows and columns, and clicking inserts the table in one undo step", async () => {
    const controller = createTestEditor();
    const { popover, open, label, cell, grid } = await mountToolbar(controller);
    await open();
    cell(2, 4).dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
    await settle();
    expect(label()).toBe("4 × 2");
    expect(grid().querySelectorAll("[data-active]")).toHaveLength(8);
    cell(2, 4).click();
    await settle();

    expect(controller.runs.at(-1)).toEqual({ command: "insertTable", args: { rows: 2, columns: 4, headerRow: true } });
    const table = tableOf(controller);
    expect(table.children!.filter((child) => child.type === "table_row")).toHaveLength(2);
    expect(table.children!.filter((child) => child.type === "table_column")).toHaveLength(4);
    expect(popover.open).toBe(false);
    expect(controller.focusCount).toBeGreaterThan(0);

    controller.run("undo");
    expect(controller.doc.blocks.some((block) => block.type === "table")).toBe(false);
  });

  test("arrow keys change the size and Enter inserts it", async () => {
    const controller = createTestEditor();
    const { open, label, key } = await mountToolbar(controller);
    await open();
    await key("ArrowRight");
    await key("ArrowRight");
    await key("ArrowDown");
    expect(label()).toBe("5 × 4");
    await key("ArrowUp");
    await key("ArrowUp");
    await key("ArrowUp");
    await key("ArrowUp");
    expect(label()).toBe("5 × 1");
    await key("Enter");
    expect(controller.runs.at(-1)).toEqual({ command: "insertTable", args: { rows: 1, columns: 5, headerRow: true } });
    expect(tableOf(controller).children!.filter((child) => child.type === "table_column")).toHaveLength(5);
  });

  test("starts on 3 × 3 each time it opens", async () => {
    const controller = createTestEditor();
    const { popover, open, label, cell } = await mountToolbar(controller);
    await open();
    cell(5, 7).dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
    expect(label()).toBe("7 × 5");
    popover.api.close();
    await settle();
    await open();
    expect(label()).toBe("3 × 3");
  });

  test("the button is disabled while a table can't be inserted", async () => {
    const controller = createTestEditor();
    const { root } = await mountToolbar(controller);
    const wrapper = root.querySelector(".molat-table-picker-button")!;
    expect(wrapper.hasAttribute("disabled")).toBe(false);
    controller.refused.add("insertTable");
    controller.select(caret(controller.doc.blocks[0]!.id, 0));
    await settle();
    expect(wrapper.hasAttribute("disabled")).toBe(true);
  });
});

describe("Table in the slash menu", () => {
  test("opens the size grid, and the chosen table replaces the typed query in one undo step", async () => {
    const controller = createTestEditor({ doc: { blocks: [paragraph("", undefined, "p1")] }, selection: caret("p1", 0) });
    const root = await mount(`<div id="surface" tabindex="0"></div><molat-slash-menu surface="surface"></molat-slash-menu>`, controller);
    root.querySelector<HTMLElement>("#surface")!.focus();
    for (const char of "/tab") {
      controller.run("insertText", { text: char });
      await settle();
    }
    const menu = root.querySelector("ui-trigger-menu") as TriggerMenu;
    const picker = root.querySelector("molat-table-picker") as MolatTablePicker;
    expect(document.querySelector<HTMLElement>('.molat-slash-menu-content ui-trigger-menu-item[value="table"]')!.hasAttribute("disabled")).toBe(false);
    expect(menu.api.choose("table")).toBe(true);
    await settle();
    expect(picker.isOpen).toBe(true);
    expect(controller.doc.blocks.some((block) => block.type === "table")).toBe(false);

    const grid = document.querySelector<HTMLElement>(".molat-table-grid")!;
    grid.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    grid.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    const run = controller.runs.at(-1)!;
    expect(run.command).toBe("insertTable");
    expect(run.args).toEqual({ rows: 3, columns: 4, headerRow: true });
    expect(run.before).toBeDefined();
    expect(JSON.stringify(controller.doc)).not.toContain("/tab");
    expect(controller.doc.blocks.some((block) => block.type === "table")).toBe(true);
    expect(picker.isOpen).toBe(false);

    controller.run("undo");
    expect(controller.doc.blocks.map((block) => block.type)).toEqual(["paragraph"]);
    expect(JSON.stringify(controller.doc)).toContain("/tab");
  });
});

describe("<molat-table-menu>", () => {
  async function mountMenu(controller: TestEditor) {
    placeTable(controller);
    const root = await mount(`<div id="surface" tabindex="-1"></div><molat-table-menu></molat-table-menu>`, controller);
    const surface = root.querySelector<HTMLElement>("#surface")!;
    listenForMenuShortcut(root, surface, controller);
    const element = root.querySelector("molat-table-menu") as MolatTableMenu;
    const menu = root.querySelector("ui-menu") as Popover;
    const tools = root.querySelector<HTMLElement>(".molat-table-tools")!;
    const items = () => [...document.querySelectorAll<HTMLElement>(".molat-table-menu-content ui-menu-item")];
    const open = async () => {
      void menu.api.open();
      await settle();
    };
    const choose = async (command: string) => {
      menu.dispatchEvent(new CustomEvent("action", { detail: { value: command } }));
      await settle();
    };
    return { root, surface, element, menu, tools, items, open, choose };
  }

  test("shows only while the selection is in a table cell, and not in the caption or outside", async () => {
    const controller = tableEditor();
    controller.select(caret("above", 0));
    const { tools } = await mountMenu(controller);
    expect(tools.hidden).toBe(true);
    controller.select(caret("p11", 0));
    await settle();
    expect(tools.hidden).toBe(false);
    controller.select({ kind: "blocks", blockIds: ["x01", "x02"] });
    await settle();
    expect(tools.hidden).toBe(false);
    controller.select(caret("above", 0));
    await settle();
    expect(tools.hidden).toBe(true);
  });

  test("shows once the table can be measured, when the first layout can't (#471)", async () => {
    const controller = tableEditor();
    placeTable(controller);
    const measure = controller.rectOf;
    let isDrawn = false;
    controller.rectOf = (target) => {
      if (target === "t" && !isDrawn) {
        isDrawn = true;
        return null;
      }
      return measure(target);
    };
    const root = await mount(`<molat-table-menu></molat-table-menu>`, controller);
    expect(isDrawn).toBe(true);
    expect(root.querySelector<HTMLElement>(".molat-table-tools")!.hidden).toBe(false);
    expect(document.querySelectorAll(".molat-column-handle")).toHaveLength(3);
  });

  test("lays out once per change, measuring the table once (#471)", async () => {
    const controller = tableEditor();
    await mountMenu(controller);
    const measure = controller.rectOf;
    const measured: string[] = [];
    controller.rectOf = (target) => {
      if (typeof target === "string") measured.push(target);
      return measure(target);
    };
    controller.select(caret("p12", 0));
    await settle();
    expect(measured.filter((id) => id === "t")).toEqual(["t"]);
  });

  test("lists every table action, in groups", async () => {
    const controller = tableEditor();
    const { items } = await mountMenu(controller);
    expect(items().map((item) => item.getAttribute("value"))).toEqual(tableMenuItems.map((item) => item.command));
    expect(items().map((item) => item.textContent)).toEqual([
      "Insert row above",
      "Insert row below",
      "Insert column left",
      "Insert column right",
      "Delete row",
      "Delete column",
      "Merge cells",
      "Split cell",
      "Header row",
      "Header column",
      "Add caption",
      "Delete table",
    ]);
  });

  test("the caption entry adds one, and removes the one there is", async () => {
    const controller = tableEditor();
    const { items, open, choose } = await mountMenu(controller);
    const entry = () => items().find((item) => item.getAttribute("value") === "toggleCaption")!;
    await open();
    expect(entry().textContent).toBe("Add caption");
    await choose("toggleCaption");
    const caption = () => tableOf(controller).children!.find((child) => child.type === "table_caption");
    expect(controller.selection).toMatchObject({ kind: "text", head: { blockId: caption()!.id } });

    controller.apply({ ops: [], actor: controller.actor, selectionAfter: caret("p11", 0) });
    await settle();
    await open();
    expect(entry().textContent).toBe("Remove caption");
    await choose("toggleCaption");
    expect(caption()).toBeUndefined();
  });

  test("each item is enabled exactly when controller.can() says so", async () => {
    const controller = tableEditor();
    const { items, open, menu } = await mountMenu(controller);
    await open();
    for (const item of items()) {
      expect(item.hasAttribute("disabled"), item.getAttribute("value")!).toBe(!controller.can(item.getAttribute("value")!));
    }
    expect(items().find((item) => item.getAttribute("value") === "insertRowAfter")!.hasAttribute("disabled")).toBe(false);

    // Refused commands disable their items, and a pair of cells enables Merge cells.
    controller.refused.add("deleteColumn");
    controller.select({ kind: "blocks", blockIds: ["x11", "x12"] });
    await settle();
    expect(items().find((item) => item.getAttribute("value") === "deleteColumn")!.hasAttribute("disabled")).toBe(true);
    expect(items().find((item) => item.getAttribute("value") === "mergeCells")!.hasAttribute("disabled")).toBe(false);
    for (const item of items()) {
      expect(item.hasAttribute("disabled"), item.getAttribute("value")!).toBe(!controller.can(item.getAttribute("value")!));
    }
    menu.api.close();
  });

  test.each(tableMenuItems.map((item) => item.command))("%s runs that command as one undo step", async (command) => {
    const controller = tableEditor();
    const { choose } = await mountMenu(controller);
    if (command === "mergeCells") controller.select({ kind: "blocks", blockIds: ["x11", "x12"] });
    if (command === "splitCell") {
      controller.run("mergeCells", { cellIds: ["x11", "x12"] });
      controller.select(caret("p11", 0));
    }
    await settle();
    const before = summary(controller);
    const runsBefore = controller.runs.length;

    await choose(command);
    expect(controller.runs.slice(runsBefore)).toEqual([{ command, args: {} }]);
    expect(summary(controller)).not.toEqual(before);

    controller.run("undo");
    expect(summary(controller)).toEqual(before);
  });

  test("an item the controller refuses doesn't run", async () => {
    const controller = tableEditor();
    const { choose } = await mountMenu(controller);
    controller.refused.add("deleteRow");
    await choose("deleteRow");
    expect(controller.runs.filter((run) => run.command === "deleteRow")).toEqual([]);
  });

  test("Alt+F10 opens the menu while the caret is in a table, and does nothing elsewhere", async () => {
    const controller = tableEditor();
    controller.select(caret("above", 0));
    const { surface, menu } = await mountMenu(controller);
    surface.focus();
    const outside = new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true });
    surface.dispatchEvent(outside);
    expect(outside.defaultPrevented).toBe(false);
    expect(menu.open).toBe(false);

    controller.select(caret("p11", 0));
    await settle();
    const inside = new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true });
    surface.dispatchEvent(inside);
    await settle();
    expect(inside.defaultPrevented).toBe(true);
    expect(menu.open).toBe(true);
  });

  test("Alt+F10 opens the menu before the next frame has drawn its button", async () => {
    const controller = tableEditor();
    controller.select(caret("above", 0));
    const { surface, menu } = await mountMenu(controller);
    surface.focus();
    controller.select(caret("p11", 0));
    surface.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", altKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(menu.open).toBe(true);
  });

  describe("column handles", () => {
    const handles = () => [...document.querySelectorAll<HTMLElement>(".molat-column-handle")];
    const pointer = (type: string, clientX: number) => new PointerEvent(type, { bubbles: true, cancelable: true, clientX, button: 0, pointerId: 1 });
    const widthRuns = (controller: TestEditor) => controller.runs.filter((run) => run.command === "setColumnWidth");

    test("each column has a handle on its right edge, as tall as the table", async () => {
      const controller = tableEditor();
      await mountMenu(controller);
      expect(handles()).toHaveLength(3);
      expect(handles().map((handle) => handle.style.left)).toEqual(["95.5px", "195.5px", "295.5px"]);
      expect(handles()[0]!.style.top).toBe("100px");
      expect(handles()[0]!.style.height).toBe("90px");
    });

    test("dragging previews without a transaction, then sets the width in one undo step", async () => {
      const controller = tableEditor();
      await mountMenu(controller);
      const doc = controller.doc;
      const [first] = handles();
      first!.dispatchEvent(pointer("pointerdown", 100));
      first!.dispatchEvent(pointer("pointermove", 120));
      first!.dispatchEvent(pointer("pointermove", 140));
      expect(first!.hasAttribute("data-dragging")).toBe(true);
      expect(controller.doc).toBe(doc);
      expect(widthRuns(controller)).toEqual([]);

      first!.dispatchEvent(pointer("pointerup", 140));
      await settle();
      expect(widthRuns(controller)).toEqual([{ command: "setColumnWidth", args: { width: 140, cellId: "x00" } }]);
      expect(columnWidth(controller, "c0")).toBe(140);
      expect(columnWidth(controller, "c1") ?? null).toBeNull();
      expect(first!.hasAttribute("data-dragging")).toBe(false);

      // One drag, one undo step: a single undo leaves nothing more to undo.
      controller.run("undo");
      expect(columnWidth(controller, "c0") ?? null).toBeNull();
      expect(controller.can("undo")).toBe(false);
    });

    test("a column can't be dragged narrower than the minimum", async () => {
      const controller = tableEditor();
      await mountMenu(controller);
      const second = handles()[1]!;
      second.dispatchEvent(pointer("pointerdown", 200));
      second.dispatchEvent(pointer("pointermove", -500));
      second.dispatchEvent(pointer("pointerup", -500));
      await settle();
      expect(columnWidth(controller, "c1")).toBe(MIN_COLUMN_WIDTH);
    });

    test("Escape cancels the drag and changes nothing", async () => {
      const controller = tableEditor();
      await mountMenu(controller);
      const first = handles()[0]!;
      first.dispatchEvent(pointer("pointerdown", 100));
      first.dispatchEvent(pointer("pointermove", 180));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      first.dispatchEvent(pointer("pointerup", 180));
      await settle();
      expect(widthRuns(controller)).toEqual([]);
      expect(first.hasAttribute("data-dragging")).toBe(false);
    });

    test("Escape that cancels a drag doesn't reach the editor; without a drag it does (#471)", async () => {
      const controller = tableEditor();
      const { surface } = await mountMenu(controller);
      const heard: string[] = [];
      surface.addEventListener("keydown", (event) => heard.push(event.key));
      const first = handles()[0]!;
      first.dispatchEvent(pointer("pointerdown", 100));
      first.dispatchEvent(pointer("pointermove", 180));
      const during = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      surface.dispatchEvent(during);
      expect(during.defaultPrevented).toBe(true);
      expect(heard).toEqual([]);
      expect(first.hasAttribute("data-dragging")).toBe(false);
      expect(controller.selection).toEqual(caret("p11", 0));

      const after = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      surface.dispatchEvent(after);
      expect(heard).toEqual(["Escape"]);
      expect(after.defaultPrevented).toBe(false);
    });

    test("columns whose edge is scrolled out of the table's box get no handle (#471)", async () => {
      const controller = tableEditor();
      await mountMenu(controller);
      // The table's box shows x 50..200 of the 300-pixel-wide table, scrolled.
      const measure = controller.rectOf;
      controller.rectOf = (target) => (target === "t" ? { x: 50, y: 100, width: 150, height: 90 } : measure(target));
      window.dispatchEvent(new Event("resize"));
      await settle();
      expect(handles().map((handle) => handle.dataset.cellId)).toEqual(["x00", "x01"]);
      controller.rectOf = (target) => (target === "t" ? { x: 150, y: 100, width: 150, height: 90 } : measure(target));
      window.dispatchEvent(new Event("resize"));
      await settle();
      expect(handles().map((handle) => handle.dataset.cellId)).toEqual(["x01", "x02"]);
    });

    test("a click without moving sets nothing", async () => {
      const controller = tableEditor();
      await mountMenu(controller);
      const first = handles()[0]!;
      first.dispatchEvent(pointer("pointerdown", 100));
      first.dispatchEvent(pointer("pointerup", 100));
      await settle();
      expect(widthRuns(controller)).toEqual([]);
    });

    test("double-clicking a handle resets the column to automatic width", async () => {
      const controller = tableEditor();
      await mountMenu(controller);
      controller.run("setColumnWidth", { width: 180, cellId: "x01" });
      expect(columnWidth(controller, "c1")).toBe(180);
      handles()[1]!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      await settle();
      expect(controller.runs.at(-1)).toEqual({ command: "setColumnWidth", args: { width: null, cellId: "x01" } });
      expect(columnWidth(controller, "c1") ?? null).toBeNull();
    });

    test("there are no handles outside a table", async () => {
      const controller = tableEditor();
      controller.select(caret("above", 0));
      await mountMenu(controller);
      expect(handles()).toEqual([]);
    });
  });
});
