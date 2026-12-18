// Worst case for one local insert: many inlines whose marks alternate, so each is its own Yjs insert
// with attributes (#228). Yjs finds the place of such an insert from the start of the text, so
// writing them one at a time was quadratic in the number of inlines.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Inline, Operation } from "@molat/engine";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { bindYDoc, readDoc } from "../src/index.ts";
import { testSchema } from "./support/schema.ts";

const count = 10_000;

/** `n` inlines of "xy", bold and plain in turn. */
const alternating = (n: number): Inline[] => Array.from({ length: n }, (_, i) => (i % 2 === 0 ? { text: "xy", marks: [{ type: "bold" }] } : { text: "xy" }));

/** A writer that inserts `n` alternating inlines into "ab" in one operation, and a peer that receives them. */
function insertAlternating(n: number) {
  const ydoc = new Y.Doc();
  ydoc.clientID = 1;
  const binding = bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: () => {} });
  binding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "paragraph", content: [{ text: "ab" }] } }]);
  const peer = new Y.Doc();
  peer.clientID = 2;
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
  const received: Operation[] = [];
  const peerBinding = bindYDoc(peer, { schema: testSchema, onRemoteTransaction: (transaction) => received.push(...transaction.ops) });
  const updates: Uint8Array[] = [];
  ydoc.on("update", (update: Uint8Array) => updates.push(update));

  let started = performance.now();
  binding.applyOperations([{ type: "insert_inline", blockId: "x", offset: 1, inlines: alternating(n) }]);
  const written = performance.now() - started;
  started = performance.now();
  for (const update of updates) Y.applyUpdate(peer, update);
  const read = performance.now() - started;
  binding.destroy();
  peerBinding.destroy();
  return { ydoc, peer, received, written, read };
}

describe("one insert of many inlines with alternating marks", () => {
  it("is written, and read by a peer, within the time budget", () => {
    insertAlternating(100); // warm-up
    // The fastest of three runs: a loaded CI runner slows one run, a quadratic write slows every run.
    const runs = [insertAlternating(count), insertAlternating(count), insertAlternating(count)];
    expect(Math.min(...runs.map((run) => run.written))).toBeLessThan(timeBudgetMs());
    expect(Math.min(...runs.map((run) => run.read))).toBeLessThan(timeBudgetMs());

    const { ydoc, peer, received } = runs[0]!;
    const content = readDoc(ydoc, testSchema).blocks[0]!.content!;
    expect(content.map((inline) => ("text" in inline ? inline.text : "")).join("")).toBe("a" + "xy".repeat(count) + "b");
    expect(content.filter((inline) => inline.marks !== undefined && inline.marks.length > 0)).toHaveLength(count / 2);
    expect(readDoc(peer, testSchema)).toStrictEqual(readDoc(ydoc, testSchema));
    expect(received.map((op) => op.type)).toStrictEqual(["insert_inline"]);
  });
});
