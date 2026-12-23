// What was accepted, or typed directly, inside a suggested new block stays when that block is rejected afterwards (#851).
import { describe, expect, it } from "vitest";
import { contentText, createEditor, findBlock, findBlockSuggestions, findSuggestions, textBlocks, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, MolatError } from "../src/index.ts";

const ann: Actor = { kind: "user", id: "ann" };
const bob: Actor = { kind: "user", id: "bob" };

const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const texts = (doc: Doc) => [...textBlocks(doc)].map((block) => contentText(block.content!));

function succeed(result: { ok: true } | { ok: false; error: MolatError }): void {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
}

/** The document after a command at `from`..`to`. */
function after(doc: Doc, actor: Actor, isSuggesting: boolean, from: [string, number], to: [string, number], command: string, args?: Record<string, unknown>): Doc {
  const editor = createEditor({ doc, actor, now: () => 0 });
  if (isSuggesting) succeed(editor.run("setSuggesting", { on: true }));
  succeed(editor.apply({ ops: [], actor, selectionAfter: { kind: "text", anchor: { blockId: from[0], offset: from[1] }, head: { blockId: to[0], offset: to[1] } } }));
  succeed(editor.run(command, args));
  return editor.doc;
}

/** Accepts one suggestion, then rejects another, and undoes both to check that nothing else changed. */
function acceptThenReject(doc: Doc, accepted: string, rejected: string): Doc {
  const editor = createEditor({ doc, actor: { kind: "user", id: "reviewer" } });
  succeed(editor.run("acceptSuggestion", { suggestion: accepted }));
  expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
  succeed(editor.run("rejectSuggestion", { suggestion: rejected }));
  expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
  const result = editor.doc;
  editor.run("undo");
  editor.run("undo");
  // A new block may still say that it holds something of someone else's, which takes nothing away.
  const withoutHoldsKept = (value: Doc): unknown => JSON.parse(JSON.stringify(value, (key, inner: unknown) => (key === "holdsKept" ? undefined : inner)));
  expect(withoutHoldsKept(editor.doc)).toEqual(withoutHoldsKept(doc));
  return result;
}

/** The first text block in each cell of a table. */
const cellTexts = (table: Block): string[] => table.children!.filter(({ type }) => type === "table_row").flatMap((row) => row.children!.map((cell) => cell.children![0]!.id));

const suggestionOn = (doc: Doc, type: string) => findBlockSuggestions(doc).find(({ blockId }) => findBlock(doc, blockId)!.type === type)!.suggestion;

describe("accepted on its own inside a suggested new block that is then rejected", () => {
  it("a suggested table stays, with the text typed in it directly", () => {
    let doc = after({ blocks: [p("a"), p("z")] }, ann, true, ["a", 1], ["a", 1], "insertTable", { rows: 2, columns: 2 });
    const cells = cellTexts(doc.blocks[1]!);
    doc = after(doc, ann, true, [cells[0]!, 0], [cells[1]!, 0], "toggleContainer", { type: "blockquote" });
    doc = after(doc, bob, false, [cells[0]!, 0], [cells[0]!, 0], "insertText", { text: "typed" });
    const result = acceptThenReject(doc, suggestionOn(doc, "table"), suggestionOn(doc, "blockquote"));
    expect(result.blocks.map(({ type }) => type)).toEqual(["paragraph", "table", "paragraph"]);
    expect(texts(result)).toEqual(["a", "typed", "", "", "", "z"]);
    expect(findBlockSuggestions(result)).toEqual([]);
  });

  it("a suggested paragraph stays when the list put around it goes", () => {
    let doc = after({ blocks: [p("a"), p("z")] }, ann, true, ["z", 0], ["z", 0], "splitBlock");
    const added = doc.blocks[1]!.id;
    doc = after(doc, ann, true, [added, 0], [added, 0], "insertText", { text: "new" });
    doc = after(doc, ann, true, [added, 0], [added, 0], "toggleList", { type: "bullet_list" });
    const result = acceptThenReject(doc, suggestionOn(doc, "paragraph"), suggestionOn(doc, "bullet_list"));
    expect(result).toEqual({ blocks: [p("a"), p(added, "new"), p("z")] });
  });

  it("text someone else suggested in a new paragraph stays, without the paragraph's own text", () => {
    let doc = after({ blocks: [p("a"), p("z")] }, ann, true, ["z", 0], ["z", 0], "splitBlock");
    const added = doc.blocks[1]!.id;
    doc = after(doc, ann, true, [added, 0], [added, 0], "insertText", { text: "ann" });
    doc = after(doc, bob, true, [added, 1], [added, 1], "insertText", { text: "BOB" });
    doc = after(doc, bob, true, [added, 6], [added, 6], "insertText", { text: "!" });
    const [first] = findSuggestions(doc).map(({ id }) => id);
    const result = acceptThenReject(doc, first!, doc.blocks[1]!.suggestion!.suggestion);
    expect(texts(result)).toEqual(["a", "BOB!", "z"]);
  });
});
