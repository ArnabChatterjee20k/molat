// Review marks stored by character id (review-records.ts, #527): the three meanings concurrent
// edits used to break, each with both client orders (Yjs orders concurrent inserts at one place by
// client id), documents whose review marks were written as Y.Text formatting by the earlier
// binding, and records from peers that are malformed or built to be slow.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  COMMENT_MARK,
  DELETION_MARK,
  INSERTION_MARK,
  createEditor,
  defaultSchemaSpec,
  findSuggestions,
  isTextRun,
  textBlocks,
  type Actor,
  type Block,
  type Doc,
  type Editor,
  type Mark,
  type Selection,
} from "@molat/engine";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { bindEditor, bindYDoc, isSafePeerUpdate, readDoc, type YDocBinding } from "../src/index.ts";
import { markEncodingFor, markKey, marksToAttributes, textsOf } from "../src/layout.ts";
import { reviewLimits, reviewMarksOf } from "../src/review-records.ts";

const schema = defaultSchemaSpec;
const encoding = markEncodingFor(schema);
const network = Symbol("network");
const ann: Actor = { kind: "user", id: "ann" };
const ben: Actor = { kind: "user", id: "ben" };

const comment = (thread: string): Mark => ({ type: COMMENT_MARK, attrs: { thread } });
const insertion = (suggestion: string, author: Actor): Mark => ({ type: INSERTION_MARK, attrs: { suggestion, author: { kind: author.kind, id: author.id } } });

interface Peer {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  readonly binding: YDocBinding;
  readonly outbox: Uint8Array[];
}

/** A Y.Doc holding `blocks`, written by the binding (`textCapacity` blocks to a shared text). */
function seededYDoc(blocks: readonly Block[], textCapacity?: number): Y.Doc {
  const ydoc = new Y.Doc();
  ydoc.clientID = 99;
  const writer = bindYDoc(ydoc, { schema, onRemoteTransaction: () => {}, textCapacity });
  writer.applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  writer.destroy();
  return ydoc;
}

/** Ann and Ben, each an editor bound to a copy of `seed`, with the given Yjs client ids. */
function pair(seed: Y.Doc, clients: readonly [number, number]): [Peer, Peer] {
  return ([ann, ben] as const).map((actor, i): Peer => {
    const ydoc = new Y.Doc();
    ydoc.clientID = clients[i]!;
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed), network);
    const editor = createEditor({ doc: readDoc(ydoc, schema), actor });
    const binding = bindEditor(ydoc, editor, { schema });
    const outbox: Uint8Array[] = [];
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== network) outbox.push(update);
    });
    return { ydoc, editor, binding, outbox };
  }) as [Peer, Peer];
}

/** Delivers everything both have written to the other. */
function sync(a: Peer, b: Peer): void {
  const fromA = a.outbox.splice(0);
  const fromB = b.outbox.splice(0);
  for (const update of fromA) Y.applyUpdate(b.ydoc, update, network);
  for (const update of fromB) Y.applyUpdate(a.ydoc, update, network);
}

function at(blockId: string, from: number, to = from): { before: { ops: []; selectionAfter: Selection } } {
  return { before: { ops: [], selectionAfter: { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } } } };
}

/** Selects text; for commands that stay out of undo and so take no `before` (addComment). */
function select(editor: Editor, blockId: string, from: number, to: number): void {
  const result = editor.apply({ ops: [], actor: editor.actor, selectionAfter: at(blockId, from, to).before.selectionAfter, addToHistory: false });
  if (!result.ok) throw new Error(`selecting failed: ${result.error.code}`);
}

function run(editor: Editor, ...args: Parameters<Editor["run"]>): void {
  const result = editor.run(...args);
  if (!result.ok) throw new Error(`${String(args[0])} failed: ${result.error.code}: ${result.error.message}`);
}

/** Each character of a block with its review marks, as "type:id" keys. */
function reviewMarksByChar(doc: Doc, blockId: string): [string, string[]][] {
  const block = [...textBlocks(doc)].find((each) => each.id === blockId)!;
  const chars: [string, string[]][] = [];
  for (const inline of block.content ?? []) {
    if (!isTextRun(inline)) continue;
    const keys = (inline.marks ?? [])
      .filter((mark) => mark.type === COMMENT_MARK || mark.type === INSERTION_MARK || mark.type === DELETION_MARK)
      .map((mark) => `${mark.type}:${String(mark.attrs?.thread ?? mark.attrs?.suggestion)}`);
    for (const char of inline.text) chars.push([char, keys]);
  }
  return chars;
}

/** Both editors and both Y.Docs hold the same Doc; returns it. */
function inStep(a: Peer, b: Peer): Doc {
  expect(readDoc(a.ydoc, schema)).toEqual(a.editor.doc);
  expect(readDoc(b.ydoc, schema)).toEqual(a.editor.doc);
  expect(b.editor.doc).toEqual(a.editor.doc);
  return a.editor.doc;
}

const clientOrders: readonly (readonly [number, number])[] = [
  [1, 2],
  [2, 1],
];

describe.each(clientOrders)("review marks under concurrent edits (ann is client %i, ben %i)", (annClient, benClient) => {
  it("a peer's typing doesn't join a suggested deletion it didn't see, at either edge or inside", () => {
    const [a, b] = pair(seededYDoc([{ id: "p", type: "paragraph", content: [{ text: "abcd" }] }]), [annClient, benClient]);
    run(a.editor, "setSuggesting", { on: true });
    run(a.editor, "deleteSelection", undefined, at("p", 0, 4));
    run(b.editor, "insertText", { text: "Y" }, at("p", 4));
    run(b.editor, "insertText", { text: "Z" }, at("p", 2));
    run(b.editor, "insertText", { text: "X" }, at("p", 0));
    sync(a, b);
    const doc = inStep(a, b);
    const [suggestion] = findSuggestions(doc);
    const deleted = `${DELETION_MARK}:${suggestion!.id}`;
    expect(reviewMarksByChar(doc, "p")).toEqual([
      ["X", []],
      ["a", [deleted]],
      ["b", [deleted]],
      ["Z", []],
      ["c", [deleted]],
      ["d", [deleted]],
      ["Y", []],
    ]);
    // Accepting the deletion removes only the text it was made on.
    run(a.editor, "acceptSuggestion", { suggestion: suggestion!.id });
    sync(a, b);
    expect(reviewMarksByChar(inStep(a, b), "p")).toEqual([
      ["X", []],
      ["Z", []],
      ["Y", []],
    ]);
  });

  it("a peer's typing inside commented text keeps the comment when the text around it is deleted", () => {
    const [a, b] = pair(seededYDoc([{ id: "p", type: "paragraph", content: [{ text: "ab" }, { text: "cdef", marks: [comment("t0")] }, { text: "gh" }] }]), [annClient, benClient]);
    run(b.editor, "insertText", { text: "X" }, at("p", 4));
    expect(reviewMarksByChar(b.editor.doc, "p")[4]).toEqual(["X", ["comment:t0"]]);
    run(a.editor, "deleteSelection", undefined, at("p", 1, 7));
    sync(a, b);
    expect(reviewMarksByChar(inStep(a, b), "p")).toEqual([
      ["a", []],
      ["X", ["comment:t0"]],
      ["h", []],
    ]);
  });

  it("an accepted suggestion doesn't come back on the text after a peer's concurrent typing", () => {
    const [a, b] = pair(seededYDoc([{ id: "p", type: "paragraph", content: [{ text: "ab" }, { text: "cdef", marks: [insertion("s3", ben)] }] }]), [annClient, benClient]);
    run(b.editor, "acceptSuggestion", { suggestion: "s3" });
    run(a.editor, "setSuggesting", { on: true });
    run(a.editor, "insertText", { text: "X" }, at("p", 5));
    sync(a, b);
    const doc = inStep(a, b);
    const typed = findSuggestions(doc).map((each) => each.id);
    expect(typed).toHaveLength(1);
    expect(typed[0]).not.toBe("s3");
    expect(reviewMarksByChar(doc, "p")).toEqual([
      ["a", []],
      ["b", []],
      ["c", []],
      ["d", []],
      ["e", []],
      ["X", [`${INSERTION_MARK}:${typed[0]}`]],
      ["f", []],
    ]);
  });

  it("a removed comment stays removed on text a peer moved into another block at the same time", () => {
    const [a, b] = pair(seededYDoc([{ id: "p", type: "paragraph", content: [{ text: "abcdef", marks: [comment("t0")] }] }]), [annClient, benClient]);
    run(a.editor, "removeComment", { thread: "t0" });
    run(b.editor, "splitBlock", undefined, at("p", 3));
    sync(a, b);
    const doc = inStep(a, b);
    for (const block of textBlocks(doc)) for (const [, keys] of reviewMarksByChar(doc, block.id)) expect(keys).toEqual([]);
  });
});

describe("suggestion typing at length", () => {
  it("keeps every mark for a peer and after reload, well past 10,000 characters typed one at a time", () => {
    const typed = 12_000;
    const [a, b] = pair(seededYDoc([{ id: "p", type: "paragraph", content: [{ text: "keep" }] }]), [1, 2]);
    run(a.editor, "setSuggesting", { on: true });
    // One keystroke, one transaction and one record each, so no two typed characters share a Yjs item.
    for (let i = 0; i < typed; i++) run(a.editor, "insertText", { text: "x" }, at("p", i));
    // Then a suggested deletion of the seed text, which comes after all of them in the text.
    run(a.editor, "deleteSelection", undefined, at("p", typed, typed + 4));
    expect(reviewMarksOf(a.ydoc).length).toBeGreaterThan(typed);
    // Delivered as one update: one read of the text on Ben's side. (Yjs takes seconds to merge this many updates.)
    a.outbox.length = 0;
    Y.applyUpdate(b.ydoc, Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), network);
    const doc = inStep(a, b);
    const [suggestion] = findSuggestions(doc);
    const marks = reviewMarksByChar(doc, "p");
    expect(marks).toHaveLength(typed + 4);
    const insertedKey = `${INSERTION_MARK}:${suggestion!.id}`;
    expect(marks.filter(([char, keys]) => char === "x" && keys.length === 1 && keys[0] === insertedKey)).toHaveLength(typed);
    expect(marks.slice(typed).map(([char, keys]) => [char, keys.map((key) => key.split(":")[0])])).toEqual([..."keep"].map((char) => [char, [DELETION_MARK]]));
    // A reload reads the same marks from the stored records.
    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(a.ydoc));
    expect(readDoc(reloaded, schema)).toEqual(doc);
  });
});

// ---- Documents written before records ------------------------------------------------------------

/** A Y.Doc as the binding wrote it before #527: review marks as Y.Text formatting on the text. */
function legacyYDoc(): Y.Doc {
  const ydoc = seededYDoc([{ id: "p", type: "paragraph", content: [{ text: "abcdefgh" }] }]);
  const [text] = [...textsOf(ydoc).values()];
  // The segment: the boundary at 0, then the content from 1.
  ydoc.transact(() => {
    text!.format(1 + 1, 4, marksToAttributes([comment("old")], encoding));
    text!.format(1 + 5, 3, marksToAttributes([insertion("s-old", ann)], encoding));
  });
  return ydoc;
}

describe("documents with review marks stored as formatting by the earlier binding", () => {
  it("load with their marks, with nothing written on load", () => {
    const ydoc = legacyYDoc();
    const before = Y.encodeStateVector(ydoc);
    expect(reviewMarksByChar(readDoc(ydoc, schema), "p")).toEqual([
      ["a", []],
      ["b", ["comment:old"]],
      ["c", ["comment:old"]],
      ["d", ["comment:old"]],
      ["e", ["comment:old"]],
      ["f", ["insertion:s-old"]],
      ["g", ["insertion:s-old"]],
      ["h", ["insertion:s-old"]],
    ]);
    const editor = createEditor({ doc: readDoc(ydoc, schema), actor: ann });
    bindEditor(ydoc, editor, { schema }).destroy();
    expect(Y.encodeStateVector(ydoc)).toEqual(before);
    expect(reviewMarksOf(ydoc).length).toBe(0);
  });

  it("keep working: typing next to them, removing a comment and accepting a suggestion, concurrently", () => {
    for (const clients of clientOrders) {
      const [a, b] = pair(legacyYDoc(), clients);
      // Ben types inside the old comment (takes it) and right after the old suggestion (doesn't).
      run(b.editor, "insertText", { text: "X" }, at("p", 3));
      run(b.editor, "insertText", { text: "Y" }, at("p", 9));
      // Ann, concurrently, accepts the old suggestion and comments on "a".
      run(a.editor, "acceptSuggestion", { suggestion: "s-old" });
      select(a.editor, "p", 0, 1);
      run(a.editor, "addComment", { thread: "new" });
      sync(a, b);
      expect(reviewMarksByChar(inStep(a, b), "p")).toEqual([
        ["a", ["comment:new"]],
        ["b", ["comment:old"]],
        ["c", ["comment:old"]],
        ["X", ["comment:old"]],
        ["d", ["comment:old"]],
        ["e", ["comment:old"]],
        ["f", []],
        ["g", []],
        ["h", []],
        ["Y", []],
      ]);
      run(b.editor, "removeComment", { thread: "old" });
      sync(a, b);
      expect(reviewMarksByChar(inStep(a, b), "p").filter(([, keys]) => keys.length > 0)).toEqual([["a", ["comment:new"]]]);
      expect(isSafePeerUpdate(Y.encodeStateAsUpdate(a.ydoc), { maxBytes: Number.POSITIVE_INFINITY })).toBe(true);
    }
  });
});

// ---- Records from peers ----------------------------------------------------------------------------

describe("review mark records from peers", () => {
  const commentKey = (thread: string) => markKey(comment(thread), encoding);

  it("are written by id runs, and an update holding a full record is safe", () => {
    const ydoc = seededYDoc([{ id: "p", type: "paragraph", content: [{ text: "abc", marks: [comment("t0")] }] }]);
    const records = reviewMarksOf(ydoc).toArray();
    expect(records).toEqual([{ key: commentKey("t0"), value: { thread: "t0" }, runs: [99, expect.any(Number), 3] }]);
    const writer = new Y.Doc();
    writer.clientID = 5;
    const runs = Array.from({ length: reviewLimits.runsPerRecord }, (_, i) => [7, i * 2, 1]).flat();
    // Full runs and a value near a mark value's own budget: more than any other value may hold.
    const pad = Array.from({ length: 7100 }, (_, i) => i);
    const record = { key: markKey(insertion("s", ann), encoding), value: { suggestion: "s", author: { kind: "user", id: "ann" }, pad }, runs };
    reviewMarksOf(writer).push([record]);
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(writer))).toBe(true);
    // The room for runs is the records' own: the same value anywhere else is held to the usual cap.
    const elsewhere = new Y.Doc();
    elsewhere.getArray("other").push([record]);
    expect(isSafePeerUpdate(Y.encodeStateAsUpdate(elsewhere))).toBe(false);
  });

  it("malformed records are skipped, the same by every reader", () => {
    const ydoc = seededYDoc([{ id: "p", type: "paragraph", content: [{ text: "abc" }] }]);
    const client = 99;
    reviewMarksOf(ydoc).push([
      { key: commentKey("ok"), value: { thread: "ok" }, runs: [client, 0, 1_000_000] },
      { key: "bold", value: true, runs: [client, 0, 1_000_000] },
      { key: commentKey("bad"), value: { thread: "bad" }, runs: [client, -1, 5] },
      { key: commentKey("bad"), value: { thread: "bad" }, runs: [client, 0] },
      { key: commentKey("bad"), value: { thread: "bad" }, runs: [client, 0, 0] },
      { key: commentKey("bad"), runs: [client, 0, 5] },
      { key: commentKey("bad"), value: { thread: "bad" }, runs: "0,0,5" },
      JSON.parse(`{"__proto__": {"key": ${JSON.stringify(commentKey("bad"))}}, "value": {"thread": "bad"}, "runs": [${client}, 0, 5]}`),
      [commentKey("bad"), { thread: "bad" }, [client, 0, 5]],
      "text",
      null,
    ]);
    const doc = readDoc(ydoc, schema);
    expect(reviewMarksByChar(doc, "p")).toEqual([
      ["a", ["comment:ok"]],
      ["b", ["comment:ok"]],
      ["c", ["comment:ok"]],
    ]);
    // A binding reads them the same way. The first record names ids that don't exist yet: text
    // typed there later doesn't take its mark.
    const editor = createEditor({ doc, actor: ann });
    bindEditor(ydoc, editor, { schema });
    run(editor, "insertText", { text: "!" }, at("p", 3));
    expect(reviewMarksByChar(editor.doc, "p")[3]).toEqual(["!", []]);
    expect(readDoc(ydoc, schema)).toEqual(editor.doc);
  });

  it("a record whose ids go on into another shared text changes both texts for a bound editor", () => {
    // One block per shared text.
    const seed = seededYDoc(
      [
        { id: "p", type: "paragraph", content: [{ text: "ab" }] },
        { id: "q", type: "paragraph", content: [{ text: "cd" }] },
      ],
      1,
    );
    const [a] = pair(seed, [1, 2]);
    const writer = new Y.Doc();
    writer.clientID = 7;
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(seed));
    const texts = [...textsOf(writer).values()];
    expect(texts).toHaveLength(2);
    // Ids 7:0 and 7:1, one in each text (each starts with its block's boundary).
    writer.transact(() => {
      for (const text of texts) text.insert(1, "x");
    });
    const deliver = (): void => Y.applyUpdate(a.ydoc, Y.encodeStateAsUpdate(writer, Y.encodeStateVector(a.ydoc)), network);
    deliver();
    reviewMarksOf(writer).push([{ key: commentKey("t0"), value: { thread: "t0" }, runs: [7, 0, 2] }]);
    deliver();
    expect(readDoc(a.ydoc, schema)).toEqual(a.editor.doc);
    for (const blockId of ["p", "q"]) expect(reviewMarksByChar(a.editor.doc, blockId)[0]).toEqual(["x", ["comment:t0"]]);
  });

  it("many overlapping records on long text read within budget", () => {
    const text = "x".repeat(20_000);
    // Typed one character at a time, so every character is its own run of ids.
    const ydoc = seededYDoc([{ id: "p", type: "paragraph", content: [] }]);
    const [shared] = [...textsOf(ydoc).values()];
    ydoc.transact(() => {
      for (let i = 0; i < 2000; i++) shared!.insert(1 + i, "x".repeat(10), {});
    });
    const client = ydoc.clientID;
    const records: unknown[] = [];
    // Several hundred KB of records, all on the same ids: many short runs, or one run over everything.
    for (let r = 0; r < 200; r++) {
      const runs = r % 2 === 0 ? Array.from({ length: reviewLimits.runsPerRecord }, (_, i) => [client, (i * 37 + r) % 30_000, 1 + (i % 50)]).flat() : [client, 0, 1_000_000];
      records.push({ key: commentKey(`t${r % 40}`), value: r % 3 === 0 ? null : { thread: `t${r % 40}` }, runs });
    }
    reviewMarksOf(ydoc).push(records);
    // The first read is also the warm-up for the timed ones.
    expect([...textBlocks(readDoc(ydoc, schema))][0]!.content!.map((inline) => (isTextRun(inline) ? inline.text : "")).join("")).toBe(text);
    const { ms } = timeFastest(() => readDoc(ydoc, schema));
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
