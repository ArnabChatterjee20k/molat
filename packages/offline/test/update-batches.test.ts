import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { LocalStoreError } from "../src/local-store.ts";
import { batchUnderLimit, splitUnderLimit } from "../src/update-batches.ts";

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
    expect(batchUnderLimit([], 10_000)).toEqual({ batches: [], tooLarge: null, unreadable: null, coveredCount: 0 });
  });

  it("refuses a limit that isn't a positive integer", () => {
    expect(() => batchUnderLimit([], 0)).toThrow(RangeError);
    expect(() => batchUnderLimit([], Number.NaN)).toThrow(RangeError);
  });

  it("batches an unsent tail of history within the time budget", () => {
    // What a catch-up sends: the updates after the ones the server already has, so every one depends on
    // something the input lacks.
    const { updates } = storedEdits(12_000, 1);
    const tail = updates.slice(6_000);
    batchUnderLimit(tail.slice(0, 500), 512 * 1024); // warm-up
    const { ms, value: { batches } } = timeFastest(() => batchUnderLimit(tail, 512 * 1024));
    expect(ms).toBeLessThan(timeBudgetMs());
    for (const batch of batches) expect(batch.byteLength).toBeLessThanOrEqual(512 * 1024);
    expect(textOf([...updates.slice(0, 6_000), ...batches])).toBe(textOf(updates));
  });

  it("batches updates out of order within the time budget", () => {
    const { updates, text } = storedEdits(6_000, 1);
    const reversed = [...updates].reverse();
    batchUnderLimit(reversed.slice(0, 500), 512 * 1024); // warm-up
    const { ms, value: { batches } } = timeFastest(() => batchUnderLimit(reversed, 512 * 1024));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(textOf(batches)).toBe(text);
  });

  it("stops at an unreadable stored update with the package's own error, keeping the batches before it", () => {
    const { updates } = storedEdits(10);
    const corrupt = updates[6]!.slice(0, updates[6]!.byteLength - 3);
    const input = [...updates.slice(0, 6), corrupt, ...updates.slice(7)];
    const result = batchUnderLimit(input, 300);
    expect(result.unreadable).toBeInstanceOf(LocalStoreError);
    expect(result.unreadable?.code).toBe("unreadable");
    expect(result.coveredCount).toBe(6);
    expect(result.tooLarge).toBeNull();
    expect(textOf(result.batches)).toBe(textOf(updates.slice(0, 6)));
  });

  it("runs in time linear in the bytes, for thousands of tiny stored edits", () => {
    const { updates, text } = storedEdits(6_000, 1);
    batchUnderLimit(updates.slice(0, 500), 512 * 1024); // warm-up
    const { ms, value: { batches } } = timeFastest(() => batchUnderLimit(updates, 512 * 1024));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(batches.length).toBeLessThan(10);
    expect(textOf(batches)).toBe(text);
  });
});

/** A small deterministic generator, so a shuffled order can be reproduced. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const random = seededRandom(seed);
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

/** Three clients editing a text with formats and embeds, a map with nested types, and deleting, synced as they go. */
function richDocument(): Y.Doc {
  const docs = [1, 2, 3].map((index) => {
    const doc = new Y.Doc();
    doc.clientID = index * 1000 + 7;
    return doc;
  });
  const sync = (): void => {
    for (const from of docs) for (const to of docs) if (from !== to) Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
  };
  for (let step = 0; step < 150; step++) {
    const doc = docs[step % 3]!;
    const text = doc.getText("body");
    const map = doc.getMap<unknown>("meta");
    const position = Math.min(text.length, (step * 7) % 40);
    text.insert(position, `step ${step} `.padEnd(30, "-"), step % 2 === 0 ? { bold: true } : undefined);
    if (step % 5 === 0) text.insertEmbed(Math.min(text.length, position + 3), { image: `img-${step}` });
    if (step % 7 === 0 && text.length > 10) text.format(2, 6, { italic: true });
    map.set(`key-${step % 17}`, `value ${step}`);
    if (step % 9 === 0) {
      const nested = new Y.Map<unknown>();
      nested.set("inner", step);
      const list = new Y.Array<unknown>();
      list.push([1, 2, 3, `item ${step}`]);
      nested.set("list", list);
      map.set(`nested-${step % 4}`, nested);
    }
    if (step % 11 === 0) {
      const element = new Y.XmlElement("p");
      element.insert(0, [new Y.XmlText(`xml ${step}`)]);
      doc.getXmlFragment("tree").push([element]);
    }
    if (step % 13 === 0 && text.length > 40) text.delete(5, 12);
    if (step % 17 === 0) map.delete(`key-${step % 5}`);
    sync();
  }
  // Many one-character gaps give a delete set with many ranges.
  const text = docs[0]!.getText("body");
  for (let i = 0; i < 150; i++) text.delete(i, 1);
  docs[0]!.getMap<unknown>("meta").delete("nested-1");
  sync();
  return docs[0]!;
}

function contentOf(doc: Y.Doc): unknown {
  return {
    body: doc.getText("body").toDelta(),
    meta: doc.getMap("meta").toJSON(),
    tree: doc.getXmlFragment("tree").toJSON(),
  };
}

function rebuild(pieces: readonly Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  for (const piece of pieces) Y.applyUpdate(doc, piece);
  return doc;
}

function expectSameDocument(actual: Y.Doc, expected: Y.Doc): void {
  expect(actual.store.pendingStructs).toBeNull();
  expect(actual.store.pendingDs).toBeNull();
  expect(contentOf(actual)).toEqual(contentOf(expected));
  expect(Y.encodeStateVector(actual)).toEqual(Y.encodeStateVector(expected));
  expect(Y.equalDeleteSets(Y.createDeleteSetFromStructStore(actual.store), Y.createDeleteSetFromStructStore(expected.store))).toBe(true);
}

describe("splitUnderLimit", () => {
  const limit = 1_000;

  it("returns an update that already fits as it is", () => {
    const update = Y.encodeStateAsUpdate(richDocument());
    expect(splitUnderLimit(update, update.byteLength)).toEqual([update]);
  });

  it("splits several clients, map keys, nested types, formats, embeds and deletions into pieces that rebuild the same document", () => {
    const original = richDocument();
    const whole = Y.encodeStateAsUpdate(original);
    const { structs } = Y.decodeUpdate(whole);
    expect(new Set(structs.map((struct) => struct.id.client)).size).toBe(3);
    expect(structs.some((struct) => struct instanceof Y.GC)).toBe(true);
    expect(JSON.stringify(original.getText("body").toDelta())).toContain("italic");
    expect(JSON.stringify(original.getText("body").toDelta())).toContain("img-");

    const pieces = splitUnderLimit(whole, limit);
    expect(pieces.length).toBeGreaterThan(5);
    for (const piece of pieces) expect(piece.byteLength).toBeLessThanOrEqual(limit);
    // Some pieces carry only deletions.
    expect(pieces.some((piece) => Y.decodeUpdate(piece).structs.length === 0)).toBe(true);
    expectSameDocument(rebuild(pieces), original);
  });

  it("rebuilds the same document whatever order the pieces are applied in", () => {
    const original = richDocument();
    const pieces = splitUnderLimit(Y.encodeStateAsUpdate(original), limit);
    for (let seed = 1; seed <= 8; seed++) expectSameDocument(rebuild(shuffled(pieces, seed)), original);
    expectSameDocument(rebuild([...pieces].reverse()), original);
    // Merging the shuffled pieces first, as a catch-up batch does, gives the same state too.
    expectSameDocument(rebuild([Y.mergeUpdates(shuffled(pieces, 99))]), original);
  });

  it("keeps Skip structs, the gaps of an update that lacks some of a client's edits", () => {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    for (let i = 0; i < 120; i++) doc.getText("body").insert(0, `edit ${i} `.padEnd(40, "."));
    const missing = new Set([30, 31, 70]);
    const partial = Y.mergeUpdates(updates.filter((_, index) => !missing.has(index)));
    expect(Y.decodeUpdate(partial).structs.some((struct) => struct instanceof Y.Skip)).toBe(true);

    const pieces = splitUnderLimit(partial, 600);
    expect(pieces.length).toBeGreaterThan(3);
    for (const piece of pieces) expect(piece.byteLength).toBeLessThanOrEqual(600);
    // Once the missing edits arrive, the pieces and those edits make the whole document, in any order.
    const rest = [...pieces, ...updates.filter((_, index) => missing.has(index))];
    for (let seed = 1; seed <= 4; seed++) {
      const rebuilt = rebuild(shuffled(rest, seed));
      expect(rebuilt.store.pendingStructs).toBeNull();
      expect(rebuilt.getText("body").toString()).toBe(doc.getText("body").toString());
    }
  });

  it("leaves a single struct over the limit as one piece over it", () => {
    const doc = new Y.Doc();
    doc.getText("body").insert(0, "x".repeat(5_000));
    doc.getText("body").insert(0, "before ");
    const pieces = splitUnderLimit(Y.encodeStateAsUpdate(doc), 1_000);
    // Two structs, so an unsplit update (one piece) fails here: the small struct is apart from the oversized one.
    expect(pieces).toHaveLength(2);
    const oversize = pieces.filter((piece) => piece.byteLength > 1_000);
    expect(oversize).toHaveLength(1);
    expect(Y.decodeUpdate(oversize[0]!).structs).toHaveLength(1);
    expect(rebuild(pieces).getText("body").toString()).toBe(doc.getText("body").toString());
  });

  it("splits an update with many structs and delete ranges within the time budget", () => {
    const doc = new Y.Doc();
    const map = doc.getMap<number>("meta");
    doc.transact(() => {
      for (let i = 0; i < 40_000; i++) map.set(`key-${i}`, i);
      // Every other entry deleted: one delete range each.
      for (let i = 1; i < 40_000; i += 2) map.delete(`key-${i}`);
    });
    const whole = Y.encodeStateAsUpdate(doc);
    const piecesOf = () => splitUnderLimit(whole, 4_096);
    const { value } = timeFastest(piecesOf, 1);
    const { ms } = timeFastest(piecesOf);
    expect(ms).toBeLessThan(timeBudgetMs());
    for (const piece of value) expect(piece.byteLength).toBeLessThanOrEqual(4_096);
    expect(rebuild(value).getMap("meta").size).toBe(20_000);
  });
});
