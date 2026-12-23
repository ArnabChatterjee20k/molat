// Three editors run real commands on one document, with updates delivered in any order. Edits that
// are valid on their own combine into documents the schema refuses (#748, #753): every editor must
// take every update, hold a valid document, and show what `readDoc` reads.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import { createEditor, isTextRun, validateDoc, type Block, type Doc, type Editor, type Operation } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf } from "../src/layout.ts";

const fromPeer = Symbol("peer");
const p = (id: string, ...content: NonNullable<Block["content"]>): Block => ({ id, type: "paragraph", content: content.length > 0 ? content : [{ text: `${id} text` }] });
const item = (id: string, type = "list_item", ...more: Block[]): Block => ({ id, type, ...(type === "task_item" ? { attrs: { checked: true } } : {}), children: [p(`p${id}`), ...more] });
const cell = (id: string, column: string): Block => ({ id, type: "table_cell", attrs: { column }, children: [p(`p${id}`)] });

const start: readonly Block[] = [
  p("a", { text: "one ", marks: [{ type: "bold" }] }, { type: "hard_break" }, { text: "two" }, { type: "mention", attrs: { id: "u", label: "Ada" } }),
  { id: "code", type: "code_block", content: [{ text: "x\ny" }] },
  { id: "B", type: "bullet_list", children: [item("b1"), item("b2", "list_item", { id: "BB", type: "bullet_list", children: [item("b3")] })] },
  { id: "T", type: "task_list", children: [item("t1", "task_item")] },
  { id: "Q", type: "blockquote", children: [p("q1")] },
  {
    id: "table",
    type: "table",
    children: [
      { id: "c1", type: "table_column" },
      { id: "c2", type: "table_column" },
      { id: "r1", type: "table_row", children: [cell("x11", "c1"), cell("x12", "c2")] },
      { id: "r2", type: "table_row", children: [cell("x21", "c1"), cell("x22", "c2")] },
    ],
  },
];

interface Side {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  readonly refused: string[];
  readonly waiting: Uint8Array[];
}

function createSides(count: number): Side[] {
  const seed = new Y.Doc();
  seed.clientID = 1;
  const loader = bindYDoc(seed, { onRemoteTransaction: () => {} });
  loader.applyOperations(start.map((block, index): Operation => ({ type: "insert_block", parentId: null, index, block })));
  loader.destroy();
  const sides: Side[] = [];
  for (let i = 0; i < count; i++) {
    const ydoc = new Y.Doc();
    ydoc.clientID = i + 2;
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed), fromPeer);
    const editor = createEditor({ doc: readDoc(ydoc), actor: { kind: "user", id: `u${i}` } });
    const refused: string[] = [];
    bindEditor(ydoc, editor, { onRemoteRefused: (error) => refused.push(error.message) });
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== fromPeer) for (const side of sides) if (side.ydoc !== ydoc) side.waiting.push(update);
    });
    sides.push({ ydoc, editor, refused, waiting: [] });
  }
  return sides;
}

const all = (doc: Doc): Block[] => {
  const found: Block[] = [];
  const visit = (block: Block): void => {
    found.push(block);
    block.children?.forEach(visit);
  };
  doc.blocks.forEach(visit);
  return found;
};
const lengthOf = (block: Block): number => (block.content ?? []).reduce((length, inline) => length + (isTextRun(inline) ? inline.text.length : 1), 0);

const commands: readonly (readonly [string, Record<string, unknown>?])[] = [
  ["insertText", { text: "z" }],
  ["deleteBackward"],
  ["deleteSelection"],
  ["splitBlock"],
  ["joinBackward"],
  ["joinForward"],
  ["toggleMark", { type: "bold" }],
  ["toggleMark", { type: "code" }],
  ["setMark", { type: "link", attrs: { href: "https://example.com" } }],
  ["removeMark", { type: "bold" }],
  ["setBlockType", { type: "code_block" }],
  ["setBlockType", { type: "code_block" }],
  ["setBlockType", { type: "paragraph" }],
  ["setBlockType", { type: "heading", attrs: { level: 2 } }],
  ["toggleList", { type: "bullet_list" }],
  ["toggleList", { type: "ordered_list" }],
  ["toggleList", { type: "task_list" }],
  ["toggleContainer", { type: "blockquote" }],
  ["indent"],
  ["outdent"],
  ["insertHardBreak"],
  ["insertAtom", { type: "mention", attrs: { id: "v", label: "Bob" } }],
  ["addComment", { thread: "c" }],
  ["insertRowAfter"],
  ["deleteRow"],
  ["insertColumnAfter"],
  ["deleteColumn"],
  ["mergeCells"],
  ["splitCell"],
  ["toggleHeaderRow"],
  ["toggleCaption"],
  ["setSuggesting", { on: true }],
  ["setSuggesting", { on: false }],
  ["undo"],
  ["undo"],
  ["undo"],
  ["redo"],
];

interface Step {
  readonly side: number;
  readonly kind: "command" | "clash" | "move" | "remove" | "check" | "resolve" | "deliver";
  readonly pick: number;
  readonly at: number;
  readonly to: number;
}
const step: fc.Arbitrary<Step> = fc.record({
  side: fc.nat(2),
  kind: fc.constantFrom("command", "command", "command", "clash", "clash", "clash", "clash", "move", "remove", "check", "resolve", "deliver", "deliver", "deliver", "deliver"),
  pick: fc.nat(10_000),
  at: fc.nat(10_000),
  to: fc.nat(10_000),
});

/** Edits that break the schema when someone else makes another of the same group at the same time, all on one block. */
const clashes: readonly (readonly [string, Record<string, unknown>?])[][] = [
  [["setBlockType", { type: "code_block" }], ["setBlockType", { type: "code_block" }], ["setBlockType", { type: "paragraph" }], ["toggleMark", { type: "bold" }], ["insertHardBreak"], ["insertAtom", { type: "mention", attrs: { id: "v", label: "Bob" } }], ["insertText", { text: "z" }], ["undo"]],
  [["toggleList", { type: "task_list" }], ["toggleList", { type: "ordered_list" }], ["toggleList", { type: "bullet_list" }], ["splitBlock"], ["splitBlock"], ["undo"]],
];

function run({ editor }: Side, { kind, pick, at, to }: Step): void {
  const blocks = all(editor.doc);
  const block = blocks[at % blocks.length]!;
  const apply = (ops: Operation[]): void => void editor.apply({ ops, actor: editor.actor });
  switch (kind) {
    case "clash":
    case "command": {
      const texts = blocks.filter((each) => each.content !== undefined);
      if (texts.length === 0) return;
      const group = kind === "clash" ? at % 2 : undefined;
      const text = texts.find((each) => group !== undefined && each.id === ["a", "pb1"][group]) ?? texts[at % texts.length]!;
      const from = to % (lengthOf(text) + 1);
      const cells = blocks.filter((each) => each.type === "table_cell");
      const [name, args] = (group === undefined ? commands : clashes[group]!)[pick % (group === undefined ? commands : clashes[group]!).length]!;
      const selectionAfter = { kind: "text", anchor: { blockId: text.id, offset: from }, head: { blockId: text.id, offset: Math.min(lengthOf(text), from + (to % 4)) } } as const;
      editor.apply({ ops: [], actor: editor.actor, selectionAfter });
      editor.run(name as "undo", (name === "mergeCells" ? { cellIds: cells.slice(to % Math.max(1, cells.length)).slice(0, 2).map(({ id }) => id) } : args) as undefined);
      return;
    }
    case "move": {
      const parents = [null, ...blocks.filter((each) => each.children !== undefined)];
      const parent = parents[to % parents.length]!;
      const itemType = parent === null ? undefined : parent.type === "task_list" ? "task_item" : parent.type.endsWith("_list") ? "list_item" : undefined;
      const isItem = block.type.endsWith("_item");
      const ops: Operation[] = [{ type: "move_block", blockId: block.id, parentId: parent?.id ?? null, index: 0 }];
      if (isItem && itemType !== undefined && itemType !== block.type) ops.push({ type: "set_block", blockId: block.id, blockType: itemType, attrs: {} });
      return apply(ops);
    }
    case "remove":
      return apply([{ type: "remove_block", blockId: block.id }]);
    case "check": {
      const items = blocks.filter((each) => each.type === "task_item");
      const task = items[at % Math.max(1, items.length)];
      if (task) apply([{ type: "set_block", blockId: task.id, attrs: { checked: task.attrs?.checked !== true } }]);
      return;
    }
    case "resolve": {
      const suggestions = blocks.flatMap((each) => [
        ...(each.suggestion === undefined ? [] : [each.suggestion.suggestion]),
        ...(each.content ?? []).flatMap((inline) => (inline.marks ?? []).flatMap((mark) => (typeof mark.attrs?.suggestion === "string" ? [mark.attrs.suggestion] : []))),
      ]);
      const suggestion = suggestions[at % Math.max(1, suggestions.length)];
      if (suggestion !== undefined) editor.run(pick % 2 === 0 ? "acceptSuggestion" : "rejectSuggestion", { suggestion });
      return;
    }
  }
}

const isWaiting = (ydoc: Y.Doc): boolean => ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null;

/** Whether some block's stored type or text differs from what `readDoc` shows: the case these tests are about. */
function isShownOtherwise(ydoc: Y.Doc): boolean {
  const entries = blocksOf(ydoc);
  const shown = all(readDoc(ydoc));
  if (shown.some((block) => entries.has(block.id) && entries.get(block.id)!.get("type") !== block.type)) return true;
  // With no code block in the way, everything stored in it shows.
  const asParagraphs = new Y.Doc();
  Y.applyUpdate(asParagraphs, Y.encodeStateAsUpdate(ydoc));
  for (const block of shown) if (block.type === "code_block") blocksOf(asParagraphs).get(block.id)!.set("type", "paragraph");
  const plain = new Map(all(readDoc(asParagraphs)).map((block) => [block.id, block]));
  return shown.some((block) => block.type === "code_block" && JSON.stringify(plain.get(block.id)?.content) !== JSON.stringify(block.content));
}

describe("edits that combine into a document the schema refuses (property)", () => {
  // Three tests that share the runs, so each has a time limit of its own.
  const parts = [1, 2, 3];
  it.each(parts)("every editor takes every update and shows what readDoc reads, part %s", () => {
    // Each run is three editors with undo, all checked after every step: about ten times what most properties do.
    const runCount = Math.ceil(propertyRuns() / 4 / parts.length);
    let repaired = 0;
    fc.assert(
      fc.property(fc.array(step, { minLength: 10, maxLength: 45 }), (steps) => {
        const sides = createSides(3);
        const check = (side: Side): void => {
          expect(side.refused).toEqual([]);
          const valid = validateDoc(side.editor.doc, side.editor.schema);
          expect(valid.ok ? "valid" : valid.error.message).toBe("valid");
          if (!isWaiting(side.ydoc)) expect(side.editor.doc).toEqual(readDoc(side.ydoc));
          const read = validateDoc(readDoc(side.ydoc), side.editor.schema);
          expect(read.ok ? "valid" : read.error.message).toBe("valid");
        };
        const deliver = (side: Side, pick: number): void => {
          const [update] = side.waiting.splice(pick, 1);
          if (update === undefined) return;
          // Watching writes nothing.
          const before = Y.getState(side.ydoc.store, side.ydoc.clientID);
          Y.applyUpdate(side.ydoc, update, fromPeer);
          expect(Y.getState(side.ydoc.store, side.ydoc.clientID)).toBe(before);
          check(side);
        };
        for (const each of steps) {
          const side = sides[each.side]!;
          if (each.kind === "deliver") deliver(side, each.pick % 4 === 0 ? each.at % Math.max(1, side.waiting.length) : 0);
          else {
            run(side, each);
            check(side);
          }
        }
        for (const side of sides) while (side.waiting.length > 0) deliver(side, 0);
        for (const from of sides) for (const to of sides) if (from !== to) Y.applyUpdate(to.ydoc, Y.encodeStateAsUpdate(from.ydoc), fromPeer);
        const expected = readDoc(sides[0]!.ydoc);
        for (const side of sides) {
          check(side);
          expect(side.editor.doc).toEqual(expected);
        }
        const fresh = new Y.Doc();
        Y.applyUpdate(fresh, Y.encodeStateAsUpdate(sides[0]!.ydoc));
        expect(readDoc(fresh)).toEqual(expected);
        if (isShownOtherwise(sides[0]!.ydoc)) repaired++;
      }),
      { numRuns: runCount },
    );
    // About one in five ends with such a block; too few runs to tell say nothing.
    if (runCount >= 100) expect(repaired).toBeGreaterThan(runCount / 20);
  });
});

describe("joining text shown in another form (property)", () => {
  interface Edit {
    readonly side: number;
    readonly kind: "join" | "type" | "split" | "delete" | "retype" | "undo" | "redo";
    readonly block: number;
    readonly at: number;
    /** Who brings this person up to date after it, with everything they have at once; undefined: nobody yet. */
    readonly from: number | undefined;
  }
  const edit: fc.Arbitrary<Edit> = fc.record({
    side: fc.nat(2),
    kind: fc.constantFrom("join", "join", "join", "type", "type", "split", "delete", "retype", "undo", "redo"),
    block: fc.nat(100),
    at: fc.nat(100),
    from: fc.option(fc.nat(2), { nil: undefined }),
  });
  const extras: readonly NonNullable<Block["content"]>[number][] = [
    { type: "hard_break" },
    { type: "mention", attrs: { id: "u", label: "Ada" } },
    { text: "bold", marks: [{ type: "bold" }] },
    { text: "plain" },
  ];
  const blockStart: fc.Arbitrary<{ isCode: boolean; extra: number[] }> = fc.record({ isCode: fc.boolean(), extra: fc.array(fc.nat(extras.length - 1), { maxLength: 2 }) });

  it.each([1, 2, 3, 4])("every editor takes several joins and edits in one update, and shows what readDoc reads, part %s", () => {
    fc.assert(
      fc.property(fc.array(blockStart, { minLength: 4, maxLength: 4 }), fc.array(edit, { minLength: 3, maxLength: 16 }), (starts, edits) => {
        const sides = createSides(3);
        const everyone = [0, 1, 2];
        const bring = (to: number, from: number): void => {
          const side = sides[to]!;
          Y.applyUpdate(side.ydoc, Y.encodeStateAsUpdate(sides[from]!.ydoc, Y.encodeStateVector(side.ydoc)), fromPeer);
          expect(side.refused).toEqual([]);
          expect(side.editor.doc).toEqual(readDoc(side.ydoc));
          expect(validateDoc(side.editor.doc, side.editor.schema)).toMatchObject({ ok: true });
        };
        const bringAll = (): void => {
          for (let round = 0; round < 2; round++) for (const to of everyone) for (const from of everyone) if (to !== from) bring(to, from);
        };
        const apply = ({ editor }: Side, ops: Operation[]): void => expect(editor.apply({ ops, actor: editor.actor })).toMatchObject({ ok: true });
        // Only paragraphs, which one person makes code while another puts in what code can't have.
        apply(sides[0]!, [...start.map(({ id }): Operation => ({ type: "remove_block", blockId: id })), ...starts.map((_, index): Operation => ({ type: "insert_block", parentId: null, index, block: p(`t${index}`) }))]);
        bringAll();
        starts.forEach(({ isCode, extra }, index) => {
          const blockId = `t${index}`;
          if (isCode) apply(sides[0]!, [{ type: "set_block", blockId, blockType: "code_block", attrs: {} }]);
          if (extra.length > 0) apply(sides[1]!, extra.map((which): Operation => ({ type: "insert_inline", blockId, offset: 1, inlines: [extras[which]!] })));
        });
        bringAll();
        for (const { side: who, kind, block, at, from } of edits) {
          const { editor } = sides[who]!;
          const target = editor.doc.blocks[block % editor.doc.blocks.length]!;
          const offset = kind === "join" ? 0 : at % (lengthOf(target) + 1);
          editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: { blockId: target.id, offset }, head: { blockId: target.id, offset } } });
          if (kind === "join") editor.run("joinBackward");
          else if (kind === "type") editor.run("insertText", { text: "z" });
          else if (kind === "split") editor.run("splitBlock");
          else if (kind === "delete") editor.run("deleteBackward");
          else if (kind === "retype") editor.run("setBlockType", { type: at % 2 === 0 ? "code_block" : "paragraph" });
          else editor.run(kind);
          if (from !== undefined && from !== who) bring(who, from);
        }
        bringAll();
        for (const side of sides) expect(side.editor.doc).toEqual(sides[0]!.editor.doc);
      }),
      // Three editors, all checked after every update. The four parts share the runs.
      { numRuns: Math.ceil(propertyRuns() / 2 / 4) },
    );
  });
});
