import { describe, expect, it } from "vitest";
import { canRunCommand, createEditor, createState, runCommand } from "../src/index.ts";
import type { Actor, Block, EditorState, Result, Selection } from "../src/index.ts";
import { parse, render } from "./doc-text.ts";

const user: Actor = { kind: "user", id: "u1" };

function stateOf(text: string, selection?: Selection): EditorState {
  const parsed = parse(text);
  return createState({ doc: parsed.doc, ...(selection ?? parsed.selection ? { selection: (selection ?? parsed.selection)! } : {}) });
}

/** Runs a command on a document written in the test text form and renders the result. */
function run(before: string, command: string, args?: Record<string, unknown>): string {
  const result = runCommand(stateOf(before), command, args, user);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return render(result.value.state.doc, result.value.state.selection);
}

function can(before: string, command: string, args?: Record<string, unknown>): boolean {
  return canRunCommand(stateOf(before), command, args, user);
}

type Case = [before: string, after: string, args?: Record<string, unknown>];

function table(command: string, cases: Case[]): void {
  describe(command, () => {
    for (const [before, after, args] of cases) {
      it(`${before} → ${after}`, () => expect(run(before, command, args)).toBe(after));
    }
  });
}

table("insertText", [
  ["<p>ab|c</p>", "<p>abX|c</p>", { text: "X" }],
  ["<p>a[bc]d</p>", "<p>aX|d</p>", { text: "X" }],
  ["<p>a[b</p><p>c]d</p>", "<p>aX|d</p>", { text: "X" }],
  ["<p><b>ab|</b>c</p>", "<p><b>abX</b>|c</p>", { text: "X" }],
  ['<p><a href="u">ab|</a></p>', '<p><a href="u">ab</a>X|</p>', { text: "X" }],
  ['<p><a href="u">a|b</a></p>', '<p><a href="u">aX|b</a></p>', { text: "X" }],
  ["<p>a|b</p>", "<p>aX</p><p>Y|b</p>", { text: "X\nY" }],
  ["<pre>a|</pre>", "<pre>ax\ny|</pre>", { text: "x\ny" }],
  ["<ul><li><p>a|</p></li></ul>", "<ul><li><p>ax</p></li><li><p>y|</p></li></ul>", { text: "x\ny" }],
  // A blank line in pasted text stays in the list (it is not Enter in an empty item).
  ["<ul><li><p>a|</p></li></ul>", "<ul><li><p>ax</p></li><li><p></p></li><li><p>y|</p></li></ul>", { text: "x\n\ny" }],
]);

table("deleteBackward", [
  ["<p>ab|c</p>", "<p>a|c</p>"],
  ["<p>a😀|</p>", "<p>a|</p>"],
  ["<p>a👨‍👩‍👧|</p>", "<p>a|</p>"],
  ["<p>ab</p><p>|cd</p>", "<p>ab|cd</p>"],
  ["<h1>|ab</h1>", "<p>|ab</p>"],
  ["<ul><li><p>|a</p></li><li><p>b</p></li></ul>", "<p>|a</p><ul><li><p>b</p></li></ul>"],
  ["<ul><li><p>a</p></li><li><p>|b</p></li></ul>", "<ul><li><p>a</p></li></ul><p>|b</p>"],
  ["<ul><li><p>a</p><ul><li><p>|b</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>|b</p></li></ul>"],
  ["<hr/><p>|a</p>", "<p>|a</p>"],
  ["<bq><p>|a</p><p>b</p></bq>", "<p>|a</p><bq><p>b</p></bq>"],
  ["<ul><li><p>a</p></li></ul><p>|b</p>", "<ul><li><p>a|b</p></li></ul>"],
  ["<pre>x</pre><p>|<b>y</b></p>", "<pre>x|y</pre>"],
  ["<p>a[bc</p><p>d]e</p>", "<p>a|e</p>"],
]);

table("deleteForward", [
  ["<p>a|bc</p>", "<p>a|c</p>"],
  ["<p>a|😀b</p>", "<p>a|b</p>"],
  ["<p>ab|</p><p>cd</p>", "<p>ab|cd</p>"],
  ["<p>a|</p><hr/><p>b</p>", "<p>a|</p><p>b</p>"],
  ["<p>a|</p><ul><li><p>b</p></li></ul>", "<p>a|b</p>"],
]);

table("deleteSelection", [
  ["<p>a[b]c</p>", "<p>a|c</p>"],
  ["<p>a[b</p><p>c</p><p>d]e</p>", "<p>a|e</p>"],
  ["<p>a[b</p><ul><li><p>c]d</p></li></ul>", "<p>a|d</p>"],
  ["<p>a[b</p><ul><li><p>c]d</p></li><li><p>e</p></li></ul>", "<p>a|d</p><ul><li><p>e</p></li></ul>"],
  ["<p>]ab</p><p>cd[</p>", "<p>|</p>"],
]);

table("splitBlock", [
  ["<p>ab|cd</p>", "<p>ab</p><p>|cd</p>"],
  ["<h1>ab|</h1>", "<h1>ab</h1><p>|</p>"],
  ["<h1>a|b</h1>", "<h1>a</h1><h1>|b</h1>"],
  ["<h1>|ab</h1>", "<h1></h1><h1>|ab</h1>"],
  ["<p>a[b]c</p>", "<p>a</p><p>|c</p>"],
  ["<ul><li><p>ab|cd</p></li></ul>", "<ul><li><p>ab</p></li><li><p>|cd</p></li></ul>"],
  ["<ul><li><p>a|</p><ul><li><p>b</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>|</p><ul><li><p>b</p></li></ul></li></ul>"],
  ["<ul><li><p>a</p></li><li><p>|</p></li></ul>", "<ul><li><p>a</p></li></ul><p>|</p>"],
  ["<ul><li><p>a</p><ul><li><p>|</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>|</p></li></ul>"],
  ["<tl><ti checked=true><p>a|</p></ti></tl>", "<tl><ti checked=true><p>a</p></ti><ti><p>|</p></ti></tl>"],
  // Enter at the start opens an empty item above; the item keeps its tick and what is nested in it.
  ["<tl><ti checked=true><p>|a</p></ti></tl>", "<tl><ti><p></p></ti><ti checked=true><p>|a</p></ti></tl>"],
  ["<ul><li><p>|a</p><ul><li><p>b</p></li></ul></li></ul>", "<ul><li><p></p></li><li><p>|a</p><ul><li><p>b</p></li></ul></li></ul>"],
  ["<ul><li><p>a</p><p>|b</p></li></ul>", "<ul><li><p>a</p><p></p></li><li><p>|b</p></li></ul>"],
  ["<tl><ti checked=true><p>|</p><tl><ti><p>b</p></ti></tl></ti></tl>", "<tl><ti checked=true><p></p></ti><ti><p>|</p><tl><ti><p>b</p></ti></tl></ti></tl>"],
  ["<pre>a|</pre>", "<pre>a\n|</pre>"],
  ["<pre>a\n|</pre>", "<pre>a</pre><p>|</p>"],
]);

table("toggleMark", [
  ["<p>a[bc]d</p>", "<p>a<b>[bc</b>]d</p>", { type: "bold" }],
  ["<p>a<b>[bc</b>]d</p>", "<p>a[bc]d</p>", { type: "bold" }],
  ["<p>[a<b>b</b>]</p>", "<p><b>[ab</b>]</p>", { type: "bold" }],
  ["<p>[<b>ab</b>]</p>", "<p><code>[ab</code>]</p>", { type: "code" }],
  ["<p>a[b</p><h2>c]d</h2>", "<p>a<i>[b</i></p><h2><i>c</i>]d</h2>", { type: "italic" }],
  ['<p>[ab]</p>', '<p><a href="x">[ab</a>]</p>', { type: "link", attrs: { href: "x" } }],
  ['<p><a href="x">[ab</a>]</p>', '<p><a href="y">[ab</a>]</p>', { type: "link", attrs: { href: "y" } }],
  ["<p>[a<sub>b</sub>]</p>", "<p><sup>[ab</sup>]</p>", { type: "superscript" }],
  // Text in blocks that do not allow the mark (code) does not count when deciding on or off.
  ["<p><b>[ab</b></p><pre>c]</pre>", "<p>[ab</p><pre>c]</pre>", { type: "bold" }],
]);

table("setMark", [["<p>[a<b>b</b>]</p>", "<p><mark color=\"red\">[a<b>b</b></mark>]</p>".replace("<mark color=\"red\">[a<b>b</b></mark>", "<mark color=\"red\">[a</mark><b><mark color=\"red\">b</mark></b>"), { type: "highlight", attrs: { color: "red" } }]]);

table("removeMark", [["<p><b>[ab</b>]c</p>", "<p>[ab]c</p>", { type: "bold" }]]);

table("setBlockType", [
  ["<p>a|b</p>", "<h2>a|b</h2>", { type: "heading", attrs: { level: 2 } }],
  ["<h2>a|b</h2>", "<p>a|b</p>", { type: "paragraph" }],
  ["<p><b>a|</b></p>", "<pre>a|</pre>", { type: "code_block" }],
  ["<p>a<br/>b|</p>", "<pre>a\nb|</pre>", { type: "code_block" }],
  ["<p>a[b</p><p>c]d</p>", "<h3>a[b</h3><h3>c]d</h3>", { type: "heading", attrs: { level: 3 } }],
]);

table("toggleList", [
  ["<p>a|</p>", "<ul><li><p>a|</p></li></ul>", { type: "bullet_list" }],
  ["<ul><li><p>a|</p></li></ul>", "<p>a|</p>", { type: "bullet_list" }],
  ["<p>a[</p><p>b]</p>", "<ol><li><p>a[</p></li><li><p>b]</p></li></ol>", { type: "ordered_list" }],
  ["<ul><li><p>a|</p></li></ul>", "<tl><ti><p>a|</p></ti></tl>", { type: "task_list" }],
  ["<ul><li><p>a</p></li><li><p>b|</p></li><li><p>c</p></li></ul>", "<ul><li><p>a</p></li></ul><p>b|</p><ul><li><p>c</p></li></ul>", { type: "bullet_list" }],
  ["<bq><p>a|</p></bq>", "<bq><ul><li><p>a|</p></li></ul></bq>", { type: "bullet_list" }],
]);

table("toggleChecked", [
  ["<tl><ti><p>a|b</p></ti></tl>", "<tl><ti checked=true><p>a|b</p></ti></tl>"],
  ["<tl><ti checked=true><p>a|b</p></ti></tl>", "<tl><ti><p>a|b</p></ti></tl>"],
  // Of several, all are ticked unless they all are.
  ["<tl><ti checked=true><p>[a</p></ti><ti><p>b]</p></ti><ti><p>c</p></ti></tl>", "<tl><ti checked=true><p>[a</p></ti><ti checked=true><p>b]</p></ti><ti><p>c</p></ti></tl>"],
  ["<tl><ti checked=true><p>[a</p></ti><ti checked=true><p>b]</p></ti></tl>", "<tl><ti><p>[a</p></ti><ti><p>b]</p></ti></tl>"],
  // The nearest item, also from a line or a list inside it.
  ["<tl><ti><p>a</p><tl><ti><p>b|</p></ti></tl></ti></tl>", "<tl><ti><p>a</p><tl><ti checked=true><p>b|</p></ti></tl></ti></tl>"],
  ["<tl><ti><p>a</p><ul><li><p>b|</p></li></ul></ti></tl>", "<tl><ti checked=true><p>a</p><ul><li><p>b|</p></li></ul></ti></tl>"],
]);

table("toggleContainer", [
  // On and off again.
  ["<p>a|</p>", "<bq><p>a|</p></bq>", { type: "blockquote" }],
  ["<bq><p>a|</p></bq>", "<p>a|</p>", { type: "blockquote" }],
  // Several blocks go into one quote, and come out of it together.
  ["<p>a[</p><h1>b]</h1><p>c</p>", "<bq><p>a[</p><h1>b]</h1></bq><p>c</p>", { type: "blockquote" }],
  ["<bq><p>a[</p><h1>b]</h1></bq><p>c</p>", "<p>a[</p><h1>b]</h1><p>c</p>", { type: "blockquote" }],
  // Off in the middle of a quote splits it around the selection.
  ["<bq><p>a</p><p>b|</p><p>c</p></bq>", "<bq><p>a</p></bq><p>b|</p><bq><p>c</p></bq>", { type: "blockquote" }],
  // A quote inside a list item, and off again.
  ["<ul><li><p>a|</p></li></ul>", "<ul><li><bq><p>a|</p></bq></li></ul>", { type: "blockquote" }],
  ["<ul><li><bq><p>a|</p></bq></li></ul>", "<ul><li><p>a|</p></li></ul>", { type: "blockquote" }],
  // Two items of one list: a list can't hold a quote, so the whole list goes in.
  ["<ul><li><p>a[</p></li><li><p>b]</p></li></ul>", "<bq><ul><li><p>a[</p></li><li><p>b]</p></li></ul></bq>", { type: "blockquote" }],
  // A list inside a quote comes out whole.
  ["<bq><ul><li><p>a|</p></li></ul></bq>", "<ul><li><p>a|</p></li></ul>", { type: "blockquote" }],
  // Across a paragraph and a list: both go in.
  ["<p>a[</p><ul><li><p>b]</p></li></ul>", "<bq><p>a[</p><ul><li><p>b]</p></li></ul></bq>", { type: "blockquote" }],
  // Across a quote and a paragraph: the quote merges in instead of nesting.
  ["<bq><p>a[</p></bq><p>b]</p>", "<bq><p>a[</p><p>b]</p></bq>", { type: "blockquote" }],
  // Across two quotes: each block leaves its own quote.
  ["<bq><p>a[</p></bq><bq><p>b]</p></bq>", "<p>a[</p><p>b]</p>", { type: "blockquote" }],
  // Two quotes with an unquoted block between: not all quoted, so on, and the quotes merge into one.
  ["<bq><p>a[</p></bq><p>x</p><bq><p>b]</p></bq>", "<bq><p>a[</p><p>x</p><p>b]</p></bq>", { type: "blockquote" }],
  // A quote in a quote: off takes away one level.
  ["<bq><bq><p>a|</p></bq></bq>", "<bq><p>a|</p></bq>", { type: "blockquote" }],
]);

table("indent", [
  ["<ul><li><p>a</p></li><li><p>b|</p></li></ul>", "<ul><li><p>a</p><ul><li><p>b|</p></li></ul></li></ul>"],
  ["<ul><li><p>a</p><ul><li><p>b</p></li></ul></li><li><p>c|</p></li></ul>", "<ul><li><p>a</p><ul><li><p>b</p></li><li><p>c|</p></li></ul></li></ul>"],
]);

table("outdent", [
  ["<ul><li><p>a</p><ul><li><p>b|</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>b|</p></li></ul>"],
  ["<ul><li><p>a</p><ul><li><p>b|</p></li><li><p>c</p></li></ul></li></ul>", "<ul><li><p>a</p></li><li><p>b|</p><ul><li><p>c</p></li></ul></li></ul>"],
  ["<ul><li><p>a|</p></li></ul>", "<p>a|</p>"],
]);

table("insertHardBreak", [
  ["<p>a|b</p>", "<p>a<br/>|b</p>"],
  ["<pre>a|b</pre>", "<pre>a\n|b</pre>"],
]);

table("insertAtom", [
  ["<p>a|</p>", '<p>a<mention id="u1" label="Ann"/>|</p>', { type: "mention", attrs: { id: "u1", label: "Ann" } }],
  ["<p>|</p>", '<img src="x.png"/><p>|</p>', { type: "image", attrs: { src: "x.png" } }],
  ["<p>a|</p>", "<p>a</p><hr/><p>|</p>", { type: "horizontal_rule" }],
  ["<p>a|</p><p>b</p>", "<p>a</p><hr/><p>|b</p>", { type: "horizontal_rule" }],
  // An empty list item becomes the divider outside its list, splitting it (#309).
  ["<ul><li><p>a</p></li><li><p>|</p></li><li><p>c</p></li></ul>", "<ul><li><p>a</p></li></ul><hr/><p>|</p><ul><li><p>c</p></li></ul>", { type: "horizontal_rule" }],
  ["<ul><li><p>|</p></li></ul>", "<hr/><p>|</p>", { type: "horizontal_rule" }],
  ["<ul><li><p>|</p></li><li><p>b</p></li></ul>", "<hr/><p>|</p><ul><li><p>b</p></li></ul>", { type: "horizontal_rule" }],
  ["<ol><li><p>a</p></li><li><p>|</p></li><li><p>c</p></li></ol>", "<ol><li><p>a</p></li></ol><hr/><p>|</p><ol start=2><li><p>c</p></li></ol>", { type: "horizontal_rule" }],
  ["<ul><li><p>a</p><ul><li><p>|</p></li></ul></li></ul>", "<ul><li><p>a</p><hr/><p>|</p></li></ul>", { type: "horizontal_rule" }],
  ["<ul><li><p>a</p></li><li><p>|</p></li></ul><p>b</p>", "<ul><li><p>a</p></li></ul><hr/><p>|b</p>", { type: "horizontal_rule" }],
  ['<tl><ti><p>|</p></ti></tl>', '<img src="x.png"/><p>|</p>', { type: "image", attrs: { src: "x.png" } }],
  // An item with text keeps the divider after its text, as before.
  ["<ul><li><p>a|</p></li></ul>", "<ul><li><p>a</p><hr/><p>|</p></li></ul>", { type: "horizontal_rule" }],
]);

describe("insertAtom in an empty list item", () => {
  it("is one undo step", () => {
    const state = stateOf("<ul><li><p>a</p></li><li><p>|</p></li><li><p>c</p></li></ul>");
    const inserted = runCommand(state, "insertAtom", { type: "horizontal_rule" }, user);
    if (!inserted.ok) throw new Error(inserted.error.message);
    const undone = runCommand(inserted.value.state, "undo", undefined, user);
    if (!undone.ok) throw new Error(undone.error.message);
    expect(render(undone.value.state.doc, undone.value.state.selection)).toBe(render(state.doc, state.selection));
  });
});

table("selectAll", [
  ["<p>a|</p><ul><li><p>b</p></li></ul>", "<p>[a</p><ul><li><p>b]</p></li></ul>"],
  ["<p>a|</p><hr/><p>b</p>", "<p>[a</p><hr/><p>b]</p>"],
]);

describe("selectAll with something that has no text at an end of the document", () => {
  const text = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
  const image: Block = { id: "image", type: "image", attrs: { src: "https://example.com/a.png", alt: "" } };
  const table: Block = {
    id: "table",
    type: "table",
    children: [
      { id: "column", type: "table_column" },
      { id: "row", type: "table_row", children: [{ id: "cell", type: "table_cell", children: [text("inCell")] }] },
    ],
  };
  const selected = (blocks: Block[]): Selection => {
    const editor = createEditor({ doc: { blocks }, selection: { kind: "text", anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 0 } } });
    expect(editor.run("selectAll")).toMatchObject({ ok: true });
    return editor.selection;
  };

  it.each<[string, Block[]]>([
    ["at the end", [text("a"), image]],
    ["at the start", [image, text("a")]],
    ["inside the last block", [text("a"), { id: "callout", type: "callout", children: [text("b"), image] }]],
  ])("selects every block: %s", (_, blocks) => {
    expect(selected(blocks)).toEqual({ kind: "blocks", blockIds: blocks.map((block) => block.id) });
  });

  it("still selects text when the document starts with a table, whose columns show nothing", () => {
    expect(selected([table, text("a")])).toEqual({ kind: "text", anchor: { blockId: "inCell", offset: 0 }, head: { blockId: "a", offset: 1 } });
  });
});

describe("setBlockType with a blockId", () => {
  const blocks: Block[] = [
    { id: "a", type: "paragraph", content: [{ text: "one" }] },
    { id: "b", type: "code_block", attrs: { language: "js" }, content: [{ text: "two" }] },
  ];
  const start = () => createEditor({ doc: { blocks }, selection: { kind: "text", anchor: { blockId: "a", offset: 1 }, head: { blockId: "b", offset: 1 } } });

  it("changes that block alone, keeps the selection, and is one undo step", () => {
    const editor = start();
    const { selection } = editor;
    expect(editor.run("setBlockType", { type: "code_block", attrs: { language: "go" }, blockId: "b" }).ok).toBe(true);
    expect(editor.doc.blocks).toEqual([blocks[0], { ...blocks[1], attrs: { language: "go" } }]);
    expect(editor.selection).toEqual(selection);
    editor.run("undo");
    expect(editor.doc.blocks).toEqual(blocks);
  });

  it("refuses an id that isn't a text block's", () => {
    for (const blockId of ["none", "constructor", 7, null]) {
      const refused = createState({ doc: { blocks } });
      expect(runCommand(refused, "setBlockType", { type: "paragraph", blockId }, user)).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    }
  });
});

describe("command preconditions", () => {
  it("can() is false where a command does not apply", () => {
    expect(can("<p>|a</p>", "joinBackward")).toBe(false);
    expect(can("<p>a|</p>", "joinForward")).toBe(false);
    expect(can("<ul><li><p>a|</p></li></ul>", "indent")).toBe(false);
    expect(can("<p>a|</p>", "outdent")).toBe(false);
    expect(can("<pre>[a]</pre>", "toggleMark", { type: "bold" })).toBe(false);
    expect(can("<p>a|</p>", "undo")).toBe(false);
    expect(can("<p>a|</p>", "toggleMark", { type: "bold" })).toBe(true);
  });

  it("rejects unknown commands and bad arguments with a fix", () => {
    const state = stateOf("<p>a|</p>");
    const unknown = runCommand(state, "explode", {}, user);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.code).toBe("unknown_command");
      expect(unknown.error.fix).toContain("insertText");
    }
    const bad = runCommand(state, "toggleMark", { type: "sparkle" }, user);
    expect(!bad.ok && bad.error.code).toBe("invalid_arguments");
    const badBlock = runCommand(state, "setBlockType", { type: "bullet_list" }, user);
    expect(!badBlock.ok && badBlock.error.code).toBe("invalid_arguments");
  });

  it("rejects attrs the schema does not allow", () => {
    const result = runCommand(stateOf("<p>a|</p>"), "setBlockType", { type: "heading", attrs: { level: 9 } }, user);
    expect(!result.ok && result.error.code).toBe("schema_violation");
  });
});

describe("isActive over blocks that do not allow the mark", () => {
  it("is true when all text that can have the mark has it", async () => {
    const { isActive } = await import("../src/index.ts");
    expect(isActive(stateOf("<p><b>[ab</b></p><pre>c]</pre>"), "bold")).toBe(true);
    expect(isActive(stateOf("<pre>[c]</pre>"), "bold")).toBe(false);
  });
});

describe("stored marks", () => {
  it("toggling a mark at a caret applies it to the next typed text", () => {
    const toggled = runCommand(stateOf("<p>a|</p>"), "toggleMark", { type: "bold" }, user);
    if (!toggled.ok) throw new Error(toggled.error.message);
    expect(toggled.value.transaction.ops).toEqual([]);
    expect(toggled.value.state.storedMarks).toEqual([{ type: "bold" }]);
    const typed = runCommand(toggled.value.state, "insertText", { text: "b" }, user);
    if (!typed.ok) throw new Error(typed.error.message);
    expect(render(typed.value.state.doc, typed.value.state.selection)).toBe("<p>a<b>b</b>|</p>");
    expect(typed.value.state.storedMarks).toBeNull();
  });
});

describe("surrogate pairs", () => {
  const emoji = "😀";
  function caretAt(offset: number): EditorState {
    const { doc } = parse(`<p>a${emoji}b</p>`);
    return createState({ doc, selection: { kind: "text", anchor: { blockId: "b1", offset }, head: { blockId: "b1", offset } } });
  }
  function textAfter(state: EditorState, command: string, args?: Record<string, unknown>): string {
    const result = runCommand(state, command, args, user);
    if (!result.ok) throw new Error(result.error.message);
    const content = result.value.state.doc.blocks.flatMap((block) => block.content ?? []);
    return content.map((inline) => ("text" in inline ? inline.text : "")).join("|");
  }
  const isWellFormed = (text: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

  it("never splits a pair when the caret sits inside it", () => {
    for (const [command, args] of [["insertText", { text: "x" }], ["deleteBackward"], ["deleteForward"], ["splitBlock"], ["insertHardBreak"]] as const) {
      const text = textAfter(caretAt(2), command, args as Record<string, unknown> | undefined);
      expect(isWellFormed(text), `${command}: ${JSON.stringify(text)}`).toBe(true);
    }
  });

  it("widens a range whose ends split a pair (review of PR #8)", () => {
    const { doc } = parse(`<p>a${emoji}b</p>`);
    const range = (anchor: number, head: number) => createState({ doc, selection: { kind: "text", anchor: { blockId: "b1", offset: anchor }, head: { blockId: "b1", offset: head } } });
    expect(textAfter(range(0, 2), "deleteSelection")).toBe("b");
    expect(textAfter(range(2, 4), "deleteSelection")).toBe("a");
    const bold = runCommand(range(0, 2), "toggleMark", { type: "bold" }, user);
    if (!bold.ok) throw new Error(bold.error.message);
    expect(render(bold.value.state.doc)).toBe(`<p><b>a${emoji}</b>b</p>`);
  });

  it("deletes the whole pair", () => {
    expect(textAfter(caretAt(3), "deleteBackward")).toBe("ab");
    expect(textAfter(caretAt(1), "deleteForward")).toBe("ab");
  });
});

describe("typing over selected blocks", () => {
  const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
  const rule = (id = "rule"): Block => ({ id, type: "horizontal_rule" });
  const blocksSelected = (...blockIds: string[]): Selection => ({ kind: "blocks", blockIds });
  const editorOf = (blocks: Block[], selection: Selection) => createEditor({ doc: { blocks: structuredClone(blocks) }, selection });
  const must = (result: Result<unknown>) => expect(result.ok ? "ok" : `${result.error.code}: ${result.error.message}`).toBe("ok");
  /** The doc with the new block's generated id replaced by "new". */
  const withNewId = (editor: { doc: { blocks: readonly Block[] }; selection: Selection }) => {
    const id = editor.selection.kind === "text" ? editor.selection.anchor.blockId : "";
    return JSON.parse(JSON.stringify(editor.doc.blocks).replaceAll(`"${id}"`, '"new"')) as Block[];
  };
  const atNew = (offset: number): Selection => ({ kind: "text", anchor: { blockId: "new", offset }, head: { blockId: "new", offset } });
  const selectionWithNewId = (editor: { selection: Selection }) => JSON.parse(JSON.stringify(editor.selection).replace(/"blockId":"[^"]+"/g, '"blockId":"new"')) as Selection;

  it("replaces a selected divider after a list with a paragraph holding the text, where the divider was; one undo restores it", () => {
    const list: Block = { id: "list", type: "bullet_list", children: [{ id: "li", type: "list_item", children: [p("lip", "Second item")] }] };
    const blocks = [list, rule(), p("last", "Last")];
    const editor = editorOf(blocks, blocksSelected("rule"));
    must(editor.run("insertText", { text: "x" }));
    expect(withNewId(editor)).toEqual([list, p("new", "x"), p("last", "Last")]);
    expect(selectionWithNewId(editor)).toEqual(atNew(1));
    must(editor.run("undo"));
    expect(editor.doc.blocks).toEqual(blocks);
    expect(editor.selection).toEqual(blocksSelected("rule"));
  });

  it("puts the paragraph in the same parent as the selected block", () => {
    const quote: Block = { id: "q", type: "blockquote", children: [p("qp", "quoted"), rule(), p("qq", "more")] };
    const editor = editorOf([quote], blocksSelected("rule"));
    must(editor.run("insertText", { text: "hi" }));
    expect(withNewId(editor)).toEqual([{ id: "q", type: "blockquote", children: [p("qp", "quoted"), p("new", "hi"), p("qq", "more")] }]);
    expect(selectionWithNewId(editor)).toEqual(atNew(2));
  });

  it("replaces a selected block that is the only block in the doc", () => {
    const editor = editorOf([rule()], blocksSelected("rule"));
    must(editor.run("insertText", { text: "a" }));
    expect(withNewId(editor)).toEqual([p("new", "a")]);
  });

  it("replaces several selected blocks with one paragraph at the first of them", () => {
    const editor = editorOf([p("p1", "one"), rule("r1"), { id: "img", type: "image", attrs: { src: "a.png" } }, p("p2", "two")], blocksSelected("img", "r1"));
    must(editor.run("insertText", { text: "z" }));
    expect(withNewId(editor).map((b) => b.id)).toEqual(["p1", "new", "p2"]);
    expect(selectionWithNewId(editor)).toEqual(atNew(1));
  });

  it("types several lines as several paragraphs where the block was", () => {
    const editor = editorOf([p("p1", "one"), rule(), p("p2", "two")], blocksSelected("rule"));
    must(editor.run("insertText", { text: "a\nb" }));
    expect(editor.doc.blocks.map((b) => b.content)).toEqual([[{ text: "one" }], [{ text: "a" }], [{ text: "b" }], [{ text: "two" }]]);
  });

  it("replaces a selected list item with a new list item", () => {
    const item = (id: string, text: string): Block => ({ id, type: "list_item", children: [p(`${id}p`, text)] });
    const editor = editorOf([{ id: "l", type: "bullet_list", children: [item("a", "one"), item("b", "two")] }], blocksSelected("b"));
    must(editor.run("insertText", { text: "x" }));
    const list = editor.doc.blocks[0]!;
    expect(list.children!.map((child) => child.type)).toEqual(["list_item", "list_item"]);
    expect(list.children![1]!.children!.map((child) => child.content)).toEqual([[{ text: "x" }]]);
  });

  it("replaceSelectedBlocks (what a composition starts with) leaves the empty paragraph and the caret in it", () => {
    const editor = editorOf([p("p1", "one"), rule(), p("p2", "two")], blocksSelected("rule"));
    must(editor.run("replaceSelectedBlocks"));
    expect(withNewId(editor)).toEqual([p("p1", "one"), p("new", ""), p("p2", "two")]);
    expect(selectionWithNewId(editor)).toEqual(atNew(0));
    const typed = editor.run("replaceSelectedBlocks");
    expect(typed.ok ? "ok" : typed.error.code).toBe("command_not_applicable");
  });

  it("a multi-line paste over a selected unknown block (insertText, splitBlock, insertText) leaves it in place", () => {
    const blocks = [p("p1", "one"), { id: "c", type: "callout_v9", children: [p("cp", "inside")] }, p("p2", "two")];
    const editor = editorOf(blocks, blocksSelected("c"));
    const codes = ([["insertText", { text: "a" }], ["splitBlock", undefined], ["insertText", { text: "b" }]] as const).map(([command, args]) => {
      const result = editor.run(command, args);
      return result.ok ? "ok" : result.error.code;
    });
    expect(codes).toEqual(["read_only_content", "read_only_content", "read_only_content"]);
    expect(editor.doc.blocks).toEqual(blocks);
    expect(editor.selection).toEqual(blocksSelected("c"));
  });

  // Enter, a hard break or an atom over selected blocks puts it where they were, as typing does (#359).
  const list: Block = { id: "list", type: "bullet_list", children: [{ id: "li", type: "list_item", children: [p("lip", "Second item")] }] };
  const afterList = [list, rule(), p("last", "Last")];

  it("Enter over a selected divider after a list makes two paragraphs where it was, as typing a line break does; one undo restores it", () => {
    const editor = editorOf(afterList, blocksSelected("rule"));
    must(editor.run("splitBlock"));
    expect(editor.doc.blocks.map((b) => [b.type, b.content])).toEqual([["bullet_list", undefined], ["paragraph", []], ["paragraph", []], ["paragraph", [{ text: "Last" }]]]);
    const typed = editorOf(afterList, blocksSelected("rule"));
    must(typed.run("insertText", { text: "\n" }));
    expect(editor.doc.blocks.map((b) => [b.type, b.content])).toEqual(typed.doc.blocks.map((b) => [b.type, b.content]));
    expect(editor.selection.kind === "text" && editor.selection.head.blockId).toBe(editor.doc.blocks[2]!.id);
    must(editor.run("undo"));
    expect(editor.doc.blocks).toEqual(afterList);
  });

  it("a paste that starts with a line break over a selected divider after a list stays where the divider was", () => {
    const editor = editorOf(afterList, blocksSelected("rule"));
    must(editor.run("insertText", { text: "\nfoo" }));
    expect(editor.doc.blocks[0]).toEqual(list);
    expect(editor.doc.blocks.slice(1).map((b) => b.content)).toEqual([[], [{ text: "foo" }], [{ text: "Last" }]]);
  });

  it("a hard break over a selected divider after a list goes in a paragraph where it was", () => {
    const editor = editorOf(afterList, blocksSelected("rule"));
    must(editor.run("insertHardBreak"));
    expect(withNewId(editor)).toEqual([list, { id: "new", type: "paragraph", content: [{ type: "hard_break" }] }, p("last", "Last")]);
    expect(selectionWithNewId(editor)).toEqual(atNew(1));
  });

  it("an inline atom over a selected divider after a list goes in a paragraph where it was", () => {
    const editor = editorOf(afterList, blocksSelected("rule"));
    must(editor.run("insertAtom", { type: "mention", attrs: { id: "u1" } }));
    expect(withNewId(editor)).toEqual([list, { id: "new", type: "paragraph", content: [{ type: "mention", attrs: { id: "u1" } }] }, p("last", "Last")]);
  });

  it("a divider over a selected divider after a list takes its place", () => {
    const editor = editorOf(afterList, blocksSelected("rule"));
    must(editor.run("insertAtom", { type: "horizontal_rule" }));
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["bullet_list", "horizontal_rule", "paragraph"]);
    expect(editor.doc.blocks[0]).toEqual(list);
    expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: "last", offset: 0 }, head: { blockId: "last", offset: 0 } });
  });

  it("a table over a selected divider after a list takes its place, with the caret in its first cell; one undo restores it (#653)", () => {
    const editor = editorOf(afterList, blocksSelected("rule"));
    must(editor.run("insertTable", { rows: 1, columns: 2, headerRow: false }));
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["bullet_list", "table", "paragraph"]);
    expect(editor.doc.blocks[0]).toEqual(list);
    expect(editor.doc.blocks[2]).toEqual(p("last", "Last"));
    const row = editor.doc.blocks[1]!.children!.find((child) => child.type === "table_row")!;
    const firstCellText = row.children![0]!.children![0]!.id;
    expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: firstCellText, offset: 0 }, head: { blockId: firstCellText, offset: 0 } });
    must(editor.run("undo"));
    expect(editor.doc.blocks).toEqual(afterList);
  });

  it("Enter over a selected list item makes two items where it was", () => {
    const item = (id: string, text: string): Block => ({ id, type: "list_item", children: [p(`${id}p`, text)] });
    const editor = editorOf([{ id: "l", type: "bullet_list", children: [item("a", "one"), item("b", "two")] }, p("after", "after")], blocksSelected("b"));
    must(editor.run("splitBlock"));
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["bullet_list", "paragraph"]);
    expect(editor.doc.blocks[0]!.children!.map((child) => child.children!.map((text) => text.content))).toEqual([[[{ text: "one" }]], [[]], [[]]]);
  });

  it("never removes content the schema doesn't know: typing over it is refused", () => {
    const unknown: Block = { id: "c", type: "callout_v9", children: [p("cp", "inside")] };
    const quote: Block = { id: "q", type: "blockquote", children: [p("qp", "a"), structuredClone(unknown)] };
    for (const [blocks, selected] of [[[unknown, p("p2", "two")], "c"], [[quote, p("p2", "two")], "q"]] as const) {
      const editor = editorOf([...blocks], blocksSelected(selected));
      const replacing = [["insertText", { text: "x" }], ["replaceSelectedBlocks", undefined], ["splitBlock", undefined], ["insertHardBreak", undefined], ["insertAtom", { type: "mention", attrs: { id: "u1" } }]] as const;
      for (const [command, args] of replacing) {
        const result = editor.run(command, args);
        expect(result.ok ? "ok" : result.error.code, command).toBe("read_only_content");
        expect(editor.doc.blocks).toEqual(blocks);
      }
    }
  });
});
