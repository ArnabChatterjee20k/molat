// createPlacer must place every block by the rules in placement.ts, for any stored parent
// pointers: chains past the limit, cycles of any length, chains hanging below cycles, missing parents.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { MAX_BLOCK_DEPTH } from "@molat/engine";
import { createPlacer, type Placement, type StoredPosition } from "../src/placement.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

/** n blocks b0…b(n-1); each parent index is -1 (top), a stored block, or n (missing). */
const storedState = fc.integer({ min: 1, max: 260 }).chain((n) =>
  fc.array(fc.oneof(fc.integer({ min: 0, max: n - 1 }), fc.constant(-1), fc.constant(n)), { minLength: n, maxLength: n }),
);

const positionsOf = (parents: readonly number[]): Map<string, StoredPosition> =>
  new Map(parents.map((parent, i) => [`b${i}`, { parent: parent === -1 ? null : `b${parent}`, order: "a" }]));

/** The rules, walked out in full for one block: slow, and only for checking the placer. */
function expected(id: string, positions: ReadonlyMap<string, StoredPosition>): { placement: Placement; cycle: string[] | undefined } {
  const chain: string[] = [];
  for (let current: string | null = id; ; ) {
    if (current === null) {
      const level = chain.length;
      return { placement: level > MAX_BLOCK_DEPTH ? { isShown: false } : { isShown: true, parent: positions.get(id)!.parent, level }, cycle: undefined };
    }
    if (!positions.has(current)) return { placement: { isShown: false }, cycle: undefined };
    const loopStart = chain.indexOf(current);
    if (loopStart !== -1) {
      const cycle = chain.slice(loopStart);
      const root = cycle.reduce((min, member) => (member < min ? member : min));
      // Levels below the root, going down the cycle (against the parent pointers), then the tail.
      const memberLevel = (member: string): number => ((cycle.indexOf(root) - cycle.indexOf(member) + cycle.length) % cycle.length) + 1;
      const level = loopStart === 0 ? memberLevel(id) : memberLevel(cycle[0]!) + loopStart;
      const parent = loopStart === 0 && id === root ? null : positions.get(id)!.parent;
      return { placement: level > MAX_BLOCK_DEPTH ? { isShown: false } : { isShown: true, parent, level }, cycle };
    }
    chain.push(current);
    current = positions.get(current)!.parent;
  }
}

function expectRulesHold(parents: readonly number[], order: readonly number[]): void {
  const positions = positionsOf(parents);
  const placer = createPlacer((id) => positions.get(id));
  for (const i of order) {
    const id = `b${i}`;
    const want = expected(id, positions);
    expect(placer.placementOf(id), id).toEqual(want.placement);
    expect(placer.cycleOf(id) === undefined ? undefined : [...placer.cycleOf(id)!].sort(), id).toEqual(want.cycle?.sort());
  }
}

describe("createPlacer", () => {
  it("places every block by the rules, in any order", () => {
    fc.assert(
      fc.property(storedState, fc.boolean(), (parents, reversed) => {
        const order = parents.map((_, i) => i);
        expectRulesHold(parents, reversed ? order.reverse() : order);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("places chains and cycles around the limit, with tails below cycles", () => {
    for (const length of [MAX_BLOCK_DEPTH - 1, MAX_BLOCK_DEPTH, MAX_BLOCK_DEPTH + 1]) {
      const chain = Array.from({ length: 2 * length }, (_, i) => (i === 0 ? -1 : i - 1));
      expectRulesHold(chain, chain.map((_, i) => i).reverse());
      // A cycle of `length` blocks, closed at b0, with a tail of `length` more below its last block.
      const cycle = Array.from({ length: 2 * length }, (_, i) => (i === 0 ? length - 1 : i - 1));
      for (const start of [0, length - 1, 2 * length - 1]) expectRulesHold(cycle, [start, ...cycle.map((_, i) => i)]);
    }
  });

  it("counts a block below a cycle member from that member's level, however long the cycle is", () => {
    // A cycle of 300 (b0 at the top, b1 inside it, …) and b300 below b1: level 3.
    const parents = [...Array.from({ length: 300 }, (_, i) => (i === 0 ? 299 : i - 1)), 1];
    const positions = positionsOf(parents);
    const placer = createPlacer((id) => positions.get(id));
    expect(placer.placementOf("b300")).toEqual({ isShown: true, parent: "b1", level: 3 });
    expect(placer.placementOf("b0")).toEqual({ isShown: true, parent: null, level: 1 });
    expect(placer.cycleOf("b300")).toBe(placer.cycleOf("b0"));
  });
});
