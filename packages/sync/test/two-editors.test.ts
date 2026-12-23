// Two real editors bound to their own Y.Docs, in suggestion mode: each editor's Doc must be what
// its Y.Doc holds, whatever the two of them suggest, accept, reject and undo (#729).
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import { createEditor, defaultSchemaSpec, type Block, type BlockId, type Doc, type Editor, type Mark, type Operation, type SchemaSpec } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf } from "../src/layout.ts";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });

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

function suggestionIds(doc: Doc): string[] {
  const ids = new Set<string>();
  for (const { block } of placedBlocks(doc)) {
    if (block.suggestion !== undefined) ids.add(block.suggestion.suggestion);
    for (const inline of block.content ?? []) for (const mark of inline.marks ?? []) if (typeof mark.attrs?.suggestion === "string") ids.add(mark.attrs.suggestion);
  }
  return [...ids];
}

const deletion = (suggestion: string, author: string): Mark => ({ type: "deletion", attrs: { suggestion, author: { kind: "user", id: author } } });
const marksIn = (doc: Doc): (readonly Mark[])[] => (doc.blocks[0]!.content ?? []).map((inline) => inline.marks ?? []);

describe("marks that stack in an editor created without a schema (#729)", () => {
  it("two deletion suggestions on the same text are both stored and shown on both sides", () => {
    const pair = new Pair([p("x", "hi")]);
    const [a, b] = pair.sides;
    a.editor.apply({ ops: [{ type: "add_mark", blockId: "x", from: 0, to: 2, mark: deletion("s1", "u0") }], actor: a.editor.actor });
    pair.settle();
    b.editor.apply({ ops: [{ type: "add_mark", blockId: "x", from: 0, to: 2, mark: deletion("s2", "u1") }], actor: b.editor.actor });
    pair.settle();
    for (const { editor, ydoc } of pair.sides) {
      expect(marksIn(editor.doc)).toEqual([[deletion("s1", "u0"), deletion("s2", "u1")]]);
      expect(marksIn(readDoc(ydoc))).toEqual([[deletion("s1", "u0"), deletion("s2", "u1")]]);
    }
  });

  it("two comments on the same text are both stored and shown on both sides", () => {
    const pair = new Pair([p("x", "hi")]);
    const comment = (thread: string): Mark => ({ type: "comment", attrs: { thread } });
    pair.sides.forEach(({ editor }, i) => {
      editor.apply({ ops: [{ type: "add_mark", blockId: "x", from: 0, to: 2, mark: comment(`t${i}`) }], actor: editor.actor });
      pair.settle();
    });
    for (const { editor, ydoc } of pair.sides) expect([marksIn(editor.doc), marksIn(readDoc(ydoc))]).toEqual([[[comment("t0"), comment("t1")]], [[comment("t0"), comment("t1")]]]);
  });

  it("code added to bold text replaces the bold in the Y.Doc too, as it does in the editor", () => {
    const pair = new Pair([p("x", "hi")]);
    const [{ editor }] = pair.sides;
    for (const type of ["bold", "code"]) editor.apply({ ops: [{ type: "add_mark", blockId: "x", from: 0, to: 2, mark: { type } }], actor: editor.actor });
    pair.settle();
    expect(marksIn(editor.doc)).toEqual([[{ type: "code" }]]);
    pair.expectEditorsMatch();
  });

  it("a deletion stored by its type alone, by an older client, stacks with a new one, shows once and can be removed", () => {
    // How a binding with no mark rules stored it.
    const withoutRules: SchemaSpec = { ...defaultSchemaSpec, marks: { deletion: {} } };
    const ydoc = new Y.Doc();
    const older = bindYDoc(ydoc, { schema: withoutRules, onRemoteTransaction: () => {} });
    older.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { ...p("x", "hi"), content: [{ text: "hi", marks: [deletion("s1", "u0")] }] } }]);
    older.destroy();
    const editor = createEditor({ doc: readDoc(ydoc) });
    bindEditor(ydoc, editor);
    const apply = (op: Operation): void => {
      expect(editor.apply({ ops: [op], actor: editor.actor })).toMatchObject({ ok: true });
      expect(readDoc(ydoc)).toEqual(editor.doc);
    };
    apply({ type: "add_mark", blockId: "x", from: 0, to: 2, mark: deletion("s2", "u1") });
    expect(marksIn(editor.doc)).toEqual([[deletion("s1", "u0"), deletion("s2", "u1")]]);
    apply({ type: "add_mark", blockId: "x", from: 0, to: 2, mark: deletion("s1", "u0") });
    expect(marksIn(readDoc(ydoc))).toEqual([[deletion("s1", "u0"), deletion("s2", "u1")]]);
    apply({ type: "remove_mark", blockId: "x", from: 0, to: 2, markType: "deletion", attrs: deletion("s1", "u0").attrs! });
    expect(marksIn(readDoc(ydoc))).toEqual([[deletion("s2", "u1")]]);
    expect(blocksOf(ydoc).size).toBe(1);
  });
});

describe("marks stored by their type alone, by an older client with no schema (#729)", () => {
  const bold: Mark = { type: "bold" };
  const comment: Mark = { type: "comment", attrs: { thread: "t1" } };
  const openStoredByOlderClient = (content: NonNullable<Block["content"]>) => {
    const ydoc = new Y.Doc();
    const older = bindYDoc(ydoc, { schema: { ...defaultSchemaSpec, marks: {} }, onRemoteTransaction: () => {} });
    older.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "paragraph", content } }]);
    older.destroy();
    const editor = createEditor({ doc: readDoc(ydoc) });
    return { ydoc, editor, binding: bindEditor(ydoc, editor) };
  };
  const cases: [string, Mark[], Operation, Mark[]][] = [
    ["bold is removed", [bold, comment, deletion("s1", "u0")], { type: "remove_mark", blockId: "x", from: 0, to: 2, markType: "bold" }, [comment, deletion("s1", "u0")]],
    ["code replaces bold", [bold, comment, deletion("s1", "u0")], { type: "add_mark", blockId: "x", from: 0, to: 2, mark: { type: "code" } }, [{ type: "code" }, comment, deletion("s1", "u0")]],
    ["another comment is removed", [comment], { type: "remove_mark", blockId: "x", from: 0, to: 2, markType: "comment", attrs: { thread: "t2" } }, [comment]],
  ];
  it.each(cases)("stay when %s", (_, marks, op, expected) => {
    const { ydoc, editor, binding } = openStoredByOlderClient([{ text: "hi", marks }]);
    // Written straight to the Y.Doc when it changes nothing, as the engine leaves such an op out.
    const before = editor.doc;
    editor.apply({ ops: [op], actor: editor.actor });
    if (editor.doc === before) binding.applyOperations([op]);
    expect(marksIn(editor.doc)).toEqual([expected]);
    expect(readDoc(ydoc)).toEqual(editor.doc);
  });

  it("stay as they are where the same comment is added over more text", () => {
    // Its extra comes from a newer client; a second copy without it would show as another comment.
    const stored: Mark = { ...comment, extra: { note: 1 } };
    const { ydoc, editor } = openStoredByOlderClient([{ text: "h", marks: [stored] }, { text: "i" }]);
    expect(editor.apply({ ops: [{ type: "add_mark", blockId: "x", from: 0, to: 2, mark: comment }], actor: editor.actor }).ok).toBe(true);
    expect(marksIn(editor.doc)).toEqual([[stored], [comment]]);
    expect(readDoc(ydoc)).toEqual(editor.doc);
  });
});

const kinds = ["type", "remove", "split", "removeBlock", "retype", "move", "undo", "redo", "accept", "reject", "comment", "format"] as const;
const edit = fc.record({ side: fc.nat(1), kind: fc.constantFrom(...kinds), at: fc.nat(), size: fc.integer({ min: 1, max: 4 }), target: fc.nat(), delivers: fc.array(fc.nat(), { maxLength: 3 }) });

/** Makes one edit in an editor, as its user would; one the editor refuses changes nothing. */
function makeEdit(editor: Editor, { kind, at, size, target }: { kind: (typeof kinds)[number]; at: number; size: number; target: number }, newId: () => string): void {
  const placed = placedBlocks(editor.doc);
  const block = placed[at % Math.max(1, placed.length)];
  if (block === undefined) return;
  const { id: blockId, content } = block.block;
  const length = (content ?? []).reduce((sum, inline) => sum + ("text" in inline && typeof inline.text === "string" ? inline.text.length : 1), 0);
  const offset = target % (length + 1);
  const to = Math.min(length, offset + size);
  const apply = (op: Operation): void => void editor.apply({ ops: [op], actor: editor.actor });
  switch (kind) {
    case "type":
      return apply({ type: "insert_inline", blockId, offset, inlines: [{ text: "xyz!".slice(0, size) }] });
    case "remove":
      return apply({ type: "remove_inline", blockId, offset, length: to - offset });
    case "split":
      return apply({ type: "split_block", blockId, offset, newBlockId: newId() });
    case "removeBlock":
      return apply({ type: "remove_block", blockId });
    case "retype":
      return apply({ type: "set_block", blockId, blockType: "heading", attrs: { level: size } });
    case "comment":
      return apply({ type: "add_mark", blockId, from: offset, to, mark: { type: "comment", attrs: { thread: `t${size}` } } });
    case "format":
      return apply({ type: "add_mark", blockId, from: offset, to, mark: { type: ["bold", "code", "superscript", "subscript"][size - 1]! } });
    case "move": {
      const next = placed[target % placed.length]!;
      editor.run("setSuggesting", { on: false });
      apply({ type: "move_block", blockId, parentId: next.parentId, index: next.index });
      return void editor.run("setSuggesting", { on: true });
    }
    case "accept":
    case "reject": {
      const ids = suggestionIds(editor.doc);
      if (ids.length > 0) editor.run(kind === "accept" ? "acceptSuggestion" : "rejectSuggestion", { suggestion: ids[target % ids.length] });
      return;
    }
    default:
      return void editor.run(kind);
  }
}

describe("two editors in suggestion mode", () => {
  // The two parts of each share the runs, so each has a time limit of its own.
  it.each([
    ["with no schema", 1, undefined],
    ["with no schema", 2, undefined],
    ["with the default schema", 1, defaultSchemaSpec],
    ["with the default schema", 2, defaultSchemaSpec],
  ])("%s: each editor equals its Y.Doc after every edit and delivery, and both end the same, part %s", (_, _part, schema) => {
    fc.assert(
      fc.property(fc.array(edit, { maxLength: 30 }), (edits) => {
        const pair = new Pair([p("a", "hello a"), p("b", "hello b"), { id: "q", type: "blockquote", children: [p("q1", "quote")] }], schema);
        for (const { editor } of pair.sides) editor.run("setSuggesting", { on: true });
        let ids = 0;
        for (const { side, delivers, ...step } of edits) {
          makeEdit(pair.sides[side]!.editor, step, () => `n${ids++}`);
          pair.expectEditorsMatch();
          for (const pick of delivers) {
            pair.deliver(pick);
            pair.expectEditorsMatch();
          }
        }
        pair.settle();
        pair.expectEditorsMatch();
        expect(pair.sides[1].editor.doc).toEqual(pair.sides[0].editor.doc);
      }),
      { numRuns: Math.ceil(propertyRuns() / 2) },
    );
  });
});

describe("two people suggest moving the same block at the same time (#543)", () => {
  const original = (): Block[] => [p("a", "a"), { id: "q", type: "blockquote", children: [p("b", "b"), p("c", "c")] }, p("d", "d")];
  const moveTo = (index: number): Operation => ({ type: "move_block", blockId: "b", parentId: null, index });

  /** Both suggest a move of "b" before either hears of the other's, then everything arrives. */
  function moved(): Pair {
    const pair = new Pair(original());
    for (const [i, { editor }] of pair.sides.entries()) {
      expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
      expect(editor.apply({ ops: [moveTo(i === 0 ? 0 : 3)], actor: editor.actor }).ok).toBe(true);
    }
    pair.settle();
    return pair;
  }

  it("the block has one place, and one by one in any order, accepting or rejecting both leaves no trace of the other", () => {
    for (const command of ["acceptSuggestion", "rejectSuggestion"]) {
      for (const isReversed of [false, true]) {
        const pair = moved();
        const [first, second] = pair.sides;
        expect(first.editor.doc).toEqual(second.editor.doc);
        const ids = suggestionIds(first.editor.doc);
        expect(ids).toHaveLength(2);
        for (const suggestion of isReversed ? ids.reverse() : ids) expect(first.editor.run(command, { suggestion }).ok).toBe(true);
        pair.settle();
        pair.expectEditorsMatch();
        expect(second.editor.doc).toEqual(first.editor.doc);
        const after = first.editor.doc.blocks.map((block) => block.id);
        if (command === "rejectSuggestion") expect(first.editor.doc.blocks).toEqual(original());
        else expect([["b", "a", "q", "d"], ["a", "q", "d", "b"]]).toContainEqual(after);
      }
    }
  });

  it("one accepts a move while the other rejects it: the block stays, in one place", () => {
    const pair = new Pair(original());
    const [first, second] = pair.sides;
    expect(first.editor.run("setSuggesting", { on: true }).ok).toBe(true);
    expect(first.editor.apply({ ops: [moveTo(3)], actor: first.editor.actor }).ok).toBe(true);
    pair.settle();
    const [suggestion] = suggestionIds(first.editor.doc);
    expect(first.editor.run("acceptSuggestion", { suggestion: suggestion! }).ok).toBe(true);
    expect(second.editor.run("rejectSuggestion", { suggestion: suggestion! }).ok).toBe(true);
    pair.settle();
    pair.expectEditorsMatch();
    expect(second.editor.doc).toEqual(first.editor.doc);
    expect(suggestionIds(first.editor.doc)).toEqual([]);
    expect(placedBlocks(first.editor.doc).map(({ block }) => block.id).sort()).toEqual(["a", "b", "c", "d", "q"]);
  });
});

describe("two people act on one block at the same time, and its text stays (#543)", () => {
  const item = (id: string, ...children: Block[]): Block => ({ id, type: "list_item", children });
  const textOf = (doc: Doc): string => placedBlocks(doc).flatMap(({ block }) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : ""))).join("|");
  const caretIn = (editor: Editor, blockId: BlockId, offset = 0): void => {
    const at = { blockId, offset };
    expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: at, head: at } }).ok).toBe(true);
  };
  const suggesting = (blocks: Block[]): Pair => {
    const pair = new Pair(blocks);
    for (const { editor } of pair.sides) expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
    return pair;
  };
  const settled = (pair: Pair): Doc => {
    pair.settle();
    pair.expectEditorsMatch();
    expect(pair.sides[1].editor.doc).toEqual(pair.sides[0].editor.doc);
    return pair.sides[0].editor.doc;
  };

  for (const [name, container] of [
    ["quote", { id: "c", type: "blockquote", children: [p("b", "b")] }],
    ["list item", { id: "c", type: "bullet_list", children: [item("i", p("b", "b"))] }],
  ] as const) {
    it(`one accepts and the other rejects the move of the only block in a ${name}: the block stays`, () => {
      for (const acceptor of [0, 1] as const) {
        const pair = suggesting([p("a", "a"), container, p("d", "d")]);
        const { editor } = pair.sides[0];
        expect(editor.apply({ ops: [{ type: "move_block", blockId: "b", parentId: null, index: 0 }], actor: editor.actor }).ok).toBe(true);
        const [suggestion] = suggestionIds(settled(pair));
        expect(pair.sides[acceptor].editor.run("acceptSuggestion", { suggestion: suggestion! }).ok).toBe(true);
        expect(pair.sides[1 - acceptor]!.editor.run("rejectSuggestion", { suggestion: suggestion! }).ok).toBe(true);
        const doc = settled(pair);
        expect(textOf(doc).split("|").sort()).toEqual(["a", "b", "d"]);
        expect(suggestionIds(doc)).toEqual([]);
      }
    });
  }

  const others: [string, (editor: Editor) => boolean][] = [
    ["heading", (editor) => editor.run("setBlockType", { type: "heading", attrs: { level: 1 } }).ok],
    ["join", (editor) => editor.run("joinBackward").ok],
    ["list", (editor) => editor.run("toggleList", { type: "bullet_list" }).ok],
  ];
  for (const [name, change] of others) {
    it(`a quote and a ${name} suggested on one paragraph: rejecting them, together or one by one, keeps it`, () => {
      for (const quoting of [0, 1] as const) {
        for (const how of ["together", "in order", "reversed"]) {
          const pair = suggesting([p("a", "a"), p("b", "b"), p("d", "d")]);
          for (const { editor } of pair.sides) caretIn(editor, "b");
          expect(pair.sides[quoting].editor.run("toggleContainer", { type: "blockquote" }).ok).toBe(true);
          expect(change(pair.sides[1 - quoting]!.editor)).toBe(true);
          const ids = suggestionIds(settled(pair));
          const { editor } = pair.sides[0];
          if (how === "together") expect(editor.run("rejectSuggestions", { suggestions: ids }).ok).toBe(true);
          else for (const suggestion of how === "reversed" ? ids.reverse() : ids) expect(editor.run("rejectSuggestion", { suggestion }).ok).toBe(true);
          const doc = settled(pair);
          expect(textOf(doc), how).toBe("a|b|d");
          expect(suggestionIds(doc), how).toEqual([]);
        }
      }
    });
  }

  it("a block moved into a quote at the moment the quote is emptied and removed stays, in the quote", () => {
    const pair = new Pair([p("a", "a"), { id: "q", type: "blockquote", children: [p("b", "b")] }, p("d", "d")]);
    const [first, second] = pair.sides;
    expect(first.editor.apply({ ops: [{ type: "move_block", blockId: "b", parentId: null, index: 0 }, { type: "remove_block", blockId: "q" }], actor: first.editor.actor }).ok).toBe(true);
    expect(first.editor.doc.blocks.map((block) => block.id)).toEqual(["b", "a", "d"]);
    expect(second.editor.apply({ ops: [{ type: "move_block", blockId: "a", parentId: "q", index: 1 }], actor: second.editor.actor }).ok).toBe(true);
    const doc = settled(pair);
    expect(textOf(doc).split("|").sort()).toEqual(["a", "b", "d"]);
  });

  for (const command of ["acceptSuggestion", "rejectSuggestion"]) {
    for (const wasHeard of [true, false]) {
      it(`${command} of a quote, while someone ${wasHeard ? "who sees it" : "who hasn't heard of it"} joins the paragraph below to the one before: that text stays, and undo works`, () => {
        for (const [wrap, type] of [["toggleContainer", "blockquote"], ["toggleList", "bullet_list"]] as const) {
          const pair = new Pair([p("a", "ab"), p("l", "tail")]);
          const [first, second] = pair.sides.map((side) => side.editor) as [Editor, Editor];
          expect(first.run("setSuggesting", { on: true }).ok).toBe(true);
          caretIn(first, "a");
          expect(first.run(wrap, { type }).ok).toBe(true);
          if (wasHeard) pair.settle();
          expect(first.run(command, { suggestion: suggestionIds(first.doc)[0]! }).ok).toBe(true);
          caretIn(second, "l");
          // Refused where the former place is in between: the text never goes in there.
          expect(second.run("joinBackward").ok).toBe(!wasHeard);
          expect(textOf(settled(pair)).replace("|", "")).toBe("abtail");
          if (wasHeard) continue;
          expect(second.run("undo").ok).toBe(true);
          expect(textOf(settled(pair))).toBe("ab|tail");
        }
      });
    }
  }

  it("undoing a move into a quote someone emptied works, and undoing that emptying is refused, and each leaves the earlier undo working", () => {
    for (const undoer of [0, 1] as const) {
      const pair = new Pair([p("x", "x"), { id: "q", type: "blockquote", children: [p("b", "b")] }, p("y", "y")]);
      const [first, second] = pair.sides.map((side) => side.editor) as [Editor, Editor];
      for (const [editor, text] of [[second, "2"], [first, "1"]] as const) {
        caretIn(editor, "x");
        expect(editor.run("insertText", { text }).ok).toBe(true);
        pair.settle();
      }
      caretIn(second, "b");
      expect(second.run("toggleContainer", { type: "blockquote" }).ok).toBe(true);
      expect(first.apply({ ops: [{ type: "move_block", blockId: "y", parentId: "q", index: 1 }], actor: first.actor }).ok).toBe(true);
      expect(textOf(settled(pair))).toBe("12x|y|b");
      const { editor } = pair.sides[undoer];
      // The quote is left empty when "y" goes back below "b", and goes with it.
      expect(editor.run("undo").ok).toBe(undoer === 0);
      expect(textOf(settled(pair))).toBe(undoer === 0 ? "12x|b|y" : "12x|y|b");
      expect(editor.run("undo").ok).toBe(true);
      expect(textOf(settled(pair))).toBe(undoer === 0 ? "2x|b|y" : "1x|y|b");
    }
  });
});
