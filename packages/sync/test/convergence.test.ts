// Property: random concurrent edits on 2–3 replicas, delivered in a random order, always converge
// to one Molat Doc that is valid for the schema, and every editor's Doc matches its Y.Doc.
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Network, editorDoc, isHoldingPeerUpdates, storedDoc, type Replica } from "./support/replicas.ts";
import { IdSource, editRandomly } from "./support/random-edits.ts";
import { schemaProblems } from "./support/schema.ts";


function seed(replica: Replica): void {
  replica.edit([
    { type: "insert_block", parentId: null, index: 0, block: { id: "p0", type: "paragraph", content: [{ text: "hello world" }] } },
    { type: "insert_block", parentId: null, index: 1, block: { id: "q0", type: "quote", children: [{ id: "p1", type: "paragraph", content: [{ text: "quoted" }] }] } },
    { type: "insert_block", parentId: null, index: 2, block: { id: "h0", type: "heading", attrs: { level: 1 }, content: [{ text: "title" }] } },
  ]);
}

/**
 * Makes a random local edit. When the replica was caught up (editor Doc equal to its Y.Doc, and no
 * peer updates held back), the edit must keep the two equal. While a peer's updates are held back
 * they can differ until the rest arrives (#117, #189), so the check is skipped then.
 */
function editAndCheck(replica: Replica, editSeed: number, ids: IdSource): void {
  const isCaughtUp = !isHoldingPeerUpdates(replica) && isDeepStrictEqual(editorDoc(replica), storedDoc(replica));
  editRandomly(replica, editSeed, ids);
  if (isCaughtUp) expect(editorDoc(replica), `${replica.name} after a local edit`).toEqual(storedDoc(replica));
}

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
      fc.property(fc.integer({ min: 2, max: 3 }), fc.array(step, { maxLength: 40 }), fc.array(fc.nat(), { maxLength: 20 }), capacity, (count, steps, finalPicks, textCapacity) => {
        // Every update the binding sends must pass the relay check.
        const net = new Network(textCapacity, true);
        const replicas = Array.from({ length: count }, (_, i) => net.add(`r${i}`, i + 1));
        const ids = new IdSource();
        seed(replicas[0]!);
        net.settle();

        for (const s of steps) {
          if (s.kind === "deliver") net.deliver(s.pick);
          else editAndCheck(replicas[s.replica % count]!, s.seed, ids);
        }
        net.settle(finalPicks);
        for (const replica of replicas) expect(editorDoc(replica), `${replica.name} after settling`).toEqual(storedDoc(replica));

        const expected = storedDoc(replicas[0]!);
        for (const replica of replicas) {
          expect(storedDoc(replica), `${replica.name} Y.Doc`).toEqual(expected);
          expect(editorDoc(replica), `${replica.name} editor Doc`).toEqual(expected);
        }
        expect(schemaProblems(expected)).toEqual([]);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("skips the after-a-local-edit check while the replica holds peer updates it can't apply yet", () => {
    const net = new Network();
    const [r0, r1] = [net.add("r0", 1), net.add("r1", 2)];
    seed(r0!);
    net.settle();
    const ids = new IdSource();
    editAndCheck(r0!, 1513655929, ids);
    net.deliver(796064858);
    expect(isHoldingPeerUpdates(r1!)).toBe(true);
    editAndCheck(r1!, 781949137, ids);
    net.settle();
    for (const replica of [r0!, r1!]) expect(editorDoc(replica), `${replica.name} after settling`).toEqual(storedDoc(r0!));
  });
});
