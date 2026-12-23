import { describe, expect, it } from "vitest";
import { createEditor, createSchema, defaultSchemaSpec, MAX_COLUMNS, validateDoc, withSuggestionsResolved } from "../src/index.ts";
import type { Block, Doc, Selection } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const col = (id: string, ...children: Block[]): Block => ({ id, type: "layout_column", children });
const columns = (...children: Block[]): Block => ({ id: "layout", type: "column_layout", children });
const caret = (blockId: string, offset = 0): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });
const range = (from: string, a: number, to: string, b: number): Selection => ({ kind: "text", anchor: { blockId: from, offset: a }, head: { blockId: to, offset: b } });
/** The document as text: columns as `[a b | c]`, other containers as `type(…)`, an empty line as `-`. */
const outline = (blocks: readonly Block[]): string =>
  blocks
    .map((b): string => {
      if (b.type === "column_layout") return `[${b.children!.map((column) => outline(column.type === "layout_column" ? column.children! : [column])).join(" | ")}]`;
      if (b.children) return `${b.type}(${outline(b.children)})`;
      return b.content ? b.content.map((i) => ("text" in i ? i.text : "")).join("") || "-" : b.type;
    })
    .join(" ");

type Step = [string, Record<string, unknown>?];
const steps = (blocks: Block[], selection: Selection, ...commands: Step[]) => {
  const editor = createEditor({ doc: { blocks }, selection });
  for (const [command, args] of commands) {
    const result = editor.run(command, args);
    expect(result.ok ? "" : result.error.message, command).toBe("");
    const valid = validateDoc(editor.doc, editor.schema);
    expect(valid.ok ? "" : valid.error.message).toBe("");
  }
  return editor;
};
/** What the commands leave; each is one undo step. */
const after = (blocks: Block[], selection: Selection, ...commands: Step[]): string => {
  const editor = steps(blocks, selection, ...commands);
  const result = outline(editor.doc.blocks);
  for (let i = 0; i < commands.length; i++) editor.run("undo");
  expect(outline(editor.doc.blocks), "undone").toBe(outline(blocks));
  return result;
};
const refused = (blocks: Block[], selection: Selection, command: string, args?: Record<string, unknown>) => {
  const editor = createEditor({ doc: { blocks }, selection });
  expect(editor.can(command, args)).toBe(false);
  expect(editor.run(command, args).ok).toBe(false);
  expect(editor.doc.blocks).toEqual(blocks);
};
const two = () => [p("x"), columns(col("c1", p("a"), p("b")), col("c2", p("c"), p("d"))), p("y")];

describe("setColumns", () => {
  it("puts the caret's block in the first column, with a line after the columns to go on in", () => {
    const editor = steps([p("a", "")], caret("a"), ["setColumns", { count: 2 }], ["insertText", { text: "hi" }]);
    expect(outline(editor.doc.blocks)).toBe("[hi | -] -");
    expect(after([p("a"), p("b")], caret("a", 1), ["setColumns", { count: 3 }])).toBe("[a | - | -] b");
    expect(after([p("a"), p("b"), p("c")], range("a", 0, "b", 1), ["setColumns", { count: 2 }])).toBe("[a b | -] c");
  });

  it("adds columns at the end, up to four", () => {
    expect(after(two(), caret("a"), ["setColumns", { count: 4 }])).toBe("x [a b | c d | - | -] y");
    refused(two(), caret("a"), "setColumns", { count: MAX_COLUMNS + 1 });
    for (const count of [0, 1.5, "2", null, Number.NaN]) refused(two(), caret("a"), "setColumns", { count });
    refused(two(), caret("a"), "setColumns", { count: 2, columnsId: "c1" });
  });

  it("with fewer, drops empty columns first and joins the last to the one before", () => {
    const four = [columns(col("c1", p("a")), col("c2", p("e", "")), col("c3", p("b")), col("c4", p("c"), p("d"))), p("y")];
    expect(after(four, caret("a"), ["setColumns", { count: 3 }])).toBe("[a | b | c d] y");
    expect(after(four, caret("a"), ["setColumns", { count: 2 }])).toBe("[a | b c d] y");
    expect(after(four, caret("a"), ["setColumns", { count: 1 }])).toBe("a b c d y");
  });

  it("the caret in a column that goes ends up in the one before it", () => {
    const blocks = [columns(col("c1", p("a")), col("c2", p("b"), p("c")), col("c3", p("e", ""))), p("y")];
    expect(steps(blocks, caret("e"), ["setColumns", { count: 2 }]).selection).toEqual(caret("c", 1));
    expect(steps([columns(col("c1", p("a", "")), col("c2", p("b"))), p("y")], caret("a"), ["setColumns", { count: 1 }]).selection).toEqual(caret("b", 1));
  });

  it("takes empty columns away as one empty line", () => {
    expect(after([columns(col("c1", p("a", "")), col("c2", p("b", ""))), p("y")], caret("b"), ["setColumns", { count: 1 }])).toBe("- y");
  });

  it("acts on the columns with an id wherever the selection is", () => {
    expect(after(two(), caret("x"), ["setColumns", { count: 1, columnsId: "layout" }])).toBe("x a b c d y");
    refused(two(), caret("x"), "setColumns", { count: 1 });
  });

  it("stays out of other blocks, and doesn't nest", () => {
    const cell: Block = { id: "cell", type: "table_cell", attrs: { column: "k" }, children: [p("in")] };
    const table: Block = { id: "t", type: "table", children: [{ id: "k", type: "table_column" }, { id: "r", type: "table_row", children: [cell] }] };
    refused([table], caret("in"), "setColumns", { count: 2 });
    refused([{ id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [p("in")] }] }], caret("in"), "setColumns", { count: 2 });
    refused(two(), range("x", 0, "a", 1), "setColumns", { count: 2 });
    refused(two(), range("x", 0, "a", 1), "toggleContainer", { type: "blockquote" });
  });
});

describe("the edges of a column", () => {
  it("Backspace and Delete never join the text of two columns", () => {
    refused(two(), caret("c"), "deleteBackward");
    refused(two(), caret("a"), "deleteBackward");
    refused(two(), caret("b", 1), "deleteForward");
    refused(two(), caret("d", 1), "deleteForward");
    refused(two(), caret("x", 1), "deleteForward");
    refused(two(), caret("y"), "deleteBackward");
    expect(after(two(), caret("b"), ["deleteBackward"])).toBe("x [ab | c d] y");
  });

  it("an empty line at an edge goes, and the caret stays in the column", () => {
    const first = steps([columns(col("c1", p("a")), col("c2", p("e", ""), p("b"))), p("y")], caret("e"), ["deleteBackward"]);
    expect([outline(first.doc.blocks), first.selection]).toEqual(["[a | b] y", caret("b")]);
    const last = steps([columns(col("c1", p("a"), p("e", "")), col("c2", p("b"))), p("y")], caret("e"), ["deleteForward"]);
    expect([outline(last.doc.blocks), last.selection]).toEqual(["[a | b] y", caret("a", 1)]);
    const below = steps([...two(), p("z")].map((b) => (b.id === "y" ? p("y", "") : b)), caret("y"), ["deleteBackward"]);
    expect([outline(below.doc.blocks), below.selection]).toEqual(["x [a b | c d] z", caret("d", 1)]);
    refused([columns(col("c1", p("a")), col("c2", p("e", ""))), p("y")], caret("e"), "deleteBackward");
  });

  it("Backspace takes columns away when nothing is written in any", () => {
    expect(after([p("x"), columns(col("c1", p("a", "")), col("c2", p("b", ""))), p("y")], caret("a"), ["deleteBackward"])).toBe("x - y");
  });

  it("Enter on an empty last line of the last column goes on after the columns", () => {
    expect(after([columns(col("c1", p("a")), col("c2", p("b"), p("e", ""))), p("y")], caret("e"), ["splitBlock"])).toBe("[a | b] - y");
    expect(after([columns(col("c1", p("a")), col("c2", p("b"), p("e", ""))), p("y", "")], caret("e"), ["splitBlock"])).toBe("[a | b] -");
    expect(after([columns(col("c1", p("a"), p("e", "")), col("c2", p("b")))], caret("e"), ["splitBlock"])).toBe("[a - - | b]");
    expect(after([columns(col("c1", p("a")), col("c2", p("e", "")))], caret("e"), ["splitBlock"])).toBe("[a | - -]");
  });
});

describe("a selection across columns", () => {
  it("deletes its text and keeps the columns", () => {
    const three = [p("x"), columns(col("c1", p("a"), p("b")), col("c2", p("c"), p("d")), col("c3", p("e"), p("f"))), p("y")];
    expect(after(three, range("b", 0, "f", 1), ["deleteSelection"])).toBe("x [a - | - | -] y");
    expect(after(three, range("x", 1, "e", 1), ["deleteSelection"])).toBe("x [- | - | - f] y");
    expect(after(three, range("x", 0, "y", 1), ["deleteSelection"])).toBe("-");
  });

  it("makes a list in each column", () => {
    const list = "bullet_list(list_item(b)) | bullet_list(list_item(c)) d";
    expect(after(two(), range("b", 0, "c", 1), ["toggleList", { type: "bullet_list" }])).toBe(`x [a ${list}] y`);
  });

  it("select-all takes the whole document", () => {
    expect(steps(two(), caret("a"), ["selectAll"]).selection).toEqual(range("x", 0, "y", 1));
  });

  it("typing over a selected column clears it and types there", () => {
    expect(after(two(), { kind: "blocks", blockIds: ["c1"] }, ["insertText", { text: "z" }])).toBe("x [z | c d] y");
    expect(after(two(), { kind: "blocks", blockIds: ["a", "b"] }, ["deleteSelection"])).toBe("x [- | c d] y");
  });
});

describe("columns left with a wrong number", () => {
  it("one is taken out by the next edit in it, with one undo for both", () => {
    const editor = steps([columns(col("c1", p("a"))), p("y")], caret("a", 1), ["insertText", { text: "!" }]);
    expect(outline(editor.doc.blocks)).toBe("a! y");
    editor.run("undo");
    expect(outline(editor.doc.blocks)).toBe("[a] y");
  });

  it("past four, empty ones go and the rest join the fourth", () => {
    const six = [columns(col("c1", p("a")), col("c2", p("e", "")), col("c3", p("b")), col("c4", p("c")), col("c5", p("d")), col("c6", p("f"))), p("y")];
    expect(after(six, caret("a", 1), ["insertText", { text: "!" }])).toBe("[a! | b | c | d f] y");
    expect(after(six, caret("y", 1), ["insertText", { text: "!" }])).toBe("[a | - | b | c | d | f] y!");
  });

  it("commenting in one leaves it as it is, as undo doesn't take comments back", () => {
    const one = () => [p("x"), columns(col("c1", p("a"), p("b"))), p("y")];
    const editor = steps(one(), range("a", 0, "a", 1), ["addComment", { thread: "t1" }], ["removeComment", { thread: "t1" }]);
    expect(outline(editor.doc.blocks)).toBe("x [a b] y");
    expect(editor.can("undo")).toBe(false);
  });

  it("text dragged out of a column goes back whole after a comment on it", () => {
    const start = () => [p("title"), p("note"), columns(col("c1", p("a", "code")), col("c2", p("b")))];
    const editor = steps(start(), caret("title"), ["moveContent", { anchor: { blockId: "note", offset: 2 }, head: { blockId: "a", offset: 3 }, to: { blockId: "title", offset: 0 }, isCopy: false }]);
    const dragged = editor.doc.blocks.find((block) => block.type === "column_layout")!.children![0]!.children![0]!;
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: range(dragged.id, 0, dragged.id, 3) });
    expect(editor.run("addComment", { thread: "t1" }).ok).toBe(true);
    expect(editor.run("undo").ok).toBe(true);
    expect(outline(editor.doc.blocks)).toBe(outline(start()));
  });

  it("moving the caret changes nothing", () => {
    expect(outline(steps([columns(col("c1", p("a"))), p("y")], caret("a"), ["selectAll"]).doc.blocks)).toBe("[a] y");
  });
});

describe("columns while suggesting", () => {
  const suggest = (blocks: Block[], selection: Selection, ...commands: Step[]) => {
    const editor = createEditor({ doc: { blocks }, selection });
    editor.run("setSuggesting", { on: true });
    for (const [command, args] of commands) {
      const result = editor.run(command, args);
      expect(result.ok ? "" : result.error.message, command).toBe("");
    }
    expect(outline(withSuggestionsResolved(editor.doc, "original").blocks), "rejected").toBe(outline(blocks));
    return outline(withSuggestionsResolved(editor.doc, "accepted").blocks);
  };

  it("inserting, adding, taking away and typing can each be accepted or rejected", () => {
    expect(suggest([p("a"), p("y")], caret("a"), ["setColumns", { count: 2 }])).toBe("[a | -] y");
    expect(suggest(two(), caret("a"), ["setColumns", { count: 3 }])).toBe("x [a b | c d | -] y");
    expect(suggest(two(), caret("a"), ["setColumns", { count: 1 }])).toBe("x a b c d y");
    expect(suggest([columns(col("c1", p("a")), col("c2", p("b")), col("c3", p("c"))), p("y")], caret("a"), ["setColumns", { count: 2 }])).toBe("[a | b c] y");
    expect(suggest(two(), caret("a", 1), ["insertText", { text: "!" }])).toBe("x [a! b | c d] y");
    expect(suggest(two(), range("a", 0, "d", 1), ["deleteSelection"])).toBe("x [- | -] y");
  });
});

it("edits a document of hostile columns within budget", () => {
  const many = (count: number): Doc => ({ blocks: [columns(...Array.from({ length: count }, (_, i) => col(`c${i}`, p(`p${i}`)))), p("y")] });
  for (const count of [2_400, 20_000]) {
    const { ms, value } = timeFastest(() => {
      const editor = createEditor({ doc: many(count), selection: caret("p0") });
      expect(editor.run("insertText", { text: "!" }).ok).toBe(true);
      return editor.doc.blocks[0]!.children!.length;
    });
    // Past the most an edit puts right, the columns stay as they are.
    expect(value).toBe(count === 2_400 ? MAX_COLUMNS : count);
    expect(ms).toBeLessThan(timeBudgetMs());
  }
});

describe("an app's own blocks named columns and column", () => {
  const { paragraph } = defaultSchemaSpec.blocks;
  const own = createSchema({
    ...defaultSchemaSpec,
    blocks: { ...defaultSchemaSpec.blocks, paragraph: paragraph!, columns: { kind: "container", children: ["paragraph", "col", "column"] }, col: { kind: "container", children: ["paragraph"] }, column: { kind: "container", children: ["paragraph"] } },
    topLevel: ["paragraph", "columns"],
  });
  const holding = (type: string, count: number): Block[] => Array.from({ length: count }, (_, i) => ({ id: `h${i}`, type, children: [{ id: `t${i}`, type: "paragraph", content: [{ text: "a" }] }] }));

  it.each([
    ["paragraphs", [{ id: "t0", type: "paragraph", content: [{ text: "a" }] }, { id: "t1", type: "paragraph", content: [{ text: "a" }] }]],
    ["blocks of another type", holding("col", 2)],
    ["one column", holding("column", 1)],
    ["six columns", holding("column", 6)],
  ])("keep their shape when they hold %s and someone types in them", (_name, children) => {
    const editor = createEditor({ schema: own, doc: { blocks: [{ id: "own", type: "columns", children }] }, selection: { kind: "text", anchor: { blockId: "t0", offset: 1 }, head: { blockId: "t0", offset: 1 } } });
    const before = JSON.stringify(editor.doc);
    expect(editor.run("insertText", { text: "b" })).toMatchObject({ ok: true });
    expect(JSON.stringify(editor.doc)).toBe(before.replace('"a"', '"ab"'));
  });

  it.each([
    ["paragraphs", [{ id: "t0", type: "paragraph", content: [{ text: "a" }] }]],
    ["nothing", undefined],
  ])("open in an editor that doesn't know them, when they hold %s", (_name, children) => {
    const doc = { blocks: [{ id: "own", type: "columns", ...(children ? { children } : {}) }, { id: "p", type: "paragraph", content: [] }] };
    expect(createEditor({ doc }).doc).toEqual(doc);
  });
});
