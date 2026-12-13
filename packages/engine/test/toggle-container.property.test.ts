import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyTransaction, canRunCommand, createState, isActive, runCommand, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, BlockId, Doc, Selection } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

const user: Actor = { kind: "user", id: "u1" };

/** Documents mixing quotes and lists at every depth: quotes in list items, lists in quotes, quotes in quotes. */
const docs = fc.letrec<{ flow: Block; doc: Doc }>((tie) => {
  let next = 0;
  const id = () => `b${next++}`;
  const flowList = fc.array(tie("flow"), { minLength: 1, maxLength: 3 });
  return {
    flow: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      fc.constantFrom("paragraph", "heading").map((type): Block => ({ id: id(), type, content: [{ text: "t" }] })),
      fc.constant(null).map((): Block => ({ id: id(), type: "horizontal_rule" })),
      flowList.map((children): Block => ({ id: id(), type: "blockquote", children })),
      fc.array(flowList, { minLength: 1, maxLength: 3 }).map((items): Block => ({
        id: id(),
        type: "bullet_list",
        children: items.map((children) => ({ id: id(), type: "list_item", children })),
      })),
    ),
    doc: fc.array(tie("flow"), { minLength: 1, maxLength: 4 }).map((blocks) => ({ blocks })),
  };
}).doc;

function walk(doc: Doc): { block: Block; quotes: number }[] {
  const out: { block: Block; quotes: number }[] = [];
  const visit = (blocks: readonly Block[], quotes: number) => {
    for (const block of blocks) {
      out.push({ block, quotes });
      if (block.children) visit(block.children, quotes + (block.type === "blockquote" ? 1 : 0));
    }
  };
  visit(doc.blocks, 0);
  return out;
}

/** How many quotes each text block is in. */
function quoteDepths(doc: Doc): Map<BlockId, number> {
  return new Map(walk(doc).filter(({ block }) => block.content).map(({ block, quotes }) => [block.id, quotes]));
}

/** The text blocks from one to another, in document order. */
function textBlocksBetween(texts: readonly BlockId[], a: BlockId, b: BlockId): BlockId[] {
  const from = texts.indexOf(a);
  const to = texts.indexOf(b);
  return texts.slice(Math.min(from, to), Math.max(from, to) + 1);
}

describe("toggleContainer (property)", () => {
  it("wraps or lifts one quote level, keeps text order and the schema, and undoes in one step", () => {
    fc.assert(
      fc.property(docs, fc.nat(), fc.nat(), (doc, x, y) => {
        const texts = walk(doc).filter(({ block }) => block.content).map(({ block }) => block.id);
        fc.pre(texts.length > 0);
        const anchor = texts[x % texts.length]!;
        const head = texts[y % texts.length]!;
        const selection: Selection = { kind: "text", anchor: { blockId: anchor, offset: 0 }, head: { blockId: head, offset: 1 } };
        const state = createState({ doc, selection });
        const selected = textBlocksBetween(texts, anchor, head);
        const before = quoteDepths(doc);
        const wasQuoted = selected.every((blockId) => before.get(blockId)! > 0);

        const result = runCommand(state, "toggleContainer", { type: "blockquote" }, user, { time: 1 });
        expect(result.ok).toBe(canRunCommand(state, "toggleContainer", { type: "blockquote" }, user));
        if (!result.ok) {
          expect(["command_not_applicable", "schema_violation"]).toContain(result.error.code);
          return;
        }
        const after = result.value.state;
        const valid = validateDoc(after.doc, after.schema);
        expect(valid.ok, valid.ok ? "" : valid.error.message).toBe(true);
        // Text blocks keep their ids, content and order; only their containers change.
        const textsOf = (d: Doc) => walk(d).filter(({ block }) => block.content).map(({ block }) => block);
        expect(textsOf(after.doc)).toEqual(textsOf(doc));

        const depths = quoteDepths(after.doc);
        for (const [blockId, depth] of before) {
          const change = depths.get(blockId)! - depth;
          if (wasQuoted) {
            // Selected blocks leave one quote; blocks between them in the same quote may leave it too.
            if (selected.includes(blockId)) expect(change, blockId).toBe(-1);
            else expect([0, -1], blockId).toContain(change);
          } else {
            expect([0, 1], blockId).toContain(change);
            if (selected.includes(blockId)) expect(depths.get(blockId)!, blockId).toBeGreaterThan(0);
          }
        }
        expect(isActive(after, "blockquote")).toBe(!wasQuoted || depths.get(head)! > 0);

        const undone = undo(after, user, { time: 2 });
        expect(undone.ok).toBe(true);
        if (undone.ok) expect(undone.value.state.doc).toEqual(doc);
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);

  it("wraps and lifts a selected block atom", () => {
    const doc: Doc = { blocks: [{ id: "p", type: "paragraph", content: [{ text: "a" }] }, { id: "hr", type: "horizontal_rule" }] };
    const state = createState({ doc, selection: { kind: "blocks", blockIds: ["hr"] } });
    const on = runCommand(state, "toggleContainer", { type: "blockquote" }, user);
    if (!on.ok) throw new Error(on.error.message);
    expect(on.value.state.doc.blocks.map((block) => [block.type, block.children?.map((child) => child.id)])).toEqual([["paragraph", undefined], ["blockquote", ["hr"]]]);
    const off = runCommand(on.value.state, "toggleContainer", { type: "blockquote" }, user);
    if (!off.ok) throw new Error(off.error.message);
    expect(off.value.state.doc).toEqual(doc);
  });

  it("refuses types that aren't containers it can wrap in, with a fix", () => {
    const state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "a" }] }] } });
    const moved = applyTransaction(state, { ops: [], actor: user, selectionAfter: { kind: "text", anchor: { blockId: "p", offset: 1 }, head: { blockId: "p", offset: 1 } } });
    if (!moved.ok) throw new Error(moved.error.message);
    for (const type of ["bullet_list", "list_item", "paragraph", "sparkle", 3]) {
      const result = runCommand(moved.value.state, "toggleContainer", { type }, user);
      expect(!result.ok && result.error.code, String(type)).toBe("invalid_arguments");
      expect(!result.ok && result.error.fix, String(type)).toContain("blockquote");
    }
  });
});
