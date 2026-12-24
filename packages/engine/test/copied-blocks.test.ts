// Copying blocks from one editor and pasting them in another keeps everything on them, also what the schema doesn't know.
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { copiedBlocks, createEditor, defaultSchema, findBlock, tableGrid, validateDoc } from "../src/index.ts";
import type { Block, Editor, Inline, Selection } from "../src/index.ts";
import { anchoredTable } from "./table-doc.ts";

const p = (id: string, ...content: Inline[]): Block => ({ id, type: "paragraph", content });
const line = (id: string): Block => p(id, { text: id });
const range = (a: string, from: number, b: string, to: number): Selection => ({ kind: "text", anchor: { blockId: a, offset: from }, head: { blockId: b, offset: to } });
const author = { kind: "user", id: "ben" } as const;
const callout: Block = {
  id: "c",
  type: "callout_v9",
  attrs: { tone: "warn" },
  extra: { createdBy: "v9" },
  children: [p("cp", { text: "inside\nit", marks: [{ type: "glow", attrs: { size: 2 } }] }), { id: "cq", type: "newer_card", content: [{ type: "poll", attrs: { q: "?" } }] }],
};
const known: Block = { id: "k", type: "heading", attrs: { level: 2, tint: "red" }, content: [{ text: "Head", marks: [{ type: "bold", extra: { by: "x" } }] }, { type: "poll", attrs: { q: 1 }, extra: { n: 1 } }], extra: { pinned: true } };

const editorWith = (blocks: Block[], selection: Selection): Editor => createEditor({ doc: { blocks }, selection });
const copied = (editor: Editor) => copiedBlocks(editor.doc, editor.selection, editor.schema);
/** A block without its ids, which a paste makes anew. */
const withoutIds = ({ id: _, children, ...block }: Block): unknown => ({ ...block, ...(children ? { children: children.map(withoutIds) } : {}) });

function pasteInNew(blocks: readonly Block[], isSuggesting = false) {
  const editor = editorWith([p("empty")], range("empty", 0, "empty", 0));
  if (isSuggesting) editor.run("setSuggesting", { on: true });
  return { editor, result: editor.run("insertContent", { blocks, isCopied: true }) };
}

describe("copied blocks", () => {
  it("go in another document as they were, with unknown blocks, marks, atoms, attrs and extra fields", () => {
    const { editor, result } = pasteInNew(copied(editorWith([known, callout, line("end")], range("k", 0, "end", 3)))!);
    expect(result).toEqual({ ok: true });
    expect(editor.doc.blocks.map(withoutIds)).toEqual([known, callout, line("end")].map(withoutIds));
    expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
    editor.run("undo");
    expect(editor.doc.blocks).toEqual([p("empty")]);
  });

  it("are refused as unknown content when they don't say they are copied, and while suggesting", () => {
    const editor = editorWith([p("empty")], range("empty", 0, "empty", 0));
    expect(editor.run("insertContent", { blocks: [callout] })).toMatchObject({ ok: false, error: { code: "schema_violation" } });
    const suggesting = pasteInNew([callout], true);
    expect(suggesting.result).toMatchObject({ ok: false, error: { code: "schema_violation" } });
    expect(suggesting.editor.doc.blocks).toEqual([p("empty")]);
  });

  it("keep the caret out of an unknown block pasted last, so typing goes on after it", () => {
    const editor = editorWith([line("before")], range("before", 6, "before", 6));
    editor.run("insertContent", { blocks: [line("x"), callout], isCopied: true });
    expect(editor.run("insertText", { text: "!" })).toEqual({ ok: true });
    expect(editor.doc.blocks.map(({ type }) => type)).toEqual(["paragraph", "callout_v9", "paragraph"]);
    expect(editor.doc.blocks[2]!.content).toEqual([{ text: "!" }]);
  });

  it("take an empty line's place when a whole block was copied, but part of its text is only text", () => {
    const code: Block = { id: "x", type: "code_block", attrs: { language: "ts" }, content: [{ text: "if (a)\n  b();" }] };
    const whole = pasteInNew(copied(editorWith([code], range("x", 0, "x", 13)))!).editor;
    expect(whole.doc.blocks.map(withoutIds)).toEqual([withoutIds(code)]);
    whole.run("insertText", { text: "!" });
    expect(whole.doc.blocks[0]!.content).toEqual([{ text: "if (a)\n  b();!" }]);
    expect(copied(editorWith([code], range("x", 0, "x", 2)))).toEqual([p("x", { text: "if" })]);
    const inText = editorWith([line("ab")], range("ab", 1, "ab", 1));
    inText.run("insertContent", { blocks: [{ id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "-" }] }], isCopied: true });
    expect(inText.doc.blocks).toEqual([p("ab", { text: "a-b" })]);
  });

  it("have no comments and suggestions, nor the empty line that keeps a moved block's place", () => {
    const comment = { type: "comment", attrs: { thread: "t1" } };
    const removal = { kind: "remove", suggestion: "s1", author } as const;
    const blocks: Block[] = [
      { ...p("a", { text: "one", marks: [comment, { type: "bold" }] }), suggestion: removal },
      { ...p("spot"), suggestion: { ...removal, moved: "b" } },
      { ...callout, children: [p("in", { text: "x", marks: [comment] })] },
      line("b"),
    ];
    const taken = copied(editorWith(blocks, range("a", 0, "b", 1)))!;
    expect(taken.map(({ id }) => id)).toEqual(["a", "c", "b"]);
    expect(JSON.stringify(taken)).not.toMatch(/comment|suggestion/);
    expect(taken[0]).toEqual(p("a", { text: "one", marks: [{ type: "bold" }] }));
  });

  it("are null for a caret, text that starts or ends in a table, and text inside an unknown block", () => {
    const table = anchoredTable([["a", "b"], ["c", "d"]], "t");
    const editor = editorWith([line("x"), table, { ...callout, id: "box" }], range("x", 1, "x", 1));
    const at = (selection: Selection) => copiedBlocks(editor.doc, selection, editor.schema);
    expect(at(editor.selection)).toBeNull();
    expect(at(range("x", 0, "pa", 1))).toBeNull();
    expect(at(range("cp", 0, "cp", 2))).toBeNull();
    expect(at({ kind: "blocks", blockIds: ["a", "d"] })).toBeNull();
    expect(at({ kind: "blocks", blockIds: ["t"] })).toEqual([table]);
    expect(at(range("nowhere", 0, "x", 1))).toBeNull();
  });
});

describe("copied cells", () => {
  /** The labels of the cells in each row, with what they span. */
  const rowsOf = (table: Block) =>
    table.children!.filter((child) => child.type === "table_row").map((row) => row.children!.map(({ id, attrs }) => `${id}${attrs?.colspan ? `/c${attrs.colspan}` : ""}${attrs?.rowspan ? `/r${attrs.rowspan}` : ""}`));

  it.each([
    ["one cell", ["c"], [["c"]], 1],
    ["a row", ["c", "d", "e"], [["c", "d", "e"]], 3],
    ["a column", ["a", "c", "f"], [["a"], ["c"], ["f"]], 1],
    ["cells with a merged one", ["b", "d", "e"], [["b/c2"], ["d", "e"]], 2],
    ["cells with one over two rows", ["f", "g", "i"], [["f", "g/r2"], ["i"]], 2],
  ])("are a table of %s, with their columns only, which another document takes", (_, ids, rows, columns) => {
    const table = anchoredTable([["a", "b/c2"], ["c", "d", "e"], ["f", "g/r2", "h"], ["i", "j"]], "t");
    const [copy, ...others] = copied(editorWith([table], { kind: "blocks", blockIds: ids }))!;
    expect(others).toEqual([]);
    expect(rowsOf(copy!)).toEqual(rows);
    expect(copy!.children!.filter((child) => child.type === "table_column")).toHaveLength(columns);
    const { editor, result } = pasteInNew([copy!]);
    expect(result).toEqual({ ok: true });
    expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
    const pasted = editor.doc.blocks.find((block) => block.type === "table")!;
    expect(rowsOf(pasted).map((row) => row.length)).toEqual(rows.map((row) => row.length));
    expect(JSON.stringify(pasted).match(/"text":"."/g)).toEqual(ids.map((id) => `"text":"${id}"`));
  });

  it("keep what the schema doesn't know in them", () => {
    const table: Block = { id: "t", type: "table", children: [{ id: "k", type: "table_column" }, { id: "r", type: "table_row", children: [{ id: "cell", type: "table_cell", attrs: { column: "k" }, children: [callout, line("own")] }] }] };
    const blocks = copied(createEditor({ doc: { blocks: [table] }, selection: { kind: "blocks", blockIds: ["cell"] } }))!;
    expect(blocks[0]!.children![1]!.children![0]!.children!.map(withoutIds)).toEqual([callout, line("own")].map(withoutIds));
  });
});

describe("a list item that is copied from start to end", () => {
  const item = (id: string, type: string, ...inside: Block[]): Block => ({ id: `${id}-item`, type, children: [line(id), ...inside] });
  const numbered: Block = { id: "n", type: "ordered_list", attrs: { start: 3 }, children: [item("deep", "list_item"), item("dive", "list_item")] };
  const bullets: Block = { id: "l", type: "bullet_list", children: [item("one", "list_item"), item("two", "list_item", numbered), item("three", "list_item")] };
  const tasks: Block = { id: "t", type: "task_list", children: [{ ...item("do", "task_item", numbered), attrs: { checked: true } }, item("alone", "task_item")] };

  it("stays an item with its sub-list, and cut and pasted back the list is as it was", () => {
    for (const [list, id] of [[bullets, "two"], [tasks, "do"]] as const) {
      const editor = editorWith([list], range(id, 0, "dive", 4));
      const taken = copied(editor)!;
      expect(taken).toEqual([{ ...list, children: [list.children!.find((child) => child.id === `${id}-item`)] }]);
      expect(pasteInNew(taken).editor.doc.blocks.map(withoutIds)).toEqual(taken.map(withoutIds));
      editor.run("deleteSelection", { removesUnknown: true });
      expect(editor.run("insertContent", { blocks: taken, isCopied: true })).toEqual({ ok: true });
      expect(editor.doc.blocks.map(withoutIds)).toEqual([withoutIds(list)]);
    }
  });

  it("stays an item on its own too, but a task's text alone and part of an item are only text", () => {
    expect(copied(editorWith([bullets], range("three", 0, "three", 5)))).toEqual([{ ...bullets, children: [bullets.children![2]] }]);
    expect(copied(editorWith([bullets], range("deep", 0, "deep", 4)))).toEqual([{ ...numbered, children: [numbered.children![0]] }]);
    expect(copied(editorWith([tasks], range("alone", 0, "alone", 5)))).toEqual([line("alone")]);
    expect(copied(editorWith([bullets], range("three", 1, "three", 5)))).toEqual([p("three", { text: "hree" })]);
    expect(copied(editorWith([bullets], range("two", 0, "two", 3)))).toEqual([line("two")]);
  });
});

it("copied blocks are null for more than can be pasted", () => {
  const many = Array.from({ length: 30_001 }, (_, i) => line(`m${i}`));
  expect(copied(editorWith(many, range("m0", 0, "m30000", 6)))).toBeNull();
  const long = [p("a", { text: "x".repeat(1_000_001) }), p("b", { text: "x".repeat(1_000_001) })];
  expect(copied(editorWith(long, range("a", 0, "b", 1_000_001)))).toBeNull();
});

describe("copied blocks without those the selection only touches", () => {
  const itemOf = (id: string, ...children: Block[]): Block => ({ id, type: "list_item", children: [line(`${id}t`), ...children] });
  const listOf = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });
  const quote: Block = { id: "q", type: "blockquote", children: [line("said")] };
  const without = (blocks: Block[], selection: Selection, ...leftOut: string[]) => copiedBlocks({ blocks }, selection, defaultSchema, leftOut);

  it("are only the text of the one item or quote a selection goes into from outside it", () => {
    expect(without([line("a"), listOf("l", itemOf("i"))], range("a", 1, "it", 2), "a")).toEqual([line("it")]);
    expect(without([line("a"), quote], range("a", 1, "said", 4), "a")).toEqual([line("said")]);
    expect(without([line("a"), listOf("l", itemOf("i"), itemOf("j"))], range("a", 1, "jt", 2), "a")).toEqual([listOf("l", itemOf("i"), itemOf("j"))]);
  });

  it("keep an item, or a quote, that is selected up to the start of the next block", () => {
    expect(without([listOf("l", itemOf("i")), line("b")], range("it", 0, "b", 0), "b")).toEqual([listOf("l", itemOf("i"))]);
    expect(without([line("a"), quote, line("b")], range("a", 1, "b", 0), "a", "b")).toEqual([quote]);
  });

  it("are empty lines for only the break, whatever is on its sides", () => {
    const empty = (id: string) => p(id);
    expect(without([quote, { id: "x", type: "code_block", content: [{ text: "x" }] }], range("said", 4, "x", 0), "q", "x")).toEqual([empty("said"), empty("x")]);
    expect(without([line("a"), listOf("l", itemOf("i"))], range("a", 1, "it", 0), "a", "l")).toEqual([empty("a"), empty("it")]);
    expect(without([line("a"), empty("m"), line("b")], range("a", 1, "b", 0), "a", "b")).toEqual([empty("a"), empty("m"), empty("b")]);
  });
});

describe("a cut that has the unknown content on the clipboard", () => {
  const blocks = [p("a", { text: "one" }, { type: "poll", attrs: { q: 1 } }), callout, { id: "q", type: "blockquote", children: [{ ...callout, id: "c2", children: [line("deep")] }] }, line("b")];

  it("removes it with the text around it, and one undo brings it back", () => {
    const editor = editorWith(blocks, range("a", 1, "b", 1));
    const before = editor.doc;
    expect(editor.run("deleteSelection", { removesUnknown: true })).toEqual({ ok: true });
    expect(editor.doc.blocks).toEqual([p("a", { text: "o" })]);
    editor.run("undo");
    expect(editor.doc).toEqual(before);
  });

  it("leaves it in place while suggesting", () => {
    const [plain, cut] = [undefined, { removesUnknown: true }].map((args) => {
      const editor = editorWith(blocks, range("a", 1, "b", 1));
      editor.run("setSuggesting", { on: true });
      editor.run("deleteSelection", args);
      return editor.doc.blocks.filter(({ id }) => id !== "b").map(({ type, children }) => ({ type, children: children?.length }));
    });
    expect(cut).toEqual(plain);
    expect(cut!.map(({ type }) => type)).toContain("callout_v9");
  });
});

it("copied blocks and what is cut add up to the document, wherever the selection is (property)", () => {
  const doc: Block[] = [
    line("one"),
    callout,
    { id: "l", type: "bullet_list", children: [{ id: "i1", type: "list_item", children: [line("two")] }, { id: "i2", type: "list_item", children: [line("three"), { ...callout, id: "c2", children: [line("four")] }] }] },
    { id: "q", type: "blockquote", children: [{ ...known, id: "h" }] },
    line("five"),
  ];
  const places = [["one", 3], ["two", 3], ["three", 5], ["h", 5], ["five", 4]] as const;
  let seed = 7;
  const next = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
  const textOf = (blocks: readonly Block[]): string => blocks.map((block) => (block.content ? block.content.map((inline) => ("text" in inline ? inline.text : "*")).join("") : textOf(block.children ?? []))).join("");
  for (let run = 0; run < propertyRuns(); run++) {
    const point = () => {
      const [blockId, length] = places[next(places.length)]!;
      return { blockId, offset: next(length + 1) };
    };
    const editor = editorWith(doc, { kind: "text", anchor: point(), head: point() });
    const { selection } = editor;
    const taken = copied(editor);
    if (!taken) continue;
    const before = editor.doc;
    expect(editor.run("deleteSelection", { removesUnknown: true })).toEqual({ ok: true });
    expect(textOf(taken).length + textOf(editor.doc.blocks).length, JSON.stringify(selection)).toBe(textOf(doc).length);
    const elsewhere = pasteInNew(taken);
    expect(elsewhere.result, JSON.stringify(selection)).toEqual({ ok: true });
    expect(textOf(elsewhere.editor.doc.blocks)).toBe(textOf(taken));
    expect(validateDoc(elsewhere.editor.doc, defaultSchema).ok).toBe(true);
    editor.run("undo");
    expect(editor.doc).toEqual(before);
    expect(findBlock(editor.doc, "c")).toEqual(callout);
  }
});

it("a table inside a block of unknown type keeps its cells in their columns when pasted", () => {
  const table = anchoredTable([["a", "b/c2"], ["c", "d", "e"]], "t");
  const { editor, result } = pasteInNew([{ ...callout, children: [table] }]);
  expect(result).toEqual({ ok: true });
  const pasted = editor.doc.blocks.find((block) => block.type === "callout_v9")!.children![0]!;
  expect(pasted.id).not.toBe(table.id);
  const grid = tableGrid(pasted);
  expect(grid.ok && grid.value.problems).toEqual([]);
  expect(grid.ok && grid.value.cells.map(({ row, column, colspan }) => [row, column, colspan])).toEqual([[0, 0, 1], [0, 1, 2], [1, 0, 1], [1, 1, 1], [1, 2, 1]]);
});
