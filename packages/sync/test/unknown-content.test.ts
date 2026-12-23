// Content this editor's schema does not know, and fields it does not interpret (`extra`), must
// survive the Y.Doc unchanged: a client with an older schema relays what a newer one wrote and
// never drops it. Remote changes that carry it arrive as transactions that are not added to history.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import { applyOperation, attrLimits, createSchema, invertOperations, validateDoc, type Block, type Doc, type Inline, type JsonValue, type Mark, type Operation } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { isSafePeerUpdate, readDoc } from "../src/index.ts";
import { jsonLimits } from "../src/peer-json.ts";
import { blocksOf, textsOf } from "../src/layout.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { canonicalDoc } from "./support/reference-applier.ts";
import { testSchema } from "./support/schema.ts";

type Extra = { [key: string]: JsonValue };

const p = (id: string, content: Inline[]): Block => ({ id, type: "paragraph", content });

function pair(): { net: Network; a: Replica; b: Replica } {
  const net = new Network();
  return { net, a: net.add("a", 1), b: net.add("b", 2) };
}

function insertAll(blocks: readonly Block[]): Operation[] {
  return blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block }));
}

/** `a` writes `blocks`; every copy of the document on `b` (stored, editor, a late joiner's) must equal them. */
function expectRoundTrip(blocks: readonly Block[]): { net: Network; a: Replica; b: Replica } {
  const { net, a, b } = pair();
  a.edit(insertAll(blocks));
  net.settle();
  const expected = canonicalDoc({ blocks });
  expect(storedDoc(a)).toEqual(expected);
  expect(storedDoc(b)).toEqual(expected);
  expect(editorDoc(b)).toEqual(expected);
  const joiner = new Y.Doc();
  Y.applyUpdate(joiner, Y.encodeStateAsUpdate(a.ydoc));
  expect(canonicalDoc(readDoc(joiner, a.schema))).toEqual(expected);
  for (const transaction of b.received) expect(transaction.addToHistory).toBe(false);
  return { net, a, b };
}

describe("extra fields", () => {
  it("a block keeps its extra, on a text block, a container and an atom block", () => {
    expectRoundTrip([
      { ...p("t", [{ text: "hi" }]), extra: { v: 2, nested: { list: [1, "two", null, { deep: true }] } } },
      { id: "q", type: "quote", extra: { layout: "wide" }, children: [{ id: "i", type: "image", attrs: { src: "a.png" }, extra: { credit: "x" } }] },
    ]);
  });

  it("a text run keeps its extra, and runs with different extra stay apart", () => {
    expectRoundTrip([p("t", [{ text: "ab", extra: { a: 1 } }, { text: "cd", extra: { a: 2 } }, { text: "ef" }, { text: "gh", extra: { a: 2 } }])]);
  });

  it("an inline atom keeps its extra", () => {
    expectRoundTrip([p("t", [{ text: "x" }, { type: "mention", attrs: { id: "u1" }, extra: { since: "2031" } }, { type: "mention", extra: { only: ["extra"] } }])]);
  });

  it("a mark keeps its extra, with attrs and without", () => {
    expectRoundTrip([
      p("t", [
        { text: "a", marks: [{ type: "link", attrs: { href: "x" }, extra: { rel: "nofollow" } }] },
        { text: "b", marks: [{ type: "bold", extra: { weight: 700 } }, { type: "italic" }] },
      ]),
    ]);
  });

  it("a run, its marks and an atom with extra all at once keep every field", () => {
    expectRoundTrip([
      p("t", [
        { text: "a", extra: { r: 1 }, marks: [{ type: "bold", extra: { m: 1 } }] },
        { type: "mention", attrs: { id: "u" }, extra: { x: 1 }, marks: [{ type: "bold", extra: { m: 1 } }] },
      ]),
    ]);
  });

  it("split_block gives the new block newBlockExtra", () => {
    const { net, a, b } = expectRoundTrip([{ ...p("t", [{ text: "hello" }]), extra: { keep: "me" } }]);
    a.edit([{ type: "split_block", blockId: "t", offset: 2, newBlockId: "t2", newBlockExtra: { fresh: [1] } }]);
    net.settle();
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(b).blocks.map((block) => block.extra)).toEqual([{ keep: "me" }, { fresh: [1] }]);
    expect(editorDoc(b)).toEqual(storedDoc(a));
  });

  it("inserted text with extra reaches a peer as a remote transaction with the extra, not in history", () => {
    const { net, a, b } = expectRoundTrip([p("t", [{ text: "ab" }])]);
    b.received.length = 0;
    a.edit([{ type: "insert_inline", blockId: "t", offset: 1, inlines: [{ text: "X", extra: { k: 1 }, marks: [{ type: "bold", extra: { m: 2 } }] }] }]);
    net.settle();
    expect(b.received.flatMap((transaction) => transaction.ops)).toEqual([
      { type: "insert_inline", blockId: "t", offset: 1, inlines: [{ text: "X", extra: { k: 1 }, marks: [{ type: "bold", extra: { m: 2 } }] }] },
    ]);
    expect(b.received.every((transaction) => transaction.addToHistory === false)).toBe(true);
    expect(editorDoc(b)).toEqual(storedDoc(a));
  });

  it("an added mark with extra reaches a peer with its extra", () => {
    const { net, a, b } = expectRoundTrip([p("t", [{ text: "hello" }])]);
    b.received.length = 0;
    a.edit([{ type: "add_mark", blockId: "t", from: 1, to: 3, mark: { type: "link", attrs: { href: "x" }, extra: { rel: "me" } } }]);
    net.settle();
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(editorDoc(b)).toEqual(storedDoc(a));
    expect(b.received.flatMap((transaction) => transaction.ops)).toEqual([
      { type: "add_mark", blockId: "t", from: 1, to: 3, mark: { type: "link", attrs: { href: "x" }, extra: { rel: "me" } } },
    ]);
  });

  it("extra survives a later edit of the text around it (marks, typing, removal)", () => {
    const { net, a, b } = expectRoundTrip([p("t", [{ text: "abcdef", extra: { r: 1 } }])]);
    a.edit([
      { type: "add_mark", blockId: "t", from: 0, to: 3, mark: { type: "bold" } },
      { type: "remove_mark", blockId: "t", from: 0, to: 1, markType: "bold" },
      { type: "remove_inline", blockId: "t", offset: 4, length: 1 },
    ]);
    net.settle();
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(editorDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(b).blocks[0]!.content!.every((inline) => JSON.stringify(inline.extra) === '{"r":1}')).toBe(true);
  });
});

describe("content the schema does not know", () => {
  it("an unknown block type: text, container and atom, with attrs and children", () => {
    expectRoundTrip([
      { id: "u1", type: "code_v3", attrs: { lang: "ts", tabs: 2 }, content: [{ text: "const x = 1" }] },
      {
        id: "u2",
        type: "callout_v9",
        attrs: { tone: "warn" },
        children: [p("u2p", [{ text: "inside" }]), { id: "u3", type: "embed_v2", attrs: { url: "https://example.com/x", opts: { a: [1, 2] } } }],
      },
      { id: "u4", type: "divider_v1" },
    ]);
  });

  it("an unknown block type keeps its text when a peer edits it, and a peer's edit reaches this side", () => {
    const { net, a, b } = expectRoundTrip([{ id: "u1", type: "code_v3", content: [{ text: "abc" }] }]);
    b.edit([{ type: "insert_inline", blockId: "u1", offset: 3, inlines: [{ text: "def" }] }]);
    net.settle();
    expect(storedDoc(a).blocks[0]!.content).toEqual([{ text: "abcdef" }]);
    expect(editorDoc(a)).toEqual(storedDoc(b));
  });

  it("an unknown mark keeps its attrs, and several unknown marks on one run all stay", () => {
    expectRoundTrip([
      p("t", [
        { text: "a", marks: [{ type: "glow", attrs: { size: 3, color: "red" } }] },
        { text: "b", marks: [{ type: "glow", attrs: { size: 3, color: "red" } }, { type: "sparkle" }, { type: "bold" }] },
      ]),
    ]);
  });

  it("an unknown inline atom keeps its type, attrs and marks", () => {
    expectRoundTrip([p("t", [{ text: "x" }, { type: "sticker", attrs: { pack: "p", id: 7 }, marks: [{ type: "glow" }] }, { type: "hard_break_v2" }])]);
  });

  it("an attr name the schema does not know stays on a known block, a known mark and a known atom", () => {
    expectRoundTrip([
      { id: "h", type: "heading", attrs: { level: 2, tone: "loud", meta: { a: 1 } }, content: [{ text: "T", marks: [{ type: "link", attrs: { href: "x", rel: "me" } }] }, { type: "mention", attrs: { id: "u", badge: "gold" } }] },
    ]);
  });

  it("an unknown attr on a known block changes through set_block like any other", () => {
    const { net, a, b } = expectRoundTrip([{ id: "h", type: "heading", attrs: { level: 1, tone: "loud" }, content: [] }]);
    a.edit([{ type: "set_block", blockId: "h", attrs: { level: 2, tone: "calm", extraAttr: [1] } }]);
    net.settle();
    expect(storedDoc(b).blocks[0]!.attrs).toEqual({ level: 2, tone: "calm", extraAttr: [1] });
    expect(editorDoc(b)).toEqual(storedDoc(a));
  });
});

describe("names that come from input never collide with the binding's own", () => {
  const names = ["type", "attrs", "kind", "parent", "order", "text", "boundary", "extra", "sortsByText", "constructor", "toString", "hasOwnProperty", "valueOf", "\u001eextra", "\u001fx", "a\u001fb"];

  it("extra and attrs field names, including the binding's own and Object.prototype's", () => {
    const extra: Extra = Object.fromEntries(names.map((name, i) => [name, i]));
    const attrs: Extra = Object.fromEntries(names.filter((name) => name !== "\u001eextra").map((name, i) => [name, `v${i}`]));
    expectRoundTrip([
      {
        id: "t",
        type: "paragraph",
        attrs,
        extra,
        content: [
          { text: "a", extra, marks: [{ type: "bold", attrs: { ...attrs }, extra }] },
          { type: "mention", attrs: { ...attrs }, extra, marks: [{ type: "glow", extra }] },
        ],
      },
    ]);
  });

  it("block types, mark types and atom types named like built-in or binding keys", () => {
    const types = ["constructor", "__proto__", "toString", "hasOwnProperty", "extra", "type", "\u001eextra", "\u001e", "\u001e\u001eextra", "a\u001fb"];
    expectRoundTrip([
      ...types.map((type, i): Block => ({ id: `b${i}`, type, content: [] })),
      p("t", [
        { text: "x", marks: types.map((type): Mark => ({ type, attrs: { k: 1 }, extra: { e: 1 } })) },
        ...types.map((type): Inline => ({ type, attrs: { k: 1 }, extra: { e: 1 } })),
      ]),
    ]);
  });

  it("a __proto__ key in extra is dropped on every replica and pollutes nothing", () => {
    const { net, a, b } = pair();
    const extra = JSON.parse('{"__proto__": {"polluted": true}, "kept": 1}') as Extra;
    a.edit(insertAll([{ id: "t", type: "paragraph", extra, content: [{ text: "x", extra, marks: [{ type: "bold", extra }] }] }]));
    net.settle();
    const expected = canonicalDoc({ blocks: [{ id: "t", type: "paragraph", extra: { kept: 1 }, content: [{ text: "x", extra: { kept: 1 }, marks: [{ type: "bold", extra: { kept: 1 } }] }] }] });
    expect(storedDoc(a)).toEqual(expected);
    expect(storedDoc(b)).toEqual(expected);
    expect(editorDoc(b)).toEqual(expected);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });
});

describe("extra from a peer is untrusted", () => {
  const deep = (levels: number): JsonValue => {
    let value: JsonValue = 1;
    for (let i = 0; i < levels; i++) value = { a: value };
    return value;
  };
  const tooDeep = deep(jsonLimits.depth + 40);
  const tooWide: JsonValue = Array.from({ length: jsonLimits.nodes + 10 }, (_, i) => i);

  /**
   * `a` inserts `block` and, in the same Yjs transaction, `tamper` rewrites what is stored, as a
   * peer that skips the editor would. `b` receives it all as one update.
   */
  function receive(block: Block, tamper: (ydoc: Y.Doc) => void): { stored: Doc; isSafe: boolean; b: Replica } {
    const { net, a, b } = pair();
    const before = Y.encodeStateVector(a.ydoc);
    a.ydoc.transact(() => {
      a.binding.applyOperations(insertAll([block]));
      tamper(a.ydoc);
    });
    const isSafe = isSafePeerUpdate(Y.encodeStateAsUpdate(a.ydoc, before), { doc: b.ydoc });
    net.settle();
    return { stored: canonicalDoc(readDoc(b.ydoc, b.schema)), isSafe, b };
  }

  const plain: Block = { id: "t", type: "paragraph", content: [{ text: "hi" }] };

  it("a legal extra passes isSafePeerUpdate", () => {
    const { isSafe, stored } = receive({ ...plain, extra: { ok: [1, { a: 2 }] } }, () => {});
    expect(isSafe).toBe(true);
    expect(stored.blocks[0]!.extra).toEqual({ ok: [1, { a: 2 }] });
  });

  for (const [label, value, isRefused] of [
    ["too deep", tooDeep, true],
    ["too many values", tooWide, true],
    ["not an object", "text", false],
    ["an array", [1, 2], false],
  ] as const) {
    it(`a block's extra that is ${label}: ${isRefused ? "isSafePeerUpdate refuses it, and " : ""}readers drop it and keep the block`, () => {
      const { stored, isSafe, b } = receive({ ...plain, extra: { ok: 1 } }, (ydoc) => blocksOf(ydoc).get("t")!.set("extra", value === "text" || Array.isArray(value) ? value : { v: value }));
      expect(stored).toEqual(canonicalDoc({ blocks: [plain] }));
      expect(editorDoc(b)).toEqual(stored);
      if (isRefused) expect(isSafe).toBe(false);
    });
  }

  it("a text run's, a mark's and an atom's extra that are too deep: dropped, the text and the atoms stay", () => {
    const block: Block = {
      id: "t",
      type: "paragraph",
      content: [{ text: "hi", extra: { ok: 1 }, marks: [{ type: "bold", extra: { ok: 1 } }] }, { type: "mention", extra: { ok: 1 } }],
    };
    const { stored, isSafe, b } = receive(block, (ydoc) => {
      const text = textsOf(ydoc).values().next().value as Y.Text;
      const delta = text.toDelta() as Array<{ insert: string | object; attributes?: Record<string, unknown> }>;
      let at = 0;
      for (const op of delta) {
        const length = typeof op.insert === "string" ? op.insert.length : 1;
        if (op.insert === "hi") {
          // Every formatting attribute of the run gets a too-deep value: the run's extra (key
          // "\u001eextra"), and the bold mark's value, with its extra (same key) inside.
          const attributes: Record<string, unknown> = { "\u001eextra": tooDeep, bold: { "\u001eextra": tooDeep } };
          text.format(at, length, attributes);
          text.insertEmbed(at + length, { type: "stamp", extra: tooDeep }, {});
          break;
        }
        at += length;
      }
    });
    expect(stored).toEqual(canonicalDoc({ blocks: [{ ...block, content: [{ text: "hi", marks: [{ type: "bold" }] }, { type: "stamp" }, { type: "mention", extra: { ok: 1 } }] }] }));
    expect(editorDoc(b)).toEqual(stored);
    expect(isSafe).toBe(false);
  });

  it("a large extra within the limits is read within the time budget and survives", () => {
    const extra: Extra = { items: Array.from({ length: jsonLimits.nodes - 10 }, (_, i) => i) };
    const { net, a, b } = pair();
    const before = Y.encodeStateVector(a.ydoc);
    a.edit(insertAll([{ id: "t", type: "paragraph", extra, content: [{ text: "x" }] }]));
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(a.ydoc, before), { doc: b.ydoc })).toBe(true);
    net.settle();
    expect(storedDoc(b).blocks[0]!.extra).toEqual(extra);
    readDoc(b.ydoc, b.schema);
    expect(timeFastest(() => readDoc(b.ydoc, b.schema)).ms).toBeLessThan(timeBudgetMs());
  });
});

describe("add_mark keeps the extra of a mark the range already has, as the engine does", () => {
  const schema = createSchema(testSchema);

  /** Applies `ops` with the engine's own applyOperation, so the editor side is what a real editor holds. */
  function engineApply(doc: Doc, ops: readonly Operation[]): Doc {
    let next = doc;
    for (const op of ops) {
      const result = applyOperation(next, op, schema);
      if (!result.ok) throw new Error(`engine refused ${op.type}: ${result.error.message}`);
      next = result.value.doc;
    }
    return next;
  }

  it("Bold over a selection that is partly bold: both Y.Docs, both editors and a reload keep the extra", () => {
    const { net, a, b } = pair();
    let editorA: Doc = { blocks: [] };
    let editorB: Doc = { blocks: [] };
    const editA = (ops: Operation[]): void => {
      editorA = engineApply(editorA, ops);
      a.binding.applyOperations(ops);
    };
    editA(insertAll([p("t", [{ text: "ab", marks: [{ type: "bold", extra: { e: 1 } }] }, { text: "cd" }])]));
    net.settle();
    editorB = engineApply(editorB, b.received.flatMap((transaction) => transaction.ops));
    b.received.length = 0;
    editA([{ type: "add_mark", blockId: "t", from: 0, to: 4, mark: { type: "bold" } }]);
    net.settle();
    editorB = engineApply(editorB, b.received.flatMap((transaction) => transaction.ops));

    const expected = canonicalDoc({ blocks: [p("t", [{ text: "ab", marks: [{ type: "bold", extra: { e: 1 } }] }, { text: "cd", marks: [{ type: "bold" }] }])] });
    expect(canonicalDoc(editorA)).toEqual(expected);
    expect(canonicalDoc(editorB)).toEqual(expected);
    expect(canonicalDoc(readDoc(a.ydoc, a.schema))).toEqual(expected);
    expect(canonicalDoc(readDoc(b.ydoc, b.schema))).toEqual(expected);
    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(b.ydoc));
    expect(canonicalDoc(readDoc(reloaded, b.schema))).toEqual(expected);
  });

  it("a link with the same href keeps its extra; a different href replaces the mark, extra and all", () => {
    const { net, a, b } = pair();
    a.edit(insertAll([p("t", [{ text: "abcd", marks: [{ type: "link", attrs: { href: "x" }, extra: { rel: "me" } }] }])]));
    net.settle();
    a.edit([{ type: "add_mark", blockId: "t", from: 0, to: 2, mark: { type: "link", attrs: { href: "x" } } }]);
    net.settle();
    expect(storedDoc(b).blocks[0]!.content).toEqual([{ text: "abcd", marks: [{ type: "link", attrs: { href: "x" }, extra: { rel: "me" } }] }]);
    a.edit([{ type: "add_mark", blockId: "t", from: 0, to: 2, mark: { type: "link", attrs: { href: "y" } } }]);
    net.settle();
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(b).blocks[0]!.content).toEqual([
      { text: "ab", marks: [{ type: "link", attrs: { href: "y" } }] },
      { text: "cd", marks: [{ type: "link", attrs: { href: "x" }, extra: { rel: "me" } }] },
    ]);
  });
});

describe("attrs and extra each have the engine's value cap", () => {
  const schema = createSchema(testSchema);
  const cap = attrLimits.nodes;
  /** A JSON value of exactly `count` values: an array and count - 1 numbers. */
  const values = (count: number): JsonValue => Array.from({ length: count - 1 }, (_, i) => i);
  const withBoth = (attrsCount: number, extraCount: number): Block =>
    p("t", [
      { text: "m", marks: [{ type: "link", attrs: { href: "x", v: values(attrsCount - 1) }, extra: { v: values(extraCount) } }] },
      { type: "mention", attrs: { id: "u", v: values(attrsCount - 1) }, extra: { v: values(extraCount) } },
    ]);

  it("a mark and an atom with attrs and extra each at the engine's cap are accepted by the engine and survive every copy", () => {
    // `id` and `href` are one value each, so attrs hold exactly `cap` values.
    const block = withBoth(cap, cap);
    expect(validateDoc({ blocks: [block] }, schema).ok).toBe(true);
    const { net, a, b } = pair();
    const before = Y.encodeStateVector(a.ydoc);
    a.edit(insertAll([block]));
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(a.ydoc, before), { doc: b.ydoc })).toBe(true);
    net.settle();
    const expected = canonicalDoc({ blocks: [block] });
    expect(storedDoc(a)).toEqual(expected);
    expect(storedDoc(b)).toEqual(expected);
    expect(editorDoc(b)).toEqual(expected);
    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(b.ydoc));
    expect(canonicalDoc(readDoc(reloaded, b.schema))).toEqual(expected);
    const joiner = net.add("c", 3);
    expect(storedDoc(joiner)).toEqual(expected);
  });

  it("one value over either cap is refused by the engine, so sync never sees it", () => {
    for (const [attrsCount, extraCount] of [[cap + 1, cap], [cap, cap + 1]] as const) {
      expect(validateDoc({ blocks: [withBoth(attrsCount, extraCount)] }, schema).ok).toBe(false);
    }
  });

  it("an embed a peer wrote past both caps is refused by isSafePeerUpdate", () => {
    const { net, a, b } = pair();
    a.edit(insertAll([p("t", [{ text: "x" }])]));
    net.settle();
    const before = Y.encodeStateVector(a.ydoc);
    a.ydoc.transact(() => {
      const text = textsOf(a.ydoc).values().next().value as Y.Text;
      const at = (text.toDelta() as Array<{ insert: string | object }>).findIndex((op) => op.insert === "x");
      text.insertEmbed(at + 1, { type: "mention", attrs: { v: values(cap + 2) }, extra: { v: values(cap + 1) } }, {});
    });
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(a.ydoc, before), { doc: b.ydoc })).toBe(false);
  });
});

// ---- Property: any document with unknown content and extra survives two Y.Docs ---------------

const jsonLeaf: fc.Arbitrary<JsonValue> = fc.oneof(fc.string({ maxLength: 5 }), fc.integer({ min: -1000, max: 1000 }), fc.boolean(), fc.constant(null));
const keyName = fc.constantFrom("a", "b", "tone", "type", "attrs", "extra", "order", "parent", "constructor", "toString", "\u001eextra", "x\u001fy", "ключ");
const json: fc.Arbitrary<JsonValue> = fc.letrec<{ value: JsonValue }>((tie) => ({
  value: fc.oneof(
    { weight: 3, arbitrary: jsonLeaf },
    { weight: 1, arbitrary: fc.array(tie("value"), { maxLength: 3 }) },
    { weight: 1, arbitrary: fc.dictionary(keyName, tie("value"), { maxKeys: 3 }) },
  ),
})).value;
const fields: fc.Arbitrary<Extra | undefined> = fc.option(fc.dictionary(keyName, json, { minKeys: 1, maxKeys: 3 }), { nil: undefined, freq: 2 });
const attrFields: fc.Arbitrary<Extra | undefined> = fc.option(fc.dictionary(keyName.filter((name) => name !== "\u001eextra"), json, { minKeys: 1, maxKeys: 3 }), { nil: undefined, freq: 2 });

const markTypes = ["bold", "italic", "link", "glow", "sparkle", "constructor", "__proto__", "\u001eextra", "x\u001fy"];
const mark: fc.Arbitrary<Mark> = fc.record({ type: fc.constantFrom(...markTypes), attrs: attrFields, extra: fields }, { requiredKeys: ["type"] }).map((value) => defined(value) as Mark);
const marks: fc.Arbitrary<Mark[] | undefined> = fc.option(fc.uniqueArray(mark, { maxLength: 3, selector: (each) => each.type }), { nil: undefined });
const inline: fc.Arbitrary<Inline> = fc.oneof(
  fc.record({ text: fc.string({ minLength: 1, maxLength: 4 }), marks, extra: fields }, { requiredKeys: ["text"] }).map((value) => defined(value) as Inline),
  fc.record({ type: fc.constantFrom("mention", "sticker", "constructor", "__proto__"), attrs: attrFields, marks, extra: fields }, { requiredKeys: ["type"] }).map((value) => defined(value) as unknown as Inline),
);
const textType = fc.constantFrom("paragraph", "heading", "code_v3", "constructor", "__proto__");
const containerType = fc.constantFrom("quote", "callout_v9", "constructor");
const atomType = fc.constantFrom("image", "embed_v2", "divider_v1");

function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

const textBlock: fc.Arbitrary<Block> = fc
  .record({ id: fc.constant(""), type: textType, attrs: attrFields, extra: fields, content: fc.array(inline, { maxLength: 4 }) }, { requiredKeys: ["id", "type", "content"] })
  .map((value) => defined(value) as Block);
const atomBlock: fc.Arbitrary<Block> = fc
  .record({ id: fc.constant(""), type: atomType, attrs: attrFields, extra: fields }, { requiredKeys: ["id", "type"] })
  // An image needs a source: without one the editor refuses it, and it shows with no type.
  .map((value) => defined(value.type === "image" ? { ...value, attrs: { ...value.attrs, src: "a.png" } } : value) as Block);
const leafBlock = fc.oneof(textBlock, atomBlock);
/**
 * A quote is a container the schema knows: the editor refuses one with no children, and sync does not
 * show one (#618), so it gets an image. Containers of types the schema doesn't know may be empty.
 */
function withChildIfKnown(block: Block): Block {
  return block.type === "quote" && block.children!.length === 0 ? { ...block, children: [{ id: "", type: "image", attrs: { src: "a.png" } }] } : block;
}
const containerBlock: fc.Arbitrary<Block> = fc
  .record({ id: fc.constant(""), type: containerType, attrs: attrFields, extra: fields, children: fc.array(fc.oneof(leafBlock, fc.record({ id: fc.constant(""), type: containerType, extra: fields, children: fc.array(leafBlock, { maxLength: 2 }) }, { requiredKeys: ["id", "type", "children"] }).map((value) => withChildIfKnown(defined(value) as Block))), { maxLength: 3 }) }, { requiredKeys: ["id", "type", "children"] })
  .map((value) => withChildIfKnown(defined(value) as Block));

/** The same blocks with ids `b0`, `b1`, ... in reading order. */
function withIds(blocks: readonly Block[]): Block[] {
  let next = 0;
  const walk = (block: Block): Block => {
    const id = `b${next++}`;
    return { ...block, id, ...(block.children === undefined ? {} : { children: block.children.map(walk) }) };
  };
  return blocks.map(walk);
}

describe("property: unknown content and extra round trip through two Y.Docs", () => {
  it("any document survives, in the peer's stored form, its editor Doc and a late joiner's", () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(leafBlock, containerBlock), { minLength: 1, maxLength: 4 }), fc.integer({ min: 2, max: 4 }), (generated, capacity) => {
        const blocks = withIds(generated);
        const net = new Network(capacity);
        const a = net.add("a", 1);
        const b = net.add("b", 2);
        a.edit(insertAll(blocks));
        net.settle();
        const expected = canonicalDoc({ blocks });
        expect(storedDoc(a)).toEqual(expected);
        expect(storedDoc(b)).toEqual(expected);
        expect(editorDoc(b)).toEqual(expected);
        for (const transaction of b.received) expect(transaction.addToHistory).toBe(false);
        const joiner = new Y.Doc();
        Y.applyUpdate(joiner, Y.encodeStateAsUpdate(b.ydoc));
        expect(canonicalDoc(readDoc(joiner, b.schema))).toEqual(expected);
      }),
      { numRuns: propertyRuns() },
    );
  });
});

// ---- Property: random edits next to extra, with undo ------------------------------------------

interface EditStep {
  readonly kind: number;
  readonly who: boolean;
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly extra: Extra | undefined;
}

const editStep: fc.Arbitrary<EditStep> = fc.record({
  kind: fc.nat(7),
  who: fc.boolean(),
  a: fc.nat(),
  b: fc.nat(),
  c: fc.nat(),
  extra: fields,
});

const knownTextTypes = new Set(["paragraph", "heading"]);

interface Located {
  readonly block: Block;
  readonly siblings: readonly Block[];
  readonly index: number;
}

function locateAll(blocks: readonly Block[]): Located[] {
  const found: Located[] = [];
  const stack: Array<readonly Block[]> = [blocks];
  while (stack.length > 0) {
    const list = stack.pop()!;
    list.forEach((block, index) => {
      found.push({ block, siblings: list, index });
      if (block.children !== undefined) stack.push(block.children);
    });
  }
  return found;
}

const textLength = (block: Block): number => (block.content ?? []).reduce((sum, inline) => sum + ("text" in inline ? inline.text.length : 1), 0);

describe("property: edits next to extra keep it, and undo restores it", () => {
  const schema = createSchema(testSchema);

  // The parts share the runs, so each has a time limit of its own.
  it.each([1, 2])("add_mark and remove_mark over partial ranges, split, merge, typing, removal and undo, part %s", () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(leafBlock, containerBlock), { minLength: 1, maxLength: 3 }), fc.array(editStep, { maxLength: 12 }), fc.integer({ min: 2, max: 4 }), (generated, steps, capacity) => {
        const net = new Network(capacity);
        const a = net.add("a", 1);
        const b = net.add("b", 2);
        a.edit(insertAll(withIds(generated)));
        net.settle();
        const undo: Operation[][] = [];
        let nextId = 0;
        const check = (label: string): void => {
          expect(storedDoc(a), `${label}: a stored`).toEqual(editorDoc(a));
          expect(storedDoc(b), `${label}: b stored`).toEqual(editorDoc(a));
          expect(editorDoc(b), `${label}: b editor`).toEqual(editorDoc(a));
        };
        check("after the insert");
        for (const step of steps) {
          const replica = step.who ? b : a;
          const texts = locateAll(replica.doc.blocks).filter(({ block }) => knownTextTypes.has(block.type) && block.content !== undefined);
          if (step.kind === 7) {
            const inverse = undo.pop();
            if (inverse !== undefined) replica.edit(inverse);
            net.settle();
            check("after undo");
            continue;
          }
          if (texts.length === 0) continue;
          const { block, siblings, index } = texts[step.a % texts.length]!;
          const length = textLength(block);
          const from = length === 0 ? 0 : step.b % length;
          const to = length === 0 ? 0 : from + 1 + (step.c % (length - from));
          const extra = step.extra;
          let ops: Operation[] = [];
          switch (step.kind) {
            case 0:
            case 1:
              if (length > 0) ops = [{ type: "add_mark", blockId: block.id, from, to, mark: step.kind === 0 ? { type: "bold", ...(extra ? { extra } : {}) } : { type: "link", attrs: { href: step.c % 2 ? "x" : "y" }, ...(extra ? { extra } : {}) } }];
              break;
            case 2:
              if (length > 0) ops = [{ type: "remove_mark", blockId: block.id, from, to, markType: step.c % 2 ? "bold" : "link" }];
              break;
            case 3:
              ops = [{ type: "split_block", blockId: block.id, offset: length === 0 ? 0 : step.b % (length + 1), newBlockId: `s${nextId++}`, ...(extra ? { newBlockExtra: extra } : {}) }];
              break;
            case 4: {
              const next = siblings[index + 1];
              if (next !== undefined && knownTextTypes.has(next.type) && next.content !== undefined) ops = [{ type: "merge_block", blockId: next.id, intoBlockId: block.id }];
              break;
            }
            case 5:
              ops = [{ type: "insert_inline", blockId: block.id, offset: length === 0 ? 0 : step.b % (length + 1), inlines: [{ text: "ab", ...(extra ? { extra } : {}) }] }];
              break;
            case 6:
              if (length > 0) ops = [{ type: "remove_inline", blockId: block.id, offset: from, length: to - from }];
              break;
          }
          if (ops.length === 0) continue;
          // The engine fills in what an op needs to be inverted; an op it refuses is skipped.
          let doc: Doc = replica.doc;
          const filled: Operation[] = [];
          for (const op of ops) {
            const result = applyOperation(doc, op, schema);
            if (!result.ok) break;
            doc = result.value.doc;
            filled.push(result.value.operation);
          }
          if (filled.length !== ops.length) continue;
          const inverse = invertOperations(filled);
          replica.edit(ops);
          // The reference editor must do what the engine does, or the checks below prove nothing.
          expect(canonicalDoc(doc), `the engine and the reference applier after ${ops[0]!.type}`).toEqual(editorDoc(replica));
          if (inverse.ok) undo.push([...inverse.value]);
          net.settle();
          check(`after ${ops[0]!.type}`);
        }
        const joiner = new Y.Doc();
        Y.applyUpdate(joiner, Y.encodeStateAsUpdate(b.ydoc));
        expect(canonicalDoc(readDoc(joiner, b.schema))).toEqual(editorDoc(a));
      }),
      { numRuns: Math.ceil(propertyRuns() / 2) },
    );
  });
});
