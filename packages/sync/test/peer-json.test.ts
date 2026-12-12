// Untrusted JSON from peers: attrs, mark values, atom attrs and presence states arrive in Y updates
// that anyone in the room can write. Reading them must take bounded time and never throw: an
// attribute that is too deep, too big or not plain JSON is dropped, and the block stays.
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import type { Block, Doc } from "@molat/engine";
import { bindYDoc, createPresence, readDoc } from "../src/index.ts";
import { jsonLimits } from "../src/peer-json.ts";
import { blocksOf, canonicalJson, field, textsOf } from "../src/layout.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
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

/** B writes `change` to its Y.Doc; in its update to A, the JSON `written` gets the deep JSON. */
function deliverDeep(net: Network, a: Replica, b: Replica, written: unknown, change: (ydoc: Y.Doc) => void): number {
  b.ydoc.transact(() => change(b.ydoc));
  const index = net.inFlight.findIndex((message) => message.from === b && message.to === a);
  const message = net.inFlight[index]!;
  net.inFlight[index] = { ...message, update: splice(message.update, written) };
  const start = performance.now();
  net.settle();
  return performance.now() - start;
}

function nested(levels: number): unknown {
  let value: unknown = 1;
  for (let i = 0; i < levels; i++) value = { a: value };
  return value;
}

const plain = (doc: Doc): string => (doc.blocks[0]?.content ?? []).map((inline) => ("text" in inline ? inline.text : "@")).join("");

describe("deep JSON from a peer, through a real Y update", () => {
  // Warm up once, so the timed runs measure the reader, not module loading.
  beforeAll(() => {
    const { net, a, b } = pair([p("w", "warm")]);
    const key = blocksOf(b.ydoc).get("w")!.get(field.text) as string;
    try {
      deliverDeep(net, a, b, { a: placeholder }, (ydoc) => textsOf(ydoc).get(key)!.format(1, 4, { link: { a: placeholder } }));
    } catch {
      // Red before the fix; the tests below report it.
    }
  });

  it(`mark attrs ${depth.toLocaleString("en")} levels deep: the attribute is dropped, the text stays`, () => {
    const { net, a, b } = pair([p("x", "hello")]);
    const key = blocksOf(b.ydoc).get("x")!.get(field.text) as string;
    const link = { href: "https://example.com", a: placeholder };
    const elapsed = deliverDeep(net, a, b, link, (ydoc) => textsOf(ydoc).get(key)!.format(1, 5, { link }));
    expect(elapsed).toBeLessThan(timeBudgetMs());
    expect(plain(a.doc)).toBe("hello");
    expect(editorDoc(a)).toEqual(storedDoc(a));
    expect(a.doc.blocks[0]!.content).toEqual([{ text: "hello", marks: [{ type: "link", attrs: { href: "https://example.com" } }] }]);
    expect(plain(readDoc(a.ydoc, testSchema))).toBe("hello");
  });

  it(`atom attrs ${depth.toLocaleString("en")} levels deep: the attribute is dropped, the atom stays`, () => {
    const { net, a, b } = pair([p("x", "hello")]);
    const key = blocksOf(b.ydoc).get("x")!.get(field.text) as string;
    const embed = { type: "mention", attrs: { id: "u1", a: placeholder } };
    const elapsed = deliverDeep(net, a, b, embed, (ydoc) => textsOf(ydoc).get(key)!.insertEmbed(3, embed, {}));
    expect(elapsed).toBeLessThan(timeBudgetMs());
    expect(a.doc.blocks[0]!.content).toEqual([{ text: "he" }, { type: "mention", attrs: { id: "u1" } }, { text: "llo" }]);
    expect(editorDoc(a)).toEqual(storedDoc(a));
  });

  it("a peer's later local edit next to the refused attribute still works", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    const key = blocksOf(b.ydoc).get("x")!.get(field.text) as string;
    deliverDeep(net, a, b, { a: placeholder }, (ydoc) => textsOf(ydoc).get(key)!.format(1, 5, { bold: { a: placeholder } }));
    a.edit([{ type: "insert_inline", blockId: "x", offset: 5, inlines: [{ text: "!" }] }]);
    a.edit([{ type: "remove_mark", blockId: "x", from: 0, to: 6, markType: "bold" }]);
    expect(editorDoc(a)).toEqual(storedDoc(a));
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

  it("a __proto__ key does not change the attrs' prototype", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    const attrs = JSON.parse('{"__proto__": {"polluted": true}, "level": 2, "deep": ' + JSON.stringify(nested(jsonLimits.depth + 1)) + "}");
    b.ydoc.transact(() => blocksOf(b.ydoc).get("x")!.set(field.attrs, attrs));
    net.settle();
    const read = a.doc.blocks[0]!.attrs as Record<string, unknown>;
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
    expect((read as { polluted?: unknown }).polluted).toBeUndefined();
    expect(read.level).toBe(2);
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
