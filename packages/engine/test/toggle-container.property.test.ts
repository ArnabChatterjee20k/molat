import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyTransaction, canRunCommand, createSchema, createState, isActive, runCommand, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, BlockId, Doc, Selection } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { schema as tableSchema } from "../../format/test/schema.ts";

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

  it("gives the same document for a blocks selection in any order, a block and its descendant included", () => {
    fc.assert(
      fc.property(docs, fc.array(fc.nat(), { minLength: 1, maxLength: 4 }), fc.boolean(), (doc, picks, withParent) => {
        const all = walk(doc).map(({ block }) => block.id);
        const parents = new Map<BlockId, BlockId>();
        for (const { block } of walk(doc)) for (const child of block.children ?? []) parents.set(child.id, block.id);
        const first = all[picks[0]! % all.length]!;
        // Half the time, also select the first block's parent, so a block and its descendant are both listed.
        const extra = withParent && parents.has(first) ? [parents.get(first)!] : [];
        const chosen = [...new Set([...picks.map((pick) => all[pick % all.length]!), ...extra])];
        const results = [chosen, [...chosen].reverse()].map((blockIds) => {
          const state = createState({ doc, selection: { kind: "blocks", blockIds } });
          const result = runCommand(state, "toggleContainer", { type: "blockquote" }, user, { time: 1 });
          expect(result.ok).toBe(canRunCommand(state, "toggleContainer", { type: "blockquote" }, user));
          if (!result.ok) return result.error.code;
          const valid = validateDoc(result.value.state.doc, result.value.state.schema);
          expect(valid.ok, valid.ok ? "" : valid.error.message).toBe(true);
          const undone = undo(result.value.state, user, { time: 2 });
          expect(undone.ok && undone.value.state.doc).toEqual(doc);
          // New container ids differ between runs; compare the shape and the ids that were there before.
          return JSON.stringify(result.value.state.doc, (key, value) => (key === "id" && typeof value === "string" && !all.includes(value) ? "new" : value));
        });
        expect(results[1]).toBe(results[0]);
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);

  it("wraps the same blocks whichever order a block and its descendant are listed in", () => {
    const para = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
    const doc: Doc = { blocks: [{ id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [para("a"), para("b")] }] }] };
    const shapes = [["a", "i"], ["i", "a"]].map((blockIds) => {
      const result = runCommand(createState({ doc, selection: { kind: "blocks", blockIds } }), "toggleContainer", { type: "blockquote" }, user);
      if (!result.ok) throw new Error(result.error.message);
      return JSON.stringify(result.value.state.doc, (key, value) => (key === "id" && !["l", "i", "a", "b"].includes(value) ? "new" : value));
    });
    expect(shapes[0]).toBe(shapes[1]);
    // The item itself is selected, so the wrapper goes around the list, which can't hold a quote directly.
    expect(JSON.parse(shapes[0]!).blocks[0].type).toBe("blockquote");
  });

  it("keeps a blocks selection on the same blocks when it lifts or merges a selected quote", () => {
    const para = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
    const doc: Doc = { blocks: [{ id: "q", type: "blockquote", children: [para("a"), para("b")] }, para("c")] };
    const lifted = runCommand(createState({ doc, selection: { kind: "blocks", blockIds: ["q"] } }), "toggleContainer", { type: "blockquote" }, user);
    if (!lifted.ok) throw new Error(lifted.error.message);
    expect(lifted.value.state.selection).toEqual({ kind: "blocks", blockIds: ["a", "b"] });
    // So a second press puts both back in a quote.
    const again = runCommand(lifted.value.state, "toggleContainer", { type: "blockquote" }, user);
    if (!again.ok) throw new Error(again.error.message);
    expect(again.value.state.doc.blocks.map((block) => block.children?.map((child) => child.id) ?? block.id)).toEqual([["a", "b"], "c"]);

    const merged = runCommand(createState({ doc, selection: { kind: "blocks", blockIds: ["q", "c"] } }), "toggleContainer", { type: "blockquote" }, user);
    if (!merged.ok) throw new Error(merged.error.message);
    expect(merged.value.state.doc.blocks[0]!.children!.map((child) => child.id)).toEqual(["a", "b", "c"]);
    expect(merged.value.state.selection).toEqual({ kind: "blocks", blockIds: ["a", "b", "c"] });
  });

  it("refuses structural containers whose children can't stand beside them (tables), up front", () => {
    const schema = createSchema(tableSchema);
    const doc: Doc = { blocks: [{ id: "p", type: "paragraph", content: [{ text: "a" }] }] };
    const state = createState({ schema, doc, selection: { kind: "text", anchor: { blockId: "p", offset: 0 }, head: { blockId: "p", offset: 0 } } });
    for (const type of ["table", "table_row", "table_cell", "table_header"]) {
      expect(canRunCommand(state, "toggleContainer", { type }, user), type).toBe(false);
      const result = runCommand(state, "toggleContainer", { type }, user);
      expect(!result.ok && result.error.code, type).toBe("invalid_arguments");
      expect(!result.ok && result.error.fix, type).not.toContain("table");
    }
    // A container that can hold what stands beside it still works.
    expect(canRunCommand(state, "toggleContainer", { type: "callout" }, user)).toBe(true);
  });

  it("lifts 10,000 separate quotes within the time budget", () => {
    // 100 outer quotes of 100 quotes each, so the sibling lists stay short: this times the command's
    // own work over many quotes, not the cost of moving a block among 10,000 siblings (issue 307).
    const many = (outer: number, inner: number): Doc => ({
      blocks: Array.from({ length: outer }, (_, o) => ({
        id: `o${o}`,
        type: "blockquote",
        children: Array.from({ length: inner }, (_, i) => ({ id: `q${o}_${i}`, type: "blockquote", children: [{ id: `p${o}_${i}`, type: "paragraph", content: [{ text: "x" }] }] })),
      })),
    });
    const offAll = (outer: number, inner: number) => {
      const doc = many(outer, inner);
      const head = { blockId: `p${outer - 1}_${inner - 1}`, offset: 1 };
      const state = createState({ doc, selection: { kind: "text", anchor: { blockId: "p0_0", offset: 0 }, head } });
      const start = performance.now();
      const result = runCommand(state, "toggleContainer", { type: "blockquote" }, user, { time: 1 });
      const ms = performance.now() - start;
      // Each paragraph left its own quote and now sits straight in its outer quote.
      expect(result.ok && result.value.state.doc.blocks.every((block) => block.children!.every((child) => child.type === "paragraph"))).toBe(true);
      return ms;
    };
    offAll(10, 50); // warm-up
    expect(offAll(100, 100)).toBeLessThan(timeBudgetMs());
  }, 60_000);

  it("wraps 10,000 paragraphs deep in nested quotes within the time budget", () => {
    // A 97-deep quote chain holding the paragraphs, then one unquoted paragraph: Quote is on, so it
    // climbs from the first block to the top, which once re-checked every block at every level.
    const deep = (count: number): Doc => {
      let inner: Block[] = Array.from({ length: count }, (_, i) => ({ id: `p${i}`, type: "paragraph", content: [{ text: "x" }] }));
      for (let level = 0; level < 97; level++) inner = [{ id: `q${level}`, type: "blockquote", children: inner }];
      return { blocks: [...inner, { id: "last", type: "paragraph", content: [{ text: "x" }] }] };
    };
    const onAll = (count: number) => {
      const state = createState({ doc: deep(count), selection: { kind: "text", anchor: { blockId: "p0", offset: 0 }, head: { blockId: "last", offset: 1 } } });
      const start = performance.now();
      const result = runCommand(state, "toggleContainer", { type: "blockquote" }, user, { time: 1 });
      const ms = performance.now() - start;
      // One quote at the top holds the rest of the chain and the last paragraph (the outermost quote merged in).
      expect(result.ok && result.value.state.doc.blocks.map((block) => block.children?.map((child) => child.id))).toEqual([["q95", "last"]]);
      return ms;
    };
    onAll(500); // warm-up
    expect(onAll(10_000)).toBeLessThan(timeBudgetMs());
  }, 60_000);
});

