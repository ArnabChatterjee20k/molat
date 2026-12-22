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
      // The new address stood, so undoing the removal, which changed nothing in the end, leaves it.
      expect(shown(sync())).toEqual([`see |this<link:${undoes === "change" ? "old" : "new"}>| after`, "next"]);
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
  const marks: readonly Mark[] = [link("a"), link("b"), colour("red"), colour("blue"), { type: "bold" }, { type: "italic" }, { type: "font", attrs: { name: "mono" } }, { type: "code" }];
  /** A character no other text in the session has, so it can be followed wherever it goes. */
  const character = (n: number): string => String.fromCharCode(0x4e00 + n);
  const step = fc.record({
    who: fc.nat(),
    kind: fc.constantFrom("add", "add", "add", "clear", "clear", "insert", "delete", "split", "merge", "undo", "redo"),
    block: fc.nat(),
    from: fc.nat(),
    length: fc.integer({ min: 1, max: 6 }),
    mark: fc.constantFrom(...marks),
    deliveries: fc.array(fc.nat(), { maxLength: 3 }),
  });
  const content = fc.array(fc.record({ length: fc.integer({ min: 1, max: 4 }), marks: fc.subarray([...marks.slice(0, 1), ...marks.slice(2, 3), ...marks.slice(4, 7)], { maxLength: 2 }) }), { minLength: 1, maxLength: 4 });
  const characters = (doc: Doc): Map<string, readonly string[]> =>
    new Map(doc.blocks.flatMap((block) => (block.content ?? []).flatMap((inline) => ("text" in inline ? [...inline.text].map((c) => [c, (inline.marks ?? []).map(nameOf)] as const) : []))));

  it("leaves the marks of every character outside the edited ranges as they were, for everyone", () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 3 }), fc.array(content, { minLength: 1, maxLength: 3 }), fc.array(step, { maxLength: 14 }), (count, paragraphs, steps) => {
        let used = 0;
        const next = (length: number): string => Array.from({ length }, () => character(used++)).join("");
        const { sides, waiting, deliver, sync } = open(paragraphs.map((runs, i) => p(`p${i}`, ...runs.map((run): Inline => ({ text: next(run.length), marks: run.marks })))), count);
        const before = characters(sides[0]!.editor.doc);
        /** Characters someone formatted, and with which kind of mark; "code" takes the others away too. */
        const touched = new Map<string, Set<string>>();
        /** Characters someone deleted. Undo puts them back as new text, which takes part in what others format around it. */
        const deleted = new Set<string>();
        for (const { who, kind, block, from, length, mark, deliveries } of steps) {
          const { editor, ydoc } = sides[who % count]!;
          // Updates arrive in any order. While one waits for another, Yjs has only its deletions applied, so
          // its text can show formatting that is about to end. Nobody edits then: see LAYOUT.md.
          if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) continue;
          const { blocks } = editor.doc;
          const { id: blockId, content: inlines = [] } = blocks[block % blocks.length]!;
          const text = inlines.map((inline) => ("text" in inline ? inline.text : "*")).join("");
          const start = from % (text.length + 1);
          const end = Math.min(text.length, start + length);
          if (kind === "undo") editor.run("undo");
          else if (kind === "redo") editor.run("redo");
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
            for (const c of text.slice(start, end)) if (kind === "delete") deleted.add(c);
            else touched.set(c, (touched.get(c) ?? new Set()).add(mark.type));
          }
          for (const pick of deliveries) if (waiting.length > 0) deliver(pick);
        }
        for (const [c, marksNow] of characters(sync())) {
          const kinds = touched.get(c);
          const marksBefore = before.get(c);
          // Code and other marks hide or remove each other, so where one of them came the rest may change too.
          if (marksBefore === undefined || deleted.has(c) || kinds?.has("code") === true) continue;
          const untouched = (names: readonly string[]): string[] => names.filter((name) => kinds?.has(name.split(":")[0]!) !== true);
          expect(untouched(marksNow), `the marks of ${c}`).toEqual(untouched(marksBefore));
        }
      }),
      { numRuns: propertyRuns() },
    );
  });
});
