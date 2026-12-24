import { describe, expect, it } from "vitest";
import { applyTransaction, createState } from "../src/index.ts";
import type { Actor, Block, EditorState, Operation, Result } from "../src/index.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { replay } from "../src/commands.ts";

// Ann removes a block, and some of what it held comes back from elsewhere before she undoes: someone else
// had removed that at the same time and undone it (#775).

const ann: Actor = { kind: "user", id: "ann" };
const bob: Actor = { kind: "user", id: "bob" };

const paragraph = (id: string, text = id): Block => ({ id, type: "paragraph", content: [{ text }] });
const container = (type: string) => (id: string, ...children: Block[]): Block => ({ id, type, children });
const [quote, item, list] = [container("blockquote"), container("list_item"), container("bullet_list")] as const;
const remove = (blockId: string): Operation => ({ type: "remove_block", blockId });
const insert = (index: number, block: Block, parentId: string | null = null): Operation => ({ type: "insert_block", parentId, index, block });
const move = (blockId: string, parentId: string | null, index: number): Operation => ({ type: "move_block", blockId, parentId, index });

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

/** The blocks as ids, with text that differs from the id after a colon and children in brackets. */
function outline(blocks: readonly Block[]): string {
  const textOf = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");
  return blocks.map((block) => block.id + (block.children ? `(${outline(block.children)})` : textOf(block) === block.id ? "" : `:${textOf(block)}`)).join(" ");
}

let time = 0;
const edit = (state: EditorState, actor: Actor, ...ops: Operation[]): EditorState => must(applyTransaction(state, { ops, actor }, { time: (time += 5000) })).state;
const open = (...blocks: Block[]): EditorState => createState({ doc: { blocks: [paragraph("a"), ...blocks, paragraph("z")] } });

describe.each(["auto", "mapped"] as const)("undoing a removal when some of the block is there again (%s)", (path) => {
  const take = (state: EditorState, mode: "undo" | "redo" = "undo"): EditorState => must(replay(state, ann, mode, { time: (time += 5000) }, path)).state;

  it.each([
    ["the first line", [paragraph("x")]],
    ["the last line", [paragraph("y")]],
    ["both lines", [paragraph("x"), paragraph("y")]],
  ])("takes %s back in", (_, back) => {
    let state = edit(open(quote("q", paragraph("x"), paragraph("y"))), ann, remove("q"));
    const before = edit(state, bob, ...back.map((block, i) => insert(1 + i, block)));
    state = take(before);
    expect(outline(state.doc.blocks)).toBe("a q(x y) z");
    state = take(state, "redo");
    expect(outline(state.doc.blocks)).toBe(outline(before.doc.blocks));
    expect(outline(take(state).doc.blocks)).toBe("a q(x y) z");
  });

  it("keeps what was typed in it since", () => {
    let state = edit(open(quote("q", paragraph("x"), paragraph("y"))), ann, remove("q"));
    state = edit(state, bob, insert(1, paragraph("x")), { type: "insert_inline", blockId: "x", offset: 1, inlines: [{ text: "tra" }] });
    expect(outline(take(state).doc.blocks)).toBe("a q(x:xtra y) z");
  });

  it.each([
    ["the start of it", "three", "three four five"],
    ["the end of it", " five", "three four five"],
    ["the middle of it", "e four f", "three four five"],
    ["the start of it and something new after", "three!", "three! four five"],
    ["something new and the start of it", "Xthree", "Xthree four five"],
    ["nothing", "", "three four five"],
  ])("puts text back that it came back without: %s", (_, there, whole) => {
    let state = edit(open(quote("q", paragraph("x"), paragraph("y", "three four five"))), ann, remove("q"));
    const before = edit(state, bob, insert(1, paragraph("y", there)));
    state = take(before);
    expect(outline(state.doc.blocks)).toBe(`a q(x y:${whole}) z`);
    state = take(state, "redo");
    expect(state.doc).toEqual(before.doc);
    expect(outline(take(state).doc.blocks)).toBe(`a q(x y:${whole}) z`);
  });

  it.each<[string, string, Operation[], string]>([
    ["typed over", "hello", [], "hello"],
    ["typed over since", "one two", [{ type: "remove_inline", blockId: "y", offset: 0, length: 7 }, { type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "hello" }] }], "hello"],
    ["changed since", "one two", [{ type: "remove_inline", blockId: "y", offset: 0, length: 1 }, { type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "t" }] }], "tne two"],
    ["changed and then typed over since", "one two", [{ type: "insert_inline", blockId: "y", offset: 4, inlines: [{ text: "X" }] }, { type: "remove_inline", blockId: "y", offset: 0, length: 8 }, { type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "hello" }] }], "hello"],
    ["cut short since", "one two", [{ type: "remove_inline", blockId: "y", offset: 3, length: 4 }], "one"],
    ["split since", "one two", [{ type: "split_block", blockId: "y", offset: 3, newBlockId: "n" }], "one"],
    ["put back in part, and changed since", "one", [{ type: "remove_inline", blockId: "y", offset: 0, length: 1 }], "ne two"],
  ])("doesn't bring back what someone took out of a line after it came back: %s", (_, there, changes, text) => {
    let state = edit(open(quote("q", paragraph("x"), paragraph("y", "one two"))), ann, remove("q"));
    state = edit(state, bob, insert(1, paragraph("y", there)), ...changes);
    expect(outline(take(state).doc.blocks)).toBe(`a ${changes[0]?.type === "split_block" ? "n: two " : ""}q(x y:${text}) z`);
  });

  it("puts text back in a line that came back with another line's text for a moment", () => {
    let state = edit(open(quote("q", paragraph("y", "yes"))), ann, remove("q"));
    state = edit(state, bob, insert(1, quote("q", paragraph("y", "other"))), { type: "split_block", blockId: "y", offset: 0, newBlockId: "n" }, { type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "es" }] });
    expect(outline(take(state).doc.blocks)).toBe("a q(y:yes n:other) z");
  });

  it("puts text back in a line that came back empty and that someone typed in", () => {
    let state = edit(open(paragraph("y", "one two")), ann, remove("y"));
    state = edit(state, bob, insert(1, { id: "y", type: "paragraph", content: [] }), { type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "x" }] });
    expect(outline(take(state).doc.blocks)).toBe("a y:one twox z");
  });

  it("stays quick when many lines came back with other text", () => {
    const lines = (letters: string): Block[] => Array.from({ length: 400 }, (_, i) => paragraph(`l${i}`, letters.repeat(90)));
    let state = edit(open(quote("q", ...lines("abcdefghij"))), ann, remove("q"));
    state = edit(state, bob, ...lines("jxhxfxdxbx").map((line, i) => insert(1 + i, line)));
    const run = (): unknown => replay(state, ann, "undo", { time: 0 }, path);
    run();
    const start = performance.now();
    expect(run()).toMatchObject({ ok: true });
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
  });

  it("puts text back around what others changed in it since", () => {
    let state = edit(open(quote("q", paragraph("x"), paragraph("y", "three four"))), ann, remove("q"));
    state = edit(state, bob, insert(1, paragraph("y", "three")));
    state = edit(state, bob, { type: "remove_inline", blockId: "y", offset: 0, length: 2 }, { type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "THR" }] });
    expect(outline(take(state).doc.blocks)).toBe("a q(x y:THRree four) z");
  });

  it("keeps marks, and never cuts an emoji", () => {
    const bold = { type: "bold" };
    const line: Block = { id: "y", type: "paragraph", content: [{ text: "a\u{1F600}" }, { text: "b\u{1F601}c", marks: [bold] }] };
    let state = edit(open(quote("q", paragraph("x"), line)), ann, remove("q"));
    state = edit(state, bob, insert(1, paragraph("y", "a\u{1F601}")));
    const { content } = take(state).doc.blocks[1]!.children![1]!;
    expect(content).toEqual([{ text: "a\u{1F600}" }, { text: "b", marks: [bold] }, { text: "\u{1F601}" }, { text: "c", marks: [bold] }]);
  });

  it("finds typing from before in it", () => {
    let state = edit(open(quote("q", paragraph("x"), paragraph("y", "three four"))), ann, { type: "insert_inline", blockId: "y", offset: 8, inlines: [{ text: "TYPED" }] });
    state = edit(state, ann, remove("q"));
    state = take(edit(state, bob, insert(1, paragraph("y", "three"))));
    expect(outline(state.doc.blocks)).toBe("a q(x y:three foTYPEDur) z");
    expect(outline(take(state).doc.blocks)).toBe("a q(x y:three four) z");
  });

  it("leaves it where someone moved it since", () => {
    let state = edit(open(quote("q", paragraph("x"), paragraph("y"))), ann, remove("q"));
    state = edit(state, bob, insert(1, paragraph("x")));
    state = edit(state, bob, move("x", null, 2));
    expect(outline(take(state).doc.blocks)).toBe("a q(y) z x");
  });

  it("refuses when all of it was moved elsewhere since", () => {
    let state = edit(open(quote("q", paragraph("x"))), ann, remove("q"));
    state = edit(state, bob, insert(1, paragraph("x")));
    state = edit(state, bob, move("x", null, 2));
    expect(replay(state, ann, "undo", { time: (time += 5000) }, path)).toMatchObject({ ok: false, error: { code: "undo_conflict" } });
  });

  it("puts the rest in when the block itself is there again without it", () => {
    let state = edit(open(quote("q", paragraph("x"), paragraph("y"), paragraph("w"))), ann, remove("q"));
    state = edit(state, bob, insert(1, quote("q", paragraph("y"))));
    expect(outline(take(state).doc.blocks)).toBe("a q(x y w) z");
  });

  it("makes a list item of one that was shown as a quote", () => {
    let state = edit(open(list("l", item("i", paragraph("x")), item("j", paragraph("y")))), ann, remove("l"));
    state = edit(state, bob, insert(1, quote("j", paragraph("y"))));
    state = take(state);
    expect(outline(state.doc.blocks)).toBe("a l(i(x) j(y)) z");
    expect(state.doc.blocks[1]!.children!.map(({ type }) => type)).toEqual(["list_item", "list_item"]);
  });

  it("takes back a block shown under a type the schema doesn't know", () => {
    let state = edit(open(list("l", item("i", paragraph("x")), item("j", paragraph("y")))), ann, remove("l"));
    // As the sync binding brings in a change.
    state = must(applyTransaction(state, { ops: [insert(1, container("unheard_of")("j", paragraph("y", "typed")))], actor: bob, addToHistory: false }, { origin: "remote" })).state;
    state = take(state);
    expect(outline(state.doc.blocks)).toBe("a l(i(x) j(y:typed)) z");
    expect(state.doc.blocks[1]!.children![1]!.type).toBe("list_item");
  });

  it("keeps the order when a line of it was removed before", () => {
    let state = edit(open(quote("q", paragraph("x"), paragraph("y"), paragraph("w"))), ann, remove("y"));
    state = edit(state, ann, remove("q"));
    state = edit(state, bob, insert(1, paragraph("x")));
    state = take(state);
    expect(outline(state.doc.blocks)).toBe("a q(x w) z");
    expect(outline(take(state).doc.blocks)).toBe("a q(x y w) z");
  });

  it("goes back into a list that went with its last item and came back", () => {
    let state = edit(open(list("l", item("i", paragraph("x")), item("j", paragraph("y")))), ann, remove("j"));
    state = edit(state, bob, remove("l"));
    state = edit(state, bob, insert(0, paragraph("new")), insert(2, list("l", item("i", paragraph("x", "other")))));
    expect(outline(take(state).doc.blocks)).toBe("new a l(i(x:other) j(y)) z");
  });

  it("brings the container back with the line when that went too, where it was", () => {
    const outer: Block = { ...quote("o", list("l", item("i", paragraph("x")), item("j", paragraph("y")))), attrs: {} };
    let state = edit(open(outer), ann, remove("i"));
    state = edit(state, bob, remove("o"));
    state = edit(state, bob, insert(0, paragraph("new")));
    const before = state;
    state = take(state);
    expect(outline(state.doc.blocks)).toBe("new a o(l(i(x))) z");
    state = take(state, "redo");
    expect(state.doc).toEqual(before.doc);
  });

  it("brings each container back that went one after the other", () => {
    let state = edit(open(quote("o", quote("q", paragraph("x"), paragraph("y")), paragraph("w"))), ann, remove("x"));
    state = edit(state, bob, remove("q"));
    state = edit(state, bob, remove("o"));
    expect(outline(take(state).doc.blocks)).toBe("a o(q(x)) z");
  });

  it("brings a table back with its columns", () => {
    const row = (id: string): Block => container("table_row")(id, { id: `${id}c`, type: "table_cell", attrs: { column: "k" }, children: [paragraph(`${id}p`)] });
    let state = edit(open(container("table")("t", { id: "k", type: "table_column" }, row("r"), row("s"))), ann, remove("s"));
    state = edit(state, bob, remove("t"));
    expect(take(state).doc.blocks[1]).toEqual(container("table")("t", { id: "k", type: "table_column" }, row("s")));
  });

  it("doesn't bring a container back for a line that is somewhere else by now", () => {
    let state = edit(open(quote("q", paragraph("x"), paragraph("y"))), ann, remove("x"));
    state = edit(state, bob, remove("q"));
    state = edit(state, bob, insert(0, paragraph("x")));
    expect(replay(state, ann, "undo", { time: (time += 5000) }, path)).toMatchObject({ ok: false, error: { code: "undo_conflict" } });
  });

  it("doesn't put text back twice that someone else put back with the block", () => {
    const word: Operation = { type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "one " }] };
    let state = edit(open(quote("q", paragraph("x"), paragraph("y"))), bob, word);
    state = edit(state, ann, { type: "remove_inline", blockId: "a", offset: 0, length: 4 }, remove("q"));
    state = edit(state, bob, word, insert(1, quote("q", paragraph("x"))));
    expect(outline(take(state).doc.blocks)).toBe("a:one a q(x y) z");
  });
});
