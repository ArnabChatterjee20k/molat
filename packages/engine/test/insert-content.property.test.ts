import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, createState, runCommand, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, Selection } from "../src/index.ts";
import { parse } from "./doc-text.ts";
import { randomFrom } from "./table-doc.ts";
import type { Random } from "./table-doc.ts";

const user: Actor = { kind: "user", id: "u1" };

const startText =
  "<h1>Title</h1><p>Hello <b>big</b> world</p>" +
  "<ul><li><p>one</p><ul><li><p>two</p></li></ul></li><li><p>three</p></li></ul>" +
  "<tl><ti checked=true><p>task</p></ti></tl>" +
  "<bq><p>quote</p><p>more</p></bq><pre>code</pre><hr/><ol><li><p>first</p></li></ol><p></p>";

/** What a paste may bring: single blocks, runs of blocks, lists of every kind, rules, code and quotes. */
const slices: readonly (readonly Block[])[] = [
  "<p>x</p>",
  "<p>x<b>y</b></p><p><i>z</i></p>",
  "<ul><li><p>a</p></li><li><p>b</p></li></ul>",
  "<tl><ti checked=true><p>t</p></ti></tl>",
  "<ol><li><p>o</p><ul><li><p>n</p></li></ul></li></ol><p>after</p>",
  "<h2>t</h2><hr/>",
  "<hr/>",
  "<bq><p>q</p></bq><p>r</p>",
  "<pre>c\nd</pre>",
  "<p>a</p><h3>m</h3><ul><li><p>l</p></li></ul><p>z</p>",
  "<p></p>",
].map((text) => parse(text).doc.blocks);

function textBlocks(doc: Doc): Block[] {
  const out: Block[] = [];
  const stack = [...doc.blocks].reverse();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.content) out.push(current);
    for (let i = (current.children?.length ?? 0) - 1; i >= 0; i--) stack.push(current.children![i]!);
  }
  return out;
}

const lengthOf = (block: Block) => (block.content ?? []).reduce((sum, inline) => sum + ("text" in inline ? inline.text.length : 1), 0);

function randomSelection(doc: Doc, r: Random): Selection {
  const texts = textBlocks(doc);
  const point = () => {
    const block = r.pick(texts);
    const end = lengthOf(block);
    return { blockId: block.id, offset: r.chance(0.5) ? r.pick([0, end]) : r.int(end) };
  };
  const anchor = point();
  return { kind: "text", anchor, head: r.chance(0.6) ? anchor : point() };
}

describe("insertContent (property)", () => {
  it("leaves a valid document, and one undo restores the original", () => {
    fc.assert(
      fc.property(fc.integer(), (seed) => {
        const r = randomFrom(seed);
        const start = createState({ doc: parse(startText).doc });
        const moved = applyTransaction(start, { ops: [], actor: user, selectionAfter: randomSelection(start.doc, r) });
        if (!moved.ok) throw new Error(moved.error.message);
        const state = moved.value.state;
        const blocks = r.pick(slices);
        const result = runCommand(state, "insertContent", { blocks }, user, { time: 1000 });
        if (!result.ok) {
          expect(["schema_violation", "command_not_applicable"], `${result.error.code}: ${result.error.message}`).toContain(result.error.code);
          return;
        }
        const valid = validateDoc(result.value.state.doc, result.value.state.schema);
        expect(valid.ok, valid.ok ? "" : valid.error.message).toBe(true);
        // A slice with nothing to put in (an empty block) changes nothing, so there is no step to undo.
        if (result.value.transaction.ops.length === 0) {
          expect(result.value.state.doc).toEqual(state.doc);
          return;
        }
        const undone = undo(result.value.state, user, { time: 2000 });
        expect(undone.ok, undone.ok ? "" : undone.error.message).toBe(true);
        if (!undone.ok) return;
        expect(undone.value.state.doc).toEqual(state.doc);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("is accepted wherever a text caret is, for every slice", () => {
    // A pasted slice of the document's own block types fits at any caret outside tables and code.
    fc.assert(
      fc.property(fc.integer(), (seed) => {
        const r = randomFrom(seed);
        const start = createState({ doc: parse(startText).doc });
        const texts = textBlocks(start.doc);
        const block = r.pick(texts);
        const offset = r.int(lengthOf(block));
        const moved = applyTransaction(start, { ops: [], actor: user, selectionAfter: { kind: "text", anchor: { blockId: block.id, offset }, head: { blockId: block.id, offset } } });
        if (!moved.ok) throw new Error(moved.error.message);
        const result = runCommand(moved.value.state, "insertContent", { blocks: r.pick(slices) }, user);
        expect(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message} (${block.id} at ${offset})`).toBe(true);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
