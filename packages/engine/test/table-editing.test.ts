import { describe, expect, it } from "vitest";
import { createState, findBlock, runCommand, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, EditorState, Point, Selection } from "../src/index.ts";
import { anchoredTable, docWith, expectWellFormed, layout, mustGrid } from "./table-doc.ts";

const user: Actor = { kind: "user", id: "u1" };

const at = (blockId: string, offset: number): Point => ({ blockId, offset });
const caretAt = (point: Point): Selection => ({ kind: "text", anchor: point, head: point });

function stateOf(doc: Doc, selection: Selection): EditorState {
  return createState({ doc, selection });
}

function run(state: EditorState, command: string, args?: Record<string, unknown>): EditorState {
  const result = runCommand(state, command, args, user);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  const valid = validateDoc(result.value.state.doc, result.value.state.schema);
  if (!valid.ok) throw new Error(valid.error.message);
  const table = findBlock(result.value.state.doc, "t");
  if (table) expectWellFormed(table);
  return result.value.state;
}

function refused(state: EditorState, command: string, args?: Record<string, unknown>): string | undefined {
  const result = runCommand(state, command, args, user);
  return result.ok ? undefined : result.error.code;
}

function textOf(doc: Doc, id: string): string | undefined {
  return findBlock(doc, id)?.content?.map((inline) => ("text" in inline ? inline.text : "")).join("");
}

/** A doc: "above", a 2 × 2 table of cells ab, cd / ef, gh, "below". Paragraph ids are p<label>. */
function grid(above = "above", below = "below"): Doc {
  const doc = docWith(anchoredTable([["ab", "cd"], ["ef", "gh"]]));
  return {
    blocks: [
      { id: "above", type: "paragraph", content: above ? [{ text: above }] : [] },
      doc.blocks[1]!,
      { id: "below", type: "paragraph", content: below ? [{ text: below }] : [] },
    ],
  };
}

function head(state: EditorState): Point {
  if (state.selection.kind !== "text") throw new Error("expected a text selection");
  return state.selection.head;
}

describe("joins stop at cell boundaries", () => {
  it("Delete at the end of a cell and Backspace at the start of one do nothing", () => {
    expect(refused(stateOf(grid(), caretAt(at("pab", 2))), "deleteForward")).toBe("command_not_applicable");
    expect(refused(stateOf(grid(), caretAt(at("pcd", 0))), "deleteBackward")).toBe("command_not_applicable");
    expect(refused(stateOf(grid(), caretAt(at("pgh", 2))), "joinForward")).toBe("command_not_applicable");
    expect(refused(stateOf(grid(), caretAt(at("pab", 0))), "joinBackward")).toBe("command_not_applicable");
  });

  it("still join blocks inside one cell", () => {
    const doc = grid();
    const table = doc.blocks[1]!;
    const row = table.children![2]!;
    const cell = row.children![0]!;
    const twoParagraphs: Block = { ...cell, children: [...cell.children!, { id: "more", type: "paragraph", content: [{ text: "zz" }] }] };
    const withTwo: Doc = { blocks: [doc.blocks[0]!, { ...table, children: [...table.children!.slice(0, 2), { ...row, children: [twoParagraphs, row.children![1]!] }, table.children![3]!] }, doc.blocks[2]!] };
    const state = run(stateOf(withTwo, caretAt(at("more", 0))), "deleteBackward");
    expect(textOf(state.doc, "pab")).toBe("abzz");
  });

  it("Backspace in an empty paragraph after a table removes it and goes to the last cell; with text it does nothing", () => {
    const doc = grid("above", "");
    const followed: Doc = { blocks: [...doc.blocks, { id: "end", type: "paragraph", content: [{ text: "end" }] }] };
    const state = run(stateOf(followed, caretAt(at("below", 0))), "deleteBackward");
    expect(findBlock(state.doc, "below")).toBeUndefined();
    expect(head(state)).toEqual(at("pgh", 2));
    expect(refused(stateOf(grid(), caretAt(at("below", 0))), "deleteBackward")).toBe("command_not_applicable");
  });

  it("Backspace in the empty last paragraph after a table keeps it, so there is still a way out, and goes to the last cell", () => {
    const state = run(stateOf(grid("above", ""), caretAt(at("below", 0))), "deleteBackward");
    expect(state.doc.blocks.map((b) => b.id)).toEqual(["above", "t", "below"]);
    expect(head(state)).toEqual(at("pgh", 2));
  });

  it("Delete in an empty paragraph before a table removes it and goes to the first cell; with text it does nothing", () => {
    const doc = grid("", "below");
    const preceded: Doc = { blocks: [{ id: "start", type: "paragraph", content: [{ text: "start" }] }, ...doc.blocks] };
    const state = run(stateOf(preceded, caretAt(at("above", 0))), "deleteForward");
    expect(findBlock(state.doc, "above")).toBeUndefined();
    expect(head(state)).toEqual(at("pab", 0));
    expect(refused(stateOf(grid(), caretAt(at("above", 5))), "deleteForward")).toBe("command_not_applicable");
  });

  it("Delete in the empty first paragraph before a table keeps it and goes to the first cell", () => {
    const state = run(stateOf(grid("", "below"), caretAt(at("above", 0))), "deleteForward");
    expect(state.doc.blocks.map((b) => b.id)).toEqual(["above", "t", "below"]);
    expect(head(state)).toEqual(at("pab", 0));
  });

  it("keeps the empty paragraph after a table that ends a blockquote", () => {
    const doc = grid("above", "");
    const quoted: Doc = { blocks: [doc.blocks[0]!, { id: "q", type: "blockquote", children: [doc.blocks[1]!, doc.blocks[2]!] }] };
    const state = run(stateOf(quoted, caretAt(at("below", 0))), "deleteBackward");
    expect(findBlock(state.doc, "q")!.children!.map((b) => b.id)).toEqual(["t", "below"]);
    expect(head(state)).toEqual(at("pgh", 2));
  });

  it("Delete at the end of a caption doesn't remove a column", () => {
    const doc = grid();
    const table = doc.blocks[1]!;
    const captioned: Doc = { blocks: [doc.blocks[0]!, { ...table, children: [{ id: "cap", type: "table_caption", content: [{ text: "Sales" }] }, ...table.children!] }, doc.blocks[2]!] };
    expect(refused(stateOf(captioned, caretAt(at("cap", 5))), "deleteForward")).toBe("command_not_applicable");
    expect(refused(stateOf(captioned, caretAt(at("cap", 0))), "deleteBackward")).toBe("command_not_applicable");
  });
});

describe("range deletes across cells clear content and keep cells", () => {
  const range = (anchor: Point, focus: Point): Selection => ({ kind: "text", anchor, head: focus });

  it("between two cells", () => {
    const state = run(stateOf(grid(), range(at("pab", 1), at("pgh", 1))), "deleteBackward");
    expect(layout(state.doc)).toEqual(["a .", ". h"]);
    expect(head(state)).toEqual(at("pab", 1));
  });

  it("from before the table into a cell, and from a cell to after it", () => {
    const into = run(stateOf(grid(), range(at("above", 2), at("pcd", 1))), "deleteBackward");
    expect(textOf(into.doc, "above")).toBe("ab");
    expect(layout(into.doc)).toEqual([". d", "ef gh"]);
    const out = run(stateOf(grid(), range(at("pef", 1), at("below", 2))), "insertText", { text: "X" });
    expect(layout(out.doc)).toEqual(["ab cd", "eX ."]);
    expect(textOf(out.doc, "below")).toBe("low");
  });

  it("over a whole table removes it and joins the ends, as before", () => {
    const state = run(stateOf(grid(), range(at("above", 2), at("below", 2))), "deleteBackward");
    expect(findBlock(state.doc, "t")).toBeUndefined();
    expect(textOf(state.doc, "above")).toBe("ablow");
  });

  it("a blocks selection of cells or rows empties them", () => {
    const cells = run(stateOf(grid(), { kind: "blocks", blockIds: ["ab", "gh"] }), "deleteSelection");
    expect(layout(cells.doc)).toEqual([". cd", "ef ."]);
    const row = run(stateOf(grid(), { kind: "blocks", blockIds: ["tr1"] }), "deleteBackward");
    expect(layout(row.doc)).toEqual(["ab cd", ". ."]);
    const column = run(stateOf(grid(), { kind: "blocks", blockIds: ["c0", "cd"] }), "deleteSelection");
    expect(layout(column.doc)).toEqual(["ab .", "ef gh"]);
  });

  it("a blocks selection of whole rows keeps the caret in the cleared rows (#368)", () => {
    const backspace = run(stateOf(grid(), { kind: "blocks", blockIds: ["tr1"] }), "deleteBackward");
    expect(backspace.selection).toEqual(caretAt(at("pef", 0)));
    const del = run(stateOf(grid(), { kind: "blocks", blockIds: ["tr0"] }), "deleteForward");
    expect(layout(del.doc)).toEqual([". .", "ef gh"]);
    expect(del.selection).toEqual(caretAt(at("pcd", 0)));
    const both = run(stateOf(grid(), { kind: "blocks", blockIds: ["tr0", "tr1"] }), "deleteBackward");
    expect(layout(both.doc)).toEqual([". .", ". ."]);
    expect(both.selection).toEqual(caretAt(at("pab", 0)));
    const bothForward = run(stateOf(grid(), { kind: "blocks", blockIds: ["tr0", "tr1"] }), "deleteSelection");
    expect(bothForward.selection).toEqual(caretAt(at("pgh", 0)));
  });

  it("a blocks selection of a row in a table nested in a cell keeps the caret in that row (#636)", () => {
    // Table n (cells ij, kl / mn, op, columns nc0 and nc1) sits in cell cd of table t, after its paragraph.
    const inner = anchoredTable([["ij", "kl"], ["mn", "op"]], "n");
    const renamed = (column: unknown): string => `n${String(column)}`;
    const nested: Block = {
      ...inner,
      children: inner.children!.map((child) =>
        child.type === "table_column"
          ? { ...child, id: renamed(child.id) }
          : { ...child, children: child.children!.map((cell) => ({ ...cell, attrs: { ...cell.attrs, column: renamed(cell.attrs!.column) } })) },
      ),
    };
    const doc = grid();
    const outer = doc.blocks[1]!;
    const withNested: Doc = {
      blocks: [
        doc.blocks[0]!,
        { ...outer, children: outer.children!.map((row) => (row.type !== "table_row" ? row : { ...row, children: row.children!.map((cell) => (cell.id === "cd" ? { ...cell, children: [...cell.children!, nested] } : cell)) })) },
        doc.blocks[2]!,
      ],
    };
    const backspace = run(stateOf(withNested, { kind: "blocks", blockIds: ["nr1"] }), "deleteBackward");
    expect(backspace.selection).toEqual(caretAt(at("pmn", 0)));
    const del = run(stateOf(withNested, { kind: "blocks", blockIds: ["nr0"] }), "deleteForward");
    expect(del.selection).toEqual(caretAt(at("pkl", 0)));
  });
});

describe("other text commands keep the table", () => {
  it("select all with a range across cells selects the document", () => {
    const state = run(stateOf(grid(), { kind: "text", anchor: at("pab", 0), head: at("pgh", 2) }), "selectAll");
    expect(state.selection).toEqual({ kind: "text", anchor: at("above", 0), head: at("below", 5) });
  });

  it("select all in a cell selects the cell, then the document", () => {
    const once = run(stateOf(grid(), caretAt(at("pcd", 1))), "selectAll");
    expect(once.selection).toEqual({ kind: "text", anchor: at("pcd", 0), head: at("pcd", 2) });
    const twice = run(once, "selectAll");
    expect(twice.selection).toEqual({ kind: "text", anchor: at("above", 0), head: at("below", 5) });
  });

  it("Enter in a caption does nothing, and pasted lines join with spaces", () => {
    const doc = grid();
    const table = doc.blocks[1]!;
    const captioned: Doc = { blocks: [doc.blocks[0]!, { ...table, children: [{ id: "cap", type: "table_caption", content: [{ text: "Sales" }] }, ...table.children!] }, doc.blocks[2]!] };
    expect(refused(stateOf(captioned, caretAt(at("cap", 5))), "splitBlock")).toBe("command_not_applicable");
    const pasted = run(stateOf(captioned, caretAt(at("cap", 5))), "insertText", { text: " 2026\nQ1" });
    expect(textOf(pasted.doc, "cap")).toBe("Sales 2026 Q1");
  });

  it("block type changes leave the caption alone and can't make one", () => {
    const doc = grid();
    const table = doc.blocks[1]!;
    const captioned: Doc = { blocks: [doc.blocks[0]!, { ...table, children: [{ id: "cap", type: "table_caption", content: [{ text: "Sales" }] }, ...table.children!] }, doc.blocks[2]!] };
    const state = run(stateOf(captioned, { kind: "text", anchor: at("cap", 0), head: at("pab", 1) }), "setBlockType", { type: "heading", attrs: { level: 2 } });
    expect(findBlock(state.doc, "cap")!.type).toBe("table_caption");
    expect(findBlock(state.doc, "pab")!.type).toBe("heading");
    expect(refused(stateOf(grid(), caretAt(at("above", 0))), "setBlockType", { type: "table_caption" })).toBe("invalid_arguments");
  });

  it("toggling a list across cells makes one list per cell", () => {
    const state = run(stateOf(grid(), { kind: "text", anchor: at("pab", 0), head: at("pcd", 1) }), "toggleList", { type: "bullet_list" });
    expect(findBlock(state.doc, "ab")!.children!.map((b) => b.type)).toEqual(["bullet_list"]);
    expect(findBlock(state.doc, "cd")!.children!.map((b) => b.type)).toEqual(["bullet_list"]);
  });
});

describe("an imported table (header cells, no columns), as the #287 review ran it", () => {
  // | h1 | h2 | / | a | b | / | c | d |, as @molat/format reads it, between "above" and "below".
  const imported = (): Doc => {
    const row = (id: string, type: string, labels: string[]): Block => ({
      id,
      type: "table_row",
      children: labels.map((label) => ({ id: label, type, children: [{ id: `p${label}`, type: "paragraph", content: [{ text: label }] }] })),
    });
    return {
      blocks: [
        { id: "above", type: "paragraph", content: [{ text: "above" }] },
        { id: "t", type: "table", children: [row("r0", "table_header", ["h1", "h2"]), row("r1", "table_cell", ["a", "b"]), row("r2", "table_cell", ["c", "d"])] },
        { id: "below", type: "paragraph", content: [{ text: "below" }] },
      ],
    };
  };

  it("Delete at the end of the paragraph above does not pull in the first header cell", () => {
    expect(refused(stateOf(imported(), caretAt(at("above", 5))), "deleteForward")).toBe("command_not_applicable");
  });

  it("Delete at the end of a cell does not join the next cell", () => {
    expect(refused(stateOf(imported(), caretAt(at("pa", 1))), "deleteForward")).toBe("command_not_applicable");
  });

  it("Backspace at the start of the paragraph below does not merge it into the last cell", () => {
    expect(refused(stateOf(imported(), caretAt(at("below", 0))), "deleteBackward")).toBe("command_not_applicable");
  });

  it("a range from one cell into another clears text and keeps every cell", () => {
    const result = runCommand(stateOf(imported(), { kind: "text", anchor: at("pa", 0), head: at("pd", 1) }), "deleteBackward", undefined, user);
    if (!result.ok) throw new Error(result.error.message);
    expect(layout(result.value.state.doc)).toEqual(["h1 h2", ". .", ". ."]);
    expect(mustGrid(findBlock(result.value.state.doc, "t")!).problems).toEqual([]);
  });
});

describe("content the schema doesn't know, inside a cell", () => {
  /** grid() with block `extra` added to cell `label` (at its start or end). */
  function withInCell(label: string, extra: Block, where: "start" | "end"): Doc {
    const doc = grid();
    const swap = (b: Block): Block =>
      b.id === label ? { ...b, children: where === "start" ? [extra, ...b.children!] : [...b.children!, extra] } : b.children ? { ...b, children: b.children.map(swap) } : b;
    return { blocks: doc.blocks.map(swap) };
  }
  const unknown: Block = { id: "u", type: "callout_v9", children: [{ id: "up", type: "paragraph", content: [{ text: "inside" }] }] };

  it("Backspace at the start of the paragraph below doesn't select an unknown block in the last cell, on either press", () => {
    const state = stateOf(withInCell("gh", unknown, "end"), caretAt(at("below", 0)));
    expect(refused(state, "deleteBackward")).toBe("command_not_applicable");
    expect(refused(state, "joinBackward")).toBe("command_not_applicable");
  });

  it("Delete at the end of the paragraph above doesn't select an unknown block in the first cell", () => {
    const state = stateOf(withInCell("ab", unknown, "start"), caretAt(at("above", 5)));
    expect(refused(state, "deleteForward")).toBe("command_not_applicable");
  });

  it("an empty last paragraph after such a table stays, and the caret goes to the last editable text in the cell", () => {
    const doc = withInCell("gh", unknown, "end");
    const emptied: Doc = { blocks: [doc.blocks[0]!, doc.blocks[1]!, { id: "below", type: "paragraph", content: [] }] };
    const result = runCommand(stateOf(emptied, caretAt(at("below", 0))), "deleteBackward", undefined, user);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.state.doc.blocks.map((b) => b.id)).toEqual(["above", "t", "below"]);
    expect(head(result.value.state)).toEqual(at("pgh", 2));
  });

  it("removing a selected block in a cell leaves the caret in that cell", () => {
    const rule: Block = { id: "hr", type: "horizontal_rule" };
    const backspace = run(stateOf(withInCell("ab", rule, "end"), { kind: "blocks", blockIds: ["hr"] }), "deleteBackward");
    expect(head(backspace)).toEqual(at("pab", 2));
    const del = run(stateOf(withInCell("cd", rule, "start"), { kind: "blocks", blockIds: ["hr"] }), "deleteForward");
    expect(head(del)).toEqual(at("pcd", 0));
  });

  it("removing the only block in a cell leaves the caret in the cell's new paragraph", () => {
    const doc = grid();
    const swap = (b: Block): Block => (b.id === "ab" ? { ...b, children: [{ id: "hr", type: "horizontal_rule" }] } : b.children ? { ...b, children: b.children.map(swap) } : b);
    const state = run(stateOf({ blocks: doc.blocks.map(swap) }, { kind: "blocks", blockIds: ["hr"] }), "deleteBackward");
    const cell = findBlock(state.doc, "ab")!;
    expect(head(state)).toEqual(at(cell.children![0]!.id, 0));
  });
});

describe("typing over selected cells, rows and columns", () => {
  const selections: [string, readonly string[]][] = [
    ["one cell", ["ab"]],
    ["two cells", ["ab", "gh"]],
    ["a row", ["tr1"]],
  ];

  for (const [name, blockIds] of selections) {
    it(`insertText over ${name} clears them and types in the first`, () => {
      const out = run(stateOf(grid(), { kind: "blocks", blockIds }), "insertText", { text: "X" });
      const first = head(out);
      expect(textOf(out.doc, first.blockId)).toBe("X");
    });

    it(`replaceSelectedBlocks over ${name} clears them and puts the caret in the first`, () => {
      const out = run(stateOf(grid(), { kind: "blocks", blockIds }), "replaceSelectedBlocks");
      const first = head(out);
      expect(first.offset).toBe(0);
      expect(textOf(out.doc, first.blockId)).toBe("");
      expect(layout(out.doc)).toEqual(blockIds[0] === "tr1" ? ["ab cd", ". ."] : blockIds.length === 1 ? [". cd", "ef gh"] : [". cd", "ef ."]);
    });
  }

  it("the caret lands in the first selected cell, not the first one in the table", () => {
    const out = run(stateOf(grid(), { kind: "blocks", blockIds: ["tr1"] }), "replaceSelectedBlocks");
    expect(head(out).blockId).toBe("pef");
  });
});

describe("typing over a selected table caption", () => {
  /** grid() with a caption "Q3" as the table's first child. */
  function captioned(): Doc {
    const doc = grid();
    const caption: Block = { id: "cap", type: "table_caption", content: [{ text: "Q3" }] };
    return { blocks: doc.blocks.map((b) => (b.id === "t" ? { ...b, children: [caption, ...b.children!] } : b)) };
  }

  // Rule: the caret goes in the first selected block in document order that can hold one; a caption comes before every cell.
  const selections: [string, readonly string[], string[]][] = [
    ["a caption", ["cap"], ["ab cd", "ef gh"]],
    ["a caption and a cell", ["cap", "gh"], ["ab cd", "ef ."]],
  ];

  for (const [name, blockIds, cells] of selections) {
    it(`replaceSelectedBlocks over ${name} clears the caption and puts the caret in it`, () => {
      const out = run(stateOf(captioned(), { kind: "blocks", blockIds }), "replaceSelectedBlocks");
      expect(findBlock(out.doc, "cap")).toBeDefined();
      expect(textOf(out.doc, "cap")).toBe("");
      expect(head(out)).toEqual(at("cap", 0));
      expect(layout(out.doc)).toEqual(cells);
    });

    it(`insertText over ${name} types in the caption`, () => {
      const out = run(stateOf(captioned(), { kind: "blocks", blockIds }), "insertText", { text: "X" });
      expect(textOf(out.doc, "cap")).toBe("X");
      expect(textOf(out.doc, "above")).toBe("above");
      expect(head(out)).toEqual(at("cap", 1));
    });
  }
});
