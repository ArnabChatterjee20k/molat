import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { tableGrid, canRunCommand, createEditor, createState, MAX_INSERT_BLOCKS, MAX_INSERT_DEPTH, MAX_INSERT_TEXT, runCommand, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, EditorState, Result } from "../src/index.ts";
import { parse, render } from "./doc-text.ts";
import { anchoredTable, docWith, positionalTable } from "./table-doc.ts";

const user: Actor = { kind: "user", id: "u1" };

function stateOf(text: string): EditorState {
  const parsed = parse(text);
  return createState({ doc: parsed.doc, ...(parsed.selection ? { selection: parsed.selection } : {}) });
}

/** A slice written like a document; its ids (b1, b2, ...) overlap the target document's on purpose. */
function sliceOf(text: string): Block[] {
  return [...parse(text).doc.blocks];
}

/** Pastes `slice` (document text or blocks) at the caret of `before` and renders the result. */
function paste(before: string, slice: string | readonly Block[]): string {
  const blocks = typeof slice === "string" ? sliceOf(slice) : slice;
  const result = runCommand(stateOf(before), "insertContent", { blocks }, user);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return render(result.value.state.doc, result.value.state.selection);
}

function refusal(before: string, blocks: unknown): { code: string; unchanged: boolean } {
  const state = stateOf(before);
  const result: Result<unknown> = runCommand(state, "insertContent", { blocks }, user);
  if (result.ok) throw new Error("expected a refusal");
  return { code: result.error.code, unchanged: canRunCommand(state, "insertContent", { blocks }, user) === false };
}

describe("insertContent into a paragraph", () => {
  const cases: [name: string, before: string, slice: string, after: string][] = [
    ["a single text block goes in at the caret, marks kept", "<p>ab|c</p>", "<p>X<b>Y</b></p>", "<p>abX<b>Y</b>|c</p>"],
    ["pasted text takes no marks from the caret", "<p><b>ab|</b></p>", "<p>x</p>", "<p><b>ab</b>x|</p>"],
    ["the first block joins the text before the caret and the last the text after it", "<p>ab|cd</p>", "<p>x</p><p>y</p>", "<p>abx</p><p>y|cd</p>"],
    ["marks on the first and last blocks are kept", "<p>a|b</p>", "<p>x<b>y</b></p><p><i>z</i></p>", "<p>ax<b>y</b></p><p><i>z</i>|b</p>"],
    ["blocks between the first and last go in as they are", "<p>a|b</p>", "<p>x</p><h2>m</h2><p>y</p>", "<p>ax</p><h2>m</h2><p>y|b</p>"],
    ["at the start of a block", "<p>|ab</p>", "<p>x</p><p>y</p>", "<p>x</p><p>y|ab</p>"],
    ["at the end of a block", "<p>ab|</p>", "<p>x</p><p>y</p>", "<p>abx</p><p>y|</p>"],
    ["at the end of a heading the heading keeps its type", "<h1>ab|</h1>", "<p>x</p><p>y</p>", "<h1>abx</h1><p>y|</p>"],
    ["into an empty block the first block's type is taken", "<p>|</p>", "<h2>T</h2><p>x</p>", "<h2>T</h2><p>x|</p>"],
    ["a block that is not text goes between the two halves", "<p>a|b</p>", "<hr/><p>x</p>", "<p>a</p><hr/><p>x|b</p>"],
    ["a pasted block that ends the slice and is not text leaves the rest after it", "<p>ab|</p>", "<hr/>", "<p>ab</p><hr/><p>|</p>"],
    ["a pasted rule replaces an empty block", "<p>|</p>", "<hr/>", "<hr/><p>|</p>"],
    ["line breaks in pasted code become hard breaks", "<p>a|b</p>", "<pre>c\nd</pre>", "<p>ac<br/>d|b</p>"],
    ["a list pasted at the end of a paragraph ends the paste inside its last item", "<p>ab|</p>", "<ul><li><p>x</p></li><li><p>y</p></li></ul>", "<p>ab</p><ul><li><p>x</p></li><li><p>y|</p></li></ul>"],
    ["text after the caret follows a pasted list in its own block", "<p>a|b</p>", "<ul><li><p>x</p></li></ul>", "<p>a</p><ul><li><p>x</p></li></ul><p>|b</p>"],
    ["a single block that holds no text is placed after the caret's block", "<p>a|b</p>", "<bq><p>q</p></bq>", "<p>a</p><bq><p>q</p></bq><p>|b</p>"],
  ];
  for (const [name, before, slice, after] of cases) it(name, () => expect(paste(before, slice)).toBe(after));

  it("a nonempty selection is replaced first", () => {
    expect(paste("<p>a[bc]d</p>", "<p>X</p>")).toBe("<p>aX|d</p>");
    expect(paste("<p>a[b</p><p>c]d</p>", "<p>x</p><p>y</p>")).toBe("<p>ax</p><p>y|d</p>");
    expect(paste("<p>a[b</p><p>mid</p><p>c]d</p>", "<hr/>")).toBe("<p>a</p><hr/><p>|d</p>");
  });

  it("an empty slice changes nothing, not even the selection", () => {
    const state = stateOf("<p>a[bc]d</p>");
    const result = runCommand(state, "insertContent", { blocks: [] }, user);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.state.doc).toEqual(state.doc);
    expect(result.value.state.selection).toEqual(state.selection);
    expect(result.value.transaction.ops).toEqual([]);
    expect(undo(result.value.state, user).ok).toBe(false);
  });

  it("a block with no text changes the document by nothing but the selection's replacement", () => {
    expect(paste("<p>a[bc]d</p>", "<p></p>")).toBe("<p>a|d</p>");
  });
});

describe("insertContent into a list item", () => {
  const cases: [name: string, before: string, slice: string, after: string][] = [
    ["a pasted list's items join the list after the caret's item", "<ul><li><p>a|</p></li></ul>", "<ul><li><p>x</p></li><li><p>y</p></li></ul>", "<ul><li><p>a</p></li><li><p>x</p></li><li><p>y|</p></li></ul>"],
    ["text after the caret goes to an item after the pasted ones", "<ul><li><p>a|b</p></li></ul>", "<ul><li><p>x</p></li></ul>", "<ul><li><p>a</p></li><li><p>x</p></li><li><p>|b</p></li></ul>"],
    ["items of another kind of list take the list's item type", "<ul><li><p>a|</p></li></ul>", "<tl><ti checked=true><p>x</p></ti></tl>", "<ul><li><p>a</p></li><li><p>x|</p></li></ul>"],
    ["task items from a bullet list become task items", "<tl><ti><p>a|</p></ti></tl>", "<ul><li><p>x</p></li></ul>", "<tl><ti><p>a</p></ti><ti><p>x|</p></ti></tl>"],
    ["an empty item gives way to the pasted items", "<ul><li><p>|</p></li></ul>", "<ul><li><p>x</p></li><li><p>y</p></li></ul>", "<ul><li><p>x</p></li><li><p>y|</p></li></ul>"],
    ["the first text block joins the item's text and the list's items follow", "<ul><li><p>a|</p></li></ul>", "<p>x</p><ul><li><p>y</p></li></ul>", "<ul><li><p>ax</p></li><li><p>y|</p></li></ul>"],
    ["a list pasted into a nested item stays in that sub-list", "<ul><li><p>a</p><ul><li><p>b|</p></li></ul></li></ul>", "<ul><li><p>x</p></li></ul>", "<ul><li><p>a</p><ul><li><p>b</p></li><li><p>x|</p></li></ul></li></ul>"],
    ["blocks without a list go inside the item", "<ul><li><p>a|</p></li></ul>", "<p>x</p><p>y</p>", "<ul><li><p>ax</p><p>y|</p></li></ul>"],
    ["a single text block goes into the item's text", "<ul><li><p>a|b</p></li></ul>", "<p>X</p>", "<ul><li><p>aX|b</p></li></ul>"],
    ["children that follow the caret's block move with the text after the caret", "<ul><li><p>a|b</p><ul><li><p>n</p></li></ul></li></ul>", "<ul><li><p>x</p></li></ul>", "<ul><li><p>a</p></li><li><p>x</p></li><li><p>|b</p><ul><li><p>n</p></li></ul></li></ul>"],
  ];
  for (const [name, before, slice, after] of cases) it(name, () => expect(paste(before, slice)).toBe(after));
});

describe("insertContent into a code block", () => {
  const cases: [name: string, before: string, slice: string, after: string][] = [
    ["marks are dropped and the text goes in as it is", "<pre>a|b</pre>", "<p>x<b>y</b></p>", "<pre>axy|b</pre>"],
    ["blocks become lines", "<pre>a|b</pre>", "<p>x</p><p>y</p>", "<pre>ax\ny|b</pre>"],
    ["lists and nested blocks are flattened to their text, in reading order", "<pre>|</pre>", "<h2>t</h2><ul><li><p>a</p><p>b</p></li></ul><bq><p>c</p></bq>", "<pre>t\na\nb\nc|</pre>"],
    ["a hard break is a line break", "<pre>|</pre>", "<p>a<br/>b</p>", "<pre>a\nb|</pre>"],
    ["blocks without text add nothing", "<pre>a|</pre>", "<hr/>", "<pre>a|</pre>"],
    ["a selection in the code is replaced", "<pre>a[bc]d</pre>", "<p>X</p>", "<pre>aX|d</pre>"],
  ];
  for (const [name, before, slice, after] of cases) it(name, () => expect(paste(before, slice)).toBe(after));
});

describe("insertContent block ids", () => {
  function idsOf(blocks: readonly Block[]): string[] {
    return blocks.flatMap((block) => [block.id, ...idsOf(block.children ?? [])]);
  }

  it("gives every pasted block, nested ones included, a new id", () => {
    const slice = sliceOf("<p>x</p><ul><li><p>a</p><ul><li><p>b</p></li></ul></li></ul><bq><p>q</p></bq><p>y</p>");
    const state = stateOf("<p>a|b</p>");
    const result = runCommand(state, "insertContent", { blocks: slice }, user);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const before = new Set(idsOf(state.doc.blocks));
    const pasted = new Set(idsOf(slice));
    const after = idsOf(result.value.state.doc.blocks);
    expect(new Set(after).size).toBe(after.length);
    const added = after.filter((id) => !before.has(id));
    expect(added.length).toBeGreaterThanOrEqual(8);
    for (const id of added) expect(pasted.has(id), id).toBe(false);
    expect(validateDoc(result.value.state.doc, result.value.state.schema).ok).toBe(true);
  });

  it("pasting the same slice twice gives two sets of ids", () => {
    const editor = createEditor({ doc: parse("<p>a|b</p>").doc, selection: parse("<p>a|b</p>").selection! });
    const slice = sliceOf("<ul><li><p>x</p></li></ul>");
    expect(editor.run("insertContent", { blocks: slice }).ok).toBe(true);
    expect(editor.run("insertContent", { blocks: slice }).ok).toBe(true);
    const ids = JSON.stringify(editor.doc).match(/"id":"[^"]+"/g)!;
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("insertContent undo", () => {
  const cases: [before: string, slice: string][] = [
    ["<p>ab|cd</p>", "<p>x</p><p>y</p>"],
    ["<p>a[b</p><p>c]d</p>", "<p>x</p><ul><li><p>y</p></li></ul>"],
    ["<ul><li><p>a|b</p><ul><li><p>n</p></li></ul></li></ul>", "<ul><li><p>x</p></li></ul>"],
    ["<pre>a|b</pre>", "<p>x</p><p>y</p>"],
    ["<p>|</p>", "<h2>T</h2><hr/>"],
  ];
  for (const [before, slice] of cases) {
    it(`one undo restores ${before} after pasting ${slice}`, () => {
      const state = stateOf(before);
      const pasted = runCommand(state, "insertContent", { blocks: sliceOf(slice) }, user);
      expect(pasted.ok).toBe(true);
      if (!pasted.ok) return;
      expect(pasted.value.state.doc).not.toEqual(state.doc);
      const undone = undo(pasted.value.state, user);
      expect(undone.ok).toBe(true);
      if (!undone.ok) return;
      expect(undone.value.state.doc).toEqual(state.doc);
    });
  }
});

describe("insertContent refusals", () => {
  it("refuses a block the schema doesn't allow where it would land, and changes nothing", () => {
    expect(refusal("<p>a|</p>", [{ id: "x", type: "list_item", children: [] }])).toEqual({ code: "schema_violation", unchanged: true });
    expect(refusal("<p>a|b</p>", [{ id: "x", type: "table_row", children: [] }])).toEqual({ code: "schema_violation", unchanged: true });
  });

  it("refuses a block type the schema doesn't know", () => {
    expect(refusal("<p>a|</p>", [{ id: "x", type: "no_such_block", content: [] }, { id: "y", type: "paragraph", content: [] }]).code).toBe("schema_violation");
  });

  it("refuses table rows and cells pasted into a table", () => {
    const state = createState({ doc: docWith(anchoredTable([["a"]])), selection: { kind: "text", anchor: { blockId: "pa", offset: 1 }, head: { blockId: "pa", offset: 1 } } });
    const slice = [{ id: "x", type: "table", children: [] }, { id: "y", type: "paragraph", content: [{ text: "z" }] }];
    const result = runCommand(state, "insertContent", { blocks: slice }, user);
    expect(result.ok ? "" : result.error.code).toBe("schema_violation");
  });

  it("refuses a text block that holds children, and a container that holds content", () => {
    expect(refusal("<p>a|</p>", [{ id: "x", type: "paragraph", content: [], children: [{ id: "y", type: "paragraph", content: [] }] }, { id: "z", type: "paragraph", content: [] }]).code).toBe("schema_violation");
    expect(refusal("<p>a|</p>", [{ id: "x", type: "bullet_list", content: [{ text: "t" }] }]).code).toBe("schema_violation");
  });

  it("refuses a block with an attr value the schema rejects", () => {
    expect(refusal("<p>a|</p>", [{ id: "y", type: "paragraph", content: [] }, { id: "x", type: "heading", attrs: { level: 9 }, content: [{ text: "t" }] }]).code).toBe("schema_violation");
  });

  it("refuses arguments of the wrong shape with invalid_arguments", () => {
    for (const blocks of ["x", null, [null], [{}], [{ type: 1 }], [{ type: "paragraph", content: "t" }], [{ type: "bullet_list", children: {} }], [{ type: "paragraph", content: [{}] }], [{ type: "paragraph", content: [{ text: "t", marks: [1] }] }], [{ type: "paragraph", attrs: [] }]]) {
      expect(refusal("<p>a|</p>", blocks).code, JSON.stringify(blocks)).toBe("invalid_arguments");
    }
    const result = runCommand(stateOf("<p>a|</p>"), "insertContent", undefined, user);
    expect(result.ok ? "" : result.error.code).toBe("invalid_arguments");
  });

  it("refuses a slice with too many blocks, too much text or too much nesting, with a code", () => {
    const paragraph = (): Block => ({ id: "p", type: "paragraph", content: [{ text: "a" }] });
    expect(refusal("<p>a|</p>", Array.from({ length: MAX_INSERT_BLOCKS + 1 }, paragraph)).code).toBe("too_large");
    const wide: Block = { id: "l", type: "bullet_list", children: Array.from({ length: MAX_INSERT_BLOCKS + 1 }, () => ({ id: "i", type: "list_item", children: [] })) };
    expect(refusal("<p>a|</p>", [wide]).code).toBe("too_large");
    const long: Block = { id: "t", type: "paragraph", content: [{ text: "a".repeat(MAX_INSERT_TEXT + 1) }] };
    expect(refusal("<p>a|</p>", [long]).code).toBe("too_large");
    const halves: Block[] = [{ id: "t", type: "paragraph", content: [{ text: "a".repeat(MAX_INSERT_TEXT) }] }, paragraph()];
    expect(refusal("<p>a|</p>", halves).code).toBe("too_large");
    expect(refusal("<p>a|</p>", [nested(MAX_INSERT_DEPTH + 1)]).code).toBe("too_deep");
  });

  it("takes a slice as large as the caps allow", () => {
    const result = runCommand(stateOf("<p>a|</p>"), "insertContent", { blocks: [nested(MAX_INSERT_DEPTH)] }, user);
    expect(result.ok).toBe(true);
  });
});

/** A paragraph inside `depth - 1` blockquotes. */
function nested(depth: number): Block {
  let inner: Block = { id: "leaf", type: "paragraph", content: [{ text: "a" }] };
  for (let level = 1; level < depth; level++) inner = { id: `q${level}`, type: "blockquote", children: [inner] };
  return inner;
}

describe("insertContent and review marks", () => {
  it("keeps the text of a reviewed passage and drops its comment and suggestion marks", () => {
    const author = { kind: "user", id: "someone" };
    const slice: Block[] = [
      {
        id: "x",
        type: "paragraph",
        content: [
          { text: "new", marks: [{ type: "insertion", attrs: { suggestion: "s1", author } }] },
          { text: "old", marks: [{ type: "deletion", attrs: { suggestion: "s1", author } }, { type: "bold" }] },
          { text: "c", marks: [{ type: "comment", attrs: { thread: "t1" } }] },
        ],
      },
    ];
    expect(paste("<p>a|b</p>", slice)).toBe("<p>anew<b>old</b>c|b</p>");
    expect(paste("<p>a|b</p>", [...slice, ...sliceOf("<p>z</p>")])).toBe("<p>anew<b>old</b>c</p><p>z|b</p>");
  });
});

describe("insertContent with an editor", () => {
  it("runs through run() and can() and is one history step", () => {
    const parsed = parse("<p>ab|cd</p>");
    const editor = createEditor({ doc: parsed.doc, selection: parsed.selection! });
    const blocks = sliceOf("<p>x</p><p>y</p>");
    expect(editor.can("insertContent", { blocks })).toBe(true);
    expect(editor.run("insertContent", { blocks }).ok).toBe(true);
    expect(render(editor.doc, editor.selection)).toBe("<p>abx</p><p>y|cd</p>");
    expect(editor.run("undo").ok).toBe(true);
    expect(render(editor.doc)).toBe("<p>abcd</p>");
  });

  it("replaces a selected block first, like typing", () => {
    const state = createState({ doc: parse("<hr/>").doc, selection: { kind: "blocks", blockIds: ["b1"] } });
    const result = runCommand(state, "insertContent", { blocks: sliceOf("<p>x</p>") }, user);
    expect(result.ok).toBe(true);
    if (result.ok) expect(validateDoc(result.value.state.doc, result.value.state.schema).ok).toBe(true);
  });
});

describe("insertContent on hostile slices", () => {
  /** Runs `work` once to warm up, then times the fastest of three runs. */
  function timed<T>(work: () => T): { ms: number; value: T } {
    work();
    const { ms, value } = timeFastest(work);
    return { ms, value };
  }

  const refusalCodes = ["too_large", "too_deep", "schema_violation", "invalid_arguments"];
  const isOkOrRefused = (result: Result<unknown>) => result.ok || refusalCodes.includes(result.error.code);

  it("handles many blocks within the time budget", () => {
    const blocks: Block[] = Array.from({ length: MAX_INSERT_BLOCKS }, (_, i) => ({ id: `p${i}`, type: "paragraph", content: [{ text: "a".repeat(60) }] }));
    const state = stateOf("<p>ab|cd</p>");
    const { ms, value } = timed(() => runCommand(state, "insertContent", { blocks }, user));
    expect(isOkOrRefused(value)).toBe(true);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("handles a long list of tiny items and a long run of marks within the time budget", () => {
    const items: Block[] = Array.from({ length: 2000 }, (_, i) => ({ id: `i${i}`, type: "list_item", children: [{ id: `t${i}`, type: "paragraph", content: [{ text: "x" }] }] }));
    const list: Block = { id: "l", type: "bullet_list", children: items };
    const marked: Block = { id: "m", type: "paragraph", content: Array.from({ length: 20_000 }, (_, i) => ({ text: "ab", marks: [{ type: i % 2 ? "bold" : "italic" }] })) };
    for (const [before, blocks] of [["<ul><li><p>a|</p></li></ul>", [list]], ["<p>a|b</p>", [list]], ["<p>a|b</p>", [marked, list]]] as const) {
      const state = stateOf(before);
      const { ms, value } = timed(() => runCommand(state, "insertContent", { blocks }, user));
      expect(isOkOrRefused(value), before).toBe(true);
      expect(ms, before).toBeLessThan(timeBudgetMs());
    }
  });

  it("refuses over-nested, over-wide and over-long slices at once, with a code", () => {
    const deep = nested(MAX_INSERT_DEPTH + 1);
    const wide: Block[] = Array.from({ length: MAX_INSERT_BLOCKS + 1 }, (_, i) => ({ id: `w${i}`, type: "horizontal_rule" }));
    const long: Block = { id: "t", type: "paragraph", content: Array.from({ length: MAX_INSERT_TEXT / 4 + 1 }, () => ({ text: "abcd" })) };
    for (const blocks of [[deep], wide, [long]]) {
      const state = stateOf("<p>a|</p>");
      const { ms, value } = timed(() => runCommand(state, "insertContent", { blocks }, user));
      expect(value.ok ? "" : value.error.code).toMatch(/^too_(large|deep)$/);
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });

  it("copes with a cyclic children list and a shared block repeated many times", () => {
    const cyclic: { id: string; type: string; children: unknown[] } = { id: "c", type: "blockquote", children: [] };
    cyclic.children.push(cyclic);
    expect(["too_deep", "too_large"]).toContain(refusal("<p>a|</p>", [cyclic]).code);
    const shared: Block = { id: "s", type: "blockquote", children: [{ id: "u", type: "paragraph", content: [{ text: "z" }] }] };
    const result = runCommand(stateOf("<p>a|</p>"), "insertContent", { blocks: Array.from({ length: 200 }, () => shared) }, user);
    expect(result.ok).toBe(true);
    if (result.ok) expect(validateDoc(result.value.state.doc, result.value.state.schema).ok).toBe(true);
  });
});

describe("insertContent with tables", () => {
  function pastedTables(before: string, table: Block): Block[] {
    const result = runCommand(stateOf(before), "insertContent", { blocks: [table] }, user);
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    return result.value.state.doc.blocks.filter((block) => block.type === "table");
  }

  it("keeps a pasted table well-formed: every cell names the new id of its column", () => {
    const source = anchoredTable([["a/c2"], ["b", "c"]]);
    const [table] = pastedTables("<p>x|</p>", source);
    const grid = tableGrid(table!);
    expect(grid.ok && grid.value.problems).toEqual([]);
    expect(grid.ok && grid.value.isAnchored).toBe(true);
    const oldColumns = new Set(source.children!.filter((child) => child.type === "table_column").map((child) => child.id));
    const newColumns = table!.children!.filter((child) => child.type === "table_column").map((child) => child.id);
    expect(newColumns).toHaveLength(oldColumns.size);
    for (const id of newColumns) expect(oldColumns.has(id)).toBe(false);
    const cells = table!.children!.filter((child) => child.type === "table_row").flatMap((row) => row.children!);
    for (const cell of cells) expect(newColumns).toContain(cell.attrs?.column);
  });

  it("keeps a table inside a cell of a pasted table well-formed: each cell names a column of its own table", () => {
    // Both tables use the column ids c0 and c1.
    const inner = anchoredTable([["x", "y"]], "inner");
    const outer = anchoredTable([["a", "b"]]);
    const holding: Block = { ...outer, children: outer.children!.map((child) => (child.type === "table_row" ? { ...child, children: child.children!.map((cell, i) => (i === 1 ? { ...cell, children: [...cell.children!, inner] } : cell)) } : child)) };
    const [table] = pastedTables("<p>x|</p>", holding);
    const pastedInner = table!.children!.at(-1)!.children![1]!.children![1]!;
    for (const pasted of [table!, pastedInner]) {
      const grid = tableGrid(pasted);
      expect(grid.ok && grid.value.problems, pasted.id).toEqual([]);
      expect(grid.ok && grid.value.isAnchored, pasted.id).toBe(true);
    }
  });

  it("refuses a whole table pasted with the caret in a cell, and changes nothing", () => {
    const caret = { blockId: "pa", offset: 1 };
    const state = createState({ doc: docWith(anchoredTable([["a"]])), selection: { kind: "text", anchor: caret, head: caret } });
    const blocks = [anchoredTable([["x", "y"]], "pasted")];
    const result = runCommand(state, "insertContent", { blocks }, user);
    expect(result.ok ? "" : result.error.code).toBe("schema_violation");
    expect(canRunCommand(state, "insertContent", { blocks }, user)).toBe(false);
  });

  it("keeps cells in the first of two columns with the same id, where the table showed them", () => {
    const source = anchoredTable([["a", "b"]]);
    const repeated: Block = { ...source, children: [source.children![0]!, source.children![0]!, ...source.children!.slice(1)] };
    const columnsOf = (table: Block) => {
      const grid = tableGrid(table);
      return grid.ok ? grid.value.cells.map((cell) => cell.column) : grid.error.code;
    };
    expect(columnsOf(repeated)).toEqual([0, 2]);
    const [table] = pastedTables("<p>x|</p>", repeated);
    expect(columnsOf(table!)).toEqual([0, 2]);
  });

  it("pastes a table written without columns as it is", () => {
    const [table] = pastedTables("<p>x|</p>", positionalTable([["a", "b"]]));
    const grid = tableGrid(table!);
    expect(grid.ok && grid.value.problems).toEqual([]);
  });

  it("drops a column name the table doesn't have, so the cell takes the next free slot", () => {
    const source = anchoredTable([["a", "b"]]);
    const stray: Block = { ...source, children: source.children!.map((child) => (child.type === "table_row" ? { ...child, children: child.children!.map((cell, i) => (i === 0 ? { ...cell, attrs: { column: "nope" } } : cell)) } : child)) };
    const [table] = pastedTables("<p>x|</p>", stray);
    const grid = tableGrid(table!);
    expect(grid.ok && grid.value.problems).toEqual([]);
  });
});
