// Formatting never spreads to, or goes from, text nobody formatted, whatever two or three people edit at once (#788).
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import fc from "fast-check";
import { createEditor, createSchema, defaultSchemaSpec, type Block, type Doc, type Editor, type Inline, type Mark, type Operation, type SchemaSpec } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";

const fromPeer = Symbol("peer");
/** The default marks, and a custom one with a value. */
const schema: SchemaSpec = { ...defaultSchemaSpec, marks: { ...defaultSchemaSpec.marks, font: { attrs: { name: { default: "serif" } } } } };
const link = (href: string): Mark => ({ type: "link", attrs: { href } });
const colour = (color: string): Mark => ({ type: "highlight", attrs: { color } });
const p = (id: string, ...content: Inline[]): Block => ({ id, type: "paragraph", content });

function open(blocks: readonly Block[], count: number) {
  const first = new Y.Doc();
  const writer = bindYDoc(first, { schema, onRemoteTransaction: () => {} });
  writer.applyOperations(blocks.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
  writer.destroy();
  const waiting: { readonly to: number; readonly update: Uint8Array }[] = [];
  const sides = Array.from({ length: count }, (_, who) => {
    const ydoc = new Y.Doc();
    ydoc.clientID = who + 1;
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(first), fromPeer);
    const editor = createEditor({ doc: readDoc(ydoc, schema), actor: { kind: "user", id: `u${who}` }, schema: createSchema(schema) });
    bindEditor(ydoc, editor, { schema });
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== fromPeer) for (let to = 0; to < count; to++) if (to !== who) waiting.push({ to, update });
    });
    return { ydoc, editor };
  });
  const deliver = (pick = 0): void => {
    const [message] = waiting.splice(pick % waiting.length, 1);
    Y.applyUpdate(sides[message!.to]!.ydoc, message!.update, fromPeer);
  };
  /** Everyone gets everything. Every editor and every stored document then shows the same. */
  const sync = (): Doc => {
    while (waiting.length > 0) deliver();
    const { doc } = sides[0]!.editor;
    for (const { ydoc, editor } of sides) {
      expect(editor.doc).toEqual(doc);
      expect(readDoc(ydoc, schema)).toEqual(doc);
    }
    return doc;
  };
  return { sides, waiting, deliver, sync };
}

const apply = (editor: Editor, ...ops: Operation[]): void => expect(editor.apply({ ops, actor: editor.actor })).toMatchObject({ ok: true });
const undo = (editor: Editor): void => expect(editor.run("undo")).toMatchObject({ ok: true });

/** Each paragraph as its runs: `text` or `text<mark ...>`. */
const shown = (doc: Doc): string[] =>
  doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*") + (inline.marks === undefined ? "" : `<${inline.marks.map(nameOf).join(" ")}>`)).join("|"));
const nameOf = ({ type, attrs }: Mark): string => [type, ...Object.values(attrs ?? {}).map((value) => (typeof value === "string" ? value : JSON.stringify(value)))].join(":");

const add = (mark: Mark, from = 4, to = 8): Operation => ({ type: "add_mark", blockId: "a", from, to, mark });
const clear = (markType: string, from = 4, to = 8): Operation => ({ type: "remove_mark", blockId: "a", from, to, markType });

describe("one person changes a mark's value while another removes the mark (#788)", () => {
  const author = { kind: "user", id: "ann" };
  const kinds: readonly (readonly [string, Mark, Mark])[] = [
    ["a link's address", link("old"), link("new")],
    ["a highlight's colour", colour("red"), colour("blue")],
    ["a custom mark's value", { type: "font", attrs: { name: "mono" } }, { type: "font", attrs: { name: "sans" } }],
    ["a comment's fields", { type: "comment", attrs: { thread: "t1" } }, { type: "comment", attrs: { thread: "t2" } }],
    ["a suggestion", { type: "insertion", attrs: { suggestion: "s1", author } }, { type: "insertion", attrs: { suggestion: "s2", author } }],
  ];
  it.each(kinds)("%s: the text after it, and the next paragraph, keep their formatting", (_, before, after) => {
    for (const changesFirst of [true, false]) {
      const { sides, sync } = open([p("a", { text: "see " }, { text: "this", marks: [before] }, { text: " after" }), p("b", { text: "next" })], 3);
      const [changer, remover] = changesFirst ? [sides[0]!, sides[1]!] : [sides[1]!, sides[0]!];
      apply(changer.editor, add(after));
      apply(remover.editor, clear(before.type));
      const doc = sync();
      const [first, second] = shown(doc);
      expect(second).toBe("next");
      expect(first).toMatch(/^see (\||this)/);
      expect(first).toMatch(/(\| after|this after)$/);
    }
  });

  it("ends with the new address for everyone, and undo of either change touches only the link", () => {
    for (const undoes of ["change", "removal"] as const) {
      const { sides, sync } = open([p("a", { text: "see " }, { text: "this", marks: [link("old")] }, { text: " after" }), p("b", { text: "next" })], 3);
      apply(sides[0]!.editor, add(link("new")));
      apply(sides[1]!.editor, clear("link"));
      expect(shown(sync())).toEqual(["see |this<link:new>| after", "next"]);
      undo(sides[undoes === "change" ? 0 : 1]!.editor);
      // Undo gives the text the link that person's edit found there, whichever of the two it was.
      expect(shown(sync())).toEqual(["see |this<link:old>| after", "next"]);
    }
  });
});

describe("other edits at the same time as a mark is removed (#788)", () => {
  const start = (...marks: Mark[]) => open([p("a", { text: "see " }, { text: "this", marks }, { text: " after" }), p("b", { text: "next" })], 2);
  const cases: readonly (readonly [string, readonly Mark[], readonly Operation[], readonly Operation[]])[] = [
    ["part of a link gets another address", [link("old")], [add(link("new"), 4, 6)], [clear("link")]],
    ["a link is split across paragraphs", [link("old")], [{ type: "split_block", blockId: "a", offset: 6, newBlockId: "c" }], [clear("link")]],
    ["a linked word is pasted into a link", [link("old")], [{ type: "insert_inline", blockId: "a", offset: 6, inlines: [{ text: "X", marks: [link("new")] }] }], [clear("link")]],
    ["bold is turned off in part of bold text", [{ type: "bold" }], [clear("bold", 4, 6)], [clear("bold")]],
    ["code is turned off in part of code", [{ type: "code" }], [clear("code", 4, 6)], [clear("code")]],
    ["part of a link is made plain as the linked text is deleted", [link("old")], [clear("link", 4, 6)], [{ type: "remove_inline", blockId: "a", offset: 4, length: 4 }]],
  ];
  it.each(cases)("%s", (_, marks, one, other) => {
    for (const [first, second] of [[one, other], [other, one]] as const) {
      const { sides, sync } = start(...marks);
      apply(sides[0]!.editor, ...first);
      apply(sides[1]!.editor, ...second);
      const doc = sync();
      expect(shown(doc).at(-1)).toBe("next");
      expect(shown(doc).at(-2)).toMatch(/(^|\|)[^|<]* after$/);
    }
  });

  it("a link stays on both sides of a line break that two people take out at once (#931)", () => {
    // The author of a link holds one value for all its markers, and Yjs then deletes one of them as the lines join. It
    // leaves the marker for everyone who got the link from someone else. So who joins first must not matter.
    for (const [author, other] of [[0, 1], [1, 0]] as const) {
      for (const mark of [link("new"), { type: "font", attrs: { name: "mono" } }]) {
        const { sides, sync } = open([p("a", { text: "see " }, { text: "this", marks: [colour("red")] }, { text: " after" })], 2);
        apply(sides[author]!.editor, add(mark, 0, 8));
        apply(sides[other]!.editor, { type: "split_block", blockId: "a", offset: 4, newBlockId: "b" });
        sync();
        for (const { editor } of sides) apply(editor, { type: "merge_block", blockId: "b", intoBlockId: "a" });
        const name = nameOf(mark);
        const both = ["highlight:red", name].sort().join(" ");
        expect(shown(sync())).toEqual([`see <${name}>|this<${both}>| after`]);
      }
    }
  });

  it("keeps bold on text after what two people deleted", () => {
    const { sides, sync } = open([p("a", { text: "A", marks: [{ type: "bold" }] }, { text: "bc" }, { text: "def", marks: [{ type: "bold" }] })], 2);
    apply(sides[0]!.editor, { type: "remove_inline", blockId: "a", offset: 1, length: 4 });
    apply(sides[1]!.editor, { type: "remove_inline", blockId: "a", offset: 0, length: 4 });
    expect(shown(sync())).toEqual(["f<bold>"]);
  });
});

it("writes nothing from an editor that only watches", () => {
  const { sides, sync, waiting } = open([p("a", { text: "see " }, { text: "this", marks: [link("old")] }, { text: " after" })], 3);
  let writes = 0;
  sides[2]!.ydoc.on("update", (_update: Uint8Array, origin: unknown) => void (origin !== fromPeer && writes++));
  apply(sides[0]!.editor, add(link("new")));
  apply(sides[1]!.editor, clear("link"), { type: "remove_inline", blockId: "a", offset: 6, length: 4 });
  sync();
  expect(waiting).toEqual([]);
  expect(writes).toBe(0);
});

it("reading an update that waits for another deletes no formatting from an editor that only watches", () => {
  const { sides, sync, waiting, deliver } = open([p("a", { text: "one" }), p("b", { text: "BC", marks: [link("old")] })], 2);
  const [writer, watcher] = [sides[0]!, sides[1]!];
  let writes = 0;
  watcher.ydoc.on("update", (_update: Uint8Array, origin: unknown) => void (origin !== fromPeer && writes++));
  const insert = (text: string, mark: Mark): void => apply(writer.editor, { type: "insert_inline", blockId: "b", offset: 1, inlines: [{ text, marks: [mark] }] });
  insert("X", { type: "bold" });
  deliver();
  apply(writer.editor, add({ type: "bold" }, 0, 1));
  insert("Y", { type: "italic" });
  // The second insert arrives first. Only its deletions apply until the edit before it is there.
  expect(waiting).toHaveLength(2);
  deliver(1);
  deliver();
  expect(writes).toBe(0);
  expect(shown(sync())).toEqual(["o<bold>|ne", "B<link:old>|Y<italic>|X<bold>|C<link:old>"]);
});

describe("two and three people formatting and editing overlapping text at once", () => {
  /** The marks one session uses. With one kind, its edits meet more often. */
  const palettes: readonly (readonly Mark[])[] = [
    [link("a"), link("b")],
    [colour("red"), colour("blue")],
    [{ type: "bold" }],
    [{ type: "font", attrs: { name: "mono" } }, { type: "font", attrs: { name: "sans" } }],
    [link("a"), link("b"), colour("red"), { type: "bold" }, { type: "italic" }, { type: "font", attrs: { name: "mono" } }, { type: "code" }],
  ];
  /** A character no other text in the session has, so it can be followed wherever it goes. */
  const character = (n: number): string => String.fromCharCode(0x4e00 + n);
  /** A place in a paragraph. Three quarters are where its formatting changes: that is where edits meet. */
  const place = fc.record({ pick: fc.nat(), isAtEdge: fc.constantFrom(true, true, true, false) });
  const step = fc.record({
    who: fc.nat(),
    kind: fc.constantFrom("add", "add", "add", "add", "add", "add", "clear", "clear", "clear", "clear", "clear", "clear", "insert", "insert", "delete", "delete", "split", "merge", "undo", "redo"),
    block: fc.nat(),
    from: place,
    to: place,
    mark: fc.nat(),
    deliveries: fc.array(fc.nat(), { maxLength: 3 }),
  });
  const content = fc.array(fc.record({ length: fc.integer({ min: 1, max: 3 }), mark: fc.option(fc.nat(), { freq: 2 }) }), { minLength: 3, maxLength: 6 });
  const session = fc.record({
    count: fc.integer({ min: 2, max: 3 }),
    palette: fc.constantFrom(...palettes),
    paragraphs: fc.oneof({ weight: 3, arbitrary: fc.array(content, { minLength: 1, maxLength: 1 }) }, { weight: 1, arbitrary: fc.array(content, { minLength: 2, maxLength: 2 }) }),
    steps: fc.array(step, { minLength: 9, maxLength: 15, size: "max" }),
    /** Everyone edits from the same state for this many steps, then syncs. Null: updates arrive now and then, in any order. */
    round: fc.option(fc.integer({ min: 3, max: 5 }), { freq: 5 }),
  });
  type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;
  /** A step at places where formatting changes, counted from the start of the block. */
  const one = (who: number, kind: Step["kind"], from = 0, to = from, mark = 0, block = 0): Step => ({ who, kind, block, from: { pick: from, isAtEdge: true }, to: { pick: to, isAtEdge: true }, mark, deliveries: [] });
  const nothing = one(0, "add");
  const run = (length: number, mark: number | null = null) => ({ length, mark });
  /** What CI found (#931), without the steps that do nothing. */
  const recorded: [typeof session extends fc.Arbitrary<infer T> ? T : never][] = [
    // Both join the lines that one of them split in someone's link.
    [{ count: 2, palette: palettes[4]!, paragraphs: [[run(1), run(1, 2), run(3)]], steps: [one(0, "add", 0, 2), one(1, "split", 1), nothing, one(0, "merge", 0, 0, 0, 1), one(1, "merge", 0, 0, 0, 1)], round: 3 }],
    // A linked character is taken out and put back at the end of a link that someone else shortens, or deletes.
    [{ count: 2, palette: palettes[0]!, paragraphs: [[run(3)]], steps: [one(1, "insert", 1, 1, 1), one(0, "add", 0, 1, 1), nothing, one(1, "undo"), one(1, "redo"), { ...one(0, "add"), to: { pick: 1, isAtEdge: false } }], round: 3 }],
    [{ count: 3, palette: palettes[0]!, paragraphs: [[run(2), run(1, 0)]], steps: [one(0, "insert"), one(2, "insert"), nothing, one(0, "undo"), one(2, "undo"), one(2, "redo")], round: 3 }],
  ];
  const characters = (doc: Doc): Map<string, readonly string[]> =>
    new Map(doc.blocks.flatMap((block) => (block.content ?? []).flatMap((inline) => ("text" in inline ? [...inline.text].map((c) => [c, (inline.marks ?? []).map(nameOf)] as const) : []))));

  it("leaves the marks of every character outside the edited ranges as they were, for everyone", () => {
    fc.assert(
      fc.property(session, ({ count, palette, paragraphs, steps, round }) => {
        const markAt = (n: number): Mark => palette[n % palette.length]!;
        let used = 0;
        const next = (length: number): string => Array.from({ length }, () => character(used++)).join("");
        const { sides, waiting, deliver, sync } = open(paragraphs.map((runs, i) => p(`p${i}`, ...runs.map((run): Inline => ({ text: next(run.length), marks: run.mark === null ? [] : [markAt(run.mark)] })))), count);
        let before = characters(sides[0]!.editor.doc);
        /** Characters someone formatted since `before`, and with which kind of mark; "code" takes the others away too. */
        let touched = new Map<string, Set<string>>();
        /** Characters someone deleted since then. Undo puts them back as new text, which takes part in what others format around it. */
        let deleted = new Set<string>();
        /** The same for the whole session: undo and redo can reach all of it. */
        const everTouched = new Map<string, Set<string>>();
        const everDeleted = new Set<string>();
        const touch = (into: Map<string, Set<string>>, c: string, kinds: Iterable<string>): void => void into.set(c, new Set([...(into.get(c) ?? []), ...kinds]));
        const syncAndCompare = (): void => {
          const now = characters(sync());
          for (const [c, marksNow] of now) {
            const kinds = touched.get(c);
            const marksBefore = before.get(c);
            // Code and other marks hide or remove each other, so where one of them came the rest may change too.
            if (marksBefore === undefined || deleted.has(c) || kinds?.has("code") === true || (kinds !== undefined && [...marksBefore, ...marksNow].includes("code"))) continue;
            const untouched = (names: readonly string[]): string[] => names.filter((name) => kinds?.has(name.split(":")[0]!) !== true);
            expect(untouched(marksNow), `the marks of ${c}`).toEqual(untouched(marksBefore));
          }
          before = now;
          touched = new Map();
          deleted = new Set();
        };
        steps.forEach(({ who, kind, block, from, to, mark: n, deliveries }, i) => {
          if (round !== null && i > 0 && i % round === 0) syncAndCompare();
          const mark = markAt(n);
          const { editor, ydoc } = sides[who % count]!;
          // Updates arrive in any order. While one waits for another, Yjs has only its deletions applied, so
          // its text can show formatting that is about to end. Nobody edits then: see LAYOUT.md.
          if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) return;
          const { blocks } = editor.doc;
          const { id: blockId, content: inlines = [] } = blocks[block % blocks.length]!;
          const texts = inlines.map((inline) => ("text" in inline ? inline.text : "*"));
          const text = texts.join("");
          const edges = [0];
          for (const run of texts) edges.push(edges.at(-1)! + run.length);
          const offsetOf = ({ pick, isAtEdge }: { pick: number; isAtEdge: boolean }): number => (isAtEdge ? edges[pick % edges.length]! : pick % (text.length + 1));
          const start = Math.min(offsetOf(from), offsetOf(to));
          const end = Math.max(offsetOf(from), offsetOf(to));
          if (kind === "undo" || kind === "redo") {
            const shownBefore = characters(editor.doc);
            editor.run(kind);
            const shownNow = characters(editor.doc);
            // Undoing an insert deletes it, and redo puts it back as new text too.
            for (const c of shownBefore.keys()) if (!shownNow.has(c)) everDeleted.add(c);
            for (const [c, kinds] of everTouched) touch(touched, c, kinds);
            for (const c of everDeleted) deleted.add(c);
          }
          else if (kind === "split") editor.apply({ ops: [{ type: "split_block", blockId, offset: start, newBlockId: `s${used++}` }], actor: editor.actor });
          else if (kind === "merge") {
            const into = blocks[(block % blocks.length) - 1];
            if (into !== undefined) editor.apply({ ops: [{ type: "merge_block", blockId, intoBlockId: into.id }], actor: editor.actor });
          } else if (kind === "insert") editor.apply({ ops: [{ type: "insert_inline", blockId, offset: start, inlines: [{ text: next(1), marks: [mark] }] }], actor: editor.actor });
          else if (start < end) {
            const op: Operation =
              kind === "add" ? { type: "add_mark", blockId, from: start, to: end, mark }
              : kind === "clear" ? { type: "remove_mark", blockId, from: start, to: end, markType: mark.type }
              : { type: "remove_inline", blockId, offset: start, length: end - start };
            editor.apply({ ops: [op], actor: editor.actor });
            for (const c of text.slice(start, end)) {
              if (kind === "delete") for (const into of [deleted, everDeleted]) into.add(c);
              else for (const into of [touched, everTouched]) touch(into, c, [mark.type]);
            }
          }
          if (round === null) for (const pick of deliveries) if (waiting.length > 0) deliver(pick);
        });
        syncAndCompare();
      }),
      { numRuns: propertyRuns(), examples: recorded },
    );
  }, 60_000);
});
