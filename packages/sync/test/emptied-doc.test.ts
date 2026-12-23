// A document whose last blocks two people remove or move away together shows one empty paragraph (#737).
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import fc from "fast-check";
import { createEditor, createSchema, type Block, type Doc, type Editor, type Operation, type SchemaSpec, defaultSchemaSpec } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { textsOf } from "../src/layout.ts";
import { placeholderOf, storePlaceholder } from "../src/placeholder.ts";

const fromPeer = Symbol("peer");
const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const textOf = (doc: Doc): string[] => doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join(""));

/** Editors on one document. Edits reach the others only through `sync`. */
function open(blocks: readonly Block[], count = 2, schema?: SchemaSpec, textCapacity?: number) {
  const withSchema = { ...(schema === undefined ? {} : { schema }), ...(textCapacity === undefined ? {} : { textCapacity }) };
  const first = new Y.Doc();
  const writer = bindYDoc(first, { ...withSchema, onRemoteTransaction: () => {} });
  writer.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
  writer.destroy();
  const join = (state: Uint8Array, id: string) => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, state, fromPeer);
    const editor = createEditor({ doc: readDoc(ydoc, schema), actor: { kind: "user", id }, ...(schema === undefined ? {} : { schema: createSchema(schema) }) });
    const writes: Uint8Array[] = [];
    ydoc.on("update", (update: Uint8Array, origin: unknown) => void (origin !== fromPeer && writes.push(update)));
    bindEditor(ydoc, editor, withSchema);
    return { ydoc, editor, writes };
  };
  const sides = Array.from({ length: count }, (_, i) => join(Y.encodeStateAsUpdate(first), `u${i}`));
  const sync = (): void => {
    const states = sides.map(({ ydoc }) => Y.encodeStateAsUpdate(ydoc));
    for (const { ydoc } of sides) for (const state of states) Y.applyUpdate(ydoc, state, fromPeer);
    expectSame();
  };
  /** Every editor, every `readDoc` and a fresh load show the same document. */
  const expectSame = (): void => {
    const shown = sides[0]!.editor.doc;
    for (const { ydoc, editor } of sides) {
      expect(editor.doc).toEqual(shown);
      expect(readDoc(ydoc, schema)).toEqual(shown);
      const loaded = new Y.Doc();
      Y.applyUpdate(loaded, Y.encodeStateAsUpdate(ydoc));
      expect(readDoc(loaded, schema)).toEqual(shown);
    }
  };
  return { sides, sync, join };
}

const apply = (editor: Editor, ...ops: Operation[]): void => expect(editor.apply({ ops, actor: editor.actor })).toMatchObject({ ok: true });
const remove = (editor: Editor, blockId: string): void => apply(editor, { type: "remove_block", blockId });
const type = (editor: Editor, text: string, offset = 0): void => apply(editor, { type: "insert_inline", blockId: editor.doc.blocks[0]!.id, offset, inlines: [{ text }] });

/** Two people who each removed one of the two blocks. */
function emptied(count = 2, schema?: SchemaSpec, textCapacity?: number) {
  const session = open([p("a", "one"), p("b", "two")], count, schema, textCapacity);
  remove(session.sides[0]!.editor, "a");
  remove(session.sides[1]!.editor, "b");
  session.sync();
  return session;
}

describe("a document emptied by two people (#737)", () => {
  it("shows one empty paragraph everywhere, and nobody writes it", () => {
    const { sides } = emptied(3);
    expect(sides[2]!.editor.doc.blocks).toEqual([{ id: expect.any(String), type: "paragraph", content: [] }]);
    expect(sides.map(({ writes }) => writes.length)).toEqual([1, 1, 0]);
    expect(sides[2]!.ydoc.getMap("blocks").size).toBe(0);
  });

  it("keeps the last paragraph when one moves it into a quote as the other removes that (#775)", () => {
    const { sides, sync } = open([p("b", "two"), { id: "q", type: "blockquote", children: [p("q1", "quote")] }]);
    remove(sides[0]!.editor, "q");
    apply(sides[1]!.editor, { type: "move_block", blockId: "b", parentId: "q", index: 0 });
    sync();
    expect(textOf(sides[0]!.editor.doc)).toEqual(["two"]);
  });

  it("puts what two people type at once in one paragraph", () => {
    const { sides, sync } = emptied();
    type(sides[0]!.editor, "left");
    type(sides[1]!.editor, "right");
    sync();
    expect(["leftright", "rightleft"]).toContain(textOf(sides[0]!.editor.doc).join("|"));
  });

  it("keeps a watcher's caret in the paragraph when someone else types in it", () => {
    const { sides, sync } = emptied();
    const [a, b] = [sides[0]!.editor, sides[1]!.editor];
    const { id } = b.doc.blocks[0]!;
    expect(b.apply({ ops: [], actor: b.actor, selectionAfter: { kind: "text", anchor: { blockId: id, offset: 0 }, head: { blockId: id, offset: 0 } } }).ok).toBe(true);
    const seen: string[] = [];
    b.subscribe((change) => seen.push(...change.transaction.ops.map((op) => op.type)));
    type(a, "hi");
    sync();
    expect(seen).toEqual(["insert_inline"]);
    expect(b.selection).toMatchObject({ kind: "text", anchor: { blockId: id } });
  });

  it("gives a watcher the type, place and neighbours someone else gave the paragraph", () => {
    const { sides, sync } = emptied();
    const { editor } = sides[0]!;
    const { id } = editor.doc.blocks[0]!;
    apply(editor, { type: "insert_block", parentId: null, index: 1, block: p("z", "after") }, { type: "insert_block", parentId: null, index: 0, block: p("y", "before") }, { type: "set_block", blockId: id, blockType: "heading", attrs: { level: 2 } });
    sync();
    expect(textOf(sides[1]!.editor.doc)).toEqual(["before", "", "after"]);
    expect(sides[1]!.editor.doc.blocks[1]).toMatchObject({ id, type: "heading", attrs: { level: 2 } });
  });

  it("follows the paragraph when someone else puts it in a quote", () => {
    const { sides, sync } = emptied();
    const { editor } = sides[0]!;
    const { id } = editor.doc.blocks[0]!;
    apply(editor, { type: "insert_block", parentId: null, index: 0, block: { id: "q", type: "blockquote", children: [p("q1", "quote")] } }, { type: "move_block", blockId: id, parentId: "q", index: 0 });
    sync();
    expect(sides[1]!.editor.doc.blocks.map((block) => block.id)).toEqual(["q"]);
  });

  it("goes when a person undoes their removal and nobody typed in it", () => {
    const { sides, sync } = emptied();
    sides[0]!.editor.run("undo");
    expect(sides[0]!.editor.doc.blocks.map((block) => block.id)).toEqual(["a"]);
    sync();
    expect(textOf(sides[1]!.editor.doc)).toEqual(["one"]);
    sides[1]!.editor.run("undo");
    sync();
    expect(textOf(sides[0]!.editor.doc)).toEqual(["one", "two"]);
  });

  it("leaves an empty paragraph when a person undoes the block they put next to it, and redo brings the block back (#1010)", () => {
    const { sides, sync } = emptied(3);
    const { editor } = sides[0]!;
    apply(editor, { type: "insert_block", parentId: null, index: 0, block: p("n", "new") });
    sync();
    for (const [command, texts] of [["undo", [""]], ["redo", ["new"]], ["undo", [""]]] as const) {
      expect(editor.run(command)).toMatchObject({ ok: true });
      sync();
      expect(textOf(editor.doc)).toEqual(texts);
    }
    // Someone else can go on in it, and redo leaves their text.
    type(sides[2]!.editor, "theirs");
    sync();
    expect(editor.run("redo")).toMatchObject({ ok: true });
    sync();
    expect(textOf(editor.doc).sort()).toEqual(["new", "theirs"]);
  });

  it("both undo at once", () => {
    const { sides, sync } = emptied();
    for (const { editor } of sides) editor.run("undo");
    sync();
    expect(textOf(sides[0]!.editor.doc).sort()).toEqual(["one", "two"]);
  });

  it("stays, with its text, when a person undoes their removal after someone typed in it", () => {
    const { sides, sync } = emptied();
    type(sides[1]!.editor, "new");
    sync();
    sides[0]!.editor.run("undo");
    sync();
    expect(textOf(sides[1]!.editor.doc).sort()).toEqual(["new", "one"]);
  });

  it("is another one after the first was typed in and the document emptied again, and typing works in it", () => {
    const { sides, sync } = emptied();
    const ids = [sides[0]!.editor.doc.blocks[0]!.id];
    for (const round of [1, 2]) {
      type(sides[0]!.editor, `round ${round}`);
      apply(sides[0]!.editor, { type: "insert_block", parentId: null, index: 1, block: p(`n${round}`, "more") });
      sync();
      remove(sides[0]!.editor, ids[ids.length - 1]!);
      remove(sides[1]!.editor, `n${round}`);
      sync();
      ids.push(sides[0]!.editor.doc.blocks[0]!.id);
      type(sides[0]!.editor, "L");
      type(sides[1]!.editor, "R");
      sync();
      expect(sides[0]!.editor.doc.blocks).toHaveLength(1);
      expect(textOf(sides[0]!.editor.doc)[0]).toHaveLength(2);
    }
    expect(new Set(ids).size).toBe(3);
  });

  it("is the same one again when the document is emptied, undone and emptied without typing", () => {
    const { sides, sync } = emptied();
    const { id } = sides[0]!.editor.doc.blocks[0]!;
    for (const { editor } of sides) editor.run("undo");
    sync();
    remove(sides[0]!.editor, "a");
    remove(sides[1]!.editor, "b");
    sync();
    expect(sides[0]!.editor.doc.blocks[0]!.id).toBe(id);
  });

  it("can be typed in by someone who loads the emptied document", () => {
    const { sides, join, sync } = emptied();
    const late = join(Y.encodeStateAsUpdate(sides[0]!.ydoc), "late");
    expect(late.writes).toEqual([]);
    type(late.editor, "late");
    type(sides[0]!.editor, "early");
    Y.applyUpdate(sides[1]!.ydoc, Y.encodeStateAsUpdate(late.ydoc), fromPeer);
    sync();
    expect(textOf(sides[0]!.editor.doc)).toHaveLength(1);
    expect(textOf(sides[0]!.editor.doc)[0]).toHaveLength(9);
  });

  it("is the schema's default block, with its default attrs", () => {
    const schema: SchemaSpec = { ...defaultSchemaSpec, defaultBlock: "heading" };
    const { sides, sync } = emptied(2, schema);
    expect(sides[0]!.editor.doc.blocks).toEqual([{ id: expect.any(String), type: "heading", attrs: { level: 1 }, content: [] }]);
    for (const { editor } of sides) type(editor, "x");
    sync();
    expect(textOf(sides[0]!.editor.doc)).toEqual(["xx"]);
  });

  it("isn't shown for a document that never had a block: its first content is still to be written", () => {
    const ydoc = new Y.Doc();
    expect(readDoc(ydoc)).toEqual({ blocks: [] });
    const received: Operation[] = [];
    bindYDoc(ydoc, { onRemoteTransaction: ({ ops }) => received.push(...ops) });
    const { sides } = open([p("a", "one")], 1);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(sides[0]!.ydoc));
    expect(received.map((op) => op.type)).toEqual(["insert_block"]);
  });

  it("is stored the same by every version: a change here needs a new `storedForm`", () => {
    const { sides } = emptied();
    const placeholder = placeholderOf(sides[0]!.ydoc, undefined)!;
    const ydoc = new Y.Doc();
    ydoc.transact((transaction) => storePlaceholder(transaction, placeholder));
    expect({ id: placeholder.block.id, client: placeholder.client, update: Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64") }).toMatchInlineSnapshot(`
      {
        "client": 2808176160255849,
        "id": "empty-rneybguu09",
        "update": "AQvp3v6z18D+BAAnAQV0ZXh0cw9ybmV5Ymd1dTA5LnRleHQCBQDp3v6z18D+BAA6eyJibG9jayI6ImVtcHR5LXJuZXliZ3V1MDkiLCJib3VuZGFyeSI6InJuZXliZ3V1MDkuc3RhcnQifYXp3v6z18D+BAEMeyJlbmQiOnRydWV9JwEGYmxvY2tzEGVtcHR5LXJuZXliZ3V1MDkBKADp3v6z18D+BAMEdHlwZQF3CXBhcmFncmFwaCgA6d7+s9fA/gQDBWF0dHJzAXYAKADp3v6z18D+BAMEa2luZAF3BHRleHQoAOne/rPXwP4EAwZwYXJlbnQBfigA6d7+s9fA/gQDBW9yZGVyAXcCYTAoAOne/rPXwP4EAwR0ZXh0AXcPcm5leWJndXUwOS50ZXh0KADp3v6z18D+BAMIYm91bmRhcnkBdxBybmV5Ymd1dTA5LnN0YXJ0AA==",
      }
    `);
  });
});

describe("the first edit to the paragraph of an emptied document (#754)", () => {
  /** Delivers one side's updates, written since the document was emptied, to another. */
  const deliver = (to: { ydoc: Y.Doc }, ...updates: Uint8Array[]): void => updates.forEach((update) => Y.applyUpdate(to.ydoc, update, fromPeer));

  it("leaves a peer's waiting text for the editor to show", () => {
    const { sides, sync } = emptied(3);
    const [a, b, c] = [sides[0]!, sides[1]!, sides[2]!];
    apply(a.editor, { type: "set_block", blockId: a.editor.doc.blocks[0]!.id, blockType: "heading", attrs: { level: 1 } });
    deliver(c, a.writes.at(-1)!);
    type(c.editor, "from c");
    deliver(b, c.writes.at(-1)!);
    expect(b.ydoc.store.pendingStructs).not.toBeNull();
    type(b.editor, "B");
    expect(b.editor.doc).toEqual(readDoc(b.ydoc));
    expect(["Bfrom c", "from cB"]).toContain(textOf(b.editor.doc)[0]);
    deliver(b, a.writes.at(-1)!);
    sync();
    type(c.editor, "again ");
    sync();
    expect(textOf(b.editor.doc)[0]).toHaveLength("Bfrom cagain ".length);
  });

  it("goes with the paragraph when a peer's waiting change removed it", () => {
    const { sides, sync } = emptied();
    const [a, b] = [sides[0]!, sides[1]!];
    const { id } = a.editor.doc.blocks[0]!;
    type(a.editor, "x");
    apply(a.editor, { type: "insert_block", parentId: null, index: 1, block: p("z", "kept") });
    remove(a.editor, id);
    deliver(b, a.writes.at(-1)!);
    expect(b.ydoc.store.pendingDs).not.toBeNull();
    type(b.editor, "B");
    expect(b.editor.doc).toEqual(readDoc(b.ydoc));
    sync();
    expect(textOf(b.editor.doc)).toEqual(["kept"]);
  });

  it("applies what was waiting only after a transaction the host opened around the edit", () => {
    const { sides, sync } = emptied();
    const [a, b] = [sides[0]!, sides[1]!];
    type(a.editor, "x");
    type(a.editor, "y");
    deliver(b, a.writes.at(-1)!);
    b.ydoc.transact(() => type(b.editor, "B"));
    expect(b.editor.doc).toEqual(readDoc(b.ydoc));
    sync();
    expect(textOf(b.editor.doc)[0]).toHaveLength(3);
  });

  it.each([
    ["before", 10, 20],
    ["after", 20, 10],
  ])("applies what was waiting only after every edit a listener makes in reply to a peer's change (the listener's client sorts %s the peer's)", (_, ownId, peerId) => {
    const { sides, sync } = open([p("a", "one"), p("b", "two")], 3);
    const [a, b, c] = [sides[0]!, sides[1]!, sides[2]!];
    remove(a.editor, "a");
    remove(b.editor, "b");
    b.ydoc.clientID = ownId;
    c.ydoc.clientID = peerId;
    const removal = a.writes.at(-1)!;
    deliver(c, removal, b.writes.at(-1)!);
    // A stores the paragraph, so C's text comes without it.
    deliver(a, b.writes.at(-1)!);
    apply(a.editor, { type: "set_block", blockId: a.editor.doc.blocks[0]!.id, blockType: "heading", attrs: { level: 1 } });
    deliver(c, a.writes.at(-1)!);
    type(c.editor, "CCCC");
    deliver(b, c.writes.at(-1)!);
    expect(b.ydoc.store.pendingStructs).not.toBeNull();
    const stop = b.editor.subscribe(() => {
      stop();
      for (const [offset, letter] of ["P", "Q", "R"].entries()) type(b.editor, letter, offset);
    });
    // Empties B's document; the listener types in the paragraph while Yjs is still finishing this update.
    deliver(b, removal);
    expect(b.editor.doc).toEqual(readDoc(b.ydoc));
    expect(["PQRCCCC", "CCCCPQR"]).toContain(textOf(b.editor.doc)[0]);
    sync();
    expect(b.ydoc.clientID).toBe(ownId);
  });

  it("applies what was waiting at once, also when a listener of the app throws (#781)", () => {
    const { sides, sync } = emptied(3);
    const [a, b, c] = [sides[0]!, sides[1]!, sides[2]!];
    // A stores the paragraph, so C's text comes without it.
    apply(a.editor, { type: "set_block", blockId: a.editor.doc.blocks[0]!.id, blockType: "heading", attrs: { level: 1 } });
    deliver(c, a.writes.at(-1)!);
    type(c.editor, "CCCC");
    deliver(b, c.writes.at(-1)!);
    expect(b.ydoc.store.pendingStructs).not.toBeNull();
    b.ydoc.once("afterTransaction", () => {
      throw new Error("the app's");
    });
    expect(() => type(b.editor, "B")).toThrow("the app's");
    expect(b.ydoc.store.pendingStructs).toBeNull();
    expect(b.editor.doc).toEqual(readDoc(b.ydoc));
    expect(["BCCCC", "CCCCB"]).toContain(textOf(b.editor.doc)[0]);
    sync();
  });

  it("keeps what was waiting when storing the paragraph fails", () => {
    const { ydoc } = emptied().sides[0]!;
    const held = { missing: new Map([[1, 0]]), update: new Uint8Array([0]) };
    ydoc.store.pendingStructs = held;
    const placeholder = placeholderOf(ydoc, undefined)!;
    // Yjs looks up the root maps of the items it applies through this.
    const get = vi.spyOn(ydoc, "get").mockImplementation(() => {
      throw new Error("no root");
    });
    expect(() => ydoc.transact((transaction) => storePlaceholder(transaction, placeholder))).toThrow("no root");
    get.mockRestore();
    expect(ydoc.store.pendingStructs).toBe(held);
  });

  it("is this client's own edit: it keeps its client id, with no warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { ydoc, editor } = emptied().sides[0]!;
      const { clientID } = ydoc;
      const isLocal: boolean[] = [];
      ydoc.on("afterTransaction", (transaction: Y.Transaction) => isLocal.push(transaction.local));
      type(editor, "x");
      expect(isLocal).toEqual([true]);
      expect(ydoc.clientID).toBe(clientID);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  const reserved = (ydoc: Y.Doc) => placeholderOf(ydoc, undefined)!;
  /** An update that writes with `write` as `client`. */
  const writtenAs = (client: number, write: (ydoc: Y.Doc) => void, since?: Uint8Array): Uint8Array => {
    const ydoc = new Y.Doc();
    ydoc.clientID = client;
    write(ydoc);
    return Y.encodeStateAsUpdate(ydoc, since);
  };
  const others: [string, (ydoc: Y.Doc) => Uint8Array][] = [
    ["an item in another map, as its client", (ydoc) => writtenAs(reserved(ydoc).client, (other) => other.getMap("other").set("k", 1))],
    ["a long text, as its client", (ydoc) => writtenAs(reserved(ydoc).client, (other) => other.getText("other").insert(0, "x".repeat(100)))],
    ["something else under its text's key", (ydoc) => writtenAs(2 ** 53 - 1, (other) => other.getMap("texts").set(reserved(ydoc).textKey, "junk"))],
    ["something else under its id", (ydoc) => writtenAs(2 ** 53 - 1, (other) => other.getMap("blocks").set(reserved(ydoc).block.id, "junk"))],
  ];
  it.each(others)("works after a peer wrote %s", (_, junk) => {
    const { sides, sync } = emptied();
    const [a, b] = [sides[0]!, sides[1]!];
    const before = a.editor.doc.blocks[0]!.id;
    const update = junk(a.ydoc);
    deliver(a, update);
    expect(a.editor.doc).toEqual(readDoc(a.ydoc));
    expect(a.editor.doc.blocks[0]!.id).not.toBe(before);
    deliver(b, update);
    type(a.editor, "L");
    type(b.editor, "R");
    sync();
    expect(textOf(a.editor.doc)[0]).toHaveLength(2);
  });

  it.each(others)("works when a peer wrote %s in the same transaction", (_, junk) => {
    const { sides, sync } = emptied();
    const { ydoc, editor } = sides[0]!;
    const update = junk(ydoc);
    ydoc.transact(() => {
      Y.applyUpdate(ydoc, update, fromPeer);
      type(editor, "x");
    });
    expect(textOf(readDoc(ydoc))).toEqual(["x"]);
    expect(editor.doc).toEqual(readDoc(ydoc));
    sync();
  });

  it("works while the rest of something a peer wrote as its client is held back", () => {
    const { sides } = emptied();
    const { ydoc, editor } = sides[0]!;
    // From clock 3 on: it waits for the first three, which the paragraph then writes.
    const early = Y.encodeStateVectorFromUpdate(writtenAs(reserved(ydoc).client, (other) => other.getText("other").insert(0, "xxx")));
    const late = writtenAs(reserved(ydoc).client, (other) => {
      other.getText("other").insert(0, "xxx");
      other.getText("other").insert(3, "x".repeat(100));
    }, early);
    Y.applyUpdate(ydoc, late, fromPeer);
    expect(ydoc.store.pendingStructs).not.toBeNull();
    type(editor, "x");
    expect(editor.doc).toEqual(readDoc(ydoc));
    type(editor, "y");
    expect(editor.doc).toEqual(readDoc(ydoc));
  });
});

describe("a stored block that isn't a map (#754)", () => {
  const junk: [string, () => unknown][] = [
    ["text", () => "junk"],
    ["a number", () => 1],
    ["null", () => null],
    ["an object", () => ({ type: "paragraph", parent: null })],
    ["a list", () => [1]],
    ["bytes", () => new Uint8Array(2)],
    ["a Y.Text", () => new Y.Text("junk")],
    ["a Y.Array", () => Y.Array.from([1])],
    ["a Y.XmlElement", () => new Y.XmlElement("p")],
  ];
  it.each(junk)("%s: is not shown, whether new, in place of a block, or the only one left", (_, value) => {
    const { sides, sync } = open([p("a", "one"), p("b", "two")]);
    const [a, b] = [sides[0]!, sides[1]!];
    const blocks = a.ydoc.getMap("blocks");
    blocks.set("new", value());
    blocks.set("b", value());
    sync();
    expect(textOf(b.editor.doc)).toEqual(["one"]);
    apply(b.editor, { type: "insert_block", parentId: null, index: 1, block: p("new", "mine") });
    sync();
    expect(textOf(a.editor.doc)).toEqual(["one", "mine"]);
    for (const id of ["a", "new"]) blocks.set(id, value());
    sync();
    expect(textOf(b.editor.doc)).toEqual([""]);
    type(b.editor, "back");
    sync();
    expect(textOf(a.editor.doc)).toEqual(["back"]);
  });

  it.each(junk)("%s: in place of a block being split, whose type is still on its way", (_, value) => {
    // On the binding alone: the engine refuses to split a block of no type.
    const { ydoc } = open([p("a", "one"), p("b", "two")], 1).sides[0]!;
    const blocks = ydoc.getMap("blocks");
    (blocks.get("b") as Y.Map<unknown>).delete("type");
    const received: Operation[] = [];
    const binding = bindYDoc(ydoc, { onRemoteTransaction: ({ ops }) => received.push(...ops) });
    binding.applyOperations([{ type: "split_block", blockId: "b", offset: 1, newBlockId: "b2" }]);
    blocks.set("b", value());
    expect(received).toEqual([{ type: "remove_block", blockId: "b" }]);
    expect(textOf(readDoc(ydoc))).toEqual(["one", "wo"]);
  });

  it.each(junk)("%s: as a shared text or as any field of a block", (_, value) => {
    const { sides } = open([p("a", "one"), p("b", "two")]);
    const { ydoc } = sides[0]!;
    textsOf(ydoc).set("junk", value() as Y.Text);
    for (const name of ["suggestion", "attrs", "sortsByText", "order", "type", "text", "boundary", "parent"]) {
      ydoc.getMap<Y.Map<unknown>>("blocks").get("b")!.set(name, value());
      for (const side of sides) Y.applyUpdate(side.ydoc, Y.encodeStateAsUpdate(ydoc), fromPeer);
      for (const side of sides) expect(side.editor.doc, name).toEqual(readDoc(side.ydoc));
    }
    // Nobody rewrites these two, and open editors don't follow a peer that does; it must still not throw.
    for (const name of ["extra", "kind"]) {
      ydoc.getMap<Y.Map<unknown>>("blocks").get("a")!.set(name, value());
      for (const side of sides) Y.applyUpdate(side.ydoc, Y.encodeStateAsUpdate(ydoc), fromPeer);
      for (const side of sides) readDoc(side.ydoc);
    }
  });
});

describe.each([["the default", undefined], ["4", 4]])("one edit that changes the empty paragraph and more, before it is stored (text capacity %s)", (_, textCapacity) => {
  const insert = (index: number, block: Block): Operation => ({ type: "insert_block", parentId: null, index, block });
  const quote: Block = { id: "q", type: "blockquote", children: [p("n", "new")] };

  it.each<[string, (id: string) => Operation[], string[]]>([
    ["merges a new block into it (#981)", (id) => [insert(1, p("n", "new")), { type: "merge_block", blockId: "n", intoBlockId: id }], ["new"]],
    ["merges a new empty block into it", (id) => [insert(1, p("n", "")), { type: "merge_block", blockId: "n", intoBlockId: id }], [""]],
    ["merges it into a new block", (id) => [insert(0, p("n", "new")), { type: "merge_block", blockId: id, intoBlockId: "n" }], ["new"]],
    ["splits it and merges the two again", (id) => [{ type: "split_block", blockId: id, offset: 0, newBlockId: "n" }, { type: "merge_block", blockId: "n", intoBlockId: id }], [""]],
    ["splits it after a new block", (id) => [insert(0, p("n", "new")), { type: "split_block", blockId: id, offset: 0, newBlockId: "s" }], ["new", "", ""]],
    ["moves it past a new block", (id) => [insert(1, p("n", "new")), { type: "move_block", blockId: id, parentId: null, index: 1 }], ["new", ""]],
    ["moves it into a new quote", (id) => [insert(1, quote), { type: "move_block", blockId: id, parentId: "q", index: 0 }], [""]],
    ["makes it a heading next to a new block", (id) => [insert(1, p("n", "new")), { type: "set_block", blockId: id, blockType: "heading", attrs: { level: 1 } }], ["", "new"]],
    ["removes it next to a new block", (id) => [insert(1, p("n", "new")), { type: "remove_block", blockId: id }], ["new"]],
  ])("%s: everyone gets it, also after undo and redo", (_name, ops, texts) => {
    const { sides, sync } = emptied(3, undefined, textCapacity);
    const { editor } = sides[0]!;
    expect(sides[0]!.ydoc.getMap("blocks").size).toBe(0);
    apply(editor, ...ops(editor.doc.blocks[0]!.id));
    expect(textOf(editor.doc)).toEqual(texts);
    sync();
    const edited = editor.doc;
    expect(editor.run("undo")).toMatchObject({ ok: true });
    sync();
    expect(textOf(editor.doc)).toEqual([""]);
    expect(editor.run("redo")).toMatchObject({ ok: true });
    sync();
    expect(editor.doc).toEqual(edited);
  });
});

const step = fc.record({
  /** 3: someone whose Y.Doc holds updates back, if there is one. */
  side: fc.constantFrom(0, 1, 2, 3, 3),
  kind: fc.constantFrom("type", "delete", "remove", "remove", "remove", "insert", "join", "split", "nest", "retype", "undo", "undo", "redo"),
  at: fc.nat(),
  /** Which updates in flight arrive next; -1: the newest, so those it needs come later. */
  delivers: fc.array(fc.oneof(fc.nat(), fc.constant(-1)), { maxLength: 4 }),
});

/** Whether Yjs holds updates back, because one they depend on has not arrived. */
const isHolding = (ydoc: Y.Doc): boolean => ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null;

describe("editors that keep emptying a small document", () => {
  // The parts share the runs, so each has a time limit of its own. What must have come up is counted over all of them.
  const parts = [1, 2, 3];
  /** Histories that once failed. */
  const found: [boolean, { side: number; kind: string; at: number; delivers: number[] }[]][] = [
    // Types at the start of a line that was joined into a removed one, and presses Enter before that.
    [false, [
      { side: 0, kind: "remove", at: 0, delivers: [] },
      { side: 0, kind: "remove", at: 0, delivers: [] },
      { side: 1, kind: "join", at: 0, delivers: [-1, -1] },
      { side: 0, kind: "type", at: 536870911, delivers: [] },
      { side: 0, kind: "split", at: 521978719, delivers: [] },
    ]],
    // Two lines share a text, and the one that shows it goes: the other shows it from then on (#1174).
    [false, [
      { side: 0, kind: "remove", at: 0, delivers: [] },
      { side: 0, kind: "insert", at: 350082698, delivers: [] },
      { side: 0, kind: "nest", at: 0, delivers: [-1] },
      { side: 2, kind: "remove", at: 487947958, delivers: [] },
      { side: 0, kind: "join", at: 0, delivers: [-1, 747079855] },
      { side: 2, kind: "type", at: 0, delivers: [] },
      { side: 0, kind: "type", at: 0, delivers: [279499190] },
    ]],
    // The same after a split that was undone.
    [false, [
      { side: 2, kind: "split", at: 0, delivers: [] },
      { side: 0, kind: "type", at: 0, delivers: [0, -1] },
      { side: 2, kind: "undo", at: 0, delivers: [] },
      { side: 0, kind: "remove", at: 0, delivers: [0, -1, 1431156365] },
      { side: 0, kind: "type", at: 0, delivers: [1292871313] },
    ]],
  ];
  /** Several times each: whether they fail can depend on the Yjs client ids, which are random. */
  const repeated = Array.from({ length: 10 }, () => found).flat();
  let emptiedTimes = 0;
  let editsWhileHeld = 0;
  it.each(parts)("each equals its Y.Doc after every edit and delivery, in any order, writes only its own edits, and all end the same, part %s", (part) => {
    fc.assert(
      fc.property(fc.boolean(), fc.array(step, { maxLength: 40 }), (startsEmptied, steps) => {
        const { sides } = startsEmptied ? emptied(3) : open([p("a", "one"), p("b", "two")], 3);
        const clients = sides.map(({ ydoc }) => ydoc.clientID);
        const inFlight: { to: Y.Doc; update: Uint8Array }[] = [];
        let editing: Y.Doc | null = null;
        for (const { ydoc } of sides) {
          ydoc.on("update", (update: Uint8Array, origin: unknown) => {
            if (origin === fromPeer) return;
            expect(editing, "a document is written only while its own user edits").toBe(ydoc);
            for (const other of sides) if (other.ydoc !== ydoc) inFlight.push({ to: other.ydoc, update });
          });
        }
        const check = (): void => {
          for (const { ydoc, editor } of sides) {
            if (isHolding(ydoc)) continue;
            expect(editor.doc).toEqual(readDoc(ydoc));
            if (ydoc.getMap("blocks").size === 0) emptiedTimes++;
          }
        };
        const deliver = (pick: number): void => {
          const [message] = inFlight.splice(pick === -1 ? -1 : pick % Math.max(1, inFlight.length), 1);
          if (message !== undefined) Y.applyUpdate(message.to, message.update, fromPeer);
          check();
        };
        let ids = 0;
        for (const { side, kind, at, delivers } of steps) {
          const { ydoc, editor } = sides[side] ?? sides.find((each) => isHolding(each.ydoc)) ?? sides[at % 3]!;
          if (isHolding(ydoc)) editsWhileHeld++;
          const roots = editor.doc.blocks;
          const index = at % roots.length;
          const block = roots[index]!;
          const run = (...ops: Operation[]): void => void editor.apply({ ops, actor: editor.actor });
          editing = ydoc;
          if (kind === "type") run({ type: "insert_inline", blockId: block.id, offset: 0, inlines: [{ text: "x" }] });
          else if (kind === "delete") run({ type: "remove_inline", blockId: block.id, offset: 0, length: 1 });
          else if (kind === "remove") run({ type: "remove_block", blockId: block.id });
          else if (kind === "insert") run({ type: "insert_block", parentId: null, index: at % (roots.length + 1), block: at % 3 === 0 ? { id: `n${ids++}`, type: "blockquote", children: [p(`n${ids++}`, "q")] } : p(`n${ids++}`, "") });
          else if (kind === "join") {
            const id = `n${ids++}`;
            run({ type: "insert_block", parentId: null, index: index + 1, block: p(id, "j") }, { type: "merge_block", blockId: id, intoBlockId: block.id });
          } else if (kind === "split") run({ type: "split_block", blockId: block.id, offset: 0, newBlockId: `n${ids++}` });
          else if (kind === "retype") run({ type: "set_block", blockId: block.id, blockType: "heading", attrs: { level: 2 } });
          else if (kind === "nest") {
            const quote = roots.find((each) => each.type === "blockquote");
            if (quote !== undefined) run({ type: "move_block", blockId: block.id, parentId: quote.id, index: 0 });
          } else editor.run(kind);
          editing = null;
          check();
          for (const pick of delivers) deliver(pick);
        }
        while (inFlight.length > 0) deliver(0);
        for (const { editor } of sides) expect(editor.doc).toEqual(sides[0]!.editor.doc);
        expect(sides.map(({ ydoc }) => ydoc.clientID)).toEqual(clients);
      }),
      { numRuns: Math.ceil(propertyRuns() / parts.length) + (part === 1 ? repeated.length : 0), examples: part === 1 ? repeated : [] },
    );
    if (part !== parts.length) return;
    expect(emptiedTimes).toBeGreaterThan(0);
    expect(editsWhileHeld).toBeGreaterThan(0);
  });
});
