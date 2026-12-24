// A block put into a container that someone else removes at the same time (#775). Every character in
// these documents is written once, so a missing one can be traced: either somebody's own action took it
// out of what they saw, or it went missing although nobody removed it.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import { contentText, createEditor, defaultSchemaSpec, findBlock, type Block, type BlockId, type Doc, type Editor, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf } from "../src/layout.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

const schema = defaultSchemaSpec;
const fromPeer = Symbol("peer");

interface Person {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  readonly refused: string[];
  /** Updates of the others this person has not received. */
  readonly inbox: Uint8Array[];
  /** Characters this person's own actions took out of what they saw, and never brought back. */
  readonly removed: Set<string>;
  /** Characters of others that their undo or redo took out, though they had never removed them. */
  readonly undoneOfOthers: Set<string>;
}

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const item = (id: string, ...children: Block[]): Block => ({ id, type: "list_item", children });
const cell = (id: string, column: string, text: string): Block => ({ id, type: "table_cell", attrs: { column }, children: [p(`p${id}`, text)] });

function open(count: number, blocks: readonly Block[]): Person[] {
  const seed = new Y.Doc();
  seed.clientID = 1;
  const loader = bindYDoc(seed, { schema, onRemoteTransaction: () => {} });
  loader.applyOperations(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  loader.destroy();
  const people: Person[] = [];
  for (let i = 0; i < count; i++) {
    const ydoc = new Y.Doc();
    ydoc.clientID = i + 2;
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed), fromPeer);
    const editor = createEditor({ doc: readDoc(ydoc, schema), actor: { kind: "user", id: `u${i}` } });
    const refused: string[] = [];
    bindEditor(ydoc, editor, { schema, onRemoteRefused: (error) => refused.push(`${error.code}: ${error.message}`) });
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== fromPeer) for (const other of people) if (other.ydoc !== ydoc) other.inbox.push(update);
    });
    people.push({ ydoc, editor, refused, inbox: [], removed: new Set(), undoneOfOthers: new Set() });
  }
  return people;
}

const receive = (to: Person, update: Uint8Array): void => Y.applyUpdate(to.ydoc, update, fromPeer);

function settle(people: readonly Person[]): void {
  for (const person of people) while (person.inbox.length > 0) receive(person, person.inbox.shift()!);
}

interface Placed {
  readonly block: Block;
  readonly parentId: BlockId | null;
  readonly index: number;
}

function placedBlocks(doc: Doc): Placed[] {
  const found: Placed[] = [];
  const visit = (blocks: readonly Block[], parentId: BlockId | null): void =>
    blocks.forEach((block, index) => {
      found.push({ block, parentId, index });
      visit(block.children ?? [], block.id);
    });
  visit(doc.blocks, null);
  return found;
}

/** Every character shown, with the block it is in. */
function charactersIn(doc: Doc): Map<string, BlockId> {
  const found = new Map<string, BlockId>();
  for (const { block } of placedBlocks(doc)) for (const inline of block.content ?? []) if ("text" in inline) for (const character of inline.text as string) found.set(character, block.id);
  return found;
}

const apply = (person: Person, ...ops: Operation[]): boolean => person.editor.apply({ ops, actor: person.editor.actor }).ok;
const shape = (doc: Doc): unknown[] => {
  const of = (block: Block): unknown => (block.children ? { [block.id]: block.children.map(of) } : block.id);
  return doc.blocks.map(of);
};

describe("a block moved into a container someone else removes at the same time", () => {
  const start = [p("x", "X"), { id: "q", type: "blockquote", children: [p("a", "A")] }, p("z", "Z")];

  it("is still in the document", () => {
    const [mover, remover] = open(2, start) as [Person, Person];
    expect(apply(mover, { type: "move_block", blockId: "x", parentId: "q", index: 1 })).toBe(true);
    expect(apply(remover, { type: "remove_block", blockId: "q" })).toBe(true);
    settle([mover, remover]);
    expect(mover.editor.doc).toEqual(remover.editor.doc);
    expect(mover.editor.doc).toEqual(readDoc(mover.ydoc, schema));
    expect([...charactersIn(mover.editor.doc).keys()].sort()).toEqual(["X", "Z"]);
  });

  it("is there once, in the container, after the remover undoes", () => {
    const [mover, remover] = open(2, start) as [Person, Person];
    apply(mover, { type: "move_block", blockId: "x", parentId: "q", index: 1 });
    apply(remover, { type: "remove_block", blockId: "q" });
    settle([mover, remover]);
    expect(remover.editor.run("undo").ok).toBe(true);
    settle([mover, remover]);
    expect(mover.editor.doc).toEqual(remover.editor.doc);
    expect(shape(mover.editor.doc)).toEqual([{ q: ["a", "x"] }, "z"]);
  });

  it("goes back where it was when the mover undoes", () => {
    const [mover, remover] = open(2, start) as [Person, Person];
    apply(mover, { type: "move_block", blockId: "x", parentId: "q", index: 1 });
    apply(remover, { type: "remove_block", blockId: "q" });
    settle([mover, remover]);
    mover.editor.run("undo");
    settle([mover, remover]);
    expect(mover.editor.doc).toEqual(remover.editor.doc);
    expect(shape(mover.editor.doc)).toEqual(["x", "z"]);
  });

  it("stays removed when the remover had seen it there", () => {
    const [mover, remover] = open(2, start) as [Person, Person];
    apply(mover, { type: "move_block", blockId: "x", parentId: "q", index: 1 });
    settle([mover, remover]);
    apply(remover, { type: "remove_block", blockId: "q" });
    settle([mover, remover]);
    expect(shape(mover.editor.doc)).toEqual(["z"]);
    expect(blocksOf(mover.ydoc).has("x")).toBe(false);
  });

  it("keeps only where the container was, and that it was removed", () => {
    const quote: Block = { id: "q", type: "blockquote", attrs: { note: "private" }, extra: { from: "elsewhere" }, children: [p("a", "A")] };
    const [mover, remover] = open(2, [p("x", "X"), quote, p("z", "Z")]) as [Person, Person];
    apply(mover, { type: "move_block", blockId: "x", parentId: "q", index: 1 });
    apply(remover, { type: "remove_block", blockId: "q" });
    settle([mover, remover]);
    expect(blocksOf(mover.ydoc).get("q")!.toJSON()).toEqual({ type: "blockquote", kind: "container", parent: null, order: expect.any(String), removed: true });
    expect(blocksOf(mover.ydoc).has("a")).toBe(false);
  });
});

describe("a block moved into a list item that someone else no longer sees", () => {
  it.each([0, 1, 2])("is still in the document when they themselves undo before they have all changes (change %i first)", (first) => {
    const quote = (id: string, ...children: Block[]): Block => ({ id, type: "blockquote", children });
    const [ann, ben] = open(2, [p("x", "X"), quote("q", quote("i", p("a", "A")), quote("j", p("b", "B"), p("c", "C"))), p("z", "Z")]) as [Person, Person];
    apply(ann, { type: "remove_block", blockId: "b" });
    apply(ann, { type: "remove_block", blockId: "i" });
    apply(ben, { type: "remove_block", blockId: "c" });
    settle([ann]);
    expect(apply(ben, { type: "move_block", blockId: "x", parentId: "j", index: 0 })).toBe(true);
    ann.editor.run("undo");
    receive(ben, ben.inbox.splice(first, 1)[0]!);
    ben.editor.run("undo");
    if (ben.editor.can("undo")) ben.editor.run("undo");
    settle([ann, ben]);
    expect(ann.editor.doc).toEqual(ben.editor.doc);
    expect(ann.editor.doc).toEqual(readDoc(ann.ydoc, schema));
    expect([...charactersIn(ann.editor.doc).keys()]).toContain("X");
  });

  it("is still in the document after they undo another removal in that list", () => {
    const [ann, ben] = open(2, [p("x", "X"), { id: "L", type: "bullet_list", children: [item("i", p("a", "A")), item("j", p("b", "B"), p("c", "C"))] }, p("z", "Z")]) as [Person, Person];
    apply(ann, { type: "remove_block", blockId: "b" });
    apply(ann, { type: "remove_block", blockId: "i" });
    apply(ben, { type: "remove_block", blockId: "c" });
    settle([ann]);
    // The two together left nothing in item j, so ann sees no list. Ben still sees b in it.
    expect(shape(ann.editor.doc)).toEqual(["x", "z"]);
    expect(apply(ben, { type: "move_block", blockId: "x", parentId: "j", index: 0 })).toBe(true);
    expect(ann.editor.run("undo").ok).toBe(true);
    expect(shape(ann.editor.doc)).toEqual(["x", { L: [{ i: ["a"] }] }, "z"]);
    settle([ann, ben]);
    expect(ann.editor.doc).toEqual(ben.editor.doc);
    expect(ann.editor.doc).toEqual(readDoc(ann.ydoc, schema));
    expect([...charactersIn(ann.editor.doc).keys()].sort()).toEqual(["A", "X", "Z"]);
  });
});

// ---- Every way text goes missing ------------------------------------------------------------

type Edit = "type" | "move in" | "move" | "insert" | "split" | "remove container" | "remove" | "column" | "row" | "undo" | "redo";
type Step = { readonly kind: "edit"; readonly who: number; readonly edit: Edit; readonly pick: number; readonly to: number } | { readonly kind: "deliver"; readonly who: number; readonly pick: number; readonly again: boolean };

const edits: readonly { readonly weight: number; readonly edit: Edit }[] = [
  { weight: 2, edit: "type" },
  { weight: 4, edit: "move in" },
  { weight: 2, edit: "move" },
  { weight: 2, edit: "insert" },
  { weight: 1, edit: "split" },
  { weight: 4, edit: "remove container" },
  { weight: 1, edit: "remove" },
  { weight: 1, edit: "column" },
  { weight: 1, edit: "row" },
  { weight: 3, edit: "undo" },
  { weight: 1, edit: "redo" },
];
const stepOf = (people: number, kinds: readonly Edit[]): fc.Arbitrary<Step> =>
  fc.oneof(
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("edit" as const), who: fc.nat(people - 1), edit: fc.oneof(...edits.filter(({ edit }) => kinds.includes(edit)).map(({ weight, edit }) => ({ weight, arbitrary: fc.constant(edit) }))), pick: fc.nat(1000), to: fc.nat(1000) }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("deliver" as const), who: fc.nat(people - 1), pick: fc.nat(1000), again: fc.boolean() }) },
  );

const mixedDocument = (): Block[] => [
  p("a", "a"),
  { id: "Q", type: "blockquote", children: [p("b", "b"), { id: "R", type: "blockquote", children: [p("c", "c")] }] },
  { id: "L", type: "bullet_list", children: [item("i", p("d", "d")), item("j", p("e", "e"), { id: "M", type: "bullet_list", children: [item("k", p("f", "f"))] })] },
  p("g", "g"),
  {
    id: "T",
    type: "table",
    children: [
      { id: "c1", type: "table_column" },
      { id: "c2", type: "table_column" },
      { id: "r1", type: "table_row", children: [cell("t1", "c1", "h"), cell("t2", "c2", "i")] },
      { id: "r2", type: "table_row", children: [cell("t3", "c1", "j"), cell("t4", "c2", "k")] },
    ],
  },
  p("n", "l"),
];

/** Why a character nobody removed is not shown. */
type Cause = "put into a removed container" | "new block in a removed container" | "put into a container whose insertion was undone" | "typed into a block removed and brought back" | "typed into a removed block" | "in a block that went though nobody removed it" | "undo or redo removed others' text" | "deleted from storage" | "hidden otherwise";

interface Outcome {
  readonly people: readonly Person[];
  readonly missing: ReadonlyMap<string, Cause>;
}

function play(count: number, steps: readonly Step[]): Outcome {
  const people = open(count, mixedDocument());
  const delivered: Uint8Array[][] = people.map(() => []);
  let next = 0x4e00;
  const authors = new Map<string, number>();
  const written = new Set(charactersIn(people[0]!.editor.doc).keys());
  const firstBlock = new Set(placedBlocks(people[0]!.editor.doc).map(({ block }) => block.id));
  const character = (who: number): string => {
    const text = String.fromCharCode(next++);
    authors.set(text, who);
    return text;
  };

  const act = (who: number, { edit, pick, to }: Extract<Step, { kind: "edit" }>): void => {
    const person = people[who]!;
    const { editor } = person;
    const placed = placedBlocks(editor.doc);
    const before = charactersIn(editor.doc);
    const chosen = <T>(list: readonly T[], at: number): T | undefined => list[at % Math.max(1, list.length)];
    const texts = placed.filter(({ block }) => block.type === "paragraph");
    const flows = placed.filter(({ block }) => ["blockquote", "list_item", "table_cell"].includes(block.type));
    switch (edit) {
      case "type": {
        const target = chosen(texts, pick)?.block;
        if (target) apply(person, { type: "insert_inline", blockId: target.id, offset: 0, inlines: [{ text: character(who) }] });
        break;
      }
      case "move in":
      case "move": {
        const target = chosen(placed.filter(({ block }) => ["paragraph", "blockquote", "bullet_list", "list_item", "table"].includes(block.type)), pick)?.block;
        if (!target) break;
        const parents = target.type === "list_item" ? placed.filter(({ block }) => block.type === "bullet_list") : flows;
        const parent = edit === "move in" || target.type === "list_item" ? chosen(parents, to)?.block : undefined;
        const siblings = (parent?.children ?? (parent ? [] : editor.doc.blocks)).filter(({ id }) => id !== target.id);
        apply(person, { type: "move_block", blockId: target.id, parentId: parent?.id ?? null, index: to % (siblings.length + 1) });
        break;
      }
      case "insert": {
        const parent = chosen(placed.filter(({ block }) => ["blockquote", "bullet_list", "list_item", "table_cell"].includes(block.type)), pick)?.block;
        const id = `n${next}`;
        const text = p(id, character(who));
        const block: Block = parent?.type === "bullet_list" ? item(`i${id}`, text) : to % 3 === 0 ? { id: `q${id}`, type: "blockquote", children: [text] } : text;
        apply(person, { type: "insert_block", parentId: parent?.id ?? null, index: to % ((parent?.children ?? editor.doc.blocks).length + 1), block });
        break;
      }
      case "split": {
        const target = chosen(texts, pick)?.block;
        if (target) apply(person, { type: "split_block", blockId: target.id, offset: 0, newBlockId: `s${next++}` });
        break;
      }
      case "remove container":
      case "remove": {
        const target = chosen(edit === "remove" ? texts : placed.filter(({ block }) => ["blockquote", "bullet_list", "list_item", "table", "table_row"].includes(block.type)), pick)?.block;
        if (target) apply(person, { type: "remove_block", blockId: target.id });
        break;
      }
      case "column":
      case "row": {
        const target = placed.find(({ block }) => block.type === "table_cell")?.block.children?.[0];
        if (!target?.content) break;
        editor.run("setSelection", { selection: { kind: "text", anchor: { blockId: target.id, offset: 0 }, head: { blockId: target.id, offset: 0 } } });
        editor.run(edit === "column" ? (pick % 2 ? "addColumnAfter" : "deleteColumn") : pick % 2 ? "addRowAfter" : "deleteRow");
        break;
      }
      default:
        editor.run(edit);
    }
    const left = new Set(placedBlocks(editor.doc).map(({ block }) => block.id));
    for (const { block } of placed) if (!left.has(block.id)) (edit === "undo" ? undone : takenOut).add(block.id);
    const after = charactersIn(editor.doc);
    for (const text of after.keys()) {
      written.add(text);
      person.removed.delete(text);
      person.undoneOfOthers.delete(text);
    }
    for (const text of before.keys()) {
      if (after.has(text)) continue;
      if ((edit === "undo" || edit === "redo") && authors.get(text) !== who && !person.removed.has(text) && !everRemoved[who]!.has(text)) person.undoneOfOthers.add(text);
      else {
        person.removed.add(text);
        everRemoved[who]!.add(text);
      }
    }
  };
  const everRemoved = people.map(() => new Set<string>());
  /** Blocks somebody's undo took away, and those any other action did. */
  const undone = new Set<BlockId>();
  const takenOut = new Set<BlockId>();

  for (const step of steps) {
    if (step.kind === "edit") {
      act(step.who, step);
      continue;
    }
    const person = people[step.who]!;
    const seen = delivered[step.who]!;
    if (step.again && seen.length > 0) receive(person, seen[step.pick % seen.length]!);
    const [update] = person.inbox.splice(step.pick % Math.max(1, person.inbox.length), 1);
    if (update === undefined) continue;
    seen.push(update);
    receive(person, update);
  }
  settle(people);

  const shown = charactersIn(readDoc(people[0]!.ydoc, schema));
  const entries = blocksOf(people[0]!.ydoc);
  const stored = new Map<string, BlockId>();
  const strays = new Set<string>();
  for (const text of people[0]!.ydoc.getMap<Y.Text>("texts").values()) {
    let block = "";
    let isStray = false;
    for (const { insert } of text.toDelta() as { insert: string | { block?: string; boundary?: string } }[]) {
      if (typeof insert !== "string") {
        if (insert.block === undefined) continue;
        block = insert.block;
        isStray = isKept(block) && entries.get(block)!.get("boundary") !== insert.boundary;
      } else
        for (const each of insert) {
          stored.set(each, block);
          if (isStray) strays.add(each);
        }
    }
  }
  function isKept(id: BlockId): boolean { return entries.has(id) && entries.get(id)!.get("removed") !== true; }
  const missing = new Map<string, Cause>();
  for (const text of written) {
    if (shown.has(text) || people.some(({ removed }) => removed.has(text))) continue;
    if (people.some(({ undoneOfOthers }) => undoneOfOthers.has(text))) {
      missing.set(text, "undo or redo removed others' text");
      continue;
    }
    const block = stored.get(text);
    if (block === undefined) missing.set(text, "deleted from storage");
    else if (!authors.has(text) && !isKept(block)) missing.set(text, "in a block that went though nobody removed it");
    else if (strays.has(text)) missing.set(text, "typed into a block removed and brought back");
    else if (!isKept(block)) missing.set(text, "typed into a removed block");
    else {
      let above: BlockId | null = block;
      for (let i = 0; above !== null && isKept(above) && i < 100; i++) above = (entries.get(above)!.get("parent") as BlockId | null) ?? null;
      if (above === null || isKept(above)) missing.set(text, "hidden otherwise");
      else if (undone.has(above) && !takenOut.has(above)) missing.set(text, "put into a container whose insertion was undone");
      else missing.set(text, firstBlock.has(block) ? "put into a removed container" : "new block in a removed container");
    }
  }
  return { people, missing };
}

/** Text typed into a block that someone else removes at the same time stays hidden: the removal wins. */
const agreedCauses: readonly Cause[] = ["typed into a removed block", "typed into a block removed and brought back"];

function expectNothingLost({ people, missing }: Outcome): void {
  for (const { editor, ydoc, refused } of people) {
    expect(refused).toEqual([]);
    expect(editor.doc).toEqual(readDoc(ydoc, schema));
    expect(editor.doc).toEqual(people[0]!.editor.doc);
  }
  expect([...missing].filter(([, cause]) => !agreedCauses.includes(cause))).toEqual([]);
}

const history = (people: number, kinds: readonly Edit[] = edits.map(({ edit }) => edit)): fc.Arbitrary<Step[]> => fc.array(stepOf(people, kinds), { minLength: 4, maxLength: 24 });

describe("no history loses text nobody removed", () => {
  /** What CI found, in the order it happened: some changes arrive before ones made earlier. */
  const act = (who: number, edit: Edit, pick: number, to = 0): Step => ({ kind: "edit", who, edit, pick, to });
  const deliver = (who: number, pick: number): Step => ({ kind: "deliver", who, pick, again: false });
  const recorded: Step[] = [
    act(0, "remove container", 191),
    act(0, "move in", 273, 366),
    act(0, "remove container", 82),
    act(0, "type", 0),
    act(1, "move in", 0, 407),
    act(1, "remove container", 688),
    deliver(1, 38),
    deliver(0, 267),
    act(1, "undo", 0),
    act(0, "undo", 0),
    deliver(0, 0),
  ];

  it.each([2, 3])("%i people, with undo", (count) => {
    fc.assert(fc.property(history(count), (steps) => expectNothingLost(play(count, steps))), { numRuns: propertyRuns(), examples: count === 2 ? [[recorded]] : [] });
  }, 60_000);

  it.each([2, 3])("%i people without undo, and what someone removed stays removed", (count) => {
    const kinds = edits.map(({ edit }) => edit).filter((edit) => edit !== "undo" && edit !== "redo");
    fc.assert(
      fc.property(history(count, kinds), (steps) => {
        const outcome = play(count, steps);
        expectNothingLost(outcome);
        const shown = charactersIn(outcome.people[0]!.editor.doc);
        for (const { removed } of outcome.people) for (const text of removed) expect(shown.has(text)).toBe(false);
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);
});

describe("someone removes blocks and undoes it while someone else removes blocks", () => {
  const removals = (...what: string[]) => fc.array(fc.record({ what: fc.constantFrom(...what), pick: fc.nat(1000), to: fc.nat(1000), start: fc.nat(3), end: fc.nat(3) }), { minLength: 1, maxLength: 3 });
  const remove = (person: Person, { what, pick, to, start, end }: { what: string; pick: number; to: number; start: number; end: number }): void => {
    const { editor } = person;
    const placed = placedBlocks(editor.doc);
    if (what === "block") {
      const targets = placed.filter(({ block }) => !["table_column", "table_cell"].includes(block.type));
      if (targets.length > 0) apply(person, { type: "remove_block", blockId: targets[pick % targets.length]!.block.id });
      return;
    }
    const texts = placed.filter(({ block }) => block.type === "paragraph").map(({ block }) => block.id);
    const [from, until] = [pick % texts.length, to % texts.length].sort((a, b) => a - b) as [number, number];
    const at = (id: string, place: number): number => Math.min(place, contentText(findBlock(editor.doc, id)!.content!).length);
    const selection = { kind: "text" as const, anchor: { blockId: texts[from]!, offset: at(texts[from]!, start) }, head: { blockId: texts[until]!, offset: at(texts[until]!, end) } };
    editor.run("deleteSelection", undefined, { before: { ops: [], selectionAfter: selection } });
  };
  /** Each line with three characters, so a selection can start or end inside it. */
  const lines = (blocks: readonly Block[]): Block[] =>
    blocks.map((block) => (block.content ? p(block.id, [0, 0x100, 0x200].map((more) => String.fromCharCode(contentText(block.content!).charCodeAt(0) + more)).join("")) : { ...block, ...(block.children ? { children: lines(block.children) } : {}) }));
  const textOf = (doc: Doc): string => placedBlocks(doc).map(({ block }) => contentText(block.content ?? [])).join("");
  const undoAll = ({ editor }: Person): void => {
    // One that no longer applies is dropped.
    while (editor.can("undo")) editor.run("undo");
  };

  it("all of it is there again once they undo too", () => {
    fc.assert(
      fc.property(removals("block", "selection"), removals("block"), (first, second) => {
        const people = open(2, lines(mixedDocument())) as [Person, Person];
        const [ann, ben] = people;
        const start = textOf(ann.editor.doc);
        for (const one of first) remove(ann, one);
        undoAll(ann);
        for (const one of second) remove(ben, one);
        settle(people);
        undoAll(ben);
        settle(people);
        expectNothingLost({ people, missing: new Map() });
        expect([...textOf(ann.editor.doc)].sort()).toEqual([...start].sort());
      }),
      {
        numRuns: propertyRuns() + 2,
        examples: [
          // Line "b" comes back with the text of "g" first, and then with only a part of its own.
          [[{ what: "selection", pick: 1, to: 378, start: 1, end: 0 }, { what: "selection", pick: 288, to: 588, start: 0, end: 0 }], [{ what: "block", pick: 0, to: 0, start: 0, end: 0 }, { what: "block", pick: 0, to: 0, start: 0, end: 0 }]],
          // Line "d" comes back empty in its list, and gets a part of its own text after that.
          [[{ what: "selection", pick: 879, to: 7, start: 1, end: 0 }, { what: "block", pick: 400, to: 0, start: 0, end: 0 }, { what: "selection", pick: 0, to: 202, start: 0, end: 0 }], [{ what: "block", pick: 555, to: 0, start: 0, end: 0 }]],
        ],
      },
    );
  }, 60_000);

  it("all of it is there again when both undo after they have each other's changes", () => {
    fc.assert(
      fc.property(removals("block"), removals("block"), fc.boolean(), (first, second, isFirstLast) => {
        const people = open(2, lines(mixedDocument())) as [Person, Person];
        const start = textOf(people[0].editor.doc);
        for (const one of first) remove(people[0], one);
        for (const one of second) remove(people[1], one);
        settle(people);
        for (const person of isFirstLast ? [...people].reverse() : people) {
          undoAll(person);
          settle(people);
        }
        expectNothingLost({ people, missing: new Map() });
        expect([...textOf(people[0].editor.doc)].sort()).toEqual([...start].sort());
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);
});
