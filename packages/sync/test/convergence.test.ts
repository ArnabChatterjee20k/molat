// Property: random concurrent edits on 2–3 replicas, delivered in a random order, always converge
// to one Molat Doc that is valid for the schema, and every editor's Doc matches its Y.Doc.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { Network, editorDoc, storedDoc } from "./support/replicas.ts";
import { IdSource, editRandomly } from "./support/random-edits.ts";
import { schemaProblems } from "./support/schema.ts";

// 200 runs locally (shared machine); CI runs more. SYNC_PROPERTY_RUNS overrides both.
const propertyRuns = Number(process.env.SYNC_PROPERTY_RUNS ?? (process.env.CI ? 1000 : 200));

type Step = { kind: "edit"; replica: number; seed: number } | { kind: "deliver"; pick: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("edit" as const), replica: fc.nat(2), seed: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("deliver" as const), pick: fc.nat() }) },
);

describe("convergence", () => {
  it("random concurrent operations on 2-3 replicas converge to one valid Doc", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 3 }), fc.array(step, { maxLength: 40 }), fc.array(fc.nat(), { maxLength: 20 }), (count, steps, finalPicks) => {
        const net = new Network();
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
      }),
      { numRuns: propertyRuns },
    );
  }, 300_000);
});
