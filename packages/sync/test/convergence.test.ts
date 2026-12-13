// Property: random concurrent edits on 2–3 replicas, delivered in a random order, always converge
// to one Molat Doc that is valid for the schema, and every editor's Doc matches its Y.Doc.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Network, editorDoc, storedDoc } from "./support/replicas.ts";
import { IdSource, editRandomly } from "./support/random-edits.ts";
import { schemaProblems } from "./support/schema.ts";


type Step = { kind: "edit"; replica: number; seed: number } | { kind: "deliver"; pick: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("edit" as const), replica: fc.nat(2), seed: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("deliver" as const), pick: fc.nat() }) },
);

// Usually the default; sometimes tiny, so blocks spread over many shared texts (new texts,
// merges that copy across texts, equal keys in different texts).
const capacity = fc.option(fc.integer({ min: 2, max: 4 }), { nil: undefined, freq: 2 });

describe("convergence", () => {
  it("random concurrent operations on 2-3 replicas converge to one valid Doc", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 3 }), fc.array(step, { maxLength: 40 }), fc.array(fc.nat(), { maxLength: 20 }), capacity, runReplicas),
      { numRuns: propertyRuns() },
    );
  });

  // Recorded counterexamples of the property above (issue #249: a block split off a heading
  // while a peer edited it ended up with an empty type).
  it("a block split off a concurrently edited heading keeps a type", () => {
    runReplicas(
      2,
      [
        { kind: "edit", replica: 1, seed: 1871959689 },
        { kind: "deliver", pick: 0 },
        { kind: "edit", replica: 0, seed: 676375957 },
        { kind: "edit", replica: 1, seed: 1559884820 },
        { kind: "deliver", pick: 1847603464 },
        { kind: "deliver", pick: 0 },
        { kind: "edit", replica: 0, seed: 14404795 },
      ],
      [],
      undefined,
    );
  });

  // The round-5 counterexample of the same issue (seed -608183514 of the property).
  it("a split of a block whose type waits, then a peer's edit", () => {
    runReplicas(
      2,
      [
        { kind: "edit", replica: 0, seed: 505786413 },
        { kind: "deliver", pick: 1292701780 },
        { kind: "edit", replica: 1, seed: 952553571 },
      ],
      [],
      undefined,
    );
  });
});

function runReplicas(count: number, steps: readonly Step[], finalPicks: readonly number[], textCapacity: number | undefined): void {
  // Every update the binding sends must pass the relay check.
  const net = new Network(textCapacity, true);
  const replicas = Array.from({ length: count }, (_, i) => net.add(`r${i}`, i + 1));
  const ids = new IdSource();
  replicas[0]!.edit([
    { type: "insert_block", parentId: null, index: 0, block: { id: "p0", type: "paragraph", content: [{ text: "hello world" }] } },
    { type: "insert_block", parentId: null, index: 1, block: { id: "q0", type: "quote", children: [{ id: "p1", type: "paragraph", content: [{ text: "quoted" }] }] } },
    { type: "insert_block", parentId: null, index: 2, block: { id: "h0", type: "heading", attrs: { level: 1 }, content: [{ text: "title" }] } },
  ]);
  net.settle();

  for (const s of steps) {
    if (s.kind === "deliver") net.deliver(s.pick);
    else editRandomly(replicas[s.replica % count]!, s.seed, ids);
  }
  net.settle(finalPicks);

  const expected = storedDoc(replicas[0]!);
  for (const replica of replicas) {
    expect(storedDoc(replica), `${replica.name} Y.Doc`).toEqual(expected);
    expect(editorDoc(replica), `${replica.name} editor Doc`).toEqual(expected);
  }
  expect(schemaProblems(expected)).toEqual([]);
}

