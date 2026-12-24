// What is stored about a removed container, and what that does and doesn't show (#775).
// The histories are in moved-into-removed.test.ts.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Block, Doc, Editor, Operation } from "@molat/engine";
import { bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf } from "../src/layout.ts";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";
import { Pair } from "./support/editor-pair.ts";
import { paragraph, Session, shown, textOf } from "./support/session.ts";

const counted = await loadCounted(() => import("../src/index.ts"));

const quote = (id: string, ...children: Block[]): Block => ({ id, type: "blockquote", children });
const listen = { onRemoteTransaction: () => {} };

type Shape = string | { [id: string]: Shape[] };
const shapeOf = (block: Block): Shape => (block.children === undefined ? block.id : { [block.id]: block.children.map(shapeOf) });
const shape = (doc: Doc): Shape[] => doc.blocks.map(shapeOf);

/** Two people: one removes `target`, the other does `ops` at the same time. Then both have everything. */
function whileRemoved(blocks: Block[], target: string, ops: Parameters<Session["people"][number]["editor"]["apply"]>[0]["ops"]): Session {
  const session = new Session(2, blocks);
  const [remover, other] = [session.people[0]!.editor, session.people[1]!.editor];
  remover.apply({ ops: [{ type: "remove_block", blockId: target }], actor: remover.actor });
  other.apply({ ops, actor: other.actor });
  session.sync();
  for (const { editor, ydoc } of session.people) {
    expect(editor.doc).toEqual(session.people[0]!.editor.doc);
    expect(editor.doc).toEqual(readDoc(ydoc));
  }
  return session;
}

/** A top-level quote q with one paragraph, and x after it, with fields of q's entry set as a peer could. */
function stored(fields: Record<string, unknown>, of = "q"): Y.Doc {
  const ydoc = new Y.Doc();
  const binding = bindYDoc(ydoc, listen);
  binding.applyOperations([quote("q", paragraph("a", "A")), paragraph("x", "X")].map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  binding.destroy();
  const entry = blocksOf(ydoc).get(of)!;
  ydoc.transact(() => {
    for (const [name, value] of Object.entries(fields)) entry.set(name, value);
  });
  return ydoc;
}

describe("a block put into a container someone else removes", () => {
  it("goes to the nearest block around it that takes it", () => {
    const { people } = whileRemoved([quote("out", paragraph("b", "B"), quote("in", paragraph("a", "A")), paragraph("c", "C")), paragraph("x", "X")], "in", [{ type: "move_block", blockId: "x", parentId: "in", index: 0 }]);
    expect(shape(people[0]!.editor.doc)).toEqual([{ out: ["b", "x", "c"] }]);
  });

  it.each([[0, 1], [1, 0]])("keeps text that the remover joined across the container while someone split a block in it (person %i removes)", (remover, other) => {
    const session = new Session(2, [paragraph("a", "one"), quote("q", paragraph("x", "quoted")), paragraph("b", "two")]);
    session.remove(remover, "q");
    session.join(remover, "b");
    session.edit(other, { type: "split_block", blockId: "x", offset: 3, newBlockId: "n" });
    session.sync();
    expect(shown(session.blocks(0))).toEqual(["a:one", "n:two"]);
  });

  it("stays where the container was when it was joined and split in there, also for someone who can write", () => {
    const pair = new Pair([paragraph("a", "one"), quote("q", paragraph("x", "quoted")), paragraph("b", "two")]);
    const [remover, other] = [pair.sides[0].editor, pair.sides[1].editor];
    remover.apply({ ops: [{ type: "remove_block", blockId: "q" }], actor: remover.actor });
    other.apply({ ops: [{ type: "merge_block", blockId: "b", intoBlockId: "x" }], actor: other.actor });
    other.apply({ ops: [{ type: "split_block", blockId: "x", offset: 6, newBlockId: "n" }], actor: other.actor });
    pair.settle();
    pair.expectEditorsMatch();
    for (const { editor } of pair.sides) expect(shown(editor.doc.blocks)).toEqual(["a:one", "n:two"]);
  });

  it("stays hidden when nothing is in it", () => {
    const { people } = whileRemoved([quote("q", paragraph("a", "A")), paragraph("x", "X")], "q", [{ type: "insert_block", parentId: "q", index: 0, block: { id: "new", type: "paragraph", content: [] } }]);
    expect(shape(people[0]!.editor.doc)).toEqual(["x"]);
  });

  it("stays shown once it was edited there, also without its text", () => {
    const session = whileRemoved([quote("q", paragraph("a", "A")), paragraph("x", "X"), paragraph("y", "Y")], "q", [{ type: "move_block", blockId: "x", parentId: "q", index: 0 }]);
    const { editor } = session.people[0]!;
    editor.apply({ ops: [{ type: "remove_inline", blockId: "x", offset: 0, length: 1, removed: [{ text: "X" }] }], actor: editor.actor });
    session.sync();
    for (const person of session.people) expect(shape(person.editor.doc)).toEqual(["x", "y"]);
    expect(shape(readDoc(session.people[1]!.ydoc))).toEqual(["x", "y"]);
  });

  it("is shown without anyone writing", () => {
    const session = whileRemoved([quote("q", paragraph("a", "A")), paragraph("x", "X")], "q", [{ type: "move_block", blockId: "x", parentId: "q", index: 0 }]);
    const { ydoc } = session.people[0]!;
    const before = Y.encodeStateAsUpdate(ydoc);
    const opened = new Y.Doc();
    Y.applyUpdate(opened, before);
    let writes = 0;
    opened.on("update", () => writes++);
    const binding = bindYDoc(opened, listen);
    readDoc(opened);
    binding.destroy();
    expect(writes).toBe(0);
    expect(session.people.every((person) => Y.encodeStateVector(person.ydoc).length === Y.encodeStateVector(ydoc).length)).toBe(true);
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
  });
});

describe("a stored `removed`", () => {
  it.each([false, null, "true", 1, { removed: true }, [true]])("that is %j is ignored", (removed) => {
    const ydoc = stored({ removed });
    expect(shape(readDoc(ydoc))).toEqual([{ q: ["a"] }, "x"]);
    const seen: unknown[] = [];
    bindYDoc(ydoc, { onRemoteTransaction: (transaction) => seen.push(transaction) }).destroy();
    expect(seen).toEqual([]);
  });

  it("on a text block is ignored", () => {
    expect(shape(readDoc(stored({ removed: true }, "x")))).toEqual([{ q: ["a"] }, "x"]);
  });

  it("set by a peer leaves the text in the container shown, live as on opening", () => {
    const session = new Session(2, [quote("q", paragraph("a", "A")), paragraph("x", "X")]);
    blocksOf(session.people[0]!.ydoc).get("q")!.set("removed", true);
    session.sync();
    for (const { editor, ydoc } of session.people) {
      expect(shape(readDoc(ydoc))).toEqual(["a", "x"]);
      if (ydoc !== session.people[0]!.ydoc) expect(editor.doc).toEqual(readDoc(ydoc));
    }
  });

  it("on containers stored under each other never hides or repeats text, nor fails", () => {
    const ydoc = stored({ removed: true, parent: "q2" });
    blocksOf(ydoc).set("q2", new Y.Map(Object.entries({ type: "blockquote", kind: "container", parent: "q", order: "a0", removed: true })));
    expect(shape(readDoc(ydoc)).sort()).toEqual(["a", "x"]);
    bindYDoc(ydoc, listen).destroy();
  });

  it("leaves a document stored before it as it was: what is under a deleted container stays hidden", () => {
    const ydoc = stored({});
    blocksOf(ydoc).delete("q");
    expect(shape(readDoc(ydoc))).toEqual(["x"]);
  });
});

/** A document in which `count` quotes were removed, with `strays` of them having a paragraph someone else put there. */
function removedQuotes(count: number, strays: number): Y.Doc {
  const session = new Session(2, [...Array.from({ length: count }, (_, i) => quote(`q${i}`, paragraph(`a${i}`, "A"))), ...Array.from({ length: strays }, (_, i) => paragraph(`x${i}`, `text ${i}`)), paragraph("end", "end")]);
  const [remover, other] = [session.people[0]!.editor, session.people[1]!.editor];
  remover.apply({ ops: Array.from({ length: count }, (_, i) => ({ type: "remove_block" as const, blockId: `q${i}` })), actor: remover.actor });
  if (strays > 0) other.apply({ ops: Array.from({ length: strays }, (_, i) => ({ type: "move_block" as const, blockId: `x${i}`, parentId: `q${i}`, index: 0 })), actor: other.actor });
  session.sync();
  return session.people[0]!.ydoc;
}

describe("moving a list item that someone else's removed list was in (#991)", () => {
  const item = (id: string, ...nested: Block[]): Block => ({ id, type: "list_item", children: [paragraph(`${id}1`, id), ...nested] });
  const task = (id: string): Block => ({ id, type: "task_item", attrs: { checked: false }, children: [paragraph(`${id}1`, id)] });
  /** Each block with its type, lists and quotes with what is in them. */
  const typed = ({ blocks }: Doc): unknown => blocks.map(({ id, type, children }) => (children ? { [`${id} ${type}`]: children.map((child) => `${child.id} ${child.type}`) } : `${id} ${type}`));

  it.each([[0, 1], [1, 0]] as const)("leaves the item beside it in its list (person %i moves)", (mover, remover) => {
    const pair = new Pair([
      { id: "list", type: "bullet_list", children: [item("a", { id: "nested", type: "bullet_list", children: [item("n")] }), item("b")] },
      { id: "tasks", type: "task_list", children: [task("c")] },
    ]);
    const [ann, ben] = [pair.sides[mover].editor, pair.sides[remover].editor];
    // Ann puts b in the list below a, while Ben removes that list: b shows beside a.
    ann.apply({ ops: [{ type: "move_block", blockId: "b", parentId: "nested", index: 1 }], actor: ann.actor });
    ben.apply({ ops: [{ type: "remove_block", blockId: "nested" }], actor: ben.actor });
    pair.settle();
    expect(typed(ann.doc)).toEqual([{ "list bullet_list": ["a list_item", "b list_item"] }, { "tasks task_list": ["c task_item"] }]);
    ann.apply({ ops: [{ type: "move_block", blockId: "a", parentId: "tasks", index: 0 }, { type: "set_block", blockId: "a", blockType: "task_item", attrs: { checked: false } }], actor: ann.actor });
    const expected = [{ "list bullet_list": ["b list_item"] }, { "tasks task_list": ["a task_item", "c task_item"] }];
    expect(typed(ann.doc)).toEqual(expected);
    pair.settle();
    pair.expectEditorsMatch();
    expect(typed(ben.doc)).toEqual(expected);
    expect(ann.run("undo")).toMatchObject({ ok: true });
    pair.settle();
    pair.expectEditorsMatch();
    expect(typed(ben.doc)).toEqual([{ "list bullet_list": ["a list_item", "b list_item"] }, { "tasks task_list": ["c task_item"] }]);
  });

  it("leaves it where it is when the other item is moved within the list", () => {
    const pair = new Pair([{ id: "list", type: "bullet_list", children: [item("a", { id: "nested", type: "bullet_list", children: [item("n")] }), item("b"), item("d")] }]);
    const [ann, ben] = [pair.sides[0].editor, pair.sides[1].editor];
    ann.apply({ ops: [{ type: "move_block", blockId: "b", parentId: "nested", index: 1 }], actor: ann.actor });
    ben.apply({ ops: [{ type: "remove_block", blockId: "nested" }], actor: ben.actor });
    pair.settle();
    ann.apply({ ops: [{ type: "move_block", blockId: "a", parentId: "list", index: 2 }], actor: ann.actor });
    pair.settle();
    pair.expectEditorsMatch();
    expect(typed(ben.doc)).toEqual([{ "list bullet_list": ["b list_item", "d list_item", "a list_item"] }]);
  });
});

describe("many removed containers", () => {
  it("take about 120 bytes each", () => {
    const sizeOf = (blockOf: (i: number) => Block) => {
      const { editor, ydoc } = new Session(1, [...Array.from({ length: 200 }, (_, i) => blockOf(i)), paragraph("end", "end")]).people[0]!;
      editor.apply({ ops: Array.from({ length: 200 }, (_, i) => ({ type: "remove_block" as const, blockId: blockOf(i).id })), actor: editor.actor });
      return Y.encodeStateAsUpdate(ydoc).length;
    };
    const each = (sizeOf((i) => quote(`q${i}`, paragraph(`a${i}`, "A"))) - sizeOf((i) => paragraph(`a${i}`, "A"))) / 200;
    expect(each, `${each} bytes`).toBeLessThan(130);
  });

  it.each([["none of them in use", 0], ["each with a block in it", 1]])("8x as many take about 8x the work to read and to open: %s", (_, share) => {
    const [small, large] = [removedQuotes(100, 100 * share), removedQuotes(800, 800 * share)];
    const read = measureGrowth(() => counted.readDoc(small), () => counted.readDoc(large));
    expect(read.ratio, read.text).toBeLessThan(LINEAR_LIMIT);
    const opened = measureGrowth(() => counted.bindYDoc(small, listen), () => counted.bindYDoc(large, listen));
    expect(opened.ratio, opened.text).toBeLessThan(LINEAR_LIMIT);
  }, 60_000);

  it("a keystroke takes no more work with 8x as many, for who types and for who watches", () => {
    const typed = (count: number) => {
      // An editor of the session watches the same document.
      const binding = counted.bindYDoc(removedQuotes(count, count), listen);
      const type = () => binding.applyOperations([{ type: "insert_inline", blockId: "end", offset: 0, inlines: [{ text: "x" }] }]);
      type();
      return type;
    };
    const growth = measureGrowth(typed(100), typed(800));
    expect(growth.ratio, growth.text).toBeLessThan(2);
  }, 60_000);
});

describe("someone removes part of a container and undoes it while someone else removes the container", () => {
  const item = (id: string, text: string): Block => ({ id, type: "list_item", children: [paragraph(`${id}1`, text)] });
  const row = (id: string, text: string): Block => ({ id, type: "table_row", children: [{ id: `${id}c`, type: "table_cell", attrs: { column: "k" }, children: [paragraph(`${id}1`, text)] }] });
  const containers: [string, Block, string, [string, string]][] = [
    ["quote", quote("q", paragraph("x", "one two"), paragraph("y", "three four")), "x", ["x", "y"]],
    ["list", { id: "q", type: "bullet_list", children: [item("x", "one two"), item("y", "three four")] }, "x", ["x1", "y1"]],
    ["table", { id: "q", type: "table", children: [{ id: "k", type: "table_column" }, row("x", "one two"), row("y", "three four")] }, "x", ["x1", "y1"]],
  ];

  describe.each(containers)("%s", (_, container, line, [first, last]) => {
    const select = (from: number, to: number) => ({ before: { ops: [], selectionAfter: { kind: "text" as const, anchor: { blockId: first, offset: from }, head: { blockId: last, offset: to } } } });
    it.each<[string, (editor: Editor) => void]>([
      ["one line", (editor) => void editor.apply({ ops: [{ type: "remove_block", blockId: line }], actor: editor.actor })],
      ["a selection over both lines", (editor) => void editor.run("deleteSelection", undefined, select(0, 10))],
      ["a selection from inside one line to inside the next", (editor) => void editor.run("deleteSelection", undefined, select(3, 5))],
      ["the same selection, by typing over it", (editor) => void editor.run("insertText", { text: "typed" }, select(3, 5))],
    ])("all of it is back once both have undone: %s", (_, remove) => {
      const pair = new Pair([paragraph("a", "A"), container, paragraph("z", "Z")]);
      const [ann, ben] = [pair.sides[0].editor, pair.sides[1].editor];
      const start = ann.doc;
      remove(ann);
      expect(ann.doc).not.toEqual(start);
      expect(ann.run("undo")).toMatchObject({ ok: true });
      ben.apply({ ops: [{ type: "remove_block", blockId: "q" }], actor: ben.actor });
      pair.settle();
      pair.expectEditorsMatch();
      const together = ben.doc;
      for (const [command, expected] of [["undo", start], ["redo", together], ["undo", start]] as const) {
        expect(ben.run(command)).toMatchObject({ ok: true });
        pair.settle();
        pair.expectEditorsMatch();
        expect(ann.doc).toEqual(expected);
        expect(ben.doc).toEqual(expected);
      }
    });
  });
});

describe("two people each remove one of the two lines a container has (#1180)", () => {
  const item = (id: string, text: string): Block => ({ id, type: "list_item", children: [paragraph(`${id}1`, text)] });
  describe.each<[string, Block]>([
    ["quote", quote("q", paragraph("x", "one"), paragraph("y", "two"))],
    ["list", { id: "q", type: "ordered_list", attrs: { start: 4 }, children: [item("x", "one"), item("y", "two")] }],
    ["quote in a quote", quote("out", quote("q", paragraph("x", "one"), paragraph("y", "two")))],
  ])("%s", (_, container) => {
    it.each([["the first", [0, 1]], ["the second", [1, 0]], ["both at once", null]] as const)("both lines are back once both undo, %s before the other", (_, order) => {
      const pair = new Pair([paragraph("a", "A"), container, paragraph("z", "Z")]);
      const editors = pair.sides.map(({ editor }) => editor);
      const start = editors[0]!.doc;
      const settle = (): void => {
        pair.settle();
        pair.expectEditorsMatch();
      };
      ["x", "y"].forEach((blockId, i) => editors[i]!.apply({ ops: [{ type: "remove_block", blockId }], actor: editors[i]!.actor }));
      settle();
      expect(shape(editors[0]!.doc)).toEqual(["a", "z"]);
      for (const i of order ?? [0, 1]) {
        expect(editors[i]!.run("undo")).toMatchObject({ ok: true });
        if (order) settle();
      }
      settle();
      expect(editors[0]!.doc).toEqual(start);
      expect(editors[1]!.doc).toEqual(start);
    });
  });
});

describe("someone changes a line after putting it back, and the one who removed its quote undoes that", () => {
  const cut = (offset: number, length: number): Operation => ({ type: "remove_inline", blockId: "x", offset, length });
  const linesIn = (block: Block): unknown => block.children?.map(linesIn) ?? textOf(block);
  const typed = (offset: number, text: string): Operation => ({ type: "insert_inline", blockId: "x", offset, inlines: [{ text }] });
  describe.each([["before", true], ["after", false]])("changed %s they have each other's changes", (_, isBefore) => {
    it.each<[string, Operation[], string[]]>([
      ["types over it", [cut(0, 7), typed(0, "hello")], ["hello"]],
      ["changes letters in it", [cut(4, 1), cut(0, 1), typed(0, "t")], ["tne wo"]],
      ["deletes its end", [cut(3, 4)], ["one"]],
      ["splits it", [{ type: "split_block", blockId: "x", offset: 3, newBlockId: "n" }], ["one", " two"]],
    ])("%s", (_, changes, expected) => {
      const pair = new Pair([paragraph("a", "A"), quote("q", paragraph("x", "one two"), paragraph("y", "three")), paragraph("z", "Z")]);
      const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
      const settle = (): void => {
        pair.settle();
        pair.expectEditorsMatch();
      };
      const change = (): void => changes.forEach((op) => expect(ann.apply({ ops: [op], actor: ann.actor })).toMatchObject({ ok: true }));
      ann.apply({ ops: [{ type: "remove_block", blockId: "x" }], actor: ann.actor });
      ann.run("undo");
      ben.apply({ ops: [{ type: "remove_block", blockId: "q" }], actor: ben.actor });
      if (isBefore) change();
      settle();
      if (!isBefore) change();
      settle();
      expect(ben.run("undo")).toMatchObject({ ok: true });
      settle();
      const texts = JSON.stringify(ben.doc.blocks.map(linesIn));
      for (const text of ["A", ...expected, "three", "Z"]) expect(texts.split(text)).toHaveLength(2);
      if (expected.length === 1) expect(texts).not.toMatch(/one two|hellone/);
    });
  });
});

it("brings all of a list back when one removed a line and the other a selection from above it to a deeper item", () => {
  const item = (id: string, ...children: Block[]): Block => ({ id, type: "list_item", children });
  const list = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });
  const pair = new Pair([
    quote("q", paragraph("b", "cd"), quote("r", paragraph("c", "ef"), paragraph("d", "gh"))),
    list("l", item("i", paragraph("e", "ij")), item("j", paragraph("f", "kl"), list("m", item("k", paragraph("g", "mn"))))),
  ]);
  const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
  const settle = (): void => {
    pair.settle();
    pair.expectEditorsMatch();
  };
  ann.apply({ ops: [{ type: "remove_block", blockId: "f" }], actor: ann.actor });
  const selectionAfter = { kind: "text", anchor: { blockId: "b", offset: 2 }, head: { blockId: "g", offset: 1 } } as const;
  expect(ben.run("deleteSelection", undefined, { before: { ops: [], selectionAfter } })).toMatchObject({ ok: true });
  settle();
  for (const editor of [ann, ben]) {
    expect(editor.run("undo")).toMatchObject({ ok: true });
    settle();
  }
  const texts: string[] = [];
  const visit = (block: Block): void => {
    if (block.content) texts.push(textOf(block));
    block.children?.forEach(visit);
  };
  ann.doc.blocks.forEach(visit);
  expect(texts.sort()).toEqual(["cd", "ef", "gh", "ij", "kl", "mn"]);
});

describe("someone removes a line that someone else joins into the one before it", () => {
  const open = (blocks: Block[]) => {
    const pair = new Pair(blocks);
    const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
    return {
      ann,
      ben,
      edit: (editor: Editor, ...ops: Operation[]): void => expect(editor.apply({ ops, actor: editor.actor })).toMatchObject({ ok: true }),
      undo: (editor: Editor): void => expect(editor.run("undo")).toMatchObject({ ok: true }),
      settle: (): void => {
        pair.settle();
        pair.expectEditorsMatch();
      },
    };
  };
  const milk = [paragraph("b", "Milk"), paragraph("c", "Bread and butter")];

  it.each([true, false])("its text comes back with the undo of the removal after someone typed in the empty line, typed before the other has it %s", (isTypedFirst) => {
    const { ann, ben, edit, undo, settle } = open(milk);
    edit(ann, { type: "merge_block", blockId: "c", intoBlockId: "b" });
    edit(ben, { type: "remove_block", blockId: "c" });
    settle();
    undo(ann);
    if (!isTypedFirst) settle();
    edit(ann, { type: "insert_inline", blockId: "c", offset: 0, inlines: [{ text: "x" }] });
    settle();
    undo(ben);
    settle();
    expect(shown(ann.doc.blocks)).toEqual(["b:Milk", "c:xBread and butter"]);
    undo(ann);
    settle();
    expect(shown(ben.doc.blocks)).toEqual(["b:Milk", "c:Bread and butter"]);
  });

  it("its text comes back when the line came back with what the remover typed before it", () => {
    const { ann, ben, edit, undo, settle } = open(milk);
    edit(ann, { type: "merge_block", blockId: "c", intoBlockId: "b" });
    edit(ben, { type: "insert_inline", blockId: "b", offset: 4, inlines: [{ text: "!" }] });
    edit(ben, { type: "remove_block", blockId: "c" });
    settle();
    undo(ann);
    settle();
    undo(ben);
    settle();
    const text = ann.doc.blocks.map(textOf).join("|");
    for (const part of ["Milk", "!", "Bread and butter"]) expect(text.split(part)).toHaveLength(2);
  });

  it.each([["ann", "ben"], ["ben", "ann"]] as const)("a selection that ends in the line is back once both undo, %s before %s", (...order) => {
    const { ann, ben, edit, undo, settle } = open([paragraph("a", "one"), quote("q", paragraph("b", "two"), paragraph("c", "three")), paragraph("z", "last")]);
    const start = ann.doc;
    const selectionAfter = { kind: "text", anchor: { blockId: "a", offset: 1 }, head: { blockId: "c", offset: 2 } } as const;
    expect(ann.run("deleteSelection", undefined, { before: { ops: [], selectionAfter } })).toMatchObject({ ok: true });
    edit(ben, { type: "remove_block", blockId: "c" });
    settle();
    undo({ ann, ben }[order[0]]);
    settle();
    // The first undo can have brought all of it back: then this one is refused.
    ({ ann, ben })[order[1]].run("undo");
    settle();
    expect(ben.doc).toEqual(start);
  });
});

describe("two people delete overlapping text at the same time, and both undo", () => {
  const milk = "Milk and honey";
  const bread = "Bread and butter";
  const eggs = "Eggs and flour";
  const list = (...texts: string[]): Block => ({ id: "l", type: "bullet_list", children: texts.map((text, i) => ({ id: `i${i}`, type: "list_item", children: [paragraph(`p${i}`, text)] })) });
  const three = list(milk, bread, eggs);
  type Place = readonly [string, number];
  const type = (blockId: string, offset: number, text = "!") => (editor: Editor) => void editor.apply({ ops: [{ type: "insert_inline", blockId, offset, inlines: [{ text }] }], actor: editor.actor });
  const run = (command: "deleteSelection" | "joinBackward", from: Place, to: Place) => (editor: Editor) =>
    void editor.run(command, undefined, { before: { ops: [], selectionAfter: { kind: "text", anchor: { blockId: from[0], offset: from[1] }, head: { blockId: to[0], offset: to[1] } } } });
  const remove = (from: Place, to: Place) => run("deleteSelection", from, to);
  const join = (id: string) => run("joinBackward", [id, 0], [id, 0]);
  type Gesture = (editor: Editor) => void;

  it.each<[string, Block[], Gesture[], Gesture[], string[]]>([
    ["the same text, after typing before it", [three], [remove(["p0", 0], ["p1", 3])], [type("p0", 0), remove(["p0", 1], ["p1", 3])], [milk, bread, eggs]],
    ["one joins the lines that the other's selection ends between", [paragraph("a", "alpha"), quote("q", paragraph("b", "Milk"), paragraph("c", bread))], [remove(["a", 2], ["c", 0])], [type("b", 4), join("c")], ["alpha", "Milk", bread]],
    ["one from inside the line that the other deletes whole", [three], [remove(["p0", 14], ["p2", 8])], [remove(["p1", 5], ["p2", 4])], [milk, bread, eggs]],
    ["one to inside the line that the other deletes whole", [three], [remove(["p0", 14], ["p1", 5])], [remove(["p0", 14], ["p1", 16])], [milk, bread, eggs]],
    ["the same, after typing at the end of the line", [three], [remove(["p0", 14], ["p1", 5])], [type("p1", 16), remove(["p0", 14], ["p1", 16])], [milk, bread, eggs]],
  ])("each line has its text once: %s", (_, blocks, first, second, expected) => {
    const pair = new Pair(blocks);
    const editors = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
    first.forEach((gesture) => gesture(editors[0]));
    second.forEach((gesture) => gesture(editors[1]));
    pair.settle();
    for (const editor of editors) {
      while (editor.can("undo")) editor.run("undo");
      pair.settle();
      pair.expectEditorsMatch();
    }
    const texts = (block: Block): string[] => block.children?.flatMap(texts) ?? [textOf(block)];
    expect(editors[0].doc.blocks.flatMap(texts)).toEqual(expected);
  });
});
