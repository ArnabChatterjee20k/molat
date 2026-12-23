import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, canRunCommand, commandNames, createState, findText, runCommand, tableGrid, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, Selection } from "../src/index.ts";
import { randomFrom, randomTable } from "./table-doc.ts";
import type { Random } from "./table-doc.ts";
import { parse } from "./doc-text.ts";

// Every built-in command, run on documents with tables and on selections in, across and around
// cells, must leave every table well-formed: no gaps, no orphans, no overlaps.

const user: Actor = { kind: "user", id: "u1" };

function allBlocks(doc: Doc): Block[] {
  const out: Block[] = [];
  const stack = [...doc.blocks].reverse();
  while (stack.length) {
    const block = stack.pop()!;
    out.push(block);
    if (block.children) stack.push(...[...block.children].reverse());
  }
  return out;
}

const length = (block: Block) => (block.content ?? []).reduce((sum, inline) => sum + ("text" in inline ? inline.text.length : 1), 0);

/** Slices a paste may bring, written like documents; their ids (b1, b2, ...) collide with the document's on purpose. */
const pastedSlices: readonly (readonly Block[])[] = ["<p>x</p>", "<p>x<b>y</b></p><p>z</p>", "<ul><li><p>a</p></li></ul>", "<h2>t</h2><hr/>", "<hr/>", "<bq><p>q</p></bq><p>r</p>", "<pre>c</pre>"].map((text) => parse(text).doc.blocks);

const argsFor: Record<string, (r: Random, doc: Doc) => Record<string, unknown> | undefined> = {
  insertText: (r) => ({ text: r.pick(["a", "bc", "x\ny"]) }),
  toggleMark: (r) => ({ type: r.pick(["bold", "code"]) }),
  setMark: () => ({ type: "link", attrs: { href: "a" } }),
  removeMark: () => ({ type: "bold" }),
  setBlockType: (r) => r.pick([{ type: "paragraph" }, { type: "heading", attrs: { level: 2 } }, { type: "code_block" }]),
  toggleList: (r) => ({ type: r.pick(["bullet_list", "ordered_list"]) }),
  toggleContainer: () => ({ type: "blockquote" }),
  setBlockAttrs: (r, doc) => ({ blockId: r.pick(allBlocks(doc)).id, attrs: r.pick([{ level: 1 }, { level: 3 }, { level: null }, { note: "kept" }, { note: null }]) }),
  insertAtom: (r) => r.pick([{ type: "mention", attrs: { id: "u2" } }, { type: "math", attrs: { tex: "x^2" } }, { type: "horizontal_rule" }, { type: "math_block", attrs: { tex: "x" } }]),
  setColumns: (r) => ({ count: 1 + r.int(3) }),
  insertTable: (r) => ({ rows: 1 + r.int(2), columns: 1 + r.int(2) }),
  replaceText: (r, doc) => ({ ranges: findText(doc, r.pick(["a", "b", "e", "o"])), text: r.pick(["", "X", "long one"]) }),
  moveContent: (r, doc) => {
    const point = () => {
      const block = r.pick(allBlocks(doc).filter((candidate) => candidate.content));
      return { blockId: block.id, offset: r.int(length(block)) };
    };
    return { anchor: point(), head: point(), to: point(), isCopy: r.chance(0.3) };
  },
  insertContent: (r) => ({ blocks: r.pick(pastedSlices) }),
  setColumnWidth: (r) => ({ width: r.pick([120, null]) }),
  insertCell: (r, doc) => ({ tableId: r.pick(allBlocks(doc).filter((block) => block.type === "table").concat({ id: "gone", type: "table" })).id, row: r.int(3), column: r.int(3) }),
  acceptSuggestion: () => ({ suggestion: "s1" }),
  rejectSuggestion: () => ({ suggestion: "s1" }),
  acceptSuggestions: () => ({ suggestions: ["s1"] }),
  rejectSuggestions: () => ({ suggestions: ["s1"] }),
  addComment: () => ({ thread: "t1" }),
  removeComment: () => ({ thread: "t1" }),
};

function randomSelection(doc: Doc, r: Random): Selection {
  const blocks = allBlocks(doc);
  if (r.chance(0.1)) {
    // A blocks selection, as cell selection will make: cells, rows, columns, a caption or a table.
    const structural = blocks.filter((block) => block.type.startsWith("table"));
    const picked = new Set<string>();
    for (let i = 0; i <= r.int(2) && structural.length; i++) picked.add(r.pick(structural).id);
    if (picked.size) return { kind: "blocks", blockIds: [...picked] };
  }
  const texts = blocks.filter((block) => block.content);
  const point = () => {
    const block = r.pick(texts);
    const end = length(block);
    // Edges often, where joins happen.
    const offset = r.chance(0.6) ? r.pick([0, end]) : r.int(end);
    return { blockId: block.id, offset };
  };
  const anchor = point();
  return { kind: "text", anchor, head: r.chance(0.6) ? anchor : point() };
}

function startDoc(r: Random): Doc {
  let table: Block | null = null;
  while (table === null) table = randomTable(r, true);
  return {
    blocks: [
      { id: "above", type: "paragraph", content: r.chance(0.5) ? [{ text: "above" }] : [] },
      table,
      ...(r.chance(0.7) ? [{ id: "below", type: "paragraph", content: r.chance(0.5) ? [{ text: "below" }] : [] }] : []),
    ],
  };
}

function tableProblems(doc: Doc): string[] {
  const problems: string[] = [];
  for (const block of allBlocks(doc)) {
    if (block.type !== "table") continue;
    const grid = tableGrid(block);
    if (!grid.ok) problems.push(`${block.id}: ${grid.error.code}`);
    else if (grid.value.problems.length) problems.push(`${block.id}: ${JSON.stringify(grid.value.problems)}`);
    else if (grid.value.rows.length === 0 || grid.value.columnCount === 0) problems.push(`${block.id}: empty`);
  }
  return problems;
}

describe("text commands around tables (property)", () => {
  it("never leave a table malformed", () => {
    const names = commandNames.filter((name) => name !== "undo" && name !== "redo");
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: 1, max: 20 }), (seed, steps) => {
        const r = randomFrom(seed);
        let state = createState({ doc: startDoc(r) });
        for (let i = 0; i < steps; i++) {
          const moved = applyTransaction(state, { ops: [], actor: user, selectionAfter: randomSelection(state.doc, r) });
          if (!moved.ok) throw new Error(moved.error.message);
          state = moved.value.state;
          const name = r.pick(names);
          const args = argsFor[name]?.(r, state.doc);
          if (Array.isArray(args?.ranges) && args.ranges.length === 0) continue;
          const possible = canRunCommand(state, name, args, user);
          const result = runCommand(state, name, args, user, { time: i * 1000 });
          const detail = `${name} ${JSON.stringify(args)} on ${JSON.stringify(state.selection)}`;
          expect(result.ok, `${detail}: ${result.ok ? "" : result.error.code + " " + result.error.message}`).toBe(possible);
          if (!result.ok) {
            expect(["command_not_applicable", ...(name === "insertCell" ? ["block_not_found"] : []), "schema_violation", "suggestion_not_found", "thread_not_found"], detail).toContain(result.error.code);
            continue;
          }
          state = result.value.state;
          const valid = validateDoc(state.doc, state.schema);
          expect(valid.ok, valid.ok ? "" : `${detail}: ${valid.error.message}`).toBe(true);
          expect(tableProblems(state.doc), detail).toEqual([]);
        }
      }),
      { numRuns: propertyRuns() },
    );
  }, 120_000);
});
