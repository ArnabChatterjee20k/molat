import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, createState, findBlock, runCommand, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, EditorState } from "../src/index.ts";
import { docWith, expectWellFormed, mustGrid, randomFrom, randomTable } from "./table-doc.ts";

const user: Actor = { kind: "user", id: "u1" };
const commands = ["insertRowBefore", "insertRowAfter", "insertColumnBefore", "insertColumnAfter", "deleteRow", "deleteColumn"];

/** The same table with no column blocks and no column names: cells are placed by position. */
function withoutColumns(table: Block): Block {
  return {
    ...table,
    children: table
      .children!.filter((child) => child.type === "table_row")
      .map((row) => ({ ...row, children: row.children!.map(({ attrs, ...cell }) => {
        const { column: _column, ...spans } = attrs ?? {};
        return Object.keys(spans).length ? { ...cell, attrs: spans } : cell;
      }) })),
  };
}

describe("table commands (property)", () => {
  it("keep the table well-formed, the doc valid, and undo back to the start", () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: 1, max: 25 }), (seed, steps) => {
        const r = randomFrom(seed);
        let table: Block | null = null;
        for (let tries = 0; table === null; tries++) {
          expect(tries).toBeLessThan(100);
          table = randomTable(r);
        }
        expectWellFormed(table);
        // Sometimes a table written without columns, as older documents have; the first command anchors it.
        if (r.chance(0.3)) table = withoutColumns(table);
        expect(mustGrid(table).problems).toEqual([]);
        const start: EditorState = createState({ doc: docWith(table) });
        let state = start;
        for (let i = 0; i < steps; i++) {
          const current = findBlock(state.doc, "t");
          if (!current) break;
          const cell = r.pick(mustGrid(current).cells).block;
          const command = r.pick(commands);
          let args: Record<string, unknown> | undefined;
          if (r.chance(0.5)) args = { cellId: cell.id };
          else {
            const point = { blockId: cell.children![0]!.id, offset: 0 };
            const moved = applyTransaction(state, { ops: [], actor: user, selectionAfter: { kind: "text", anchor: point, head: point } });
            if (!moved.ok) throw new Error(moved.error.message);
            state = moved.value.state;
          }
          const result = runCommand(state, command, args, user, { time: i * 1000 });
          expect(result.ok, `${command}: ${result.ok ? "" : result.error.message}`).toBe(true);
          if (!result.ok) return;
          state = result.value.state;
          const valid = validateDoc(state.doc, state.schema);
          expect(valid.ok, valid.ok ? "" : `${command}: ${valid.error.message}`).toBe(true);
          const after = findBlock(state.doc, "t");
          if (after) expectWellFormed(after);
        }
        for (let guard = 0; ; guard++) {
          expect(guard).toBeLessThan(100);
          const undone = undo(state, user, { time: 1e9 + guard });
          if (!undone.ok) break;
          state = undone.value.state;
        }
        expect(state.doc).toEqual(start.doc);
      }),
      { numRuns: propertyRuns() },
    );
  }, 120_000);
});
