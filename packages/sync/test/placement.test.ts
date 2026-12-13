// createPlacer must place every block exactly as placementOf does, for any stored parent pointers:
// chains past the limit, cycles of any length, chains hanging below cycles, missing parents.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { MAX_BLOCK_DEPTH } from "@molat/engine";
import { createPlacer, cycleAbove, placementOf, type StoredPosition } from "../src/placement.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

/** n blocks b0…b(n-1); each parent index is -1 (top), a stored block, or n (missing). */
const storedState = fc.integer({ min: 1, max: 260 }).chain((n) =>
  fc.array(fc.oneof(fc.integer({ min: 0, max: n - 1 }), fc.constant(-1), fc.constant(n)), { minLength: n, maxLength: n }),
);

const positionsOf = (parents: readonly number[]): Map<string, StoredPosition> =>
  new Map(parents.map((parent, i) => [`b${i}`, { parent: parent === -1 ? null : `b${parent}`, order: "a" }]));

function expectSamePlacement(parents: readonly number[], order: readonly number[]): void {
  const positions = positionsOf(parents);
  const positionOf = (id: string) => positions.get(id);
  const placer = createPlacer(positionOf);
  for (const i of order) {
    const id = `b${i}`;
    expect(placer.placementOf(id)).toEqual(placementOf(id, positionOf));
    if (!placer.reachesCycle(id)) expect(cycleAbove(id, positionOf)).toEqual([]);
  }
}

describe("createPlacer", () => {
  it("places every block as placementOf does, in any order", () => {
    fc.assert(
      fc.property(storedState, fc.boolean(), (parents, reversed) => {
        const order = parents.map((_, i) => i);
        expectSamePlacement(parents, reversed ? order.reverse() : order);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("matches on chains and cycles around the limit, with tails below cycles", () => {
    for (const length of [MAX_BLOCK_DEPTH - 1, MAX_BLOCK_DEPTH, MAX_BLOCK_DEPTH + 1]) {
      const chain = Array.from({ length: 2 * length }, (_, i) => (i === 0 ? -1 : i - 1));
      expectSamePlacement(chain, chain.map((_, i) => i).reverse());
      // A cycle of `length` blocks, closed at b0, with a tail of `length` more below its last block.
      const cycle = Array.from({ length: 2 * length }, (_, i) => (i === 0 ? length - 1 : i - 1));
      for (const start of [0, length - 1, 2 * length - 1]) expectSamePlacement(cycle, [start, ...cycle.map((_, i) => i)]);
    }
  });
});
