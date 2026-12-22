// One stored block the schema refuses must not keep the rest of a document from opening, or stop an open editor (#767).
// The cases in `describe("not yet")` fail today. Whoever fixes one moves it out: `it.fails` reports a case that passes.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, type Block, type BlockId, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, isSafePeerUpdate, readDoc } from "../src/index.ts";

type Entries = Y.Map<Y.Map<unknown>>;

const actor = { kind: "user", id: "me" } as const;
const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const blocks: readonly Block[] = [
  p("a", "one"),
  p("b", "two"),
  { id: "q", type: "blockquote", children: [p("q1", "quoted")] },
  { id: "l", type: "bullet_list", children: [{ id: "li", type: "list_item", children: [p("lp", "item")] }] },
  { id: "i", type: "image", attrs: { src: "https://example.com/a.png" } },
  { id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "title" }] },
  p("z", "last"),
];
const everyText = ["one", "two", "quoted", "item", "title", "last"];

const textsIn = (shown: readonly Block[]): string[] =>
  shown.flatMap((block) => [...(block.content ?? []).flatMap((inline) => ("text" in inline ? [inline.text] : [])), ...textsIn(block.children ?? [])]);
const idsIn = (shown: readonly Block[]): BlockId[] => shown.flatMap((block) => [block.id, ...idsIn(block.children ?? [])]);

/** A stored document, and the update of a peer that changes its entries directly. */
function changed(change: (entries: Entries) => void) {
  const peer = new Y.Doc();
  const writer = bindYDoc(peer, { onRemoteTransaction: () => {} });
  writer.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
  writer.destroy();
  const before = Y.encodeStateAsUpdate(peer);
  const known = Y.encodeStateVector(peer);
  peer.transact(() => change(peer.getMap("blocks")));
  return { peer, before, update: Y.encodeStateAsUpdate(peer, known) };
}

function expectShown(change: (entries: Entries) => void, texts: readonly string[], ids: readonly BlockId[]): void {
  const { peer, before, update } = changed(change);
  // Opened after the change.
  const read = readDoc(peer);
  expect(() => createEditor({ doc: read, actor })).not.toThrow();
  expect(textsIn(read.blocks).sort()).toEqual([...texts].sort());
  expect(idsIn(read.blocks)).toEqual(expect.arrayContaining([...ids]));
  // Open during the change.
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, before);
  const editor = createEditor({ doc: readDoc(ydoc), actor });
  bindEditor(ydoc, editor);
  let writes = 0;
  ydoc.on("update", (_update: Uint8Array, origin: unknown) => void (origin !== "peer" && writes++));
  expect(() => Y.applyUpdate(ydoc, update, "peer")).not.toThrow();
  expect(editor.doc).toEqual(read);
  expect(writes).toBe(0);
  // Editing goes on beside it, and the stored block keeps what the peer gave it.
  expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "z", offset: 4, inlines: [{ text: "!" }] }], actor })).toMatchObject({ ok: true });
  expect(editor.doc).toEqual(readDoc(ydoc));
  const stored = (doc: Y.Doc): unknown => Object.fromEntries(Object.entries(doc.getMap("blocks").toJSON()).filter(([id]) => id !== "z"));
  expect(stored(ydoc)).toEqual(stored(peer));
}

const all = blocks.flatMap((block) => idsIn([block]));
const divider = (): Y.Map<unknown> => new Y.Map<unknown>(Object.entries({ type: "horizontal_rule", kind: "atom", parent: null, order: "a5" }));

type Case = [name: string, change: (entries: Entries) => void, ids?: readonly BlockId[]];
const check = (...[, change, ids = all]: Case): void => expectShown(change, everyText, ids);

const shownToday: Case[] = [
  ["a paragraph with no type", (entries) => entries.get("b")!.delete("type")],
  ["a paragraph whose type is a number", (entries) => entries.get("b")!.set("type", 5)],
  ["a heading with no level", (entries) => entries.get("h")!.delete("attrs")],
];

const wrongTypeOrAttrs: Case[] = [
  ["a paragraph retyped as an image", (entries) => entries.get("b")!.set("type", "image")],
  ["a paragraph retyped as a quote", (entries) => entries.get("b")!.set("type", "blockquote")],
  ["a quote retyped as a paragraph", (entries) => entries.get("q")!.set("type", "paragraph")],
  ["an image with no src", (entries) => entries.get("i")!.delete("attrs")],
  ["an image whose src is a number", (entries) => entries.get("i")!.set("attrs", { src: 3 })],
  ["a heading of level 99", (entries) => entries.get("h")!.set("attrs", { level: 99 })],
];

const wrongKind: Case[] = [
  ["a paragraph with no kind", (entries) => entries.get("b")!.delete("kind")],
  ["a paragraph stored as a container", (entries) => entries.get("b")!.set("kind", "container")],
  ["a quote with no kind", (entries) => entries.get("q")!.delete("kind")],
  ["a quote stored as a text block", (entries) => entries.get("q")!.set("kind", "text")],
  ["a list item with no kind", (entries) => entries.get("li")!.delete("kind")],
  ["an image stored as a text block", (entries) => entries.get("i")!.set("kind", "text")],
];

const invalidId: Case[] = [
  ["an id that starts with $", (entries) => void entries.set("$x", divider())],
  ["an empty id", (entries) => void entries.set("", divider())],
];

const wrongPlace: Case[] = [
  ["a quote stored under a paragraph", (entries) => entries.get("q")!.set("parent", "b")],
  ["a paragraph stored under a paragraph", (entries) => entries.get("a")!.set("parent", "b")],
  ["an image stored under a paragraph", (entries) => entries.get("i")!.set("parent", "b")],
  // The quote has nothing to show. It must not take the paragraph's text with it.
  ["an emptied quote stored under a paragraph", (entries) => (entries.get("q1")!.set("parent", null), entries.get("q")!.set("parent", "b")), all.filter((id) => id !== "q")],
];

describe("a stored block the schema refuses (#767)", () => {
  it.each<Case>([...shownToday, ...wrongTypeOrAttrs, ...wrongKind, ...invalidId, ...wrongPlace])("reaches open editors through the server: %s", (_name, change) => {
    const { before, update } = changed(change);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, before);
    expect(isSafePeerUpdate(update, { doc: ydoc })).toBe(true);
  });

  it.each<Case>(shownToday)("shows %s with the rest of the document", check);

  describe("not yet", () => {
    describe("its type or attrs", () => {
      it.fails.each<Case>(wrongTypeOrAttrs)("shows %s with the rest of the document", check);
    });

    describe("its kind", () => {
      it.fails.each<Case>(wrongKind)("shows %s with the rest of the document", check);
    });

    describe("its id", () => {
      it.fails.each<Case>(invalidId)("leaves out a block with %s", check);
    });

    describe("its place", () => {
      it.fails.each<Case>(wrongPlace)("shows both blocks for %s", check);
    });

    it.fails("keeps a block in its place when someone types in it and its stored text is missing", () => {
      // Blocks with one order key and no text sort by id, and one with text comes before those with none.
      const { peer } = changed((entries) => {
        entries.get("b")!.set("order", entries.get("a")!.get("order"));
        for (const id of ["a", "b"]) entries.get(id)!.delete("text");
      });
      const editor = createEditor({ doc: readDoc(peer), actor });
      bindEditor(peer, editor);
      expect(editor.doc.blocks.slice(0, 2).map(({ id }) => id)).toEqual(["a", "b"]);
      expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "b", offset: 0, inlines: [{ text: "new" }] }], actor })).toMatchObject({ ok: true });
      expect(editor.doc).toEqual(readDoc(peer));
    });
  });
});
