// Yjs stores values of one client that replaced each other as one item with a length, so a peer can
// claim millions of them in a few bytes. Looking up a value held back follows the items, never the
// length. The work is counted, not timed (test-support/step-count.ts), so the code is loaded through loadCounted.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { heldBackValues, bindYDoc, blocksOf } = await loadCounted(async () => ({ ...(await import("../src/index.ts")), ...(await import("../src/layout.ts")) }));

/** An update with these items of client 9, in the order of their clocks. */
function updateOf(items: readonly Y.Item[]): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  const write = (value: number): void => {
    for (; value > 127; value = Math.floor(value / 128)) encoder.restEncoder.cbuf[encoder.restEncoder.cpos++] = 128 | (value % 128);
    encoder.restEncoder.cbuf[encoder.restEncoder.cpos++] = value;
  };
  for (const value of [1, items.length]) write(value);
  encoder.writeClient(9);
  write(items[0]!.id.clock);
  for (const each of items) each.write(encoder, 0);
  // No deletions.
  write(0);
  return encoder.toUint8Array();
}

/** A paragraph whose type was replaced `run` times, says a peer, with a last value that waits; `runIsHeldBack` when the run waits too. */
function claimed(run: number, runIsHeldBack: boolean): { ydoc: Y.Doc; remove: () => void; size: number } {
  const ydoc = new Y.Doc();
  ydoc.clientID = 1;
  const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  const paragraph = (id: string) => ({ type: "insert_block", parentId: null, index: 0, block: { id, type: "paragraph", content: [{ text: id }] } }) as const;
  binding.applyOperations([paragraph("y"), paragraph("x")]);
  const entry = blocksOf(ydoc).get("x")!;
  const last = entry._map.get("type")!.lastId;
  const itemAt = (clock: number, origin: Y.ID, content: Y.Item["content"]): Y.Item => new Y.Item(Y.createID(9, clock), null, origin, null, null, entry._item!.id, "type", content);
  const at = runIsHeldBack ? 1 : 0;
  const deleted = itemAt(at, last, new Y.ContentDeleted(run));
  // One clock is left out, so what follows it waits.
  const waiting = itemAt(at + run + (runIsHeldBack ? 0 : 1), Y.createID(9, at + run - 1), new Y.ContentAny(["heading"]));
  const updates = runIsHeldBack ? [updateOf([deleted, waiting])] : [updateOf([deleted]), updateOf([waiting])];
  if (runIsHeldBack) ydoc.transact(() => entry.delete("type"), "peer");
  for (const update of updates) Y.applyUpdate(ydoc, update);
  expect(entry.has("type")).toBe(false);
  expect(heldBackValues(ydoc)(entry, "type")).toBe("heading");
  return { ydoc, remove: () => binding.applyOperations([{ type: "remove_block", blockId: "x" }]), size: updates.reduce((sum, { length }) => sum + length, 0) };
}

describe("a run of replaced values of any length", () => {
  for (const runIsHeldBack of [false, true]) {
    it(`takes no more work when it is longer (${runIsHeldBack ? "held back" : "stored"})`, () => {
      const [short, long] = [claimed(1000, runIsHeldBack), claimed(10_000_000, runIsHeldBack)];
      expect(long.size).toBeLessThan(150);
      const growth = measureGrowth(short.remove, long.remove, 1.5);
      expect(growth.ratio, growth.text).toBeLessThan(1.5);
    });
  }

  it("takes about 8x the work for 8x as many values set on top of one run", () => {
    const branched = (count: number): (() => unknown) => {
      const { ydoc } = claimed(count * 2, false);
      const entry = blocksOf(ydoc).get("x")!;
      // Each waits for a clock of its client that is left out, and loses to the run: its client id is lower.
      const items = Array.from({ length: count }, (_, i) => new Y.Item(Y.createID(9, count * 4 + i), null, Y.createID(9, i), null, null, entry._item!.id, "type", new Y.ContentAny([i])));
      Y.applyUpdate(ydoc, updateOf(items));
      return () => heldBackValues(ydoc)(entry, "type");
    };
    const growth = measureGrowth(branched(500), branched(4000));
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });
});
