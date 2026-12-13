import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, createState, undo } from "../src/index.ts";
import type { Actor, Block, EditorState, Operation, Result, Selection } from "../src/index.ts";

const ann: Actor = { kind: "user", id: "ann" };

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const callout = (id: string, childId: string): Block => ({ id, type: "callout_v9", children: [p(childId, "inside")] });
const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });
const stateOf = (blocks: Block[], selection: Selection): EditorState => createState({ doc: { blocks }, selection });
const remove = (state: EditorState, ...ids: string[]) => must(applyTransaction(state, { ops: ids.map((blockId): Operation => ({ type: "remove_block", blockId })), actor: ann })).state;

/** Ids of every block that is, or sits inside, a block of unknown type. */
function readOnlyIds(blocks: readonly Block[], inside = false, out = new Set<string>()): Set<string> {
  for (const b of blocks) {
    const readOnly = inside || b.type === "callout_v9";
    if (readOnly) out.add(b.id);
    readOnlyIds(b.children ?? [], readOnly, out);
  }
  return out;
}

describe("the caret after blocks are removed (direct apply)", () => {
  it("selects the unknown block whole when the only editable text was removed", () => {
    const state = stateOf([p("p1", "one"), callout("c", "cp")], at("p1", 2));
    const next = remove(state, "p1");
    expect(next.doc.blocks.map((b) => b.id)).toEqual(["c"]);
    expect(next.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
  });

  it("selects the unknown block whole when a selected block is removed and only unknown text is left", () => {
    const state = stateOf([callout("a", "ap"), { id: "e", type: "embed_v9" }], { kind: "blocks", blockIds: ["e"] });
    const next = remove(state, "e");
    expect(next.selection).toEqual({ kind: "blocks", blockIds: ["a"] });
  });

  it("skips unknown text for editable text further away", () => {
    const state = stateOf([p("p1", "one"), callout("a", "ap"), { id: "e", type: "embed_v9" }, p("p2", "two")], { kind: "blocks", blockIds: ["e"] });
    expect(remove(state, "e").selection).toEqual(at("p1", 3));
    const nearAfter = remove(stateOf([{ id: "e", type: "embed_v9" }, callout("a", "ap"), p("p2", "two")], { kind: "blocks", blockIds: ["e"] }), "e");
    expect(nearAfter.selection).toEqual(at("p2", 0));
  });

  it("puts the caret in a new empty paragraph when no text is left", () => {
    const state = stateOf([p("p1", "one"), { id: "h", type: "horizontal_rule" }], at("p1", 2));
    const next = remove(state, "p1");
    expect(next.doc.blocks.length).toBe(2);
    const created = next.doc.blocks[0]!;
    expect(created).toMatchObject({ type: "paragraph", content: [] });
    expect(next.doc.blocks[1]!.id).toBe("h");
    expect(next.selection).toEqual(at(created.id, 0));
  });

  it("undo restores the document and the selection from before", () => {
    const first = stateOf([p("p1", "one"), callout("c", "cp")], at("p1", 2));
    const back = must(undo(remove(first, "p1"), ann)).state;
    expect(back.doc).toEqual(first.doc);
    expect(back.selection).toEqual(at("p1", 2));
    const second = stateOf([p("p1", "one"), { id: "h", type: "horizontal_rule" }], at("p1", 2));
    const backSecond = must(undo(remove(second, "p1"), ann)).state;
    expect(backSecond.doc).toEqual(second.doc);
    expect(backSecond.selection).toEqual(at("p1", 2));
  });

  it("never leaves a text selection inside unknown content, whatever is removed", () => {
    const layout = fc.array(fc.constantFrom("p", "c", "h"), { minLength: 2, maxLength: 7 }).filter((kinds) => kinds.includes("p"));
    fc.assert(
      fc.property(layout, fc.array(fc.nat(), { maxLength: 6 }), (kinds, picks) => {
        const blocks = kinds.map((kind, i): Block => (kind === "p" ? p(`b${i}`, "ab") : kind === "c" ? callout(`b${i}`, `b${i}x`) : { id: `b${i}`, type: "horizontal_rule" }));
        const first = blocks.find((b) => b.type === "paragraph")!;
        let state = stateOf(blocks, at(first.id, 1));
        for (const pick of picks) {
          const ids = state.doc.blocks.map((b) => b.id);
          const result = applyTransaction(state, { ops: [{ type: "remove_block", blockId: ids[pick % ids.length]! }], actor: ann });
          if (!result.ok) continue;
          state = result.value.state;
          if (state.selection.kind === "text") {
            const hidden = readOnlyIds(state.doc.blocks);
            expect(hidden.has(state.selection.anchor.blockId) || hidden.has(state.selection.head.blockId)).toBe(false);
          }
        }
      }),
      { numRuns: propertyRuns() },
    );
  });
});

describe("the caret after a peer's change removes blocks", () => {
  const removeAsPeer = (state: EditorState, ...ids: string[]) => {
    const ops = ids.map((blockId): Operation => ({ type: "remove_block", blockId }));
    return must(applyTransaction(state, { ops, actor: ann }, { origin: "remote" }));
  };

  it("adds no operation when the last text block is removed, and selects the unknown block whole", () => {
    const state = stateOf([p("p1", "one"), callout("c", "cp")], at("p1", 2));
    const applied = removeAsPeer(state, "p1");
    expect(applied.transaction.ops).toEqual([{ type: "remove_block", blockId: "p1" }]);
    expect(applied.state.doc.blocks.map((b) => b.id)).toEqual(["c"]);
    expect(applied.state.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
  });

  it("adds no operation when no text is left and nothing is unknown: the nearest block is selected", () => {
    const state = stateOf([p("p1", "one"), { id: "h", type: "horizontal_rule" }], at("p1", 2));
    const applied = removeAsPeer(state, "p1");
    expect(applied.transaction.ops).toEqual([{ type: "remove_block", blockId: "p1" }]);
    expect(applied.state.doc.blocks.map((b) => b.id)).toEqual(["h"]);
    expect(applied.state.selection).toEqual({ kind: "blocks", blockIds: ["h"] });
  });
});
