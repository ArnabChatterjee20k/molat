// @vitest-environment happy-dom
import { createEditor, MAX_TABLE_COLUMNS } from "@molat/engine";
import type { Block, Doc, Editor, Selection } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { mountView, renderReadOnly, type EditorView, type Keymap } from "../src/index.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });

/** A cell "x" holding paragraph "px" with text "x". Spans as in "x/c2r2". */
function cell(spec: string, column: string | null, type = "table_cell"): Block {
  const [label, spans = ""] = spec.split("/");
  const attrs: Record<string, string | number> = {};
  if (column !== null) attrs.column = column;
  const colspan = Number(/c(\d+)/.exec(spans)?.[1] ?? 1);
  const rowspan = Number(/r(\d+)/.exec(spans)?.[1] ?? 1);
  if (colspan > 1) attrs.colspan = colspan;
  if (rowspan > 1) attrs.rowspan = rowspan;
  return { id: label!, type, ...(Object.keys(attrs).length ? { attrs } : {}), children: [paragraph(`p${label}`, label)] };
}

/** A table "t" with columns c0… and rows r0… of cells given by spec and column index. */
function table(columns: number, rows: (readonly [string, number])[][], extra: Block[] = []): Block {
  return {
    id: "t",
    type: "table",
    children: [
      ...extra,
      ...Array.from({ length: columns }, (_, c): Block => ({ id: `c${c}`, type: "table_column" })),
      ...rows.map((row, r): Block => ({ id: `r${r}`, type: "table_row", children: row.map(([spec, c]) => cell(spec, `c${c}`)) })),
    ],
  };
}

const grid2x2 = () => table(2, [[["a", 0], ["b", 1]], [["c", 0], ["d", 1]]]);
const docWith = (t: Block): Doc => ({ blocks: [paragraph("above", "above"), t, paragraph("below", "below")] });

function mount(doc: Doc, selection?: Selection, keymap?: Keymap) {
  const editor = createEditor({ doc, actor: { kind: "user", id: "local" } });
  if (selection) editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: selection, addToHistory: false });
  const el = document.createElement("div");
  document.body.append(el);
  view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, ...(keymap ? { keymap } : {}) });
  el.focus();
  view.focus();
  return { el, editor, view };
}

const caret = (blockId: string, offset = 0): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

/** Each row's cells as rendered: "a" for a cell with that text, "a:2x1" with colspan × rowspan, "_" or "_:2" for a gap. Hidden cells are left out. */
function rendered(el: HTMLElement, id = "t"): string[] {
  const t = el.querySelector(`[data-block-id="${id}"] > table`)!;
  return [...t.querySelectorAll(":scope > tbody > tr")].map((tr) =>
    [...tr.children]
      .filter((td) => !(td as HTMLElement).hidden)
      .map((td) => {
        const c = td as HTMLTableCellElement;
        const label = c.hasAttribute("data-molat-gap") ? "_" : (c.textContent ?? "");
        const spans = c.colSpan > 1 || c.rowSpan > 1 ? (label === "_" ? `:${c.colSpan}` : `:${c.colSpan}x${c.rowSpan}`) : "";
        return label + spans;
      })
      .join(" "),
  );
}

function key(el: HTMLElement, keyName: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event;
}

describe("table rendering", () => {
  it("renders a real table: caption first, columns in a colgroup with widths, rows of td and th with scope", () => {
    const t = table(2, [[["h1", 0], ["h2", 1]], [["a", 0], ["b", 1]]], [{ id: "cap", type: "table_caption", content: [{ text: "Sales" }] }]);
    const children = t.children!.map((child): Block => {
      if (child.id === "c1") return { ...child, attrs: { width: 120, align: "right" } };
      if (child.id === "r0") return { ...child, attrs: { header: true }, children: child.children!.map((c) => ({ ...c, type: "table_header" })) };
      return child;
    });
    const { el } = mount(docWith({ ...t, children }));
    const wrapper = el.querySelector('[data-block-id="t"]')!;
    expect(wrapper.className).toContain("molat-table");
    const tableEl = wrapper.querySelector(":scope > table")!;
    expect([...tableEl.children].map((child) => child.tagName)).toEqual(["CAPTION", "COLGROUP", "TBODY"]);
    expect(tableEl.querySelector("caption")!.textContent).toBe("Sales");
    const cols = [...tableEl.querySelectorAll("colgroup > col")] as HTMLElement[];
    expect(cols.map((col) => col.getAttribute("data-block-id"))).toEqual(["c0", "c1"]);
    expect(cols[1]!.style.width).toBe("120px");
    expect([...tableEl.querySelectorAll("tr")].map((tr) => [...tr.children].map((c) => c.tagName).join(" "))).toEqual(["TH TH", "TD TD"]);
    expect(tableEl.querySelector('[data-block-id="h1"]')!.getAttribute("scope")).toBe("col");
    expect((tableEl.querySelector('[data-block-id="b"]') as HTMLElement).style.textAlign).toBe("right");
    expect(rendered(el)).toEqual(["h1 h2", "a b"]);
  });

  it("draws every cell of a header row or header column as a header, whatever its type, and back when that is turned off", () => {
    const { el, editor } = mount(docWith(grid2x2()), caret("pa"));
    const cells = () => [...el.querySelectorAll("tr")].map((tr) => [...tr.children].map((c) => `${c.tagName}${c.getAttribute("scope") ? `:${c.getAttribute("scope")}` : ""}`).join(" "));
    expect(cells()).toEqual(["TD TD", "TD TD"]);
    const paragraphEl = el.querySelector('[data-block-id="pa"]');

    expect(editor.run("toggleHeaderRow").ok).toBe(true);
    expect(cells()).toEqual(["TH:col TH:col", "TD TD"]);
    // What the cell holds is moved, not drawn again.
    expect(el.querySelector('[data-block-id="pa"]')).toBe(paragraphEl);
    expect(el.querySelector('[data-block-id="a"]')!.getAttribute("data-type")).toBe("table_cell");

    expect(editor.run("insertColumnAfter").ok).toBe(true);
    expect(cells()).toEqual(["TH:col TH:col TH:col", "TD TD TD"]);
    expect(editor.run("undo").ok).toBe(true);

    expect(editor.run("toggleHeaderColumn", { cellId: "a" }).ok).toBe(true);
    expect(cells()).toEqual(["TH:col TH:col", "TH:row TD"]);
    expect(editor.run("toggleHeaderRow", { cellId: "a" }).ok).toBe(true);
    expect(cells()).toEqual(["TH:row TD", "TH:row TD"]);
    expect(editor.run("toggleHeaderColumn", { cellId: "a" }).ok).toBe(true);
    expect(cells()).toEqual(["TD TD", "TD TD"]);
    expect(rendered(el)).toEqual(["a b", "c d"]);
  });

  it("typing in a cell still shows after the cell became a header", () => {
    const { el, editor } = mount(docWith(grid2x2()), caret("pa", 1));
    editor.run("toggleHeaderRow");
    editor.run("insertText", { text: "!" });
    expect(rendered(el)).toEqual(["a! b", "c d"]);
    editor.run("splitBlock");
    expect(el.querySelector('th[data-block-id="a"]')!.children.length).toBe(2);
  });

  it("draws merged cells with their spans, and cells in column order whatever their order in the row", () => {
    const t = table(3, [[["a/c2r2", 0], ["b", 2]], [["d", 2]], [["f", 2], ["e", 0], ["g", 1]]]);
    const { el } = mount(docWith(t));
    expect(rendered(el)).toEqual(["a:2x2 b", "d", "e g f"]);
  });

  it("draws one placeholder per run of empty slots, and hides cells the grid doesn't show", () => {
    // Row 1 lost its cells for c1 and c2 (a row inserted while columns were); row 0 has a cell of a deleted column.
    const t = table(3, [[["a", 0], ["b", 1], ["c", 2]], [["d", 0]]]);
    const orphan = cell("o", "gone");
    const children = t.children!.map((child) => (child.id === "r0" ? { ...child, children: [...child.children!, orphan] } : child));
    const { el } = mount(docWith({ ...t, children }));
    expect(rendered(el)).toEqual(["a b c", "d _:2"]);
    const hidden = el.querySelector('[data-block-id="o"]') as HTMLElement;
    expect(hidden.hidden).toBe(true);
    expect(el.querySelector("[data-molat-gap]")!.getAttribute("contenteditable")).toBe("false");
  });

  it("draws a table written without columns by position, with its spans", () => {
    const t: Block = { id: "t", type: "table", children: [
      { id: "r0", type: "table_row", children: [cell("a/r2", null), cell("b", null)] },
      { id: "r1", type: "table_row", children: [cell("c", null)] },
    ] };
    const { el } = mount(docWith(t));
    expect(rendered(el)).toEqual(["a:1x2 b", "c"]);
  });

  it("follows commands and re-lays rows that didn't change when a span above them did", () => {
    const { el, editor } = mount(docWith(grid2x2()), caret("pa"));
    expect(editor.run("insertColumnAfter").ok).toBe(true);
    expect(rendered(el)).toEqual(["a  b", "c  d"]);
    // Another actor grows a down into the row below: d is covered, so it is hidden, and nothing else in row 1 is rebuilt.
    const rowBefore = el.querySelector('[data-block-id="r1"]');
    const cellC = el.querySelector('[data-block-id="c"]');
    const doc = editor.doc;
    const a = doc.blocks[1]!.children!.find((child) => child.id === "r0")!.children![0]!;
    editor.apply({ ops: [{ type: "set_block", blockId: "a", attrs: { ...a.attrs, rowspan: 2 } }], actor: { kind: "user", id: "peer" }, addToHistory: false });
    expect(rendered(el)).toEqual(["a:1x2  b", " d"]);
    expect((el.querySelector('[data-block-id="c"]') as HTMLElement).hidden).toBe(true);
    expect(el.querySelector('[data-block-id="r1"]')).toBe(rowBefore);
    expect(el.querySelector('[data-block-id="c"]')).toBe(cellC);
  });

  it("lays tables out the same way when read-only", () => {
    const el = document.createElement("div");
    document.body.append(el);
    renderReadOnly(el).update(docWith(table(2, [[["a/c2", 0]], [["b", 0]]])).blocks);
    expect(rendered(el)).toEqual(["a:2x1", "b _"]);
  });

  it("stays bounded on hostile tables: huge spans are clipped, wide gaps are one placeholder, an unreadable grid has no spans", () => {
    const columns = Array.from({ length: MAX_TABLE_COLUMNS }, (_, c): Block => ({ id: `c${c}`, type: "table_column" }));
    // 300 rows of one cell each in a 1000-column table: 299,700 empty slots.
    const gappy: Block = { id: "t", type: "table", children: [...columns, ...Array.from({ length: 300 }, (_, r): Block => ({ id: `r${r}`, type: "table_row", children: [cell(`x${r}`, "c0")] }))] };
    const spans: Block = { id: "t", type: "table", children: [{ id: "c0", type: "table_column" }, { id: "r0", type: "table_row", children: [{ ...cell("x", "c0"), attrs: { column: "c0", colspan: 1e9, rowspan: 1e9 } }] }] };
    // One column too many: tableGrid refuses it, so cells are drawn plainly.
    const tooWide: Block = { id: "t", type: "table", children: [...columns, { id: "extra", type: "table_column" }, { id: "r0", type: "table_row", children: [{ ...cell("x", "c0"), attrs: { column: "c0", colspan: 50 } }, cell("y", "c1")] }] };
    for (const [t, cells] of [[gappy, 600], [spans, 1], [tooWide, 2]] as const) {
      const el = document.createElement("div");
      document.body.append(el);
      const readOnly = renderReadOnly(el);
      readOnly.update(docWith(t).blocks);
      let ms = Infinity;
      for (let run = 0; run < 3; run++) {
        readOnly.clear();
        const start = performance.now();
        readOnly.update(docWith(t).blocks);
        ms = Math.min(ms, performance.now() - start);
      }
      expect(ms).toBeLessThan(timeBudgetMs());
      expect(el.querySelectorAll("td").length).toBe(cells);
      for (const td of el.querySelectorAll("td")) expect((td as HTMLTableCellElement).colSpan).toBeLessThanOrEqual(MAX_TABLE_COLUMNS);
      el.remove();
    }
  });
});

describe("an empty slot", () => {
  /** Row 0 lacks its cells for c1 and c2. */
  const gappy = () => docWith(table(3, [[["a", 0]], [["d", 0], ["e", 1], ["f", 2]]]));
  const press = (el: HTMLElement) => {
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
    el.querySelector("[data-molat-gap]")!.dispatchEvent(event);
    return event;
  };

  it("becomes a cell to type in when pressed", () => {
    const { el, editor } = mount(gappy(), caret("above"));
    expect(press(el).defaultPrevented).toBe(true);
    editor.run("insertText", { text: "new" });
    expect(rendered(el)).toEqual(["a new _", "d e f"]);
  });

  it("becomes a cell when Tab or Shift+Tab comes to it", () => {
    const { el, editor } = mount(gappy(), caret("pa"));
    key(el, "Tab");
    editor.run("insertText", { text: "1" });
    expect(rendered(el)).toEqual(["a 1 _", "d e f"]);
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: caret("pd") });
    key(el, "Tab", { shiftKey: true });
    editor.run("insertText", { text: "2" });
    expect(rendered(el)).toEqual(["a 1 2", "d e f"]);
  });

  it("stays as it is while reading, and is passed over by Tab in suggestion mode", () => {
    const { el, editor, view } = mount(gappy(), caret("pa"));
    view.setReadOnly(true);
    expect(press(el).defaultPrevented).toBe(false);
    view.setReadOnly(false);
    editor.run("setSuggesting", { on: true });
    key(el, "Tab");
    expect(editor.selection).toMatchObject({ kind: "text", head: { blockId: "pd" } });
    expect(rendered(el)).toEqual(["a _:2", "d e f"]);
  });
});

describe("table keyboard", () => {
  const selectionOf = (editor: Editor) => editor.selection;

  it("Tab and Shift+Tab move to the next and previous cell, selecting its text, across rows", () => {
    const { el, editor } = mount(docWith(grid2x2()), caret("pa", 1));
    expect(key(el, "Tab").defaultPrevented).toBe(true);
    expect(selectionOf(editor)).toEqual({ kind: "text", anchor: { blockId: "pb", offset: 0 }, head: { blockId: "pb", offset: 1 } });
    key(el, "Tab");
    expect(selectionOf(editor)).toEqual({ kind: "text", anchor: { blockId: "pc", offset: 0 }, head: { blockId: "pc", offset: 1 } });
    key(el, "Tab", { shiftKey: true });
    key(el, "Tab", { shiftKey: true });
    expect(selectionOf(editor)).toEqual({ kind: "text", anchor: { blockId: "pa", offset: 0 }, head: { blockId: "pa", offset: 1 } });
  });

  it("Tab in the last cell adds a row and goes to its first cell", () => {
    const { el, editor } = mount(docWith(grid2x2()), caret("pd", 1));
    expect(key(el, "Tab").defaultPrevented).toBe(true);
    expect(rendered(el)).toEqual(["a b", "c d", " "]);
    const sel = selectionOf(editor);
    const newRow = el.querySelectorAll("tr")[2]!;
    expect(sel.kind === "text" && newRow.children[0]!.contains(el.querySelector(`[data-block-id="${sel.head.blockId}"]`))).toBe(true);
  });

  it("Shift+Tab in the first cell goes to the caption, else leaves the key to the browser", () => {
    const captioned = table(2, [[["a", 0], ["b", 1]]], [{ id: "cap", type: "table_caption", content: [{ text: "Sales" }] }]);
    const { el, editor } = mount(docWith(captioned), caret("pa"));
    key(el, "Tab", { shiftKey: true });
    expect(selectionOf(editor)).toEqual({ kind: "text", anchor: { blockId: "cap", offset: 0 }, head: { blockId: "cap", offset: 5 } });
    expect(key(el, "Tab", { shiftKey: true }).defaultPrevented).toBe(false);
    key(el, "Tab");
    expect(selectionOf(editor)).toEqual({ kind: "text", anchor: { blockId: "pa", offset: 0 }, head: { blockId: "pa", offset: 1 } });
    view!.destroy();
    document.body.replaceChildren();
    const plain = mount(docWith(grid2x2()), caret("pa"));
    expect(key(plain.el, "Tab", { shiftKey: true }).defaultPrevented).toBe(false);
  });

  it("Tab in a list inside a cell indents the item", () => {
    const t = grid2x2();
    const list: Block = { id: "ul", type: "bullet_list", children: [
      { id: "li1", type: "list_item", children: [paragraph("one", "one")] },
      { id: "li2", type: "list_item", children: [paragraph("two", "two")] },
    ] };
    const children = t.children!.map((child) => (child.id === "r0" ? { ...child, children: [{ ...child.children![0]!, children: [list] }, child.children![1]!] } : child));
    const { el, editor } = mount(docWith({ ...t, children }), caret("two"));
    key(el, "Tab");
    expect(JSON.stringify(editor.doc)).toContain('"li1","type":"list_item","children":[{"id":"one"');
    expect(selectionOf(editor)).toEqual(caret("two"));
  });

  it("Mod+A in a cell selects the cell's text; again, the whole document", () => {
    const { el, editor } = mount(docWith(grid2x2()), caret("pb", 1));
    expect(key(el, "a", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(selectionOf(editor)).toEqual({ kind: "text", anchor: { blockId: "pb", offset: 0 }, head: { blockId: "pb", offset: 1 } });
    key(el, "a", { ctrlKey: true });
    expect(selectionOf(editor)).toEqual({ kind: "text", anchor: { blockId: "above", offset: 0 }, head: { blockId: "below", offset: 5 } });
  });

  it("Tab, Shift+Tab and the arrows reach a cell holding only an image or a rule, and move on past it", () => {
    const t = grid2x2();
    const image: Block = { id: "img", type: "image", attrs: { src: "https://example.com/a.png" } };
    const rule: Block = { id: "hr", type: "horizontal_rule" };
    const children = t.children!.map((child) => {
      if (child.id === "r0") return { ...child, children: [child.children![0]!, { ...child.children![1]!, children: [image] }] };
      if (child.id === "r1") return { ...child, children: [child.children![0]!, { ...child.children![1]!, children: [rule] }] };
      return child;
    });
    const { el, editor } = mount(docWith({ ...t, children }), caret("pa", 1));
    expect(key(el, "Tab").defaultPrevented).toBe(true);
    expect(selectionOf(editor)).toEqual({ kind: "blocks", blockIds: ["img"] });
    key(el, "Tab");
    expect(selectionOf(editor)).toEqual({ kind: "text", anchor: { blockId: "pc", offset: 0 }, head: { blockId: "pc", offset: 1 } });
    key(el, "Tab", { shiftKey: true });
    expect(selectionOf(editor)).toEqual({ kind: "blocks", blockIds: ["img"] });
    key(el, "Tab", { shiftKey: true });
    expect(selectionOf(editor)).toEqual({ kind: "text", anchor: { blockId: "pa", offset: 0 }, head: { blockId: "pa", offset: 1 } });
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("pa", 1), addToHistory: false });
    expect(key(el, "ArrowRight").defaultPrevented).toBe(true);
    expect(selectionOf(editor)).toEqual({ kind: "blocks", blockIds: ["img"] });
    expect(key(el, "ArrowRight").defaultPrevented).toBe(true);
    expect(selectionOf(editor)).toEqual(caret("pc", 0));
    key(el, "ArrowLeft");
    expect(selectionOf(editor)).toEqual({ kind: "blocks", blockIds: ["img"] });
    key(el, "ArrowLeft");
    expect(selectionOf(editor)).toEqual(caret("pa", 1));
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("pc", 1), addToHistory: false });
    key(el, "Tab");
    expect(selectionOf(editor)).toEqual({ kind: "blocks", blockIds: ["hr"] });
    // Up and Down from there go to the cell above or below, and out of the table.
    expect(key(el, "ArrowUp").defaultPrevented).toBe(true);
    expect(selectionOf(editor)).toEqual({ kind: "blocks", blockIds: ["img"] });
    key(el, "ArrowUp");
    expect(selectionOf(editor)).toEqual(caret("above", 5));
  });

  it("Escape selects the cell the caret is in; with a popup open, or outside a cell, it is left alone", () => {
    const { el, editor } = mount(docWith(grid2x2()), caret("pb", 1));
    expect(key(el, "Escape").defaultPrevented).toBe(true);
    expect(selectionOf(editor)).toEqual({ kind: "blocks", blockIds: ["b"] });
    expect(el.querySelector('[data-block-id="b"]')!.classList.contains("molat-selected")).toBe(true);
    // From the selected cell an arrow goes back into its text, and Shift+arrow grows the selection.
    key(el, "ArrowDown", { shiftKey: true });
    expect(selectionOf(editor)).toEqual({ kind: "blocks", blockIds: ["b", "d"] });
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("pa", 1), addToHistory: false });
    // The popup's owner may be an ancestor of the text box, as <molat-editor> is for the slash menu.
    const owner = el.parentElement!;
    owner.setAttribute("aria-controls", "menu");
    expect(key(el, "Escape").defaultPrevented).toBe(false);
    expect(selectionOf(editor)).toEqual(caret("pa", 1));
    owner.setAttribute("aria-expanded", "false");
    expect(key(el, "Escape").defaultPrevented).toBe(true);
    owner.removeAttribute("aria-expanded");
    owner.removeAttribute("aria-controls");
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("pa", 1), addToHistory: false });
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("above", 1), addToHistory: false });
    expect(key(el, "Escape").defaultPrevented).toBe(false);
  });

  it("Enter splits the paragraph inside the cell; Backspace at a cell's start stays in the cell", () => {
    const { el, editor } = mount(docWith(grid2x2()), caret("pb", 1));
    el.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertParagraph", bubbles: true, cancelable: true }));
    expect(rendered(el)).toEqual(["a b", "c d"]);
    const cellB = editor.doc.blocks[1]!.children!.find((child) => child.id === "r0")!.children![1]!;
    expect(cellB.children!.length).toBe(2);
    expect(selectionOf(editor)).toEqual(caret(cellB.children![1]!.id, 0));
    // Backspace at the start of the new paragraph joins it back; again, at the cell's start, nothing leaves the cell.
    el.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
    expect(selectionOf(editor)).toEqual(caret("pb", 1));
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("pb", 0), addToHistory: false });
    const before = JSON.stringify(editor.doc);
    el.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
    expect(JSON.stringify(editor.doc)).toBe(before);
    expect(rendered(el)).toEqual(["a b", "c d"]);
  });

  it("an app's own Tab binding wins over moving between cells", () => {
    const { el, editor } = mount(docWith(grid2x2()), caret("pa"), { Tab: { command: "insertText", args: { text: "!" } } });
    key(el, "Tab");
    expect(el.querySelector('[data-block-id="pa"]')!.textContent).toBe("!a");
    expect(selectionOf(editor)).toEqual(caret("pa", 1));
  });
});

describe("cell selection", () => {
  function selectDOM(el: HTMLElement, fromId: string, fromOffset: number, toId: string, toOffset: number) {
    const from = el.querySelector(`[data-block-id="${fromId}"]`)!.firstChild!;
    const to = el.querySelector(`[data-block-id="${toId}"]`)!.firstChild!;
    document.getSelection()!.setBaseAndExtent(from, fromOffset, to, toOffset);
  }

  it("a range from one cell into another reads as the cells of the rectangle between them", () => {
    const { el } = mount(docWith(table(3, [[["a", 0], ["b", 1], ["c", 2]], [["d", 0], ["e", 1], ["f", 2]]])));
    selectDOM(el, "pb", 0, "pf", 1);
    expect(view!.selectionFromDOM()).toEqual({ kind: "blocks", blockIds: ["b", "c", "e", "f"] });
    selectDOM(el, "pa", 0, "pa", 1);
    expect(view!.selectionFromDOM()).toEqual({ kind: "text", anchor: { blockId: "pa", offset: 0 }, head: { blockId: "pa", offset: 1 } });
    selectDOM(el, "pb", 1, "below", 2);
    expect(view!.selectionFromDOM()?.kind).toBe("text");
  });

  it("grows the rectangle over merged cells it cuts", () => {
    const { el } = mount(docWith(table(3, [[["a", 0], ["b/c2", 1]], [["d", 0], ["e", 1], ["f", 2]]])));
    selectDOM(el, "pd", 0, "pe", 1);
    expect(view!.selectionFromDOM()).toEqual({ kind: "blocks", blockIds: ["d", "e"] });
    selectDOM(el, "pa", 0, "pe", 1);
    expect(view!.selectionFromDOM()).toEqual({ kind: "blocks", blockIds: ["a", "b", "d", "e", "f"] });
  });

  it("reads Firefox's cell selection, one range per cell, as the rectangle around those cells", () => {
    const { el } = mount(docWith(table(3, [[["a", 0], ["b/c2", 1]], [["d", 0], ["e", 1], ["f", 2]]])));
    const around = (id: string) => {
      const td = el.querySelector(`[data-block-id="${id}"]`)!;
      const range = document.createRange();
      range.selectNode(td);
      return range;
    };
    const ranges = ["a", "b", "d", "e"].map(around);
    const real = document.getSelection.bind(document);
    const fake = {
      rangeCount: ranges.length,
      getRangeAt: (i: number) => ranges[i]!,
      anchorNode: ranges[0]!.startContainer,
      anchorOffset: ranges[0]!.startOffset,
      focusNode: ranges[3]!.startContainer,
      focusOffset: ranges[3]!.endOffset,
      isCollapsed: false,
    } as unknown as globalThis.Selection;
    document.getSelection = () => fake;
    try {
      // b spans into column 2, so the rectangle takes f too.
      expect(view!.selectionFromDOM()).toEqual({ kind: "blocks", blockIds: ["a", "b", "d", "e", "f"] });
      ranges.splice(1, 3, around("pa"));
      (fake as { rangeCount: number }).rangeCount = 2;
      expect(view!.selectionFromDOM()).toEqual({ kind: "blocks", blockIds: ["a"] });
    } finally {
      document.getSelection = real;
    }
  });

  it("marks selected cells, which the engine's commands act on", () => {
    const { el, editor } = mount(docWith(grid2x2()));
    selectDOM(el, "pa", 0, "pc", 1);
    document.dispatchEvent(new Event("selectionchange"));
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["a", "c"] });
    expect(el.classList.contains("molat-cells-selected")).toBe(true);
    expect([...el.querySelectorAll(".molat-selected")].map((td) => td.getAttribute("data-block-id"))).toEqual(["a", "c"]);
    expect(editor.run("deleteSelection").ok).toBe(true);
    expect(rendered(el)).toEqual([" b", " d"]);
  });

  it("Shift+arrows grow a cell selection by a cell, and an arrow puts the caret in the cell reached last", () => {
    const { el, editor } = mount(docWith(grid2x2()));
    selectDOM(el, "pa", 0, "pb", 1);
    document.dispatchEvent(new Event("selectionchange"));
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["a", "b"] });
    expect(key(el, "ArrowDown", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["a", "b", "c", "d"] });
    key(el, "ArrowLeft", { shiftKey: true });
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["a", "c"] });
    // At the table's edge it stays.
    key(el, "ArrowLeft", { shiftKey: true });
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["a", "c"] });
    key(el, "ArrowRight");
    expect(editor.selection).toEqual(caret("pc", 1));
    expect(el.classList.contains("molat-cells-selected")).toBe(false);
  });

  it("Left and Right at a cell's edge go to the previous or next cell; elsewhere arrows are the browser's", () => {
    const captioned = table(2, [[["ab", 0], ["cd", 1]], [["ef", 0], ["gh", 1]]], [{ id: "cap", type: "table_caption", content: [{ text: "Cap" }] }]);
    const { el, editor } = mount(docWith(captioned), caret("pab", 1));
    expect(key(el, "ArrowRight").defaultPrevented).toBe(false);
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("pab", 2), addToHistory: false });
    expect(key(el, "ArrowRight").defaultPrevented).toBe(true);
    expect(editor.selection).toEqual(caret("pcd", 0));
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("pef", 0), addToHistory: false });
    key(el, "ArrowLeft");
    expect(editor.selection).toEqual(caret("pcd", 2));
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("pab", 0), addToHistory: false });
    key(el, "ArrowLeft");
    expect(editor.selection).toEqual(caret("cap", 3));
    key(el, "ArrowRight");
    expect(editor.selection).toEqual(caret("pab", 0));
    // Past the last cell, and before the caption, the caret leaves the table.
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("pgh", 2), addToHistory: false });
    key(el, "ArrowRight");
    expect(editor.selection).toEqual(caret("below", 0));
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("cap", 0), addToHistory: false });
    key(el, "ArrowLeft");
    expect(editor.selection).toEqual(caret("above", 5));
  });

  it("Left and Right swap in right-to-left text", () => {
    const { el, editor } = mount(docWith(grid2x2()), caret("pa", 1));
    el.style.direction = "rtl";
    // happy-dom doesn't inherit direction, so set it on the cell's paragraph too.
    (el.querySelector('[data-block-id="pa"]') as HTMLElement).style.direction = "rtl";
    expect(key(el, "ArrowLeft").defaultPrevented).toBe(true);
    expect(editor.selection).toEqual(caret("pb", 0));
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret("pa", 1), addToHistory: false });
    expect(key(el, "ArrowRight").defaultPrevented).toBe(false);
  });

  it("Up and Down go to the cell above or below, and out of the table past its first or last row", () => {
    const { el, editor } = mount(docWith(table(3, [[["a", 0], ["b/c2", 1]], [["d", 0], ["e", 1], ["f", 2]]])), caret("pa", 1));
    const at = (id: string, offset: number) => editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: caret(id, offset), addToHistory: false });
    expect(key(el, "ArrowDown").defaultPrevented).toBe(true);
    expect(editor.selection).toEqual(caret("pd", 0));
    key(el, "ArrowUp");
    expect(editor.selection).toEqual(caret("pa", 1));
    at("pf", 0);
    key(el, "ArrowUp");
    expect(editor.selection).toEqual(caret("pb", 1));
    key(el, "ArrowUp");
    expect(editor.selection).toEqual(caret("above", 5));
    at("pe", 1);
    key(el, "ArrowDown");
    expect(editor.selection).toEqual(caret("below", 0));
  });
});
