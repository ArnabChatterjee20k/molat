// One stored block the schema refuses must not keep the rest of a document from opening, or stop an open editor (#767).
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import fc from "fast-check";
import { createEditor, type Block, type BlockId, type Operation } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

// The work is counted (test-support/step-count.ts), so the code under test is loaded through loadCounted.
const { bindEditor, bindYDoc, isSafePeerUpdate, readDoc } = await loadCounted(() => import("../src/index.ts"));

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

/** One change that makes a quote another kind of block and takes its only child out of it. */
const emptiedAndRetyped: Case[] = [
  ["a quote made a paragraph, its child moved under another without its text (#897)", (entries) => (entries.get("q1")!.delete("text"), entries.get("q")!.set("type", "paragraph"), entries.get("q1")!.set("parent", "a"))],
  ["a quote made a paragraph, its child moved out without its text", (entries) => (entries.get("q1")!.delete("text"), entries.get("q")!.set("type", "paragraph"), entries.get("q1")!.set("parent", null))],
  ["a quote made a paragraph, its child deleted", (entries) => (entries.get("q")!.set("type", "paragraph"), entries.delete("q1")), all.filter((id) => id !== "q1")],
  ["a quote made an image, its child deleted", (entries) => (entries.get("q")!.set("type", "image"), entries.get("q")!.set("attrs", { src: "https://example.com/b.png" }), entries.delete("q1")), all.filter((id) => id !== "q1")],
];

describe("a stored block the schema refuses (#767)", () => {
  it.each<Case>([...shownToday, ...wrongTypeOrAttrs, ...wrongKind, ...invalidId, ...wrongPlace])("reaches open editors through the server: %s", (_name, change) => {
    const { before, update } = changed(change);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, before);
    expect(isSafePeerUpdate(update, { doc: ydoc })).toBe(true);
  });

  it.each<Case>(shownToday)("shows %s with the rest of the document", check);

  describe("its type or attrs", () => {
    it.each<Case>(wrongTypeOrAttrs)("shows %s with the rest of the document", check);
  });

  describe("its kind", () => {
    it.each<Case>(wrongKind)("shows %s with the rest of the document", check);
  });

  describe("its id", () => {
    it.each<Case>(invalidId)("leaves out a block with %s", check);
  });

  describe("its place", () => {
    it.each<Case>(wrongPlace)("shows both blocks for %s", check);
  });

  describe("its type, as its only child goes", () => {
    it.each<Case>(emptiedAndRetyped)("shows %s with the rest of the document", (_name, change, ids = all) => expectShown(change, everyText.filter((text) => text !== "quoted"), ids));
  });

  it("keeps a block in its place when someone types in it and its stored text is missing", () => {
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

describe("editing around damaged blocks", () => {
  /** Two people with the document open, damaged before or after they opened it. */
  function open(damage: readonly ((entries: Entries) => void)[], isOpenBefore: boolean) {
    const { peer, before, update } = changed((entries) => damage.forEach((change) => change(entries)));
    const sides = [1, 2].map((clientID) => {
      const ydoc = new Y.Doc();
      ydoc.clientID = clientID;
      Y.applyUpdate(ydoc, isOpenBefore ? before : Y.encodeStateAsUpdate(peer), "peer");
      const editor = createEditor({ doc: readDoc(ydoc), actor });
      bindEditor(ydoc, editor);
      if (isOpenBefore) Y.applyUpdate(ydoc, update, "peer");
      return { ydoc, editor };
    });
    const isInStep = (): void => {
      for (const { ydoc, editor } of sides) expect(editor.doc).toEqual(readDoc(ydoc));
    };
    const sync = (): void => {
      const [a, b] = sides as [(typeof sides)[0], (typeof sides)[0]];
      const [fromA, fromB] = [Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), Y.encodeStateAsUpdate(b.ydoc, Y.encodeStateVector(a.ydoc))];
      Y.applyUpdate(b.ydoc, fromA, "peer");
      Y.applyUpdate(a.ydoc, fromB, "peer");
      isInStep();
      expect(a.editor.doc).toEqual(b.editor.doc);
    };
    isInStep();
    return { sides, isInStep, sync };
  }

  const under = (id: string, parent: string) => (entries: Entries): void => void entries.get(id)!.set("parent", parent);
  const topIds = (editor: { doc: { blocks: readonly Block[] } }): string => editor.doc.blocks.map(({ id }) => id).join(" ");

  it("shows a misplaced block right after the one it is stored under", () => {
    const { sides } = open([under("z", "a"), under("i", "z")], true);
    expect(topIds(sides[0]!.editor)).toBe("a z i b q l h");
  });

  it.each<[string, Operation, string]>([
    ["moved", { type: "move_block", blockId: "a", parentId: null, index: 6, from: { parentId: null, index: 0 } }, "z i b q l h a"],
    ["removed", { type: "remove_block", blockId: "a" }, "z i b q l h"],
    ["split", { type: "split_block", blockId: "a", offset: 1, newBlockId: "new" }, "a new z i b q l h"],
  ])("keeps misplaced blocks in place when the block they are stored under is %s", (_name, op, ids) => {
    const { sides, isInStep, sync } = open([under("z", "a"), under("i", "z")], false);
    expect(sides[0]!.editor.apply({ ops: [op], actor })).toMatchObject({ ok: true });
    isInStep();
    expect(topIds(sides[0]!.editor)).toBe(ids);
    sync();
    expect(sides[1]!.editor.run("undo")).toMatchObject({ ok: false });
    expect(sides[0]!.editor.run("undo")).toMatchObject({ ok: true });
    sync();
    expect(topIds(sides[0]!.editor)).toBe("a z i b q l h");
  });

  it("puts a new block between misplaced ones", () => {
    const { sides, isInStep, sync } = open([under("z", "a"), under("i", "a")], false);
    const before = topIds(sides[0]!.editor).split(" ");
    expect(sides[0]!.editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 2, block: p("new", "new") }], actor })).toMatchObject({ ok: true });
    isInStep();
    expect(topIds(sides[0]!.editor)).toBe([...before.slice(0, 2), "new", ...before.slice(2)].join(" "));
    sync();
  });

  it("brings back a quote stored under itself when the quote is turned off and that is undone", () => {
    const { sides, isInStep, sync } = open([under("q", "q")], false);
    const { editor } = sides[0]!;
    const before = editor.doc;
    const index = before.blocks.findIndex(({ id }) => id === "q");
    const ops: Operation[] = [
      { type: "move_block", blockId: "q1", parentId: null, index, from: { parentId: "q", index: 0 } },
      { type: "remove_block", blockId: "q" },
    ];
    expect(editor.apply({ ops, actor })).toMatchObject({ ok: true });
    isInStep();
    expect(editor.run("undo")).toMatchObject({ ok: true });
    isInStep();
    expect(editor.doc).toEqual(before);
    sync();
  });

  it.each<[string, (entries: Entries) => void, string]>([
    ["that has a misplaced block after it", under("z", "b"), "a z q l i h"],
    ["into the one before a misplaced block", under("z", "a"), "a z q l i h"],
    ["that is itself stored under the one it joins", under("b", "a"), "a q l i h z"],
  ])("keeps carets and the order when someone joins a block %s", (_name, damage, ids) => {
    const { sides, isInStep, sync } = open([damage], false);
    const [ana, cy] = [sides[0]!.editor, sides[1]!.editor];
    const before = topIds(ana);
    // Someone else has the caret in the block that goes.
    cy.apply({ ops: [], actor, selectionAfter: { kind: "text", anchor: { blockId: "b", offset: 2 }, head: { blockId: "b", offset: 2 } }, addToHistory: false });
    expect(ana.apply({ ops: [{ type: "merge_block", blockId: "b", intoBlockId: "a" }], actor })).toMatchObject({ ok: true });
    isInStep();
    sync();
    expect(topIds(cy)).toBe(ids);
    expect(textsIn(cy.doc.blocks)[0]).toBe("onetwo");
    expect(cy.selection).toMatchObject({ head: { blockId: "a", offset: 5 } });
    expect(ana.run("undo")).toMatchObject({ ok: true });
    sync();
    expect(topIds(cy)).toBe(before);
    expect(textsIn(cy.doc.blocks).sort()).toEqual([...everyText].sort());
  });

  it("shows an image again once a move takes it out from under itself", () => {
    const { sides, isInStep, sync } = open([(entries) => void entries.get("i")!.set("kind", "text"), under("i", "i")], false);
    const { editor } = sides[0]!;
    const index = editor.doc.blocks.findIndex(({ id }) => id === "i");
    expect(editor.apply({ ops: [{ type: "move_block", blockId: "i", parentId: null, index: 0, from: { parentId: null, index } }], actor })).toMatchObject({ ok: true });
    isInStep();
    expect(editor.doc.blocks[0]).toMatchObject({ id: "i", type: "image" });
    sync();
  });

  const ids = [...all, "$x"];
  const id = fc.constantFrom(...ids);
  const damage = fc.oneof(
    fc.record({ id, field: fc.constant("kind"), value: fc.constantFrom("text", "container", "atom", undefined) }),
    fc.record({ id, field: fc.constant("type"), value: fc.constantFrom("paragraph", "blockquote", "image", "list_item", "bullet_list", undefined) }),
    fc.record({ id, field: fc.constant("parent"), value: fc.constantFrom(...ids, null) }),
    fc.record({ id, field: fc.constantFrom("text", "attrs", "order"), value: fc.constant(undefined) }),
  );
  const step = fc.record({
    who: fc.nat({ max: 1 }),
    kind: fc.constantFrom("type", "type", "insert", "move", "remove", "split", "merge", "undo", "redo", "sync"),
    at: fc.nat(),
    to: fc.nat(),
    index: fc.nat(),
  });

  it("keeps every editor in step with what is stored, whatever is edited (property)", () => {
    fc.assert(
      fc.property(fc.array(damage, { minLength: 1, maxLength: 5 }), fc.boolean(), fc.array(step, { maxLength: 10 }), (changes, isOpenBefore, steps) => {
        const { sides, isInStep, sync } = open(
          [
            (entries) => void entries.set("$x", divider()),
            ...changes.map(({ id, field, value }) => (entries: Entries): void => void (value === undefined ? entries.get(id)!.delete(field) : entries.get(id)!.set(field, value))),
          ],
          isOpenBefore,
        );
        let made = 0;
        for (const { who, kind, at, to, index } of steps) {
          const { editor } = sides[who]!;
          const places = (list: readonly Block[], parentId: string | null): { block: Block; parentId: string | null; index: number; siblings: readonly Block[] }[] =>
            list.flatMap((block, i) => [{ block, parentId, index: i, siblings: list }, ...places(block.children ?? [], block.id)]);
          const shown = places(editor.doc.blocks, null);
          const { block, parentId, index: from, siblings } = shown[at % shown.length]!;
          const target = shown[to % shown.length]!;
          const length = (block.content ?? []).reduce((sum, inline) => sum + ("text" in inline ? inline.text.length : 1), 0);
          // The engine refuses what doesn't fit; nothing is written then.
          const apply = (op: Operation): void => void editor.apply({ ops: [op], actor });
          if (kind === "sync") sync();
          else if (kind === "undo" || kind === "redo") editor.run(kind);
          else if (kind === "type") apply({ type: "insert_inline", blockId: block.id, offset: index % (length + 1), inlines: [{ text: "+" }] });
          else if (kind === "insert") apply({ type: "insert_block", parentId, index: from + (index % 2), block: p(`new${made++}`, "new") });
          else if (kind === "remove") apply({ type: "remove_block", blockId: block.id });
          else if (kind === "split") apply({ type: "split_block", blockId: block.id, offset: index % (length + 1), newBlockId: `new${made++}` });
          else if (kind === "merge") siblings[from - 1] !== undefined && apply({ type: "merge_block", blockId: block.id, intoBlockId: siblings[from - 1]!.id });
          else apply({ type: "move_block", blockId: block.id, parentId: target.parentId, index: index % (target.siblings.length + (target.parentId === parentId ? 0 : 1)), from: { parentId, index: from } });
          isInStep();
        }
        sync();
        for (const { ydoc } of sides) expect(ydoc.getMap("blocks").has("$x")).toBe(true);
      }),
      {
        numRuns: propertyRuns(),
        // Seed 674885495, path 0:4:6:5:6 (#897).
        examples: [[[{ id: "q1", field: "text", value: undefined }, { id: "q", field: "type", value: "paragraph" }, { id: "q1", field: "parent", value: "a" }], true, []]],
      },
    );
  }, 60_000);
});

describe("blocks left out because of their id", () => {
  it("are reported with those under them by readDoc and the binding, and stay stored", () => {
    const { peer, before, update } = changed((entries) => {
      entries.set("$x", divider());
      entries.get("b")!.set("parent", "$x");
    });
    const read: (readonly BlockId[])[] = [];
    readDoc(peer, undefined, { onLeftOut: (ids) => read.push(ids) });
    expect(read).toEqual([["$x", "b"]]);

    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, before);
    const told: (readonly BlockId[])[] = [];
    const editor = createEditor({ doc: readDoc(ydoc, undefined, { onLeftOut: () => expect.unreachable() }), actor });
    bindEditor(ydoc, editor, { onLeftOut: (ids) => told.push(ids) });
    expect(told).toEqual([]);
    Y.applyUpdate(ydoc, update);
    expect(told).toEqual([["$x", "b"]]);
    expect(idsIn(editor.doc.blocks)).toEqual(all.filter((id) => id !== "b"));
    // Not again for a change that has nothing to do with them.
    (ydoc.getMap("blocks") as Entries).get("h")!.set("attrs", { level: 2 });
    expect(told).toHaveLength(1);
    (ydoc.getMap("blocks") as Entries).delete("$x");
    expect(told).toEqual([["$x", "b"], []]);
  });

  it("are reported when a binding is made on a document that holds them", () => {
    const { peer } = changed((entries) => void entries.set("", divider()));
    const told: (readonly BlockId[])[] = [];
    bindYDoc(peer, { onRemoteTransaction: () => {}, onLeftOut: (ids) => told.push(ids) });
    expect(told).toEqual([[""]]);
  });
});

describe("many damaged blocks", () => {
  /** `count` paragraphs under the first one, or with no kind, and a client that has them open. */
  function open(count: number, damage: (entry: Y.Map<unknown>) => void) {
    const ydoc = new Y.Doc();
    const writer = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
    writer.applyOperations(Array.from({ length: count }, (_, index): Operation => ({ type: "insert_block", parentId: null, index, block: p(`n${index}`, "text") })));
    writer.destroy();
    ydoc.transact(() => {
      for (const [id, entry] of ydoc.getMap("blocks") as Entries) if (id !== "n0") damage(entry);
    });
    return { ydoc, count };
  }
  const damages: Record<string, (entry: Y.Map<unknown>) => void> = {
    "stored under a paragraph": (entry) => void entry.set("parent", "n0"),
    "with no kind": (entry) => entry.delete("kind"),
    "under an id the engine refuses": (entry) => void entry.set("parent", "$x"),
  };
  const uses: Record<string, (doc: ReturnType<typeof open>) => void> = {
    read: ({ ydoc }) => void readDoc(ydoc),
    "opened, and the first one moved": ({ ydoc }) => {
      const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
      const last = readDoc(ydoc).blocks.length - 1;
      binding.applyOperations([{ type: "move_block", blockId: "n0", parentId: null, index: last, from: { parentId: null, index: 0 } }]);
      binding.destroy();
    },
  };
  it.each(Object.keys(damages).flatMap((damage) => Object.keys(uses).map((use) => [damage, use] as const)))("%s are %s in linear work", (damage, use) => {
    const [small, large] = [open(500, damages[damage]!), open(4000, damages[damage]!)];
    const growth = measureGrowth(() => uses[use]!(small), () => uses[use]!(large));
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });
});

describe("many misplaced blocks after ones with a long order key", () => {
  // Every key that starts with this one is read in full to compare it, and none may be copied per block.
  const long = `a0${"V".repeat(400_000)}`;
  // Enough that one copy per block takes seconds; more would only spend the time budget on the blocks themselves.
  const count = 200;
  const block = (parent: string | null, order: string): Y.Map<unknown> => new Y.Map<unknown>(Object.entries({ type: "horizontal_rule", kind: "atom", parent, order }));
  function stored(heads: readonly string[]) {
    const ydoc = new Y.Doc();
    const known = Y.encodeStateVector(ydoc);
    ydoc.transact(() => {
      const entries = ydoc.getMap("blocks") as Entries;
      heads.forEach((order, head) => entries.set(`h${head}`, block(null, order)));
      for (let i = 0; i < count; i++) entries.set(`n${i}`, block(`h${i % heads.length}`, `a${i % 10}`));
    });
    return { update: Y.encodeStateAsUpdate(ydoc, known), heads: heads.length };
  }
  const cases: [string, ReturnType<typeof stored>][] = [
    ["one key", stored([long])],
    ["two keys that differ at the end", stored([`${long}1`, `${long}2`])],
    ["the same key twice", stored([`${long}1`, `${long}1`])],
  ];
  const load = ({ update }: ReturnType<typeof stored>): Y.Doc => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, update);
    return ydoc;
  };

  it.each(cases)("are read, opened and edited in time: %s", (_name, doc) => {
    const run = () => {
      const [read, live] = [load(doc), new Y.Doc()];
      const { blocks } = readDoc(read);
      expect(blocks).toHaveLength(count + doc.heads);
      // One client that opens it, and edits beside them; one that gets it while open.
      const editing = bindYDoc(read, { onRemoteTransaction: () => {} });
      editing.applyOperations([{ type: "insert_block", parentId: null, index: 1, block: p("new", "new") }]);
      editing.destroy();
      let heard = 0;
      const watching = bindYDoc(live, { onRemoteTransaction: ({ ops }) => void (heard += ops.length) });
      Y.applyUpdate(live, doc.update);
      watching.destroy();
      expect(heard).toBeGreaterThan(0);
      return Y.encodeStateAsUpdate(read).length;
    };
    run(); // warm-up
    const { ms, value } = timeFastest(run);
    // The edit stores the blocks around it where they are shown, with short keys.
    expect(value).toBeLessThan(3 * doc.update.length + 1_000_000);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
