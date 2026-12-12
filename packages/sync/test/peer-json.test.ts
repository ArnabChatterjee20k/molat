// Untrusted JSON from peers: attrs, mark values, atom attrs and presence states arrive in Y updates
// that anyone in the room can write. Reading them must take bounded time and never throw: an
// attribute that is too deep, too big or not plain JSON is dropped, and the block stays.
import { beforeAll, describe, expect, it } from "vitest";
import fc from "fast-check";
import * as encoding from "lib0/encoding";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import type { Block, Doc, JsonValue, Operation } from "@molat/engine";
import { bindYDoc, createPresence, isSafePeerUpdate, readDoc } from "../src/index.ts";
import { jsonLimits } from "../src/peer-json.ts";
import { blocksOf, canonicalJson, field, textsOf } from "../src/layout.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { applyOperations, canonicalDoc } from "./support/reference-applier.ts";
import { testSchema } from "./support/schema.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";

const depth = 100_000;
const placeholder = "@@deep@@";
const deepJson = '{"a":'.repeat(depth) + "1" + "}".repeat(depth);

function varUint(n: number): number[] {
  const bytes: number[] = [];
  for (; n >= 128; n = Math.floor(n / 128)) bytes.push((n % 128) | 128);
  bytes.push(n);
  return bytes;
}

/**
 * Yjs writes format values and embeds as JSON in a lib0 var-string. This finds `written` (the JSON
 * of a value holding the string "@@deep@@") in an update and puts the deep JSON in that string's place.
 */
function splice(update: Uint8Array, written: unknown): Uint8Array {
  const json = JSON.stringify(written);
  const needle = Buffer.from([...varUint(Buffer.byteLength(json)), ...Buffer.from(json)]);
  const at = Buffer.from(update).indexOf(needle);
  if (at < 0) throw new Error("placeholder not found");
  const replacement = Buffer.from(json.replace(JSON.stringify(placeholder), deepJson));
  return new Uint8Array([...update.subarray(0, at), ...varUint(replacement.length), ...replacement, ...update.subarray(at + needle.length)]);
}

const p = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });

function pair(blocks: Block[]): { net: Network; a: Replica; b: Replica } {
  const net = new Network();
  const [a, b] = [net.add("a", 1), net.add("b", 2)];
  a.edit(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  net.settle();
  return { net, a, b };
}

/**
 * A reader of the document (no update listener, as a server-side reader or a passive client) bound
 * to its own Y.Doc. A writer seeded with `x` = "hello" changes its shared text; the update it sends
 * has the deep JSON spliced in where `written` was.
 */
function receiveDeep(written: unknown, change: (text: Y.Text) => void) {
  const writer = new Y.Doc();
  writer.clientID = 2;
  bindYDoc(writer, { schema: testSchema, onRemoteTransaction: () => {} }).applyOperations([{ type: "insert_block", parentId: null, index: 0, block: p("x", "hello") }]);
  const ydoc = new Y.Doc();
  ydoc.clientID = 3;
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(writer));
  let doc = readDoc(ydoc, testSchema);
  const binding = bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: (transaction) => (doc = applyOperations(doc, transaction.ops, testSchema)) });
  const before = Y.encodeStateVector(writer);
  writer.transact(() => change(textsOf(writer).get(blocksOf(writer).get("x")!.get(field.text) as string)!));
  const update = splice(Y.encodeStateAsUpdate(writer, before), written);
  const start = performance.now();
  Y.applyUpdate(ydoc, update);
  const elapsed = performance.now() - start;
  return {
    ydoc,
    update,
    elapsed,
    doc: () => doc,
    edit(ops: readonly Operation[]) {
      doc = applyOperations(doc, ops, testSchema);
      binding.applyOperations(ops);
    },
    inStep: () => expect(canonicalDoc(doc)).toEqual(canonicalDoc(readDoc(ydoc, testSchema))),
  };
}

function nested(levels: number): JsonValue {
  let value: JsonValue = 1;
  for (let i = 0; i < levels; i++) value = { a: value };
  return value;
}

const plain = (doc: Doc): string => (doc.blocks[0]?.content ?? []).map((inline) => ("text" in inline ? inline.text : "@")).join("");

describe("deep JSON from a peer, through a real Y update", () => {
  // Warm up once, so the timed runs measure the reader, not module loading.
  beforeAll(() => {
    try {
      receiveDeep({ a: placeholder }, (text) => text.format(1, 4, { link: { a: placeholder } }));
    } catch {
      // Red before the fix; the tests below report it.
    }
  });

  it(`mark attrs ${depth.toLocaleString("en")} levels deep: the attribute is dropped, the text stays`, () => {
    const link = { href: "https://example.com", a: placeholder };
    const reader = receiveDeep(link, (text) => text.format(1, 5, { link }));
    expect(reader.elapsed).toBeLessThan(timeBudgetMs());
    expect(reader.doc().blocks[0]!.content).toEqual([{ text: "hello", marks: [{ type: "link", attrs: { href: "https://example.com" } }] }]);
    reader.inStep();
  });

  it(`atom attrs ${depth.toLocaleString("en")} levels deep: the attribute is dropped, the atom stays`, () => {
    const embed = { type: "mention", attrs: { id: "u1", a: placeholder } };
    const reader = receiveDeep(embed, (text) => text.insertEmbed(3, embed, {}));
    expect(reader.elapsed).toBeLessThan(timeBudgetMs());
    expect(reader.doc().blocks[0]!.content).toEqual([{ text: "he" }, { type: "mention", attrs: { id: "u1" } }, { text: "llo" }]);
    reader.inStep();
  });

  it("local edits next to the refused attribute still work", () => {
    const reader = receiveDeep({ a: placeholder }, (text) => text.format(1, 5, { bold: { a: placeholder } }));
    reader.edit([{ type: "insert_inline", blockId: "x", offset: 5, inlines: [{ text: "!" }] }]);
    reader.edit([{ type: "remove_mark", blockId: "x", from: 0, to: 6, markType: "bold" }]);
    reader.inStep();
    expect(plain(reader.doc())).toBe("hello!");
  });

  it("isSafePeerUpdate refuses such an update within budget, and accepts ordinary ones", () => {
    const reader = receiveDeep({ a: placeholder }, (text) => text.format(1, 5, { bold: { a: placeholder } }));
    isSafePeerUpdate(reader.update);
    const start = performance.now();
    expect(isSafePeerUpdate(reader.update)).toBe(false);
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
    // Yjs itself cannot encode this document any more: that is why a relay must refuse the update.
    expect(() => Y.encodeStateAsUpdate(reader.ydoc)).toThrow(RangeError);
    const embed = { type: "mention", attrs: { id: "u1", a: placeholder } };
    expect(isSafePeerUpdate(receiveDeep(embed, (text) => text.insertEmbed(3, embed, {})).update)).toBe(false);
    const ordinary = new Y.Doc();
    bindYDoc(ordinary, { schema: testSchema, onRemoteTransaction: () => {} }).applyOperations([
      { type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "heading", attrs: { level: 2, deep: nested(jsonLimits.depth - 1) }, content: [{ text: "hi", marks: [{ type: "link", attrs: { href: "https://example.com" } }] }, { type: "mention", attrs: { id: "u1" } }] } },
    ]);
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(ordinary))).toBe(true);
    expect(isSafePeerUpdate(new Uint8Array([1, 2, 3]))).toBe(false);
  });

  it("isSafePeerUpdate refuses block attrs nested deeper than Yjs can decode, without a stack overflow", () => {
    const writer = new Y.Doc();
    blocksOf(writer).set("x", new Y.Map());
    const entry = blocksOf(writer).get("x")!;
    entry.set(field.attrs, { a: placeholder });
    const update = Y.encodeStateAsUpdate(writer);
    // lib0's binary form of the placeholder string (119, length, bytes) becomes 100,000 levels of
    // { a: ... } (118 = object, 1 key, "a") around an empty string. Values carry no byte lengths.
    const needle = Buffer.from([119, placeholder.length, ...Buffer.from(placeholder)]);
    const at = Buffer.from(update).indexOf(needle);
    expect(at).toBeGreaterThan(0);
    const deepAny = new Uint8Array(depth * 4 + 2);
    for (let i = 0; i < depth; i++) deepAny.set([118, 1, 1, 97], i * 4);
    deepAny.set([119, 0], depth * 4);
    const spliced = new Uint8Array([...update.subarray(0, at), ...deepAny, ...update.subarray(at + needle.length)]);
    expect(() => Y.applyUpdate(new Y.Doc(), spliced)).toThrow(RangeError);
    const start = performance.now();
    expect(isSafePeerUpdate(spliced)).toBe(false);
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
  });
});

describe("block attrs from a peer", () => {
  it("nested past the depth cap (as deep as Yjs itself decodes): that attribute is dropped, the block and its other attrs stay", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    b.ydoc.transact(() => blocksOf(b.ydoc).get("x")!.set(field.attrs, { level: 2, deep: nested(jsonLimits.depth + 10) }));
    net.settle();
    expect(a.doc.blocks[0]).toEqual({ id: "x", type: "paragraph", attrs: { level: 2 }, content: [{ text: "hello" }] });
    expect(editorDoc(a)).toEqual(storedDoc(a));
  });

  it("a Y type as attrs is not plain JSON: refused, the block stays", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    b.ydoc.transact(() => {
      const evil = new Y.Map<unknown>();
      blocksOf(b.ydoc).get("x")!.set(field.attrs, evil);
      evil.set("level", 2);
    });
    net.settle();
    expect(a.doc.blocks[0]).toEqual({ id: "x", type: "paragraph", content: [{ text: "hello" }] });
    a.edit([{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 1 } }]);
    net.settle();
    expect(b.doc.blocks[0]).toMatchObject({ type: "heading", attrs: { level: 1 } });
  });

  it("too many values: refused by node count", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    b.ydoc.transact(() => blocksOf(b.ydoc).get("x")!.set(field.attrs, { level: 2, many: Array.from({ length: jsonLimits.nodes + 1 }, (_, i) => i) }));
    net.settle();
    expect(a.doc.blocks[0]!.attrs).toEqual({ level: 2 });
  });

  it("a __proto__ key: Yjs decodes it as the object's prototype, so the attrs are not plain and are refused", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    b.ydoc.transact(() => blocksOf(b.ydoc).get("x")!.set(field.attrs, JSON.parse('{"__proto__": {"polluted": true}, "level": 2}')));
    net.settle();
    expect(a.doc.blocks[0]).toEqual({ id: "x", type: "paragraph", content: [{ text: "hello" }] });
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });
});

describe("canonicalJson", () => {
  it(`serializes ${depth.toLocaleString("en")}-deep plain JSON without recursion, within budget`, () => {
    const value = JSON.parse(deepJson);
    canonicalJson(value);
    const start = performance.now();
    expect(canonicalJson(value)).toBe(deepJson);
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
  });

  it("sorts keys and writes non-plain values as null", () => {
    expect(canonicalJson({ b: [1, undefined, "x"], a: { d: null, c: true } })).toBe('{"a":{"c":true,"d":null},"b":[1,null,"x"]}');
    expect(canonicalJson({ y: new Y.Map(), n: 10n, u: new Uint8Array([1]) })).toBe('{"n":null,"u":null,"y":null}');
  });
});

describe("presence states from a peer", () => {
  it("keeps only the actor's known fields and a plain colour", () => {
    const ydoc = new Y.Doc();
    const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
    const mine = new Awareness(ydoc);
    const presence = createPresence(mine, { actor: { kind: "user", id: "me" }, binding });
    const theirs = new Awareness(new Y.Doc());
    theirs.setLocalStateField("molat", {
      actor: { kind: "agent", id: "bot", model: "m", runId: 7, extra: nested(1000) },
      color: "red; background: url(x)",
      selection: null,
    });
    mine.getStates().set(theirs.clientID, theirs.getLocalState()!);
    const [peer] = presence.peers();
    expect(peer!.actor).toEqual({ kind: "agent", id: "bot", model: "m" });
    expect(peer!.color).not.toContain(";");
    presence.destroy();
    binding.destroy();
  });
});

describe("local values past the limits", () => {
  it("are stored the way every reader reads them, so replicas agree and a relay accepts the update", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    const many = Array.from({ length: jsonLimits.nodes + 1 }, (_, i) => i);
    a.edit([
      { type: "insert_block", parentId: null, index: 1, block: { id: "h", type: "heading", attrs: { level: 2, many }, content: [{ text: "hi" }, { type: "mention", attrs: { id: "u1", many } }] } },
      { type: "add_mark", blockId: "x", from: 0, to: 5, mark: { type: "link", attrs: { href: "https://example.com", n: Number.NaN } } },
    ]);
    net.settle();
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(a).blocks[1]).toStrictEqual({ id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "hi" }, { type: "mention", attrs: { id: "u1" } }] });
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(a.ydoc))).toBe(true);
    // Removing the mark by the attrs the editor holds still finds the stored one.
    a.edit([{ type: "remove_mark", blockId: "x", from: 0, to: 5, markType: "link", attrs: { href: "https://example.com", n: Number.NaN } }]);
    net.settle();
    expect(storedDoc(b).blocks[0]!.content).toEqual([{ text: "hello" }]);
  });

  it("an undefined attr value is left out, and an update holding one from an older writer is still safe", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    a.edit([{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 2, extra: undefined } as never }]);
    net.settle();
    expect(Object.keys(storedDoc(b).blocks[0]!.attrs!)).toEqual(["level"]);
    expect(Object.keys(storedDoc(a).blocks[0]!.attrs!)).toEqual(["level"]);
    const older = new Y.Doc();
    older.getMap("blocks").set("x", { level: 2, extra: undefined });
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(older))).toBe(true);
  });

  it("an undefined value nested inside an attribute refuses that attribute, the same on every replica", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    a.edit([
      { type: "add_mark", blockId: "x", from: 0, to: 2, mark: { type: "comment", attrs: { id: "c", o: { u: undefined } } as never } },
      { type: "add_mark", blockId: "x", from: 2, to: 4, mark: { type: "comment", attrs: { id: "d", list: [1, undefined] } as never } },
      { type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 2, o: { u: undefined } } as never },
    ]);
    net.settle();
    b.edit([{ type: "remove_mark", blockId: "x", from: 0, to: 5, markType: "italic" }]);
    net.settle();
    const json = (replica: Replica) => JSON.stringify(storedDoc(replica));
    expect(json(b)).toBe(json(a));
    expect(storedDoc(a).blocks[0]).toStrictEqual({
      id: "x",
      type: "heading",
      attrs: { level: 2 },
      content: [{ text: "he", marks: [{ type: "comment", attrs: { id: "c" } }] }, { text: "ll", marks: [{ type: "comment", attrs: { id: "d" } }] }, { text: "o" }],
    });
  });

  it("an undefined value nested in a peer's block attrs refuses that attribute and the update", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    b.ydoc.transact(() => blocksOf(b.ydoc).get("x")!.set(field.attrs, { level: 2, list: [undefined], deep: { k: undefined } }));
    net.settle();
    expect(readDoc(a.ydoc, testSchema).blocks[0]!.attrs).toStrictEqual({ level: 2 });
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(b.ydoc))).toBe(false);
    const nestedOnly = new Y.Doc();
    nestedOnly.getMap("blocks").set("x", { level: 2, deep: { k: undefined } });
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(nestedOnly))).toBe(false);
    // An attrs object's own undefined values cost nothing, as readers leave them out.
    const older = new Y.Doc();
    older.getMap("blocks").set("x", { many: Array.from({ length: jsonLimits.nodes - 1 }, (_, i) => i), u1: undefined, u2: undefined });
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(older))).toBe(true);
  });

  it("isSafePeerUpdate accepts atom attrs and block attrs at exactly the value limit", () => {
    const ydoc = new Y.Doc();
    const list = Array.from({ length: jsonLimits.nodes - 2 }, (_, i) => i);
    bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: () => {} }).applyOperations([
      { type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "heading", attrs: { level: 2, list }, content: [{ type: "mention", attrs: { id: "u1", list } }] } },
    ]);
    expect(readDoc(ydoc, testSchema).blocks[0]).toEqual({ id: "x", type: "heading", attrs: { level: 2, list }, content: [{ type: "mention", attrs: { id: "u1", list } }] });
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(ydoc))).toBe(true);
  });

  it("isSafePeerUpdate refuses subdocuments, which the binding never writes", () => {
    const ydoc = new Y.Doc();
    ydoc.getMap("blocks").set("x", new Y.Doc({ meta: { a: 1 } }));
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(ydoc))).toBe(false);
  });
});

describe("order keys from a peer", () => {
  it("a run of invalid keys among colliding ones: an insert at every index lands there, and every key becomes valid", () => {
    for (let index = 0; index <= 5; index++) {
      const { net, a, b } = pair([p("v", "1"), p("w", "2"), p("x", "3"), p("y", "4"), p("z", "5")]);
      b.ydoc.transact(() => {
        blocksOf(b.ydoc).get("v")!.set(field.order, "!!");
        blocksOf(b.ydoc).get("w")!.set(field.order, 7);
        blocksOf(b.ydoc).get("x")!.set(field.order, "");
        blocksOf(b.ydoc).get("z")!.set(field.order, blocksOf(b.ydoc).get("y")!.get(field.order));
      });
      net.settle();
      const before = storedDoc(a).blocks.map((block) => block.id);
      a.edit([{ type: "insert_block", parentId: null, index, block: p("n") }]);
      net.settle();
      const after = storedDoc(a).blocks.map((block) => block.id);
      expect(after).toEqual([...before.slice(0, index), "n", ...before.slice(index)]);
      expect(storedDoc(b)).toEqual(storedDoc(a));
      expect(editorDoc(a)).toEqual(storedDoc(a));
    }
  });


  it.each([["not a key", "!!"], ["huge", "a" + "1".repeat(200_000)], ["empty", ""], ["a number", 7]])("a %s order key: local inserts around the block still work", (_, order) => {
    const { net, a, b } = pair([p("x", "one"), p("y", "two")]);
    b.ydoc.transact(() => blocksOf(b.ydoc).get("x")!.set(field.order, order));
    net.settle();
    for (const index of [0, 1, 2]) {
      a.edit([{ type: "insert_block", parentId: null, index, block: p(`n${index}`) }]);
      net.settle();
    }
    expect(editorDoc(a)).toEqual(storedDoc(a));
    expect(storedDoc(b)).toEqual(storedDoc(a));
  });
});

/** A chain of `levels` Y.Maps nested under root `blocks` key "x", as one update, and its top item's id. */
function chainUpdate(levels: number): { update: Uint8Array; top: Y.ID } {
  const doc = new Y.Doc();
  doc.clientID = 9;
  doc.transact(() => {
    let map = new Y.Map<unknown>();
    doc.getMap("blocks").set("x", map);
    for (let i = 1; i < levels; i++) {
      const inner = new Y.Map<unknown>();
      map.set("c", inner);
      map = inner;
    }
  });
  return { update: Y.encodeStateAsUpdate(doc), top: doc.getMap("blocks")._map.get("x")!.id };
}

/** An update that only deletes the item `id` (no structs). */
function deleteOnly(id: Y.ID): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0); // clients with structs
  encoding.writeVarUint(encoder, 1); // clients in the delete set
  encoding.writeVarUint(encoder, id.client);
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, id.clock);
  encoding.writeVarUint(encoder, 1);
  return encoding.toUint8Array(encoder);
}

/**
 * `update` with a client block for `client` from clock 0 put before its own blocks: `items` plain
 * values under a root map "decoy". Assumes `update` lists fewer than 127 clients.
 */
function withDecoyBlock(client: number, update: Uint8Array, items = 1): Uint8Array {
  const decoy = new Y.Doc();
  decoy.clientID = client;
  for (let i = 0; i < items; i++) decoy.getMap("decoy").set(`d${i}`, i);
  const single = Y.encodeStateAsUpdate(decoy); // [1 client] [block] [empty delete set: 0]
  const block = single.slice(1, -1);
  const out = new Uint8Array(block.length + update.length);
  out[0] = update[0]! + 1;
  out.set(block, 1);
  out.set(update.slice(1), 1 + block.length);
  return out;
}

/** How many Y.Maps are nested under key "o", starting from `root`'s. */
function mapDepth(root: Y.Map<unknown>): number {
  let levels = 0;
  for (let current = root.get("o"); current instanceof Y.Map; current = current.get("o")) levels++;
  return levels;
}

describe("nested Y types from a peer", () => {
  it("a 20,000-deep chain of Y.Maps and a delete of its top, in one update, is refused", () => {
    const { update, top } = chainUpdate(20_000);
    const merged = Y.mergeUpdates([update, deleteOnly(top)]);
    // Yjs deletes nested types recursively: applying this overflows the stack.
    expect(() => Y.applyUpdate(new Y.Doc(), merged)).toThrow(RangeError);
    expect(isSafePeerUpdate(merged, { maxBytes: Infinity })).toBe(false);
  });

  it("the chain alone is refused, so a later delete of its top has nothing deep to delete", () => {
    const { update, top } = chainUpdate(5_000);
    expect(isSafePeerUpdate(update, { maxBytes: Infinity })).toBe(false);
    const room = new Y.Doc();
    expect(isSafePeerUpdate(deleteOnly(top), { doc: room })).toBe(true);
    expect(() => Y.applyUpdate(room, deleteOnly(top))).not.toThrow();
  });

  it("a nested Y.Map placed through an origin inside a block entry (no parent written) is refused", () => {
    const { a, b } = pair([p("x", "hello")]);
    const before = Y.encodeStateVector(b.ydoc);
    b.ydoc.transact(() => blocksOf(b.ydoc).get("x")!.set(field.attrs, new Y.Map()));
    const update = Y.encodeStateAsUpdate(b.ydoc, before);
    expect(isSafePeerUpdate(update, { doc: a.ydoc })).toBe(false);
    // Without the document the neighbour can't be placed, so the update is refused too.
    expect(isSafePeerUpdate(update)).toBe(false);
  });

  it("a decoy for an id the document already has does not place an item under a root: the chain can't grow", () => {
    // Each level: client C_k writes a plain value O_k into T_(k-1) (accepted: not a type); then D
    // overwrites it with a Y.Map T_k (origin O_k, no parent written), prefixed with a block for
    // (C_k, 0) that sits under a root. Yjs skips that block, since the room already has (C_k, 0).
    const room = new Y.Doc();
    const attacker = new Y.Doc();
    const send = (update: Uint8Array): boolean => {
      const isSafe = isSafePeerUpdate(update, { doc: room });
      if (isSafe) Y.applyUpdate(room, update);
      return isSafe;
    };
    const diff = (from: Uint8Array) => Y.encodeStateAsUpdate(attacker, from);
    const levels = 300;
    let before = Y.encodeStateVector(attacker);
    attacker.clientID = 1;
    let parent = new Y.Map<unknown>();
    attacker.getMap("x").set("o", parent);
    expect(send(diff(before))).toBe(true);
    let accepted = 0;
    for (let level = 2; level <= levels; level++) {
      const ck = 1_000 + level;
      before = Y.encodeStateVector(attacker);
      attacker.clientID = ck;
      parent.set("o", 1);
      send(diff(before));
      before = Y.encodeStateVector(attacker);
      attacker.clientID = 7;
      const child = new Y.Map<unknown>();
      parent.set("o", child);
      if (send(withDecoyBlock(ck, diff(before)))) accepted++;
      parent = child;
    }
    expect(accepted).toBe(0);
    expect(mapDepth(room.getMap("x"))).toBe(1);
    expect(() => room.getMap("x").delete("o")).not.toThrow();
  });

  it("without the document, a Y type placed through a neighbour is refused: the receiver may already hold that neighbour", () => {
    const attacker = new Y.Doc();
    attacker.clientID = 1;
    const top = new Y.Map<unknown>();
    attacker.getMap("x").set("o", top);
    attacker.clientID = 2;
    top.set("o", 1);
    const before = Y.encodeStateVector(attacker);
    attacker.clientID = 7;
    top.set("o", new Y.Map());
    // The room holds (2, 0) inside a Y.Map; the update claims it sits under a root.
    expect(isSafePeerUpdate(withDecoyBlock(2, Y.encodeStateAsUpdate(attacker, before)))).toBe(false);
  });

  it("placing thousands of Y types through long neighbour chains stays linear, within budget", () => {
    const sender = new Y.Doc();
    const list = sender.getArray<unknown>("a");
    // Each insert at the front has the previous item as its right neighbour and no parent written.
    for (let i = 0; i < 40_000; i++) list.insert(0, [i % 2 === 0 ? i : new Y.Map()]);
    const update = Y.encodeStateAsUpdate(sender);
    const check = () => isSafePeerUpdate(update, { doc: new Y.Doc(), maxBytes: Infinity });
    check();
    const start = performance.now();
    expect(check()).toBe(true);
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
  });

  it("an update that lists a client twice is refused: Yjs keeps only the last block", () => {
    const room = new Y.Doc();
    const attacker = new Y.Doc();
    attacker.clientID = 1;
    attacker.getMap("x").set("o", new Y.Map());
    Y.applyUpdate(room, Y.encodeStateAsUpdate(attacker));
    const before = Y.encodeStateVector(attacker);
    attacker.clientID = 5;
    attacker.transact(() => {
      const top = attacker.getMap("x").get("o") as Y.Map<unknown>;
      top.set("o", 1);
      top.set("o", new Y.Map());
    });
    const real = Y.encodeStateAsUpdate(attacker, before);
    expect(isSafePeerUpdate(real, { doc: room })).toBe(false);
    // Two decoy items, so a binary search over both blocks lands on a decoy for (5, 0).
    const doubled = withDecoyBlock(5, real, 2);
    expect(isSafePeerUpdate(doubled, { doc: room })).toBe(false);
    // Yjs takes the second block for client 5, which nests a Y.Map in a Y.Map.
    Y.applyUpdate(room, doubled);
    expect(mapDepth(room.getMap("x"))).toBe(2);
  });

  it("re-creating a block's entry under an existing key (an origin, no parent written) passes with the document", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    a.edit([{ type: "remove_block", blockId: "x" }]);
    net.settle();
    const before = Y.encodeStateVector(a.ydoc);
    a.edit([{ type: "insert_block", parentId: null, index: 0, block: p("x", "again") }]);
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(a.ydoc, before), { doc: b.ydoc })).toBe(true);
  });
});

describe("update size", () => {
  it("is capped at jsonLimits.maxUpdateBytes unless the caller sets its own cap", () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "x".repeat(jsonLimits.maxUpdateBytes));
    const update = Y.encodeStateAsUpdate(doc);
    expect(isSafePeerUpdate(update)).toBe(false);
    expect(isSafePeerUpdate(update, { maxBytes: 2 * jsonLimits.maxUpdateBytes })).toBe(true);
  });
});

/** Strings with lone surrogates and "__proto__" among the keys; numbers including -0. */
const oddString = fc.oneof(
  fc.constantFrom("\uD800", "a\uDC00b", "\uDBFF\uDFFF", "__proto__", "x"),
  fc.array(fc.integer({ min: 0xd7f0, max: 0xe010 }), { maxLength: 4 }).map((codes) => String.fromCharCode(...codes)),
);
const oddJson = fc.letrec<{ value: unknown }>((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    oddString,
    fc.constantFrom(-0, 0, 1.5, -7, 2 ** 40, true, null),
    fc.array(tie("value"), { maxLength: 3 }),
    fc.array(fc.tuple(oddString, tie("value")), { maxLength: 3 }).map((entries) => {
      const object: Record<string, unknown> = {};
      for (const [key, item] of entries) Object.defineProperty(object, key, { value: item, enumerable: true, writable: true, configurable: true });
      return object;
    }),
  ),
})).value;
const oddAttrs = fc.array(fc.tuple(oddString, oddJson), { maxLength: 4 }).map((entries) => {
  const attrs: Record<string, unknown> = {};
  for (const [key, item] of entries) Object.defineProperty(attrs, key, { value: item, enumerable: true, writable: true, configurable: true });
  return attrs;
});

describe("the writer stores attrs the way its peers read them", () => {
  it("for any attrs, with __proto__ keys, lone surrogates and -0 anywhere, the writer's and the peer's stored docs are equal", () => {
    fc.assert(
      fc.property(oddAttrs, oddAttrs, oddAttrs, (blockAttrs, markAttrs, atomAttrs) => {
        const { net, a, b } = pair([p("x", "hello")]);
        a.edit([
          { type: "set_block", blockId: "x", blockType: "heading", attrs: blockAttrs as never },
          { type: "add_mark", blockId: "x", from: 0, to: 2, mark: { type: "comment", attrs: markAttrs as never } },
          { type: "insert_inline", blockId: "x", offset: 3, inlines: [{ type: "mention", attrs: atomAttrs as never }] },
        ]);
        net.settle();
        // readDoc, not storedDoc: no JSON round trip, so -0, __proto__ and lone surrogates show.
        expect(readDoc(b.ydoc, testSchema)).toStrictEqual(readDoc(a.ydoc, testSchema));
        expect(isSafePeerUpdate(Y.encodeStateAsUpdate(a.ydoc), { maxBytes: Infinity })).toBe(true);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
