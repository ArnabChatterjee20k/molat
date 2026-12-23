// Blocks the schema doesn't allow where concurrent edits left them show in another form, the same
// one for everyone, and nothing is written for it (#748, #753; LAYOUT.md "Blocks the schema doesn't allow").
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, createSchema, defaultSchemaSpec, findBlock, validateDoc, type Block, type Editor, type Inline, type Operation, type SchemaSpec, type Selection } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf, readTextPlace, segmentInlines, textsOf } from "../src/layout.ts";
import { SegmentedText } from "../src/segments.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";

const fromPeer = Symbol("peer");
const paragraph = (id: string, ...content: Inline[]): Block => ({ id, type: "paragraph", content });
const item = (id: string, type = "list_item"): Block => ({ id, type, children: [paragraph(`p${id}`, { text: id })] });
const mention = (label: string): Inline => ({ type: "mention", attrs: { id: "u1", label } });

interface Side {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  apply(...ops: Operation[]): void;
  run(name: string, args?: Record<string, unknown>, selection?: Selection): boolean;
}

function sides(blocks: readonly Block[], schema?: SchemaSpec): [Side, Side] {
  const seed = new Y.Doc();
  seed.clientID = 1;
  const withSchema = schema === undefined ? {} : { schema };
  const loader = bindYDoc(seed, { ...withSchema, onRemoteTransaction: () => {} });
  loader.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
  loader.destroy();
  const side = (i: number): Side => {
    const ydoc = new Y.Doc();
    ydoc.clientID = i + 2;
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed), fromPeer);
    const editor = createEditor({ doc: readDoc(ydoc, schema), actor: { kind: "user", id: `u${i}` }, ...(schema === undefined ? {} : { schema: createSchema(schema) }) });
    // With no onRemoteRefused, an update the editor refuses throws.
    bindEditor(ydoc, editor, withSchema);
    return {
      ydoc,
      editor,
      apply: (...ops) => expect(editor.apply({ ops, actor: editor.actor })).toMatchObject({ ok: true }),
      run: (name, args, selectionAfter) => {
        if (selectionAfter !== undefined) editor.apply({ ops: [], actor: editor.actor, selectionAfter });
        return editor.run(name as "undo", args as undefined).ok;
      },
    };
  };
  return [side(0), side(1)];
}

/** Both get everything. Each then shows what `readDoc` reads, for them and for someone who opens it fresh, and it is valid. */
function sync([a, b]: readonly [Side, Side], schema?: SchemaSpec): readonly Block[] {
  const [fromA, fromB] = [a, b].map(({ ydoc }) => Y.encodeStateAsUpdate(ydoc)) as [Uint8Array, Uint8Array];
  Y.applyUpdate(b.ydoc, fromA, fromPeer);
  Y.applyUpdate(a.ydoc, fromB, fromPeer);
  const fresh = new Y.Doc();
  Y.applyUpdate(fresh, Y.encodeStateAsUpdate(a.ydoc));
  const doc = readDoc(fresh, schema);
  expect(validateDoc(doc, a.editor.schema)).toMatchObject({ ok: true });
  expect(a.editor.doc).toEqual(doc);
  expect(b.editor.doc).toEqual(doc);
  return doc.blocks;
}

const storedType = ({ ydoc }: Side, id: string): unknown => blocksOf(ydoc).get(id)!.get("type");
const storedAttrs = ({ ydoc }: Side, id: string): unknown => blocksOf(ydoc).get(id)!.get("attrs");
/** A block's text with everything stored in it. */
function storedContent({ ydoc }: Side, id: string): Inline[] {
  const { text, token } = readTextPlace(blocksOf(ydoc).get(id)!)!;
  const segments = SegmentedText.from(textsOf(ydoc).get(text)!.toDelta());
  return segmentInlines([...segments.all()].find((segment) => segment.boundary?.token === token)!);
}
const textOf = (block: Block | undefined | null): string => (block?.content ?? []).map((inline) => ("text" in inline ? inline.text : "?")).join("");
const code = (id: string): Operation => ({ type: "set_block", blockId: id, blockType: "code_block", attrs: {} });
const caret = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

describe("an item whose list became another kind (#748)", () => {
  const list: Block[] = [{ id: "L", type: "bullet_list", children: [item("a")] }];
  const toTasks: Operation[] = [
    { type: "set_block", blockId: "L", blockType: "task_list", attrs: {} },
    { type: "set_block", blockId: "a", blockType: "task_item", attrs: { checked: false } },
  ];
  /** A turns the list into tasks while B adds a list item. */
  function clash(): [Side, Side] {
    const both = sides(list);
    both[0].apply(...toTasks);
    both[1].apply({ type: "insert_block", parentId: "L", index: 1, block: item("n") });
    sync(both);
    return both;
  }

  it("shows as the list's kind of item, in both editors, and is stored as it was", () => {
    const both = clash();
    expect(readDoc(both[0].ydoc).blocks).toMatchObject([{ type: "task_list", children: [{ id: "a", type: "task_item" }, { id: "n", type: "task_item", children: [{ content: [{ text: "n" }] }] }] }]);
    expect(storedType(both[0], "n")).toBe("list_item");
  });

  it("stores only what someone changes in it", () => {
    const both = clash();
    both[0].apply({ type: "insert_inline", blockId: "pn", offset: 1, inlines: [{ text: "ew" }] });
    expect([storedType(both[0], "n"), storedAttrs(both[0], "n")]).toEqual(["list_item", {}]);
    both[0].apply({ type: "set_block", blockId: "n", attrs: { checked: true } });
    expect([storedType(both[0], "n"), storedAttrs(both[0], "n")]).toEqual(["list_item", { checked: true }]);
    expect(findBlock(sync(both) && both[1].editor.doc, "n")).toMatchObject({ type: "task_item", attrs: { checked: true } });
    // Undoing the tick doesn't store the type either.
    expect(both[0].run("undo")).toBe(true);
    expect(storedType(both[0], "n")).toBe("list_item");
    sync(both);
    // Choosing a type does.
    both[0].apply({ type: "move_block", blockId: "n", parentId: null, index: 0 }, { type: "set_block", blockId: "n", blockType: "blockquote", attrs: {} });
    expect(storedType(both[0], "n")).toBe("blockquote");
    sync(both);
  });

  it("keeps attrs its shown type can't have, and shows them when the list changes back", () => {
    const both = sides([{ id: "L", type: "task_list", children: [{ ...item("a", "task_item"), attrs: { checked: true } }, { ...item("b", "task_item"), attrs: { checked: true } }] }]);
    // A makes it a bullet list, while B adds a ticked task.
    both[0].apply({ type: "set_block", blockId: "L", blockType: "bullet_list", attrs: {} }, ...["a", "b"].map((id): Operation => ({ type: "set_block", blockId: id, blockType: "list_item", attrs: {} })));
    both[1].apply({ type: "insert_block", parentId: "L", index: 2, block: { ...item("n", "task_item"), attrs: { checked: true } } });
    expect(sync(both)[0]!.children![2]).toEqual({ ...item("n") });
    both[1].apply({ type: "set_block", blockId: "L", blockType: "task_list", attrs: {} }, ...["a", "b", "n"].map((id): Operation => ({ type: "set_block", blockId: id, blockType: "task_item", attrs: {} })));
    sync(both);
    const again = sides([{ id: "L", type: "task_list", children: [item("a", "task_item")] }]);
    again[0].apply({ type: "set_block", blockId: "L", blockType: "bullet_list", attrs: {} }, { type: "set_block", blockId: "a", blockType: "list_item", attrs: {} });
    again[1].apply({ type: "insert_block", parentId: "L", index: 1, block: { ...item("n", "task_item"), attrs: { checked: true } } });
    sync(again);
    // Only the list's stored type changes back, as from a peer.
    blocksOf(again[0].ydoc).get("L")!.set("type", "task_list");
    expect(sync(again)[0]!.children![1]).toMatchObject({ type: "task_item", attrs: { checked: true } });
  });

  it("a list removed while its type waits comes back with a type, whatever mix of items it holds", () => {
    // B shows L with no type: its new one waits, and its items are of two kinds.
    const [a, b] = sides([{ id: "L", type: "bullet_list", children: [item("a"), item("c")] }, paragraph("y", { text: "end" })], defaultSchemaSpec);
    a.apply({ type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "x" }] });
    const typed = Y.encodeStateVector(a.ydoc);
    blocksOf(b.ydoc).get("c")!.set("type", "task_item");
    b.ydoc.transact(() => blocksOf(b.ydoc).get("L")!.delete("type"), fromPeer);
    blocksOf(a.ydoc).get("L")!.set("type", "ordered_list");
    Y.applyUpdate(b.ydoc, Y.encodeStateAsUpdate(a.ydoc, typed), fromPeer);
    expect(findBlock(b.editor.doc, "L")!.type).toBe("");
    b.apply({ type: "remove_block", blockId: "L" });
    expect(b.run("undo")).toBe(true);
    expect(storedType(b, "L")).not.toBe("");
    const [list] = sync([a, b], defaultSchemaSpec);
    expect(list!.type).toMatch(/_list$/);
    expect(list!.children).toHaveLength(2);
  });

  it("comes back in its stored form when its removal is undone", () => {
    const both = clash();
    both[0].apply({ type: "remove_block", blockId: "n" });
    expect(both[0].run("undo")).toBe(true);
    expect(storedType(both[0], "n")).toBe("list_item");
    expect(sync(both)[0]!.children).toHaveLength(2);
  });

  it("two people who turn one list into different kinds, and one who moves an item into it, all see one list", () => {
    const both = sides([...list, { id: "T", type: "task_list", children: [item("t", "task_item"), item("u", "task_item")] }]);
    both[0].apply(...toTasks);
    both[1].apply({ type: "set_block", blockId: "L", blockType: "ordered_list", attrs: { start: 1 } }, { type: "move_block", blockId: "t", parentId: "L", index: 0 }, { type: "set_block", blockId: "t", blockType: "list_item", attrs: {} });
    const [first] = sync(both);
    expect(new Set(first!.children!.map((child) => child.type)).size).toBe(1);
    expect(first!.children).toHaveLength(2);
  });
});

describe("text a code block can't have (#753)", () => {
  const bold: Operation = { type: "add_mark", blockId: "x", from: 0, to: 3, mark: { type: "bold" } };
  const lineBreak: Operation = { type: "insert_inline", blockId: "x", offset: 3, inlines: [{ type: "hard_break" }] };
  /** A turns "one two" into code while B makes `ops`. */
  function clash(...ops: Operation[]): [Side, Side] {
    const both = sides([paragraph("x", { text: "one two" }), paragraph("y", { text: "end" })]);
    both[0].apply(code("x"));
    both[1].apply(...ops);
    sync(both);
    return both;
  }

  it("shows as plain text, and its formatting comes back with the paragraph", () => {
    const both = clash(bold, lineBreak, { type: "insert_inline", blockId: "x", offset: 0, inlines: [mention("Ada")] });
    expect(findBlock(both[0].editor.doc, "x")).toEqual({ id: "x", type: "code_block", content: [{ text: "@Adaone\n two" }] });
    const stored = storedContent(both[0], "x");
    expect(stored).toEqual([mention("Ada"), { text: "one", marks: [{ type: "bold" }] }, { type: "hard_break" }, { text: " two" }]);
    both[1].run("setBlockType", { type: "paragraph" }, caret("x", 0));
    expect(sync(both)[0]).toEqual(paragraph("x", ...stored));
  });

  it("keeps hidden formatting through typing, splitting, joining and removing the block", () => {
    const both = clash({ ...bold, to: 7 }, lineBreak);
    const [a] = both;
    // "one\n two": typing before, in and after the line break.
    a.apply({ type: "insert_inline", blockId: "x", offset: 4, inlines: [{ text: "!" }] });
    a.apply({ type: "insert_inline", blockId: "x", offset: 9, inlines: [{ text: "?" }] });
    expect(textOf(sync(both)[0])).toBe("one\n! two?");
    const stored = storedContent(a, "x");
    expect(stored.filter((inline) => !("text" in inline))).toEqual([{ type: "hard_break" }]);
    a.apply({ type: "remove_block", blockId: "x" });
    expect(a.run("undo")).toBe(true);
    expect(storedContent(a, "x")).toEqual(stored);
    sync(both);
    a.apply({ type: "split_block", blockId: "x", offset: 5, newBlockId: "x2" });
    expect(sync(both).map(textOf)).toEqual(["one\n!", " two?", "end"]);
    expect([...storedContent(a, "x"), ...storedContent(a, "x2")].map((inline) => inline.marks?.length ?? 0)).toEqual([1, 0, 0, 1, 0]);
    a.apply({ type: "merge_block", blockId: "x2", intoBlockId: "x" });
    expect(textOf(sync(both)[0])).toBe("one\n! two?");
    expect(storedContent(a, "x")).toEqual(stored);
    // Text joined into a paragraph shows its formatting there.
    a.apply({ type: "merge_block", blockId: "x", intoBlockId: "y" });
    expect(sync(both)).toHaveLength(1);
    expect(findBlock(a.editor.doc, "y")!.content).toEqual([{ text: "end" }, ...stored]);
  });

  it("types in the right place in both halves of a split block", () => {
    const both = clash({ type: "insert_inline", blockId: "x", offset: 3, inlines: [mention("Ada"), { text: "-" }, mention("Bob")] });
    const [a] = both;
    // "one@Ada-@Bob two"
    a.apply({ type: "split_block", blockId: "x", offset: 7, newBlockId: "x2" });
    a.apply({ type: "insert_inline", blockId: "x", offset: 7, inlines: [{ text: " and more" }] });
    a.apply({ type: "insert_inline", blockId: "x", offset: 15, inlines: [{ text: "!" }] });
    a.apply({ type: "insert_inline", blockId: "x2", offset: 5, inlines: [{ text: "?" }] });
    expect(sync(both).map(textOf)).toEqual(["one@Ada and mor!e", "-@Bob? two", "end"]);
  });

  it("makes a mention plain text only when someone edits inside it", () => {
    const both = clash({ type: "insert_inline", blockId: "x", offset: 3, inlines: [mention("Ada")] });
    const [a] = both;
    // "one@Ada two"
    a.apply({ type: "remove_inline", blockId: "x", offset: 0, length: 3 });
    expect(storedContent(a, "x")[0]).toEqual(mention("Ada"));
    a.apply({ type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "-" }] });
    expect(storedContent(a, "x")).toEqual([{ text: "@A-da two" }]);
    expect(textOf(sync(both)[0])).toBe("@A-da two");
    a.apply({ type: "remove_inline", blockId: "x", offset: 1, length: 5 });
    expect(textOf(sync(both)[0])).toBe("@two");
  });

  it("removes a mention whole, or the part someone selects", () => {
    const both = clash({ type: "insert_inline", blockId: "x", offset: 3, inlines: [mention("Ada")] });
    both[0].apply({ type: "remove_inline", blockId: "x", offset: 5, length: 3 });
    expect(textOf(sync(both)[0])).toBe("one@Atwo");
    const again = clash({ type: "insert_inline", blockId: "x", offset: 3, inlines: [mention("Ada")] });
    again[0].apply({ type: "remove_inline", blockId: "x", offset: 3, length: 4 });
    expect(storedContent(again[0], "x")).toEqual([{ text: "one two" }]);
    sync(again);
  });

  it("a comment, which code can have, stays and can be added over a line break", () => {
    const comment = { type: "comment", attrs: { thread: "t" } };
    const both = clash(lineBreak, { type: "add_mark", blockId: "x", from: 0, to: 4, mark: comment });
    expect(findBlock(both[1].editor.doc, "x")!.content).toEqual([{ text: "one\n", marks: [comment] }, { text: " two" }]);
    both[1].apply({ type: "add_mark", blockId: "x", from: 2, to: 6, mark: { type: "comment", attrs: { thread: "s" } } });
    sync(both);
  });

  it("bold that arrives after the block became code is hidden too, and its author can undo it", () => {
    const both = clash(bold);
    const [a, b] = both;
    expect(findBlock(b.editor.doc, "x")!.content).toEqual([{ text: "one two" }]);
    expect(b.run("undo")).toBe(true);
    expect(storedContent(b, "x")).toEqual([{ text: "one two" }]);
    sync(both);
  });

  it("someone who added a line break can't undo that once it shows as text, and nobody's text changes; the steps around it still undo", () => {
    const both = sides([paragraph("x", { text: "one two" }), paragraph("y", { text: "end" })]);
    const [a, b] = both;
    b.apply({ type: "insert_inline", blockId: "y", offset: 3, inlines: [{ text: " earlier" }] });
    b.editor.run("closeHistoryGroup" as "undo");
    b.apply(lineBreak);
    a.apply(code("x"));
    sync(both);
    a.apply({ type: "insert_inline", blockId: "x", offset: 4, inlines: [{ text: "A" }] });
    sync(both);
    b.apply({ type: "insert_inline", blockId: "x", offset: 9, inlines: [{ text: " later" }] });
    expect(textOf(sync(both)[0])).toBe("one\nA two later");
    expect(b.run("undo")).toBe(true);
    expect(textOf(sync(both)[0])).toBe("one\nA two");
    // The line break's own step.
    b.run("undo");
    expect(textOf(sync(both)[0])).toBe("one\nA two");
    // The one before it.
    while (textOf(findBlock(b.editor.doc, "y")) !== "end" && b.run("undo"));
    expect(sync(both).map(textOf)).toEqual(["one\nA two", "end"]);
    expect(storedContent(b, "x").some((inline) => "type" in inline && inline.type === "hard_break")).toBe(true);
  });

  describe("a step whose undo the block can't have any more doesn't block the ones before it", () => {
    const linked = (href: string): Inline => ({ text: "one", marks: [{ type: "link", attrs: { href } }] });
    const cases: [string, Inline[], Operation[]][] = [
      ["bold text marked as inline code", [{ text: "one", marks: [{ type: "bold" }] }, { text: " two" }], [{ type: "remove_mark", blockId: "x", from: 0, to: 3, markType: "bold" }, { type: "add_mark", blockId: "x", from: 0, to: 3, mark: { type: "code" } }]],
      ["a link's address changed", [linked("https://a.example"), { text: " two" }], [{ type: "add_mark", blockId: "x", from: 0, to: 3, mark: { type: "link", attrs: { href: "https://b.example" } } }]],
      ["bold removed", [{ text: "one", marks: [{ type: "bold" }] }, { text: " two" }], [{ type: "remove_mark", blockId: "x", from: 0, to: 3, markType: "bold" }]],
      ["bold text deleted", [{ text: "one", marks: [{ type: "bold" }] }, { text: " two" }], [{ type: "remove_inline", blockId: "x", offset: 0, length: 3 }]],
      ["a line break deleted", [{ text: "one" }, { type: "hard_break" }, { text: " two" }], [{ type: "remove_inline", blockId: "x", offset: 3, length: 1 }]],
    ];
    for (const [name, content, ops] of cases) {
      it(name, () => {
        const both = sides([paragraph("x", ...content), paragraph("y", { text: "end" })]);
        const [a, b] = both;
        b.apply({ type: "insert_inline", blockId: "y", offset: 3, inlines: [{ text: "!" }] });
        b.apply(...ops);
        expect(a.run("setBlockType", { type: "code_block" }, caret("x", 0))).toBe(true);
        const shown = textOf(sync(both)[0]);
        b.run("undo");
        expect(textOf(sync(both)[0])).toHaveLength(shown.length);
        expect(b.run("undo")).toBe(true);
        expect(sync(both).map(textOf)).toEqual([shown, "end"]);
        expect(b.editor.can("undo")).toBe(false);
      });
    }

    it("an edit in a block that shows with no type now", () => {
      const both = sides([paragraph("y", { text: "end" }), { id: "k", type: "blockquote", children: [paragraph("q", { text: "in" })] }]);
      const [a, b] = both;
      b.apply({ type: "insert_inline", blockId: "y", offset: 3, inlines: [{ text: "!" }] });
      b.apply({ type: "insert_inline", blockId: "q", offset: 2, inlines: [{ text: "?" }] });
      blocksOf(a.ydoc).get("k")!.set("type", "table_row");
      sync(both);
      b.run("undo");
      expect(b.run("undo")).toBe(true);
      expect(findBlock({ blocks: sync(both) }, "y")!.content).toEqual([{ text: "end" }]);
    });
  });

  it("keeps a caret beside a line break or a mention in place as it becomes text and back", () => {
    for (const [atom, text] of [[{ type: "hard_break" }, "\n"], [mention("Ada"), "@Ada"]] as const) {
      // Before the atom, after it, and at the end of "one|atom|two".
      for (const [offset, shown] of [[3, 3], [4, 3 + text.length], [7, 6 + text.length]] as const) {
        const both = sides([paragraph("x", { text: "one" }, atom, { text: "two" })]);
        const [a, b] = both;
        const caretOf = (): unknown => (b.editor.selection as Extract<Selection, { kind: "text" }>).head;
        b.editor.apply({ ops: [], actor: b.editor.actor, selectionAfter: caret("x", offset) });
        blocksOf(a.ydoc).get("x")!.set("type", "code_block");
        expect(textOf(sync(both)[0])).toBe(`one${text}two`);
        expect(caretOf(), `${text} from ${offset}`).toEqual({ blockId: "x", offset: shown });
        blocksOf(a.ydoc).get("x")!.set("type", "paragraph");
        expect(sync(both)[0]).toEqual(paragraph("x", { text: "one" }, atom, { text: "two" }));
        expect(caretOf(), `back from ${offset}`).toEqual({ blockId: "x", offset });
      }
    }
  });

  it("keeps someone's caret in place when someone else edits inside a mention's name", () => {
    // "one@Ada Lo two"; the caret's text around it says where it should be afterwards.
    const comment = { type: "comment", attrs: { thread: "t" } };
    const edits: [string, Operation, (offset: number) => number][] = [
      ["typing", { type: "insert_inline", blockId: "x", offset: 6, inlines: [{ text: "ZZ" }] }, (at) => (at <= 6 ? at : at + 2)],
      ["deleting", { type: "remove_inline", blockId: "x", offset: 5, length: 2 }, (at) => (at <= 5 ? at : Math.max(5, at - 2))],
      ["deleting from before the name", { type: "remove_inline", blockId: "x", offset: 1, length: 5 }, (at) => (at <= 1 ? at : Math.max(1, at - 5))],
      ["deleting past the name", { type: "remove_inline", blockId: "x", offset: 6, length: 6 }, (at) => (at <= 6 ? at : Math.max(6, at - 6))],
      // The tail goes to a new block, and a caret in it goes along.
      ["splitting", { type: "split_block", blockId: "x", offset: 6, newBlockId: "n" }, (at) => (at <= 6 ? at : at - 6)],
      ["commenting", { type: "add_mark", blockId: "x", from: 5, to: 7, mark: comment }, (at) => at],
    ];
    for (const [name, edit, moved] of edits) {
      for (let offset = 0; offset <= 14; offset++) {
        const both = clash({ type: "insert_inline", blockId: "x", offset: 3, inlines: [mention("Ada Lo")] });
        const [a, b] = both;
        b.editor.apply({ ops: [], actor: b.editor.actor, selectionAfter: caret("x", offset) });
        a.apply(edit);
        sync(both);
        const { offset: found } = (b.editor.selection as Extract<Selection, { kind: "text" }>).head;
        // The part of the name in the new block is new there.
        if (name === "splitting" && offset > 3 && offset < 10) continue;
        // Text typed exactly at the caret can go on either side of it, as anywhere.
        const expected = name === "typing" && offset === 6 ? [6, 8] : [moved(offset)];
        expect(expected, `${name}, from ${offset}`).toContain(found);
      }
    }
  });

  it("presence finds the same place in both editors, whatever form each side of it is stored in", () => {
    const both = clash({ type: "insert_inline", blockId: "x", offset: 3, inlines: [mention("Ada")] });
    const bindings = both.map(({ ydoc }) => bindYDoc(ydoc, { onRemoteTransaction: () => {} }));
    // "one@Ada two": outside the mention every place maps to itself, inside it to one of its ends.
    for (let offset = 0; offset <= 11; offset++) {
      const found = bindings[1]!.resolveAnchor(bindings[0]!.anchorPoint({ blockId: "x", offset }) as never) as { offset: number } | null;
      expect(found).not.toBeNull();
      if (offset <= 3 || offset >= 7) expect(found!.offset).toBe(offset);
      else expect([3, 7]).toContain(found!.offset);
    }
    for (const binding of bindings) binding.destroy();
  });
});

describe("someone else joins blocks whose text shows in another form (#730)", () => {
  const br: Inline = { type: "hard_break" };
  /** Paragraphs that A turned into code while B put something in them that code can't have. */
  function codeWith(first: Inline[], second: Inline[]): [Side, Side] {
    const both = sides([paragraph("x", { text: "ab" }), paragraph("y", { text: "cdef" }), paragraph("z", { text: "end" })]);
    both[0].apply(code("x"), code("y"));
    both[1].apply({ type: "insert_inline", blockId: "x", offset: 1, inlines: first }, { type: "insert_inline", blockId: "y", offset: 1, inlines: second });
    sync(both);
    return both;
  }
  const point = ({ editor }: Side): unknown => (editor.selection.kind === "text" ? editor.selection.head : undefined);
  const join: Operation = { type: "merge_block", blockId: "y", intoBlockId: "x" };

  it.each([
    { what: "line breaks in both", first: [br, { text: "-" }, br], second: [br, { text: "+" }, br], shows: "a\n-\nbc\n+\ndef" },
    { what: "a mention in both", first: [mention("Ada")], second: [mention("Bo")], shows: "a@Adabc@Bodef" },
    { what: "a line break in the first", first: [br], second: [{ text: "+" }], shows: "a\nbc+def" },
    { what: "a line break in the second", first: [{ text: "-" }], second: [br], shows: "a-bc\ndef" },
    { what: "bold in the second", first: [br], second: [{ text: "+", marks: [{ type: "bold" }] }], shows: "a\nbc+def" },
  ] as { what: string; first: Inline[]; second: Inline[]; shows: string }[])("with $what: the text stays as it is shown, and edits after it land where they are made", ({ first, second, shows }) => {
    const both = codeWith(first, second);
    const [a, b] = both;
    const content = [...storedContent(a, "x"), ...storedContent(a, "y")];
    b.apply(join);
    expect(textOf(sync(both)[0])).toBe(shows);
    expect(storedContent(a, "x").map((inline) => ("text" in inline ? inline.text : inline.type)).join("")).toBe(content.map((inline) => ("text" in inline ? inline.text : inline.type)).join(""));
    // Every place in the text still means the same to both of them, for either one's edit.
    for (const [from, letter] of [[a, "1"], [b, "2"]] as const) {
      for (const beside of ["c", "f"]) {
        from.apply({ type: "insert_inline", blockId: "x", offset: textOf(from.editor.doc.blocks[0]).indexOf(beside), inlines: [{ text: letter }] });
        shows = shows.replace(beside, `${letter}${beside}`);
        expect(textOf(sync(both)[0])).toBe(shows);
      }
    }
  });

  it("a caret at every place in either block stays in the text", () => {
    for (const [blockId, length] of [["x", 5], ["y", 8]] as const) {
      for (let offset = 0; offset <= length; offset++) {
        const both = codeWith([br, { text: "-" }, br], [mention("Bo"), { text: "+" }]);
        both[0].editor.apply({ ops: [], actor: both[0].editor.actor, selectionAfter: caret(blockId, offset) });
        expect(point(both[0])).toEqual({ blockId, offset });
        both[1].apply(join);
        sync(both);
        const start = blockId === "x" ? 0 : "a\n-\nb".length;
        expect(point(both[0])).toEqual({ blockId: "x", offset: start + offset });
      }
    }
  });

  it("a caret and a pending undo in the second block follow its text", () => {
    const both = codeWith([br], [br]);
    const [a, b] = both;
    a.run("insertText", { text: "new" }, caret("y", 4));
    sync(both);
    expect(textOf(findBlock(a.editor.doc, "y"))).toBe("c\ndenewf");
    a.editor.apply({ ops: [], actor: a.editor.actor, selectionAfter: caret("y", 6), addToHistory: false });
    b.apply(join);
    expect(textOf(sync(both)[0])).toBe("a\nbc\ndenewf");
    expect(point(a)).toEqual({ blockId: "x", offset: 9 });
    expect(a.run("undo")).toBe(true);
    expect(textOf(sync(both)[0])).toBe("a\nbc\ndef");
    expect(a.run("redo")).toBe(true);
    expect(textOf(sync(both)[0])).toBe("a\nbc\ndenewf");
  });

  it("a join and an Enter further on, in one update", () => {
    const both = codeWith([br], [mention("Bo")]);
    const [a, b] = both;
    a.editor.apply({ ops: [], actor: a.editor.actor, selectionAfter: caret("y", 6), addToHistory: false });
    b.apply(join);
    b.apply({ type: "split_block", blockId: "x", offset: "a\nbc@Bod".length, newBlockId: "n" });
    expect(sync(both).slice(0, 2).map(textOf)).toEqual(["a\nbc@Bod", "ef"]);
    expect(point(a)).toEqual({ blockId: "n", offset: 1 });
  });

  it("a block that is a paragraph again for one person, and then one shown as code, join a code block in one update", () => {
    const both = sides(["x", "p", "y"].map((id) => paragraph(id, { text: `${id}1` })));
    both[0].apply(code("x"), code("p"), code("y"));
    both[1].apply(...["p", "y"].map((blockId): Operation => ({ type: "insert_inline", blockId, offset: 1, inlines: [br] })));
    sync(both);
    // A shows the line break in "p" as stored now, and the one in "y" as text; B joins both as code.
    both[0].apply({ type: "set_block", blockId: "p", blockType: "paragraph", attrs: {} });
    for (const id of ["p", "y"]) expect(both[1].run("joinBackward", undefined, caret(id, 0))).toBe(true);
    expect(sync(both).map(textOf)).toEqual(["x1p\n1y\n1"]);
  });

  it("blocks shown differently join too: code into a paragraph and a paragraph into code", () => {
    for (const isCodeFirst of [true, false]) {
      const both = sides([paragraph("x", { text: "ab" }), paragraph("y", { text: "cdef" })]);
      both[0].apply(code(isCodeFirst ? "x" : "y"));
      both[1].apply(...["x", "y"].map((blockId): Operation => ({ type: "insert_inline", blockId, offset: 1, inlines: [br, { text: "+", marks: [{ type: "bold" }] }] })));
      sync(both);
      both[0].editor.apply({ ops: [], actor: both[0].editor.actor, selectionAfter: caret("x", 1), addToHistory: false });
      expect(both[1].run("joinBackward", undefined, caret("y", 0))).toBe(true);
      const [joined] = sync(both);
      expect(textOf(joined)).toBe(isCodeFirst ? "a\n+bc\n+def" : "a?+bc?+def");
      expect(point(both[0])).toEqual({ blockId: "x", offset: 1 });
    }
  });
});

describe("blocks the schema doesn't allow, from any peer", () => {
  const stored = (ydoc: Y.Doc, id: string): Y.Map<unknown> => blocksOf(ydoc).get(id)!;

  it("opening and watching writes nothing", () => {
    const [a, b] = sides([{ id: "L", type: "bullet_list", children: [item("a")] }, paragraph("x", { text: "one", marks: [{ type: "bold" }] }, { type: "hard_break" })]);
    a.ydoc.transact(() => {
      stored(a.ydoc, "L").set("type", "task_list");
      stored(a.ydoc, "x").set("type", "code_block");
    });
    let written = 0;
    b.ydoc.on("update", (_update: Uint8Array, origin: unknown) => void (origin === fromPeer || written++));
    sync([a, b]);
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, Y.encodeStateAsUpdate(a.ydoc));
    fresh.on("update", () => void written++);
    const editor = createEditor({ doc: readDoc(fresh) });
    bindEditor(fresh, editor);
    expect(editor.doc).toEqual(b.editor.doc);
    expect(written).toBe(0);
    expect(Y.encodeStateVector(b.ydoc)).toEqual(Y.encodeStateVector(a.ydoc));
  });

  it("shows a block nothing can stand in for, or invalid by itself, with no type", () => {
    const both = sides([
      paragraph("p", { text: "text" }),
      { id: "i", type: "image", attrs: { src: "a.png" } },
      { id: "k", type: "blockquote", children: [paragraph("q", { text: "in" })] },
      { id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "title" }] },
    ]);
    const { ydoc } = both[0];
    ydoc.transact(() => {
      stored(ydoc, "i").set("attrs", { alt: "no source" });
      stored(ydoc, "k").set("type", "table_row");
      // A paragraph that comes with no kind: what its type is.
      const bare = new Y.Map<unknown>();
      for (const [key, value] of stored(ydoc, "p").entries()) if (key !== "kind" && key !== "text" && key !== "boundary") bare.set(key, value);
      blocksOf(ydoc).set("n", bare);
      stored(ydoc, "h").set("attrs", { level: "big" });
    });
    const blocks = sync(both);
    expect(blocks.filter(({ id }) => id !== "p").map(({ id, type }) => [id, type])).toEqual([["n", "paragraph"], ["i", ""], ["k", ""], ["h", "heading"]]);
    expect(findBlock({ blocks }, "i")!.attrs).toEqual({ alt: "no source" });
    expect(findBlock({ blocks }, "k")!.children).toMatchObject([{ content: [{ text: "in" }] }]);
    // Whole again once it is valid.
    stored(ydoc, "i").set("attrs", { src: "b.png" });
    expect(findBlock({ blocks: sync(both) }, "i")).toMatchObject({ type: "image", attrs: { src: "b.png" } });
  });

  it("shows a custom inline item as its name, and leaves one this schema doesn't know as it is", () => {
    const schema: SchemaSpec = { ...defaultSchemaSpec, atoms: { ...defaultSchemaSpec.atoms, sticker: {} } };
    const both = sides([paragraph("x", { text: "a" }, { type: "sticker", attrs: { name: "star" } } as Inline, { text: "b" })], schema);
    stored(both[0].ydoc, "x").set("type", "code_block");
    expect(sync(both, schema)[0]!.content).toEqual([{ text: "a[sticker]b" }]);
    // For a schema that doesn't know it, it isn't refused, so nothing stands in for it.
    expect(readDoc(both[0].ydoc).blocks[0]!.content).toEqual([{ text: "a" }, { type: "sticker", attrs: { name: "star" } }, { text: "b" }]);
  });
});
