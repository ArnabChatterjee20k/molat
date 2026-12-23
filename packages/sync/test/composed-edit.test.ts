// Operations of one transaction that edit one block's text are written together (#776). The result has
// to be what writing them one at a time gives, for the document and for the editor of whoever reads it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { applyOperation, contentText, createEditor, defaultSchema, defaultSchemaSpec, type Doc, type Inline, type Mark, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

const author = { kind: "user", id: "u" };
const emoji = "\u{1F600}";
const marks: readonly Mark[] = [
  { type: "bold" },
  { type: "code" },
  { type: "subscript" },
  { type: "superscript" },
  { type: "link", attrs: { href: "https://a.example" } },
  { type: "link", attrs: { href: "https://b.example" } },
  { type: "comment", attrs: { thread: "t1" } },
  { type: "comment", attrs: { thread: "t2" } },
  { type: "insertion", attrs: { suggestion: "s1", author } },
  { type: "deletion", attrs: { suggestion: "s1", author } },
];
const markArb = fc.constantFrom(...marks);
const inlineArb: fc.Arbitrary<Inline> = fc.oneof(
  // Halves of an emoji too: such an insert has to be written on its own.
  { weight: 5, arbitrary: fc.tuple(fc.constantFrom("a", "bcd", `e${emoji}`, "fghijk", emoji[0]!, emoji[1]!), fc.option(markArb)).map(([text, mark]) => ({ text, ...(mark ? { marks: [mark] } : {}) })) },
  { weight: 1, arbitrary: fc.option(markArb).map((mark) => ({ type: "hard_break", ...(mark ? { marks: [mark] } : {}) })) },
);
const contentArb = fc.array(inlineArb, { maxLength: 5 });
const stepArb = fc.record({ kind: fc.nat(11), block: fc.nat(9), at: fc.nat(99), size: fc.nat(8), inlines: fc.array(inlineArb, { maxLength: 2 }), mark: markArb });
type Step = typeof stepArb extends fc.Arbitrary<infer T> ? T : never;

/** The operations of the steps, each valid on what the ones before leave. Most stay in one block. */
function operationsOf(start: Doc, steps: readonly Step[]): Operation[] {
  const ops: Operation[] = [];
  let doc = start;
  let current = doc.blocks[0]!.id;
  steps.forEach(({ kind, block, at, size, inlines, mark }, i) => {
    if (block < 2) current = doc.blocks[at % doc.blocks.length]!.id;
    const target = doc.blocks.find((each) => each.id === current) ?? doc.blocks[0]!;
    const length = contentText(target.content!).length;
    const from = at % (length + 1);
    const to = Math.min(length, from + size);
    const blockId = target.id;
    const other = doc.blocks[size % doc.blocks.length]!.id;
    const op: Operation =
      kind < 3
        ? { type: "insert_inline", blockId, offset: from, inlines }
        : kind < 6
          ? { type: "remove_inline", blockId, offset: from, length: to - from }
          : kind < 8
            ? { type: "add_mark", blockId, from, to, mark }
            : kind < 10
              ? { type: "remove_mark", blockId, from, to, markType: mark.type, ...(size % 2 === 0 && mark.attrs ? { attrs: mark.attrs } : {}) }
              : kind === 10 || other === blockId
                ? { type: "split_block", blockId, offset: from, newBlockId: `n${i}` }
                : { type: "merge_block", blockId: other, intoBlockId: blockId };
    const applied = applyOperation(doc, op, defaultSchema);
    if (!applied.ok) return;
    ops.push(op);
    doc = applied.value.doc;
  });
  return ops;
}

function seeded(contents: readonly (readonly Inline[])[]): Uint8Array {
  const ydoc = new Y.Doc();
  const binding = bindYDoc(ydoc, { schema: defaultSchemaSpec, onRemoteTransaction: () => {} });
  binding.applyOperations(contents.map((content, index) => ({ type: "insert_block", parentId: null, index, block: { id: `p${index}`, type: "paragraph", content } })));
  return Y.encodeStateAsUpdate(ydoc);
}

function copyOf(update: Uint8Array, clientID: number): Y.Doc {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, update);
  ydoc.clientID = clientID;
  return ydoc;
}

/** Writes each batch in a transaction of its own. */
function write(ydoc: Y.Doc, batches: readonly (readonly Operation[])[]): void {
  const binding = bindYDoc(ydoc, { schema: defaultSchemaSpec, onRemoteTransaction: () => {} });
  for (const ops of batches) binding.applyOperations(ops);
  binding.destroy();
}

const read = (ydoc: Y.Doc): Doc => readDoc(ydoc, defaultSchemaSpec);

function authorOf(contents: readonly (readonly Inline[])[]) {
  const ydoc = copyOf(seeded(contents), 1);
  const editor = createEditor({ doc: read(ydoc), actor: { kind: "user", id: "author" } });
  bindEditor(ydoc, editor, { schema: defaultSchemaSpec });
  return { ydoc, editor };
}

describe("edits of one text written together", () => {
  it("leave what writing them one at a time leaves, and so does reading them", () => {
    fc.assert(
      fc.property(fc.array(contentArb, { minLength: 1, maxLength: 3 }), fc.array(stepArb, { minLength: 2, maxLength: 20 }), (contents, steps) => {
        const seed = seeded(contents);
        const [together, apart, reader] = [copyOf(seed, 1), copyOf(seed, 1), copyOf(seed, 2)];
        // Half an emoji can only join its other half within one transaction.
        const ops = operationsOf(read(together), steps).map((op): Operation => (op.type === "insert_inline" ? { ...op, inlines: op.inlines.map((inline) => ("text" in inline ? { ...inline, text: inline.text.length === 1 ? "z" : inline.text } : inline)) } : op));
        const editor = createEditor({ doc: read(reader), actor: { kind: "user", id: "reader" } });
        const binding = bindEditor(reader, editor, { schema: defaultSchemaSpec });
        write(together, [ops]);
        write(apart, ops.map((op) => [op]));
        expect(read(together)).toEqual(read(apart));
        Y.applyUpdate(reader, Y.encodeStateAsUpdate(together));
        expect(editor.doc).toEqual(read(together));
        binding.destroy();
      }),
      { numRuns: propertyRuns() },
    );
  });

  // A comment or suggestion mark is kept beside the text, so an emoji with one on half of it is still one string in Yjs.
  it.each<[string, Mark, 0 | 1]>([
    ["a comment on its first half", { type: "comment", attrs: { thread: "t1" } }, 0],
    ["a comment on its second half", { type: "comment", attrs: { thread: "t1" } }, 1],
    ["a suggested deletion of its first half", { type: "deletion", attrs: { suggestion: "s1", author } }, 0],
    ["a suggested deletion of its second half", { type: "deletion", attrs: { suggestion: "s1", author } }, 1],
  ])("keep an emoji with %s whole when all of it gets the mark and something is typed after it (#983)", (_name, mark, half) => {
    const seed = seeded([[0, 1].map((i): Inline => ({ text: emoji[i]!, ...(i === half ? { marks: [mark] } : {}) })).concat({ text: "xyz" })]);
    const ops: Operation[] = [
      { type: "add_mark", blockId: "p0", from: 0, to: 2, mark },
      { type: "insert_inline", blockId: "p0", offset: 4, inlines: [{ text: "a" }] },
    ];
    const people = [1, 2, 3].map((clientID) => {
      const ydoc = copyOf(seed, clientID);
      const editor = createEditor({ doc: read(ydoc), actor: { kind: "user", id: `u${clientID}` } });
      bindEditor(ydoc, editor, { schema: defaultSchemaSpec });
      return { ydoc, editor };
    });
    const [ann, ben] = people as [(typeof people)[0], (typeof people)[0]];
    expect(ann.editor.apply({ ops, actor: ann.editor.actor })).toMatchObject({ ok: true });
    // Someone else types elsewhere in it at the same time.
    expect(ben.editor.apply({ ops: [{ type: "insert_inline", blockId: "p0", offset: 5, inlines: [{ text: "!" }] }], actor: ben.editor.actor })).toMatchObject({ ok: true });
    const updates = people.map(({ ydoc }) => Y.encodeStateAsUpdate(ydoc));
    for (const { ydoc } of people) for (const update of updates) Y.applyUpdate(ydoc, update);
    for (const { ydoc, editor } of people) {
      expect(editor.doc.blocks[0]!.content).toEqual([{ text: emoji, marks: [mark] }, { text: "xyaz!" }]);
      expect(read(ydoc)).toEqual(editor.doc);
    }
  });

  it("read back what is stored after removing nothing in the middle of an emoji", () => {
    const seed = seeded([[{ text: `${emoji}a` }]]);
    const ops: Operation[] = [
      { type: "remove_inline", blockId: "p0", offset: 1, length: 0 },
      { type: "insert_inline", blockId: "p0", offset: 1, inlines: [{ text: "x" }] },
      { type: "remove_inline", blockId: "p0", offset: 1, length: 1 },
    ];
    const [together, apart] = [copyOf(seed, 1), copyOf(seed, 1)];
    write(together, [ops]);
    write(apart, ops.map((op) => [op]));
    expect(read(together)).toEqual(read(apart));
  });

  it("keep every offset the writer's editor has, and store no half of an emoji", () => {
    fc.assert(
      fc.property(fc.array(contentArb, { minLength: 1, maxLength: 3 }), fc.array(stepArb, { minLength: 2, maxLength: 20 }), (contents, steps) => {
        const ydoc = copyOf(seeded(contents), 1);
        let shown = read(ydoc);
        const binding = bindYDoc(ydoc, { schema: defaultSchemaSpec, onRemoteTransaction: () => {} });
        const ops = operationsOf(shown, steps);
        binding.applyOperations(ops);
        for (const op of ops) {
          const applied = applyOperation(shown, op, defaultSchema);
          if (!applied.ok) throw new Error(applied.error.message);
          shown = applied.value.doc;
        }
        // A half that was not joined is stored as U+FFFD, so the text can differ but never its length.
        expect(read(ydoc).blocks.map((block) => [block.id, contentText(block.content!).length])).toEqual(shown.blocks.map((block) => [block.id, contentText(block.content!).length]));
        // A half merged into another block in the transaction that inserted it can stay one for its writer.
        if (!ops.some((op) => op.type === "merge_block" || op.type === "split_block")) expect(JSON.stringify(read(ydoc))).not.toMatch(/\\ud[89a-f]/i);
        binding.destroy();
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("store what their author sees: text replaced between formatting that starts and formatting that stays", () => {
    const marks: readonly Mark[] = [{ type: "bold" }, { type: "link", attrs: { href: "https://a.example" } }, { type: "highlight", attrs: { color: "yellow" } }];
    for (const mark of marks) {
      const { ydoc, editor } = authorOf([[{ text: "one two " }, { text: "three four", marks: [mark] }]]);
      const ops: Operation[] = [
        { type: "add_mark", blockId: "p0", from: 0, to: 4, mark },
        { type: "remove_inline", blockId: "p0", offset: 4, length: 9 },
        { type: "insert_inline", blockId: "p0", offset: 4, inlines: [{ text: "TWO THREE" }] },
      ];
      expect(editor.apply({ ops, actor: editor.actor })).toMatchObject({ ok: true });
      expect(editor.doc.blocks[0]!.content).toEqual([{ text: "one ", marks: [mark] }, { text: "TWO THREE" }, { text: " four", marks: [mark] }]);
      expect(read(ydoc)).toEqual(editor.doc);
    }
  });

  it("store what their author sees, whatever mix of formatting, links and highlights", () => {
    const formatArb = fc.constantFrom<Mark>({ type: "bold" }, { type: "italic" }, { type: "link", attrs: { href: "https://a.example" } }, { type: "link", attrs: { href: "https://b.example" } }, { type: "highlight", attrs: { color: "yellow" } }, { type: "highlight", attrs: { color: "red" } });
    const runArb = fc.record({ text: fc.constantFrom("ab", "cde", "fghi"), mark: fc.option(formatArb) }).map(({ text, mark }): Inline => ({ text, ...(mark ? { marks: [mark] } : {}) }));
    const editArb = fc.record({ kind: fc.constantFrom("format", "clear", "replace", "replace"), at: fc.nat(99), size: fc.integer({ min: 1, max: 6 }), mark: formatArb, inserted: runArb });
    fc.assert(
      fc.property(fc.array(runArb, { minLength: 2, maxLength: 5 }), fc.array(fc.array(editArb, { minLength: 2, maxLength: 6 }), { minLength: 1, maxLength: 3 }), (content, batches) => {
        const { ydoc, editor } = authorOf([content]);
        for (const edits of batches) {
          let { length } = contentText(editor.doc.blocks[0]!.content!);
          const ops = edits.flatMap(({ kind, at, size, mark, inserted }): Operation[] => {
            const from = at % (length + 1);
            const to = Math.min(length, from + size);
            if (kind === "format") return [{ type: "add_mark", blockId: "p0", from, to, mark }];
            if (kind === "clear") return [{ type: "remove_mark", blockId: "p0", from, to, markType: mark.type }];
            length += from - to + contentText([inserted]).length;
            return [{ type: "remove_inline", blockId: "p0", offset: from, length: to - from }, { type: "insert_inline", blockId: "p0", offset: from, inlines: [inserted] }];
          });
          expect(editor.apply({ ops, actor: editor.actor })).toMatchObject({ ok: true });
          expect(read(ydoc)).toEqual(editor.doc);
        }
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("leave formatting someone else removes at the same time removed", () => {
    const link: Mark = { type: "link", attrs: { href: "https://a.example" } };
    const seed = seeded([[{ text: "abcdefgh" }, { text: "ijkl", marks: [link] }, { text: "mnop", marks: [{ type: "italic" }] }]]);
    const [writer, peer] = [copyOf(seed, 1), copyOf(seed, 2)];
    write(writer, [[8, 12].flatMap((offset): Operation[] => [{ type: "remove_inline", blockId: "p0", offset, length: 3 }, { type: "insert_inline", blockId: "p0", offset, inlines: [{ text: "XYZ" }] }])]);
    write(peer, [[{ type: "remove_mark", blockId: "p0", from: 8, to: 12, markType: "link" }]]);
    const [fromWriter, fromPeer] = [Y.encodeStateAsUpdate(writer), Y.encodeStateAsUpdate(peer)];
    Y.applyUpdate(writer, fromPeer);
    Y.applyUpdate(peer, fromWriter);
    expect(read(writer).blocks[0]!.content).toEqual([{ text: "abcdefghXYZlXYZ" }, { text: "p", marks: [{ type: "italic" }] }]);
    expect(read(peer)).toEqual(read(writer));
  });

  it("replace a paragraph of 130,000 formatted runs at once", () => {
    const runs = 130_000;
    const ydoc = copyOf(seeded([Array.from({ length: runs }, (_, i): Inline => (i % 2 === 0 ? { text: "a" } : { text: "b", marks: [{ type: "bold" }] }))]), 1);
    write(ydoc, [[{ type: "remove_inline", blockId: "p0", offset: 0, length: runs }, { type: "insert_inline", blockId: "p0", offset: 0, inlines: [{ text: "z" }] }]]);
    expect(read(ydoc).blocks[0]!.content).toEqual([{ text: "z" }]);
  });

  it("keep what someone else types into the same text at the same time", () => {
    const seed = seeded([[{ text: "one two three" }]]);
    const [writer, peer] = [copyOf(seed, 1), copyOf(seed, 2)];
    const replaced = [8, 4, 0].flatMap((offset, i): Operation[] => [
      { type: "remove_inline", blockId: "p0", offset, length: [5, 3, 3][i]! },
      { type: "insert_inline", blockId: "p0", offset, inlines: [{ text: ["3", "2", "1"][i]!, marks: [{ type: "bold" }] }] },
    ]);
    write(writer, [replaced]);
    write(peer, [[{ type: "insert_inline", blockId: "p0", offset: 6, inlines: [{ text: "X" }] }, { type: "insert_inline", blockId: "p0", offset: 4, inlines: [{ text: "Y" }] }]]);
    const [fromWriter, fromPeer] = [Y.encodeStateAsUpdate(writer), Y.encodeStateAsUpdate(peer)];
    Y.applyUpdate(writer, fromPeer);
    Y.applyUpdate(peer, fromWriter);
    expect(read(writer)).toEqual(read(peer));
    const text = contentText(read(writer).blocks[0]!.content!);
    expect(text).toMatch(/^1 [2XY]{3} 3$/);
  });

  it("write what comes before an operation that fails, as one at a time does", () => {
    const ydoc = copyOf(seeded([[{ text: "abc" }]]), 1);
    const insert = (offset: number): Operation => ({ type: "insert_inline", blockId: "p0", offset, inlines: [{ text: "-" }] });
    expect(() => write(ydoc, [[insert(0), insert(1), insert(99), insert(0)]])).toThrow(RangeError);
    expect(contentText(read(ydoc).blocks[0]!.content!)).toBe("--abc");
  });
});
