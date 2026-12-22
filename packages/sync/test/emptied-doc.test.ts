// A document whose last blocks two people remove or move away together shows one empty paragraph (#737).
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import fc from "fast-check";
import { createEditor, createSchema, type Block, type Doc, type Editor, type Operation, type SchemaSpec, defaultSchemaSpec } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { placeholderOf, storePlaceholder } from "../src/placeholder.ts";

const fromPeer = Symbol("peer");
const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const textOf = (doc: Doc): string[] => doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join(""));

/** Editors on one document. Edits reach the others only through `sync`. */
function open(blocks: readonly Block[], count = 2, schema?: SchemaSpec) {
  const withSchema = schema === undefined ? {} : { schema };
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
function emptied(count = 2, schema?: SchemaSpec) {
  const session = open([p("a", "one"), p("b", "two")], count, schema);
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

  it("does so when one removes a quote as the other moves the last paragraph into it", () => {
    const { sides, sync } = open([p("b", "two"), { id: "q", type: "blockquote", children: [p("q1", "quote")] }]);
    remove(sides[0]!.editor, "q");
    apply(sides[1]!.editor, { type: "move_block", blockId: "b", parentId: "q", index: 0 });
    sync();
    expect(textOf(sides[0]!.editor.doc)).toEqual([""]);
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
    storePlaceholder(ydoc, placeholder);
    expect({ id: placeholder.block.id, client: placeholder.client, update: Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64") }).toMatchInlineSnapshot(`
      {
        "client": 2808176160255849,
        "id": "empty-rneybguu09",
        "update": "AQvp3v6z18D+BAAnAQV0ZXh0cw9ybmV5Ymd1dTA5LnRleHQCBQDp3v6z18D+BAA6eyJibG9jayI6ImVtcHR5LXJuZXliZ3V1MDkiLCJib3VuZGFyeSI6InJuZXliZ3V1MDkuc3RhcnQifYXp3v6z18D+BAEMeyJlbmQiOnRydWV9JwEGYmxvY2tzEGVtcHR5LXJuZXliZ3V1MDkBKADp3v6z18D+BAMEdHlwZQF3CXBhcmFncmFwaCgA6d7+s9fA/gQDBWF0dHJzAXYAKADp3v6z18D+BAMEa2luZAF3BHRleHQoAOne/rPXwP4EAwZwYXJlbnQBfigA6d7+s9fA/gQDBW9yZGVyAXcCYTAoAOne/rPXwP4EAwR0ZXh0AXcPcm5leWJndXUwOS50ZXh0KADp3v6z18D+BAMIYm91bmRhcnkBdxBybmV5Ymd1dTA5LnN0YXJ0AA==",
      }
    `);
  });
});

const step = fc.record({
  side: fc.nat(2),
  kind: fc.constantFrom("type", "delete", "remove", "remove", "remove", "insert", "split", "nest", "retype", "undo", "undo", "redo"),
  at: fc.nat(),
  delivers: fc.array(fc.nat(), { maxLength: 4 }),
});

describe("editors that keep emptying a small document", () => {
  it("each equals its Y.Doc after every edit and delivery, in any order, writes only its own edits, and all end the same", () => {
    let emptiedTimes = 0;
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const { sides } = open([p("a", "one"), p("b", "two")], 3);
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
            if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) continue;
            expect(editor.doc).toEqual(readDoc(ydoc));
            if (ydoc.getMap("blocks").size === 0) emptiedTimes++;
          }
        };
        const deliver = (pick: number): void => {
          const [message] = inFlight.splice(pick % Math.max(1, inFlight.length), 1);
          if (message !== undefined) Y.applyUpdate(message.to, message.update, fromPeer);
          check();
        };
        let ids = 0;
        for (const { side, kind, at, delivers } of steps) {
          const { ydoc, editor } = sides[side]!;
          const roots = editor.doc.blocks;
          const index = at % roots.length;
          const block = roots[index]!;
          const run = (...ops: Operation[]): void => void editor.apply({ ops, actor: editor.actor });
          editing = ydoc;
          if (kind === "type") run({ type: "insert_inline", blockId: block.id, offset: 0, inlines: [{ text: "x" }] });
          else if (kind === "delete") run({ type: "remove_inline", blockId: block.id, offset: 0, length: 1 });
          else if (kind === "remove") run({ type: "remove_block", blockId: block.id });
          else if (kind === "insert") run({ type: "insert_block", parentId: null, index: at % (roots.length + 1), block: at % 3 === 0 ? { id: `n${ids++}`, type: "blockquote", children: [p(`n${ids++}`, "q")] } : p(`n${ids++}`, "") });
          else if (kind === "split") run({ type: "split_block", blockId: block.id, offset: 0, newBlockId: `n${ids++}` });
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
      }),
      { numRuns: propertyRuns() },
    );
    expect(emptiedTimes).toBeGreaterThan(0);
  });
});
