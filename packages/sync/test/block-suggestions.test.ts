// Block suggestions (`Block.suggestion`, #540): a pending suggested split, join, type change or
// inserted block is stored with the block's entry, so peers and reloads see it as pending, not
// as accepted. Covers writing and reading it, set_block / insert_block / merge_block /
// split_block, values that aren't valid suggestions (local and from peers), and two properties:
// suggestions survive concurrent edits, and concurrent accept and reject converge.
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import { findBlockSuggestions, isBlockSuggestion, type Block, type BlockId, type BlockSuggestion, type Doc, type Operation } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf, field } from "../src/layout.ts";
import { jsonLimits, readPeerSuggestion } from "../src/peer-json.ts";
import { Network, editorDoc, isHoldingPeerUpdates, storedDoc, type Replica } from "./support/replicas.ts";
import { IdSource, editRandomly } from "./support/random-edits.ts";
import { canonicalJson } from "./support/reference-applier.ts";
import { schemaProblems, testSchema } from "./support/schema.ts";

const ann = { kind: "user", id: "ann" } as const;
const p = (id: string, text = "", suggestion?: BlockSuggestion): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [], ...(suggestion ? { suggestion } : {}) });
const inserted = (id: string): BlockSuggestion => ({ kind: "insert", suggestion: id, author: ann });
const splitFrom = (id: string, from: BlockId): BlockSuggestion => ({ kind: "split", suggestion: id, author: ann, from });
const joined = (id: string): BlockSuggestion => ({ kind: "join", suggestion: id, author: ann });
const removed = (id: string): BlockSuggestion => ({ kind: "remove", suggestion: id, author: ann });
const typeChange = (id: string): BlockSuggestion => ({ kind: "set", suggestion: id, author: ann, previous: { blockType: "paragraph" } });

/** Two replicas, the first seeded with `blocks`, synced. */
function pair(blocks: Block[]): { net: Network; a: Replica; b: Replica } {
  const net = new Network();
  const [a, b] = [net.add("a", 1), net.add("b", 2)];
  if (blocks.length > 0) a.edit(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  net.settle();
  return { net, a, b };
}

function expectInStep(...replicas: Replica[]): void {
  const expected = storedDoc(replicas[0]!);
  for (const replica of replicas) {
    expect(storedDoc(replica), `${replica.name} Y.Doc`).toEqual(expected);
    expect(editorDoc(replica), `${replica.name} editor Doc`).toEqual(expected);
  }
}

const suggestionOf = (doc: Doc, id: BlockId): BlockSuggestion | undefined => all(doc.blocks).find((block) => block.id === id)?.suggestion;

function all(blocks: readonly Block[]): Block[] {
  const found: Block[] = [];
  const stack = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    found.push(block);
    for (let i = (block.children ?? []).length - 1; i >= 0; i--) stack.push(block.children![i]!);
  }
  return found;
}

describe("block suggestions in the Y.Doc", () => {
  it("insert_block stores the suggestion of the block and of the blocks inside it; peers and readDoc get them", () => {
    const quoted: Block = { id: "q", type: "quote", suggestion: inserted("s1"), children: [p("c", "in", inserted("s1"))] };
    const { a, b } = pair([p("x", "hi", splitFrom("s2", "y")), quoted]);
    expect(blocksOf(a.ydoc).get("x")!.get(field.suggestion)).toEqual(splitFrom("s2", "y"));
    expect(suggestionOf(readDoc(b.ydoc, testSchema), "x")).toEqual(splitFrom("s2", "y"));
    expect(suggestionOf(b.doc, "q")).toEqual(inserted("s1"));
    expect(suggestionOf(b.doc, "c")).toEqual(inserted("s1"));
    expectInStep(a, b);
  });

  it("set_block with a suggestion sets it, and with null clears it (the key holds null)", () => {
    const { net, a, b } = pair([p("x", "hi")]);
    a.edit([{ type: "set_block", blockId: "x", suggestion: typeChange("s1") }]);
    net.settle();
    expect(b.received.at(-1)!.ops).toEqual([{ type: "set_block", blockId: "x", suggestion: typeChange("s1"), previous: { blockType: "paragraph" } }]);
    expect(suggestionOf(b.doc, "x")).toEqual(typeChange("s1"));
    expectInStep(a, b);

    b.edit([{ type: "set_block", blockId: "x", suggestion: null }]);
    net.settle();
    expect(blocksOf(a.ydoc).get("x")!.get(field.suggestion)).toBeNull();
    expect(a.received.at(-1)!.ops).toEqual([{ type: "set_block", blockId: "x", suggestion: null, previous: { blockType: "paragraph", suggestion: typeChange("s1") } }]);
    expect(suggestionOf(a.doc, "x")).toBeUndefined();
    expectInStep(a, b);
  });

  it("a set_block that changes the type, with no suggestion field, leaves the suggestion as it is", () => {
    const { net, a, b } = pair([p("x", "hi", joined("s1"))]);
    a.edit([{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 1 } }]);
    net.settle();
    expect(suggestionOf(b.doc, "x")).toEqual(joined("s1"));
    expectInStep(a, b);
  });

  it("a type change and a new suggestion in one set_block reach peers together", () => {
    const { net, a, b } = pair([p("x", "hi")]);
    a.edit([{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 2 }, suggestion: typeChange("s1") }]);
    net.settle();
    expect(b.doc.blocks[0]).toMatchObject({ type: "heading", attrs: { level: 2 }, suggestion: typeChange("s1") });
    expectInStep(a, b);
  });

  it("merge_block keeps the suggestion of the block merged into; the merged block's goes with it", () => {
    const { net, a, b } = pair([p("x", "ab", inserted("s1")), p("y", "cd", splitFrom("s2", "x"))]);
    a.edit([{ type: "merge_block", blockId: "y", intoBlockId: "x" }]);
    net.settle();
    expect(b.doc.blocks).toEqual([{ id: "x", type: "paragraph", content: [{ text: "abcd" }], suggestion: inserted("s1") }]);
    expectInStep(a, b);
  });

  it("split_block never copies the suggestion to the new block", () => {
    const { net, a, b } = pair([p("x", "abcd", joined("s1"))]);
    a.edit([{ type: "split_block", blockId: "x", offset: 2, newBlockId: "y" }]);
    net.settle();
    expect(suggestionOf(b.doc, "x")).toEqual(joined("s1"));
    expect(b.doc.blocks[1]).toEqual({ id: "y", type: "paragraph", content: [{ text: "cd" }] });
    expectInStep(a, b);
  });

  it("re-inserting a removed block (undo) brings its suggestion back", () => {
    const { net, a, b } = pair([p("x", "ab"), p("y", "cd", inserted("s1"))]);
    a.edit([{ type: "remove_block", blockId: "y" }]);
    net.settle();
    b.edit([{ type: "insert_block", parentId: null, index: 1, block: p("y", "cd", inserted("s1")) }]);
    net.settle();
    expect(suggestionOf(a.doc, "y")).toEqual(inserted("s1"));
    expectInStep(a, b);
  });
});

describe("writing and reading the key (#614)", () => {
  it("inserting blocks without a suggestion reads nothing from a Yjs type before it is in the document", () => {
    const { a } = pair([]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      a.edit([
        { type: "insert_block", parentId: null, index: 0, block: p("x", "plain") },
        { type: "insert_block", parentId: null, index: 1, block: { id: "q", type: "quote", children: [p("c", "in")] } },
        { type: "insert_block", parentId: null, index: 2, block: p("y", "suggested", inserted("s1")) },
      ]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    // A new entry has the key only when the block has a suggestion.
    expect(blocksOf(a.ydoc).get("x")!.has(field.suggestion)).toBe(false);
    expect(blocksOf(a.ydoc).get("y")!.get(field.suggestion)).toEqual(inserted("s1"));
  });

  it("clearing writes null, which reads as none", () => {
    const { net, a, b } = pair([p("x", "hi", joined("s1"))]);
    a.edit([{ type: "set_block", blockId: "x", suggestion: null }]);
    expect(blocksOf(a.ydoc).get("x")!.has(field.suggestion)).toBe(true);
    expect(blocksOf(a.ydoc).get("x")!.get(field.suggestion)).toBeNull();
    net.settle();
    expect(suggestionOf(readDoc(b.ydoc, testSchema), "x")).toBeUndefined();
    expect(suggestionOf(b.doc, "x")).toBeUndefined();
    expectInStep(a, b);
  });

  it("while a peer's new suggestion waits for an earlier update, the block keeps the one it had", () => {
    const { net, a, b } = pair([p("x", "hi", typeChange("s0"))]);
    // b types (u1), then replaces the suggestion (u2). u2 arrives first: Yjs deletes s0 at once but holds s1 back.
    b.edit([{ type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "!" }] }]);
    b.edit([{ type: "set_block", blockId: "x", suggestion: joined("s1") }]);
    const [typed, replaced] = net.inFlight.splice(0, 2);
    Y.applyUpdate(a.ydoc, replaced!.update);
    expect(isHoldingPeerUpdates(a)).toBe(true);
    expect(blocksOf(a.ydoc).get("x")!.has(field.suggestion)).toBe(false);
    // Not shown as accepted: a suggestion-mode edit here would take the suggested type as the original.
    expect(suggestionOf(a.doc, "x")).toEqual(typeChange("s0"));
    Y.applyUpdate(a.ydoc, typed!.update);
    expect(isHoldingPeerUpdates(a)).toBe(false);
    expect(suggestionOf(a.doc, "x")).toEqual(joined("s1"));
    net.settle();
    expectInStep(a, b);
  });

  it("while a peer's clearing waits for an earlier update, the block keeps its suggestion, then loses it", () => {
    const { net, a, b } = pair([p("x", "hi", typeChange("s0"))]);
    b.edit([{ type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "!" }] }]);
    b.edit([{ type: "set_block", blockId: "x", suggestion: null }]);
    const [typed, cleared] = net.inFlight.splice(0, 2);
    Y.applyUpdate(a.ydoc, cleared!.update);
    expect(suggestionOf(a.doc, "x")).toEqual(typeChange("s0"));
    Y.applyUpdate(a.ydoc, typed!.update);
    expect(suggestionOf(a.doc, "x")).toBeUndefined();
    net.settle();
    expectInStep(a, b);
  });

  it("an entry replaced by a peer's re-insert of the same id shows the new entry's suggestion, not the old one's", () => {
    const { net, a, b } = pair([p("x", "ab"), p("y", "cd", inserted("s1"))]);
    // Both remove y, then both re-insert it: one without a suggestion, one with another.
    a.edit([{ type: "remove_block", blockId: "y" }]);
    b.edit([{ type: "remove_block", blockId: "y" }]);
    net.settle();
    a.edit([{ type: "insert_block", parentId: null, index: 1, block: p("y", "cd") }]);
    b.edit([{ type: "insert_block", parentId: null, index: 1, block: p("y", "cd", joined("s2")) }]);
    net.settle();
    expectInStep(a, b);
  });
});

describe("keys deleted from a block's entry, as a server restore does (#627)", () => {
  /** Deletes keys of a block's entry as another client, and returns the update. */
  const deleteKeys = (from: Replica, id: BlockId, ...keys: string[]): Uint8Array => {
    const server = new Y.Doc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(from.ydoc));
    const before = Y.encodeStateVector(server);
    server.transact(() => {
      for (const key of keys) blocksOf(server).get(id)!.delete(key);
    });
    return Y.encodeStateAsUpdate(server, before);
  };

  it.each([[[field.suggestion]], [[field.type, field.attrs]], [[field.type]], [[field.attrs]], [[field.order]], [[field.boundary]], [[field.parent]]])("%s: open editors read the block as it is stored now", (keys) => {
    const { a, b } = pair([p("w", "before"), { id: "x", type: "heading", attrs: { level: 2 }, content: [{ text: "hi" }], suggestion: joined("s1") }, p("y", "after")]);
    const update = deleteKeys(a, "x", ...keys);
    for (const replica of [a, b]) Y.applyUpdate(replica.ydoc, update);
    expectInStep(a, b);
  });

  it("accepting after the suggestion was deleted has nothing to merge: the block stays", () => {
    const { net, a, b } = pair([p("w", "before"), p("x", "hi", joined("s1"))]);
    const update = deleteKeys(a, "x", field.suggestion);
    for (const replica of [a, b]) Y.applyUpdate(replica.ydoc, update);
    expect(a.received.at(-1)!.ops).toEqual([{ type: "set_block", blockId: "x", suggestion: null, previous: { blockType: "paragraph", suggestion: joined("s1") } }]);
    expect(suggested(a.doc)).toEqual([]);
    a.edit([{ type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "!" }] }]);
    net.settle();
    expectInStep(a, b);
  });

  it("while other updates are held back the block keeps its values; once they land it reads as stored", () => {
    const { net, a, b } = pair([p("w", "before"), { id: "x", type: "heading", attrs: { level: 2 }, content: [{ text: "hi" }], suggestion: joined("s1") }]);
    const update = deleteKeys(a, "x", field.suggestion, field.type, field.attrs);
    b.edit([{ type: "insert_inline", blockId: "w", offset: 0, inlines: [{ text: "1" }] }]);
    b.edit([{ type: "insert_inline", blockId: "w", offset: 1, inlines: [{ text: "2" }] }]);
    const [first, second] = net.inFlight.splice(0, 2);
    Y.applyUpdate(a.ydoc, second!.update);
    expect(isHoldingPeerUpdates(a)).toBe(true);
    Y.applyUpdate(a.ydoc, update);
    expect(suggestionOf(a.doc, "x")).toEqual(joined("s1"));
    Y.applyUpdate(a.ydoc, first!.update);
    expect(isHoldingPeerUpdates(a)).toBe(false);
    Y.applyUpdate(b.ydoc, update);
    expect(suggestionOf(a.doc, "x")).toBeUndefined();
    expectInStep(a, b);
  });

  it("the block reads as stored once an update that has nothing to do with the document closes the gap (#719)", () => {
    const { a, b } = pair([p("w", "before"), { id: "x", type: "heading", attrs: { level: 2 }, content: [{ text: "hi" }], suggestion: joined("s1") }]);
    const update = deleteKeys(a, "x", field.suggestion, field.type, field.attrs);
    // Two updates of another client to a map the binding doesn't read.
    const other = new Y.Doc();
    const updates: Uint8Array[] = [];
    other.on("update", (each: Uint8Array) => updates.push(each));
    other.getMap("elsewhere").set("a", 1);
    other.getMap("elsewhere").set("b", 2);
    Y.applyUpdate(a.ydoc, updates[1]!);
    expect(isHoldingPeerUpdates(a)).toBe(true);
    Y.applyUpdate(a.ydoc, update);
    expect(suggestionOf(a.doc, "x")).toEqual(joined("s1"));
    Y.applyUpdate(a.ydoc, updates[0]!);
    expect(isHoldingPeerUpdates(a)).toBe(false);
    for (const each of [...updates, update]) Y.applyUpdate(b.ydoc, each);
    expect(suggestionOf(a.doc, "x")).toBeUndefined();
    expectInStep(a, b);
  });
});

describe("a suggestion that isn't valid, or is stored otherwise", () => {
  const bad: unknown[] = [
    { kind: "", suggestion: "s1", author: ann },
    { kind: "split", suggestion: "s1", author: ann },
    { kind: "insert", suggestion: "not an id!", author: ann },
    { kind: "insert", suggestion: "s1", author: { kind: "user" } },
    { kind: "insert", suggestion: "s1", author: ann, from: "x" },
    { kind: "set", suggestion: "s1", author: ann, previous: { blockType: "" } },
    "insert",
    [inserted("s1")],
  ];

  it("a field from a newer client, and a content hash that is none, reach peers and a reload as they are", () => {
    for (const extra of [{ glow: { at: [1, null] } }, { contentHash: 7 }, { contentHash: "x".repeat(1000) }]) {
      const suggestion = { ...removed("s1"), ...extra } as unknown as BlockSuggestion;
      const { net, a, b } = pair([p("x", "text", suggestion), p("z", "end")]);
      b.edit([{ type: "insert_inline", blockId: "x", offset: 0, inlines: [{ text: "more " }] }]);
      net.settle();
      expectInStep(a, b);
      expect(suggestionOf(storedDoc(b), "x")).toEqual(suggestion);
    }
  });

  it.each(bad.map((value) => [JSON.stringify(value), value]))("a local %s is stored as none, and the editor gets none back", (_, value) => {
    const { net, a, b } = pair([p("x", "hi", inserted("s0"))]);
    a.edit([{ type: "set_block", blockId: "x", suggestion: value as BlockSuggestion }]);
    expect(blocksOf(a.ydoc).get("x")!.get(field.suggestion)).toBeNull();
    expect(suggestionOf(a.doc, "x")).toBeUndefined();
    net.settle();
    expectInStep(a, b);
  });

  it("a kind from a newer client is kept as it is in the document and in store, whatever this client does to the block (#543)", () => {
    const { net, a, b } = pair([p("x", "hi")]);
    const newer = { kind: "relocate", suggestion: "s1", author: ann, parent: null, after: "y" };
    b.ydoc.transact(() => blocksOf(b.ydoc).get("x")!.set(field.suggestion, newer));
    net.settle();
    expect(suggestionOf(a.doc, "x")).toEqual(newer);
    expect(findBlockSuggestions(a.doc)).toEqual([]);
    a.edit([{ type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "!" }] }]);
    a.edit([{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 1 } }]);
    net.settle();
    expect(blocksOf(a.ydoc).get("x")!.get(field.suggestion)).toEqual(newer);
    expect(blocksOf(b.ydoc).get("x")!.get(field.suggestion)).toEqual(newer);
    expectInStep(a, b);
  });

  it("a document loaded with a kind from a newer client keeps it when it is shared (#722)", () => {
    const newer = { kind: "glow", suggestion: "s1", author: ann, where: { after: "y" } } as unknown as BlockSuggestion;
    const { net, a, b } = pair([p("x", "hi", newer)]);
    expect(blocksOf(a.ydoc).get("x")!.get(field.suggestion)).toEqual(newer);
    net.settle();
    expect(suggestionOf(b.doc, "x")).toEqual(newer);
    expectInStep(a, b);
  });

  // Yjs reads `value.constructor` of what it stores, so an own key of that name can't go in as it is.
  const oddNames = ["constructor", "toString", "__proto__", "hasOwnProperty", "\u001e", "\u001econstructor"];
  /** A newer client's suggestion with a field of this name, at the top and nested, as JSON.parse makes it. */
  const oddlyNamed = (name: string): BlockSuggestion => JSON.parse(`{"kind":"glow","suggestion":"s1",${JSON.stringify(name)}:1,"where":{${JSON.stringify(name)}:{${JSON.stringify(name)}:[1]}}}`) as BlockSuggestion;
  /** The same without "__proto__" keys, which sync leaves out of every value. */
  const asStored = (name: string): BlockSuggestion => (name === "__proto__" ? ({ kind: "glow", suggestion: "s1", where: {} } as unknown as BlockSuggestion) : oddlyNamed(name));

  it.each(oddNames)("a loaded document whose unknown suggestion has a field named %j is shared whole (#727)", (name) => {
    const blocks = [p("x", "one"), p("y", "two", oddlyNamed(name)), p("z", "three")];
    const { net, a, b } = pair(blocks);
    expect(b.doc.blocks.map((block) => block.id)).toEqual(["x", "y", "z"]);
    expect(suggestionOf(b.doc, "y")).toEqual(asStored(name));
    expectInStep(a, b);
    // Set again on its own, by the other replica.
    b.edit([{ type: "set_block", blockId: "x", suggestion: oddlyNamed(name) }]);
    net.settle();
    expect(suggestionOf(a.doc, "x")).toEqual(asStored(name));
    expectInStep(a, b);
  });

  it.each(oddNames)("a peer's unknown suggestion with a field named %j survives removing its block and undoing that (#727)", (name) => {
    const { net, a, b } = pair([p("x", "one"), p("y", "two"), p("z", "three")]);
    const stored = Object.fromEntries(Object.entries(asStored(name)).map(([key, value]) => [key === "constructor" || key.startsWith("\u001e") ? `\u001e${key}` : key, value]));
    blocksOf(a.ydoc).get("y")!.set(field.suggestion, stored);
    net.settle();
    expect(suggestionOf(b.doc, "y")).toEqual(asStored(name));
    const before = b.doc.blocks[1]!;
    b.edit([{ type: "remove_block", blockId: "y" }]);
    b.edit([{ type: "insert_block", parentId: null, index: 1, block: before }]);
    net.settle();
    expect(a.doc.blocks.map((block) => block.id)).toEqual(["x", "y", "z"]);
    expect(suggestionOf(a.doc, "y")).toEqual(asStored(name));
    expectInStep(a, b);
  });

  it("a peer's kind this version doesn't know, too large or too deep, reads as none (#722)", () => {
    const nest = (levels: number) => JSON.parse("[".repeat(levels) + "]".repeat(levels)) as unknown;
    const withField = (value: unknown) => readPeerSuggestion({ kind: "glow", value });
    expect(withField(nest(jsonLimits.depth - 1))).toBeDefined();
    expect(withField(nest(jsonLimits.depth + 1))).toBeUndefined();
    expect(withField(Array.from({ length: jsonLimits.nodes - 10 }, () => 0))).toBeDefined();
    expect(withField(Array.from({ length: jsonLimits.nodes + 1 }, () => 0))).toBeUndefined();
  });

  it("a local suggestion in an inserted block that isn't valid is stored as none, and the editor gets none back", () => {
    const { net, a, b } = pair([]);
    a.edit([{ type: "insert_block", parentId: null, index: 0, block: { ...p("x", "hi"), suggestion: { kind: "insert" } as unknown as BlockSuggestion } }]);
    expect(a.received.at(-1)!.ops).toEqual([{ type: "set_block", blockId: "x", suggestion: null, previous: { blockType: "paragraph", suggestion: { kind: "insert" } } }]);
    expect(suggestionOf(a.doc, "x")).toBeUndefined();
    net.settle();
    expectInStep(a, b);
  });

  it("a local suggestion is stored as peers read it (a lone surrogate becomes U+FFFD), and the editor gets that", () => {
    const { net, a, b } = pair([p("x", "hi")]);
    const odd: BlockSuggestion = { kind: "insert", suggestion: "s1", author: { kind: "user", id: "ann\uD800" } };
    a.edit([{ type: "set_block", blockId: "x", suggestion: odd }]);
    const stored: BlockSuggestion = { kind: "insert", suggestion: "s1", author: { kind: "user", id: "ann\uFFFD" } };
    expect(suggestionOf(a.doc, "x")).toEqual(stored);
    net.settle();
    expect(suggestionOf(b.doc, "x")).toEqual(stored);
    expectInStep(a, b);
  });

  it("keys with an undefined value count as absent, as in attrs", () => {
    const { net, a, b } = pair([p("x", "hi")]);
    const loose = { kind: "set", suggestion: "s1", author: { kind: "user", id: "ann", model: undefined }, from: undefined, previous: { blockType: "paragraph", attrs: { level: undefined } } };
    a.edit([{ type: "set_block", blockId: "x", suggestion: loose as unknown as BlockSuggestion }]);
    const stored = { kind: "set", suggestion: "s1", author: ann, previous: { blockType: "paragraph", attrs: {} } };
    expect(blocksOf(a.ydoc).get("x")!.get(field.suggestion)).toEqual(stored);
    // The same suggestion as the editor's, so no correction comes back.
    expect(a.received).toEqual([]);
    net.settle();
    expect(suggestionOf(b.doc, "x")).toEqual(stored);
    expect(storedDoc(b)).toEqual(storedDoc(a));
  });

  it("the post-batch attrs correction (#184) leaves the suggestion alone, and both corrections reach the editor", () => {
    const { net, a, b } = pair([p("x", "hi", inserted("s0"))]);
    const deep: unknown = JSON.parse("[".repeat(jsonLimits.depth + 1) + "]".repeat(jsonLimits.depth + 1));
    // The attrs are stored without "deep"; the first suggestion isn't valid, so the block keeps none.
    a.edit([{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 1, deep } as never, suggestion: { kind: "join" } as unknown as BlockSuggestion }]);
    expect(a.doc.blocks[0]).toEqual({ id: "x", type: "heading", attrs: { level: 1 }, content: [{ text: "hi" }] });
    // Now with a valid suggestion: the attrs correction doesn't clear it.
    a.edit([{ type: "set_block", blockId: "x", attrs: { level: 2, deep } as never, suggestion: typeChange("s1") }]);
    expect(a.doc.blocks[0]).toEqual({ id: "x", type: "heading", attrs: { level: 2 }, content: [{ text: "hi" }], suggestion: typeChange("s1") });
    net.settle();
    expectInStep(a, b);
  });

  const peerBad: unknown[] = [...bad, null, 42, new Uint8Array([1, 2]), new Y.Map()];

  it.each(peerBad.map((value, i) => [i, value]))("a peer's value %i that isn't a suggestion reads as none, in the binding and in readDoc", (_, value) => {
    const { net, a, b } = pair([p("x", "hi", inserted("s0"))]);
    b.ydoc.transact(() => blocksOf(b.ydoc).get("x")!.set(field.suggestion, value));
    net.settle();
    expect(suggestionOf(readDoc(a.ydoc, testSchema), "x")).toBeUndefined();
    expect(suggestionOf(a.doc, "x")).toBeUndefined();
    expect(editorDoc(a)).toEqual(storedDoc(a));
  });

  it("a peer's suggestion past the value budget reads as none, quickly", () => {
    const wide = { kind: "set", suggestion: "s1", author: ann, previous: { blockType: "paragraph", attrs: { list: Array.from({ length: 300_000 }, (_, i) => i) } } };
    const manyKeys: Record<string, number> = {};
    for (let i = 0; i < 300_000; i++) manyKeys[`k${i}`] = i;
    const keyed = { kind: "set", suggestion: "s1", author: ann, previous: { blockType: "paragraph", attrs: manyKeys } };
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    const nested = { kind: "set", suggestion: "s1", author: ann, previous: { blockType: "paragraph", attrs: { deep } } };
    const huge: Record<string, number> = { ...manyKeys };
    for (const value of [wide, keyed, nested, huge]) {
      readPeerSuggestion(value);
      const { ms, value: read } = timeFastest(() => readPeerSuggestion(value));
      expect(read).toBeUndefined();
      expect(ms).toBeLessThan(timeBudgetMs());
    }
    // Through a Y.Doc too: the binding shows none.
    const { net, a, b } = pair([p("x", "hi")]);
    b.ydoc.transact(() => blocksOf(b.ydoc).get("x")!.set(field.suggestion, wide));
    net.settle();
    expect(suggestionOf(a.doc, "x")).toBeUndefined();
    expect(editorDoc(a)).toEqual(storedDoc(a));
  });

  it("a suggestion at the value budget is kept, and its update passes isSafePeerUpdate", () => {
    const list = Array.from({ length: jsonLimits.nodes - 20 }, () => 0);
    const big: BlockSuggestion = { kind: "set", suggestion: "s1", author: ann, previous: { blockType: "paragraph", attrs: { list } } };
    expect(readPeerSuggestion(big)).toEqual(big);
    // This network refuses to send an update isSafePeerUpdate refuses.
    const net = new Network(undefined, true);
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    a.edit([{ type: "insert_block", parentId: null, index: 0, block: p("x", "hi", big) }]);
    net.settle();
    expect(suggestionOf(b.doc, "x")).toEqual(big);
    expectInStep(a, b);
  });

  it("a peer's value with a __proto__ key in its attrs reads without it", () => {
    const value = JSON.parse('{"kind":"set","suggestion":"s1","author":{"kind":"user","id":"ann"},"previous":{"blockType":"paragraph","attrs":{"__proto__":{"x":1},"level":1}}}');
    expect(readPeerSuggestion(value)).toEqual({ kind: "set", suggestion: "s1", author: ann, previous: { blockType: "paragraph", attrs: { level: 1 } } });
  });

  it("a binding made over a Y.Doc that already holds a suggestion knows it, and sends its clearing", () => {
    const { a } = pair([p("x", "hi", joined("s1"))]);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(a.ydoc));
    expect(suggestionOf(readDoc(ydoc, testSchema), "x")).toEqual(joined("s1"));
    const received: Operation[] = [];
    const binding = bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: (transaction) => received.push(...transaction.ops) });
    a.edit([{ type: "set_block", blockId: "x", suggestion: null }]);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(a.ydoc));
    expect(received).toEqual([{ type: "set_block", blockId: "x", suggestion: null, previous: { blockType: "paragraph", suggestion: joined("s1") } }]);
    binding.destroy();
  });
});

// ---- Properties -------------------------------------------------------------------------------

/** Small deterministic generator (mulberry32): one seed drives every choice of one step. */
function random(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

/** What the replicas did to block suggestions, for the checks once everything is delivered. */
class Ledger {
  /** Every suggestion each block id was given (seeded, inserted with, or set), as canonical JSON. */
  readonly given = new Map<BlockId, Set<string>>();
  /** Block ids a split_block created: a split never copies the suggestion, so such an id can come back without one. */
  readonly splitOff = new Set<BlockId>();
  private next = 0;

  freshId(): string {
    return `g${(this.next++).toString(36)}`;
  }

  /** Notes what `ops` do to suggestions. */
  note(ops: readonly Operation[]): void {
    for (const op of ops) {
      if (op.type === "insert_block") for (const block of all([op.block])) if (block.suggestion) this.give(block.id, block.suggestion);
      if (op.type === "set_block" && op.suggestion) this.give(op.blockId, op.suggestion);
      if (op.type === "split_block") this.splitOff.add(op.newBlockId);
    }
  }

  private give(id: BlockId, suggestion: BlockSuggestion): void {
    const known = this.given.get(id) ?? new Set<string>();
    known.add(canonicalJson(suggestion));
    this.given.set(id, known);
  }
}

/** Every edit of the replica goes through the ledger first. */
function recordEdits(replica: Replica, ledger: Ledger): void {
  const edit = replica.edit;
  replica.edit = function (ops) {
    ledger.note(ops);
    edit.call(this, ops);
  };
}

function seedBlocks(): Block[] {
  return [
    p("p0", "hello world", inserted("s0")),
    { id: "q0", type: "quote", suggestion: inserted("s1"), children: [p("p1", "quoted", inserted("s1")), p("p2", "tail", splitFrom("s2", "p1"))] },
    { id: "h0", type: "heading", attrs: { level: 1 }, content: [{ text: "title" }], suggestion: typeChange("s3") },
    p("p3", "joined", joined("s4")),
    p("p4", "plain"),
  ];
}

/** Gives a block in the Doc a new suggestion: any kind on a text block, "insert" on others. */
function suggestOperation(doc: Doc, pick: (n: number) => number, ledger: Ledger): Operation | undefined {
  const blocks = all(doc.blocks);
  if (blocks.length === 0) return undefined;
  const block = blocks[pick(blocks.length)]!;
  const id = ledger.freshId();
  const kinds = block.content !== undefined ? ["insert", "split", "join", "remove", "set", "move", "moved"] : ["insert", "remove", "move"];
  const kind = kinds[pick(kinds.length)]!;
  const suggestion: BlockSuggestion =
    kind === "split" ? splitFrom(id, blocks[pick(blocks.length)]!.id)
    : kind === "join" ? joined(id)
    : kind === "remove" ? removed(id)
    : kind === "move" ? { ...removed(id), kind: "move", from: blocks[pick(blocks.length)]!.id }
    : kind === "moved" ? { ...removed(id), moved: blocks[pick(blocks.length)]!.id }
    : kind === "set" ? { kind: "set", suggestion: id, author: { kind: "agent", id: "helper", model: "m1" }, previous: { blockType: "paragraph" } }
    : inserted(id);
  return { type: "set_block", blockId: block.id, suggestion };
}

/**
 * Accepting or rejecting the suggestion of `block` (whose previous sibling is `before`), as plain ops:
 * - insert: accept clears it; reject removes the block (or clears it when it is the only block).
 * - move: either way clears it; where it goes back to is the engine's work.
 * - remove: accept removes the block (or clears it, as above); reject clears it.
 * - split: accept clears it; reject joins the block into the text block before it (or clears it when there is none).
 * - join: accept joins the block into the text block before it (or clears it); reject clears it.
 * - set: accept clears it; reject sets `previous` back and clears it. Only text types are
 *   suggested, on text blocks, so going back always fits the schema.
 */
function resolution(doc: Doc, block: Block, before: Block | undefined, accepts: boolean, isOnlyChild = false): Operation {
  const suggestion = block.suggestion!;
  const clear: Operation = { type: "set_block", blockId: block.id, suggestion: null };
  const join: Operation = before?.content !== undefined && block.content !== undefined ? { type: "merge_block", blockId: block.id, intoBlockId: before.id } : clear;
  switch (suggestion.kind) {
    case "insert":
      // Rejecting removes the block; the engine refuses that when it would leave a container with no children.
      return accepts || all(doc.blocks).length <= 1 || isOnlyChild ? clear : { type: "remove_block", blockId: block.id };
    case "remove":
      return !accepts || all(doc.blocks).length <= 1 || isOnlyChild ? clear : { type: "remove_block", blockId: block.id };
    case "move":
      return clear;
    case "split":
      return accepts ? clear : join;
    case "join":
      return accepts ? join : clear;
    case "set":
      return accepts || block.content === undefined
        ? clear
        : { type: "set_block", blockId: block.id, blockType: suggestion.previous!.blockType, attrs: suggestion.previous!.attrs ?? {}, suggestion: null };
  }
}

/** Every block with a suggestion, with its previous sibling and whether it is a container's only child. */
function suggested(doc: Doc): { block: Block; before: Block | undefined; isOnlyChild: boolean }[] {
  const found: { block: Block; before: Block | undefined; isOnlyChild: boolean }[] = [];
  const stack: (readonly Block[])[] = [doc.blocks];
  while (stack.length > 0) {
    const blocks = stack.pop()!;
    blocks.forEach((block, index) => {
      if (block.suggestion) found.push({ block, before: blocks[index - 1], isOnlyChild: blocks !== doc.blocks && blocks.length === 1 });
      if (block.children) stack.push(block.children);
    });
  }
  return found;
}

/** Accepts or rejects a random block suggestion in the Doc. */
function resolveOperation(doc: Doc, pick: (n: number) => number): Operation | undefined {
  const candidates = suggested(doc);
  if (candidates.length === 0) return undefined;
  const { block, before, isOnlyChild } = candidates[pick(candidates.length)]!;
  return resolution(doc, block, before, pick(2) === 0, isOnlyChild);
}

type Step = { kind: "edit" | "suggest" | "resolve"; replica: number; seed: number } | { kind: "deliver"; pick: number };

function stepOf(weights: { readonly edit: number; readonly suggest: number; readonly resolve: number }): fc.Arbitrary<Step> {
  const act = (kind: "edit" | "suggest" | "resolve", weight: number) => ({ weight, arbitrary: fc.record({ kind: fc.constant(kind), replica: fc.nat(2), seed: fc.nat() }) });
  return fc.oneof(
    act("edit", weights.edit),
    act("suggest", weights.suggest),
    act("resolve", weights.resolve),
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("deliver" as const), pick: fc.nat() }) },
  );
}

/**
 * Seeds suggested blocks, runs `steps` on `count` replicas, delivers everything, and checks that
 * every editor's Doc equals every Y.Doc, is valid, and that each block's suggestion is a valid one
 * that block was given (never another block's, nor a mix of two). Returns the replicas and ledger.
 */
function runReplicas(count: number, steps: readonly Step[], finalPicks: readonly number[]): { replicas: Replica[]; ledger: Ledger } {
  // Every update the binding sends must pass the relay check.
  const net = new Network(undefined, true);
  const replicas = Array.from({ length: count }, (_, i) => net.add(`r${i}`, i + 1));
  const ledger = new Ledger();
  for (const replica of replicas) recordEdits(replica, ledger);
  replicas[0]!.edit(seedBlocks().map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  net.settle();
  const ids = new IdSource();
  for (const s of steps) {
    if (s.kind === "deliver") {
      net.deliver(s.pick);
      continue;
    }
    const replica = replicas[s.replica % count]!;
    // While a peer's updates are held back, the editor and its Y.Doc can differ until the rest arrives (#117, #189).
    const isCaughtUp = !isHoldingPeerUpdates(replica) && isDeepStrictEqual(editorDoc(replica), storedDoc(replica));
    if (s.kind === "edit") editRandomly(replica, s.seed, ids);
    else {
      const pick = random(s.seed);
      const op = s.kind === "suggest" ? suggestOperation(replica.doc, pick, ledger) : resolveOperation(replica.doc, pick);
      if (op) replica.edit([op]);
    }
    if (isCaughtUp) expect(editorDoc(replica), `${replica.name} after a local ${s.kind}`).toEqual(storedDoc(replica));
  }
  net.settle(finalPicks);

  const expected = storedDoc(replicas[0]!);
  for (const replica of replicas) {
    expect(storedDoc(replica), `${replica.name} Y.Doc`).toEqual(expected);
    expect(editorDoc(replica), `${replica.name} editor Doc`).toEqual(expected);
  }
  expect(schemaProblems(expected)).toEqual([]);
  for (const block of all(expected.blocks)) {
    if (block.suggestion === undefined) continue;
    expect(isBlockSuggestion(block.suggestion), `${block.id} has a valid suggestion`).toBe(true);
    expect([...(ledger.given.get(block.id) ?? [])], `${block.id} has a suggestion it was given`).toContain(canonicalJson(block.suggestion));
  }
  return { replicas, ledger };
}

const cases = (weights: { readonly edit: number; readonly suggest: number; readonly resolve: number }) =>
  fc.tuple(fc.integer({ min: 2, max: 3 }), fc.array(stepOf(weights), { maxLength: 40 }), fc.array(fc.nat(), { maxLength: 20 }));

describe("block suggestion properties", () => {
  // The parts share the runs, so each has a time limit of its own.
  it.each([1, 2, 3])("block suggestions survive concurrent edits: every block keeps the one it was seeded with, part %s", () => {
    const seeded = new Map(all(seedBlocks()).map((block) => [block.id, block.suggestion]));
    fc.assert(
      fc.property(cases({ edit: 4, suggest: 0, resolve: 0 }), ([count, steps, finalPicks]) => {
        const { replicas, ledger } = runReplicas(count, steps, finalPicks);
        for (const block of all(replicas[0]!.doc.blocks)) {
          // An id a split re-made (undoing a merge) can come back without its suggestion: a split never copies one.
          if (ledger.splitOff.has(block.id) && block.suggestion === undefined) continue;
          // Blocks the edits made have none.
          expect(block.suggestion, `${block.id} keeps its suggestion`).toEqual(seeded.get(block.id));
        }
      }),
      { numRuns: Math.ceil(propertyRuns() / 3) },
    );
  });

  it.each([1, 2, 3])("concurrent suggest, accept and reject converge, with edits around them, part %s", () => {
    fc.assert(
      fc.property(cases({ edit: 2, suggest: 2, resolve: 4 }), ([count, steps, finalPicks]) => {
        runReplicas(count, steps, finalPicks);
      }),
      { numRuns: Math.ceil(propertyRuns() / 3) },
    );
  });

  // Recorded from the property above (#646): a reject that would have removed a quote's only child.
  it("rejecting the insert of a container's only child clears the suggestion instead, as the engine would allow", () => {
    runReplicas(
      2,
      [
        { kind: "edit", replica: 0, seed: 1154624087 },
        { kind: "resolve", replica: 0, seed: 1106794048 },
      ],
      [],
    );
  });

  it.each([
    [1, 2],
    [2, 1],
  ])("one replica accepts and another rejects the same suggestion at once: each kind ends as LAYOUT.md says (client ids %i and %i)", (first, second) => {
    // Each kind, and the blocks both replicas end with (LAYOUT.md, "Block suggestions").
    const kinds: [Block, Block[]][] = [
      // set: the previous type, no suggestion.
      [{ id: "x", type: "heading", attrs: { level: 2 }, content: [{ text: "abc" }], suggestion: typeChange("s1") }, [p("w", "before"), p("x", "abc")]],
      // split: rejecting joins it back.
      [p("x", "abc", splitFrom("s1", "w")), [p("w", "beforeabc")]],
      // join: accepting merges.
      [p("x", "abc", joined("s1")), [p("w", "beforeabc")]],
      // insert: rejecting removes it.
      [p("x", "abc", inserted("s1")), [p("w", "before")]],
    ];
    for (const [block, outcome] of kinds) {
      const net = new Network();
      const a = net.add("a", first);
      const b = net.add("b", second);
      a.edit([
        { type: "insert_block", parentId: null, index: 0, block: p("w", "before") },
        { type: "insert_block", parentId: null, index: 1, block },
      ]);
      net.settle();
      const [target] = suggested(a.doc);
      a.edit([resolution(a.doc, target!.block, target!.before, true)]);
      b.edit([resolution(b.doc, target!.block, target!.before, false)]);
      net.settle();
      expectInStep(a, b);
      expect(schemaProblems(storedDoc(a))).toEqual([]);
      expect(storedDoc(a).blocks, `${block.suggestion!.kind}: accepted on one side, rejected on the other`).toEqual(outcome);
    }
  });
});
