// Property: random concurrent edits on 2–3 replicas, delivered in a random order, always converge
// to one Molat Doc that is valid for the schema, and every editor's Doc matches its Y.Doc.
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import type { Block } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Network, editorDoc, isHoldingPeerUpdates, storedDoc, type Replica } from "./support/replicas.ts";
import { IdSource, editRandomly } from "./support/random-edits.ts";
import { schemaProblems } from "./support/schema.ts";
import { blocksOf, field } from "../src/layout.ts";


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
  // The parts share the runs, so each has a time limit of its own.
  it.each([1, 2])("random concurrent operations on 2-3 replicas converge to one valid Doc, part %s", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 3 }), fc.array(step, { maxLength: 40 }), fc.array(fc.nat(), { maxLength: 20 }), capacity, runReplicas),
      { numRuns: Math.ceil(propertyRuns() / 2) },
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
}

describe("recorded cases", () => {
  // #273: a peer removes a block whose children move elsewhere in the same transaction. Taking
  // the first child out of the removed block's list must not skip the next one.
  it("a removed block whose two children both move out in one transaction", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    const quote = (id: string, child: string): Block => ({ id, type: "quote", children: [{ id: child, type: "paragraph", content: [{ text: child }] }] });
    a.edit([{ type: "insert_block", parentId: null, index: 0, block: { id: "q", type: "quote", children: [quote("A", "a"), quote("B", "b"), quote("C", "c")] } }]);
    net.settle();
    a.edit([{ type: "move_block", blockId: "c", parentId: "B", index: 1 }, { type: "remove_block", blockId: "C" }]);
    a.edit([{ type: "move_block", blockId: "b", parentId: "A", index: 1 }, { type: "move_block", blockId: "c", parentId: "A", index: 2 }, { type: "remove_block", blockId: "B" }]);
    net.settle();
    const expected = storedDoc(a);
    for (const replica of [a, b]) {
      expect(storedDoc(replica)).toEqual(expected);
      expect(editorDoc(replica)).toEqual(expected);
    }
    expect(expected.blocks[0]!.children!.map((block) => block.id)).toEqual(["A"]);
    expect(expected.blocks[0]!.children![0]!.children!.map((block) => block.id)).toEqual(["a", "b", "c"]);
  });

  // #132 (seed -1837868728): a move's update arrives before the block's insert, and an update
  // in between is still missing. Yjs holds the move's new parent and order back but applies its
  // deletions once the insert lands, so the block is stored for a while with no order.
  // Inserting next to it must still work.
  it("a block whose order is briefly missing, because an update arrived out of order", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    a.edit([{ type: "insert_block", parentId: null, index: 0, block: { id: "q0", type: "quote", children: [{ id: "p1", type: "paragraph", content: [{ text: "quoted" }] }] } }]);
    net.settle();
    a.edit([{ type: "insert_block", parentId: null, index: 0, block: { id: "n0", type: "quote", children: [{ id: "n1", type: "paragraph", content: [{ text: "x" }] }] } }]);
    a.edit([{ type: "insert_inline", blockId: "n1", offset: 0, inlines: [{ text: "hello" }] }]);
    a.edit([{ type: "move_block", blockId: "n0", parentId: "q0", index: 0 }]);
    // The move first, then the insert; the typing in between comes last.
    const [inserted, typed, moved] = net.inFlight.splice(0, 3);
    for (const message of [moved!, inserted!]) Y.applyUpdate(message.to.ydoc, message.update);
    expect(blocksOf(b.ydoc).get("n0")?.has(field.order)).toBe(false);
    // n0 is first seen with its parent still on its way: it is not shown until that lands (#619's
    // recorded case: at the top level, a table cell would be refused).
    expect(blocksOf(b.ydoc).get("n0")?.has(field.parent)).toBe(false);
    expect(b.doc.blocks.map((block) => block.id)).toEqual(["q0"]);
    b.edit([{ type: "insert_block", parentId: null, index: 0, block: { id: "n2", type: "paragraph", content: [{ text: "xy" }] } }]);
    Y.applyUpdate(typed!.to.ydoc, typed!.update);
    net.settle();
    const expected = storedDoc(a);
    for (const replica of [a, b]) {
      expect(storedDoc(replica)).toEqual(expected);
      expect(editorDoc(replica)).toEqual(expected);
    }
    expect(expected.blocks.map((block) => block.id)).toEqual(["n2", "q0"]);
  });
});
