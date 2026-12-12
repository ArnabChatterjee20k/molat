import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { batchUnderLimit } from "../src/update-batches.ts";

/** The updates of `count` small edits by two clients, as a local copy stores them. */
function storedEdits(count: number, size = 20): { updates: Uint8Array[]; text: string } {
  const a = new Y.Doc();
  const b = new Y.Doc();
  const updates: Uint8Array[] = [];
  a.on("update", (update: Uint8Array) => updates.push(update));
  b.on("update", (update: Uint8Array) => updates.push(update));
  for (let i = 0; i < count; i++) {
    const doc = i % 2 === 0 ? a : b;
    const body = doc.getText("body");
    body.insert(body.length, String.fromCharCode(97 + (i % 26)).repeat(size));
    // b sees a's edits, so later updates depend on earlier ones.
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  }
  const all = new Y.Doc();
  for (const update of updates) Y.applyUpdate(all, update);
  return { updates, text: all.getText("body").toString() };
}

function textOf(updates: readonly Uint8Array[]): string {
  const doc = new Y.Doc();
  for (const update of updates) Y.applyUpdate(doc, update);
  return doc.getText("body").toString();
}

describe("batchUnderLimit", () => {
  it("sends every stored edit in fewer updates, each under the limit, in order", () => {
    const { updates, text } = storedEdits(400);
    const limit = 2_000;
    const { batches, tooLarge, coveredCount } = batchUnderLimit(updates, limit);
    expect(tooLarge).toBeNull();
    expect(coveredCount).toBe(updates.length);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.length).toBeLessThan(updates.length / 4);
    for (const batch of batches) expect(batch.byteLength).toBeLessThanOrEqual(limit);
    expect(textOf(batches)).toBe(text);
    // Applied in order with nothing else, each batch's dependencies are already there: nothing stays pending.
    const doc = new Y.Doc();
    for (const batch of batches) Y.applyUpdate(doc, batch);
    expect(doc.store.pendingStructs).toBeNull();
  });

  it("never merges everything into one diff over the limit", () => {
    const { updates, text } = storedEdits(200, 50);
    const total = updates.reduce((sum, update) => sum + update.byteLength, 0);
    const limit = Math.floor(total / 5);
    const { batches } = batchUnderLimit(updates, limit);
    expect(batches.length).toBeGreaterThanOrEqual(5);
    for (const batch of batches) expect(batch.byteLength).toBeLessThanOrEqual(limit);
    expect(textOf(batches)).toBe(text);
  });

  it("keeps updates whose dependencies are in an earlier batch, so nothing is dropped", () => {
    const { updates, text } = storedEdits(300);
    // Out of order, as a local copy after a crash or several tabs can hold them.
    const shuffled = [...updates.filter((_, i) => i % 3 !== 0), ...updates.filter((_, i) => i % 3 === 0)];
    const { batches } = batchUnderLimit(shuffled, 1_500);
    expect(textOf(batches)).toBe(text);
  });

  it("stops at the first update over the limit on its own, and sends what comes before it", () => {
    const { updates } = storedEdits(10);
    const big = new Y.Doc();
    big.getText("body").insert(0, "x".repeat(5_000));
    const oversized = Y.encodeStateAsUpdate(big);
    const input = [...updates.slice(0, 4), oversized, ...updates.slice(4)];
    const { batches, tooLarge, coveredCount } = batchUnderLimit(input, 1_000);
    expect(tooLarge).toBe(oversized);
    expect(coveredCount).toBe(4);
    expect(textOf(batches)).toBe(textOf(updates.slice(0, 4)));
  });

  it("keeps a lone update that fits as it is, and handles an empty input", () => {
    const lone = storedEdits(1).updates.slice(0, 1);
    expect(batchUnderLimit(lone, 10_000).batches).toEqual(lone);
    expect(batchUnderLimit([], 10_000)).toEqual({ batches: [], tooLarge: null, coveredCount: 0 });
  });

  it("refuses a limit that isn't a positive integer", () => {
    expect(() => batchUnderLimit([], 0)).toThrow(RangeError);
    expect(() => batchUnderLimit([], Number.NaN)).toThrow(RangeError);
  });

  it("runs in time linear in the bytes, for thousands of tiny stored edits", () => {
    const { updates, text } = storedEdits(6_000, 1);
    batchUnderLimit(updates.slice(0, 500), 512 * 1024); // warm-up
    const started = performance.now();
    const { batches } = batchUnderLimit(updates, 512 * 1024);
    expect(performance.now() - started).toBeLessThan(timeBudgetMs());
    expect(batches.length).toBeLessThan(10);
    expect(textOf(batches)).toBe(text);
  });
});
