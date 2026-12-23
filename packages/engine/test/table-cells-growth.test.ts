// Counts the steps of merging many table cells, in its own file because the counter has to load the
// engine itself (test-support/step-count.ts). Its budget in time is checked in table-cells.test.ts.
import { describe, expect, it } from "vitest";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";
import type { Actor } from "../src/index.ts";
import { anchoredTable, docWith } from "./table-doc.ts";

const { createState, runCommand } = await loadCounted(() => import("../src/index.ts"));

const user: Actor = { kind: "user", id: "u1" };

/** Merges the cells `named` picks from a new table's cells, and says how it ended. */
function merging(rows: number, columns: number, named: (cellIds: string[]) => string[]): () => string {
  const names = Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c) => `x${r}_${c}`));
  const state = createState({ doc: docWith(anchoredTable(names)) });
  const cellIds = named(names.flat());
  return () => {
    const result = runCommand(state, "mergeCells", { cellIds }, user);
    return result.ok ? "merged" : result.error.message;
  };
}

const everyCell = (cellIds: string[]) => cellIds;
const corners = (cellIds: string[]) => [cellIds[0]!, cellIds[cellIds.length - 1]!];
const tooMany = "A merge may move at most 5000 cells and blocks.";

describe("mergeCells on many cells takes steps that grow linearly with them", () => {
  // Both sizes must end the same way, so one that stops early isn't compared with one that doesn't.
  it.each([
    ["merging 2,400 cells named one by one", merging(3, 100, everyCell), merging(24, 100, everyCell), "merged"],
    ["merging 2,400 cells between two corners", merging(3, 100, corners), merging(24, 100, corners), "merged"],
    ["refusing 128,000 cells named one by one", merging(16, 1000, everyCell), merging(128, 1000, everyCell), tooMany],
    ["refusing 128,000 cells between two corners", merging(16, 1000, corners), merging(128, 1000, corners), tooMany],
    ["merging two cells named 200,000 times", merging(2, 10, repeated(25_000)), merging(2, 10, repeated(200_000)), "merged"],
  ])("%s", (_, small, large, outcome) => {
    expect([small(), large()]).toEqual([outcome, outcome]);
    const growth = measureGrowth(small, large);
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });
});

it("refuses too many cells without looking them all up", () => {
  const small = merging(8, 1000, everyCell);
  const large = merging(128, 1000, everyCell);
  expect([small(), large()]).toEqual([tooMany, tooMany]);
  const growth = measureGrowth(small, large, 8);
  // 16 times the cells. Every name is still read once, to check that it exists.
  expect(growth.ratio, growth.text).toBeLessThan(8);
});

function repeated(count: number): (cellIds: string[]) => string[] {
  return (cellIds) => Array.from({ length: count }, (_, i) => cellIds[(i % 2) * 10]!);
}
