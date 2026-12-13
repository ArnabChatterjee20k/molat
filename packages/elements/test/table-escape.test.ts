// @vitest-environment happy-dom
// Escape in a table cell closes an open slash menu first; it selects the cell only when no popup is open.
import { createEditor } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import "../src/index.ts";
import type { MolatEditor, MolatSlashMenu } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

afterEach(cleanup);

const cell = (id: string, column: string) => ({ id, type: "table_cell", attrs: { column }, children: [{ id: `p${id}`, type: "paragraph", content: [] }] });

describe("Escape in a table cell with a real slash menu", () => {
  test("closes the menu and leaves the caret in the cell", async () => {
    const editor = createEditor({
      doc: {
        blocks: [
          {
            id: "t",
            type: "table",
            children: [
              { id: "c0", type: "table_column" },
              { id: "c1", type: "table_column" },
              { id: "r0", type: "table_row", children: [cell("a", "c0"), cell("b", "c1")] },
            ],
          },
          { id: "after", type: "paragraph", content: [] },
        ],
      },
      selection: { kind: "text", anchor: { blockId: "pa", offset: 0 }, head: { blockId: "pa", offset: 0 } },
    });
    const root = document.createElement("div");
    root.innerHTML = `<molat-editor id="ed"></molat-editor><molat-slash-menu surface="ed"></molat-slash-menu>`;
    document.body.append(root);
    const element = root.querySelector<MolatEditor>("molat-editor")!;
    const menu = root.querySelector<MolatSlashMenu & { open: boolean }>("molat-slash-menu")!;
    const controller = Object.assign(Object.create(editor) as typeof editor, { focus: () => {} });
    element.controller = menu.controller = controller;
    await settle();
    const surface = element.querySelector<HTMLElement>(".molat-editor-surface")!;
    surface.tabIndex = 0;
    surface.focus();
    editor.run("insertText", { text: "/" });
    await settle();
    const trigger = root.querySelector<HTMLElement & { open: boolean }>("ui-trigger-menu")!;
    expect(trigger.open).toBe(true);
    // The menu marks the element it is attached to (<molat-editor>), not the inner text box.
    expect(element.hasAttribute("aria-controls") || surface.closest("[aria-controls]") !== null).toBe(true);
    const before = editor.selection;
    surface.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(trigger.open).toBe(false);
    expect(editor.selection).toEqual(before);
  });
});
