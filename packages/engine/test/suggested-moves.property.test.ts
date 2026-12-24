// Suggested moves (#543): commands that move blocks into and out of quotes and lists, and raw moves,
// mixed with typing, Enter and Backspace, by two authors. After each edit, accepting everything must
// give what the same edit makes directly, and rejecting everything must give back the original.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { contentText, createEditor, findBlockSuggestions, findSuggestions, normalizeDoc, textBlocks, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, Editor, Operation } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

const authors: readonly Actor[] = [
  { kind: "user", id: "u1" },
  { kind: "user", id: "u2" },
];
const reviewer: Actor = { kind: "user", id: "reviewer" };

type Shape = "text" | "empty" | "rule" | { readonly quote: readonly Shape[] } | { readonly list: readonly (readonly Shape[])[]; readonly isTasks?: boolean };

const textArb = fc.constantFrom<Shape>("text", "text", "text", "empty");
// Rules only at the top: Backspace joins past one at the end of a quote, and then a range from there covers it only in the document with suggestions.
const leafArb = fc.oneof({ weight: 4, arbitrary: textArb }, { weight: 1, arbitrary: fc.constant<Shape>("rule") });
const quoteArb = (inner: fc.Arbitrary<Shape>): fc.Arbitrary<Shape> => fc.record({ quote: fc.array(inner, { minLength: 1, maxLength: 3 }) });
const listArb: fc.Arbitrary<Shape> = fc.record({
  list: fc.array(fc.array(fc.oneof({ weight: 4, arbitrary: textArb }, { weight: 1, arbitrary: quoteArb(textArb) }), { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 3 }),
});
/** Items of one line, some with a sub-list: the lists people write most. */
const itemsArb = (item: fc.Arbitrary<readonly Shape[]>): fc.Arbitrary<Shape> => fc.record({ list: fc.array(item, { minLength: 1, maxLength: 3 }), isTasks: fc.boolean() });
const lineArb = textArb.map((line): readonly Shape[] => [line]);
const outlineArb = [1, 2].reduce((nested) => itemsArb(fc.oneof({ weight: 2, arbitrary: lineArb }, { weight: 1, arbitrary: fc.tuple(textArb, nested) })), itemsArb(lineArb));
const shapeArb = fc.oneof(
  { weight: 3, arbitrary: leafArb },
  { weight: 2, arbitrary: quoteArb(fc.oneof({ weight: 3, arbitrary: textArb }, { weight: 1, arbitrary: quoteArb(textArb) })) },
  { weight: 2, arbitrary: listArb },
  { weight: 3, arbitrary: outlineArb },
);
const docArb = fc.array(shapeArb, { minLength: 1, maxLength: 4 }).map((shapes): Doc => {
  let count = 0;
  const build = (shape: Shape): Block => {
    const id = `b${++count}`;
    if (typeof shape === "object" && "list" in shape) return { id, type: shape.isTasks ? "task_list" : "bullet_list", children: shape.list.map((item) => ({ id: `b${++count}`, type: shape.isTasks ? "task_item" : "list_item", children: item.map(build) })) };
    if (typeof shape === "object") return { id, type: "blockquote", children: shape.quote.map(build) };
    if (shape === "rule") return { id, type: "horizontal_rule" };
    return { id, type: "paragraph", content: shape === "text" ? [{ text: `t${id.slice(1)}` }] : [] };
  };
  const blocks = shapes.map(build);
  // A caret needs text somewhere.
  return normalizeDoc({ blocks: [...blocks, { id: "last", type: "paragraph", content: [{ text: "z" }] }] });
});

/** An edit at the `at`-th text block as the document reads once accepted (to the `to`-th, for a range). */
interface Edit {
  readonly author: number;
  readonly at: number;
  readonly to: number;
  readonly offset: number;
  readonly command: "toggleList" | "deleteBackward" | "splitBlock" | "insertText" | "toggleContainer" | "deleteSelection" | "setBlockType" | "move" | "removeBlock" | "indent" | "outdent";
}

const editArb: fc.Arbitrary<Edit> = fc.record({
  author: fc.nat(1),
  at: fc.nat(30),
  to: fc.nat(30),
  offset: fc.nat(3),
  command: fc.constantFrom<Edit["command"]>("deleteBackward", "deleteBackward", "splitBlock", "insertText", "toggleList", "toggleContainer", "deleteSelection", "setBlockType", "move", "move", "removeBlock", "indent", "indent", "outdent", "outdent"),
});

const idsOf = (doc: Doc): string[] => [...new Set([...findSuggestions(doc).map((found) => found.id), ...findBlockSuggestions(doc).map((found) => found.suggestion)])];

function resolveAll(doc: Doc, accept: boolean): Doc {
  const editor = createEditor({ doc, actor: reviewer });
  const suggestions = idsOf(doc);
  if (suggestions.length === 0) return editor.doc;
  const result = editor.run(accept ? "acceptSuggestions" : "rejectSuggestions", { suggestions });
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  expect(idsOf(editor.doc)).toEqual([]);
  return editor.doc;
}

/** One id at a time, in the order `picks` gives. What must wait for the container it is in or goes back to is tried again after the others. */
function resolveOneByOne(doc: Doc, picks: readonly number[], accepts: (step: number) => boolean): Doc {
  const editor = createEditor({ doc, actor: reviewer });
  let refused = new Set<string>();
  for (let step = 0; step < 500; step++) {
    const ids = idsOf(editor.doc);
    if (ids.length === 0) return editor.doc;
    const open = ids.filter((id) => !refused.has(id));
    if (open.length === 0) {
      // Each waits for another: accepted together, as the refusal says.
      expect(editor.run("acceptSuggestions", { suggestions: ids }).ok).toBe(true);
      continue;
    }
    const id = open[(picks[step % Math.max(picks.length, 1)] ?? 0) % open.length]!;
    const result = editor.run(accepts(step) ? "acceptSuggestion" : "rejectSuggestion", { suggestion: id });
    if (!result.ok) {
      expect(result.error).toMatchObject({ code: "command_not_applicable", message: expect.stringMatching(/inside a (suggested new block|block suggested for removal)|in a block with a suggested change/) });
      refused.add(id);
      continue;
    }
    refused = new Set();
    expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
  }
  throw new Error("Resolving one suggestion at a time did not end.");
}

const withoutIds = (doc: Doc): unknown => JSON.parse(JSON.stringify(doc.blocks, (key, value: unknown) => (key === "id" ? undefined : value)));

/** The text blocks of a document with suggestions that read as one once accepted: a block, and those suggested to join it. */
function joinedFrom(doc: Doc, id: string): Block[] {
  const kept: Block[] = [];
  const visit = (blocks: readonly Block[]) => {
    for (const block of blocks) {
      if (block.suggestion?.kind === "remove") continue;
      if (block.content) kept.push(block);
      else visit(block.children ?? []);
    }
  };
  visit(doc.blocks);
  const start = kept.findIndex((block) => block.id === id);
  let end = start + 1;
  while (kept[end]?.suggestion?.kind === "join") end++;
  return kept.slice(start, end);
}

/** Where `count` characters that stay once accepted end, in a block with suggestions and those that join it. */
function pointAfter(run: readonly Block[], count: number): { blockId: string; offset: number } {
  let seen = 0;
  if (count === 0) return { blockId: run[0]!.id, offset: 0 };
  for (const block of run) {
    let offset = 0;
    for (const inline of block.content!) {
      const length = "text" in inline ? inline.text!.length : 1;
      if (!(inline.marks ?? []).some((mark) => mark.type === "deletion")) {
        if (seen + length >= count) return { blockId: block.id, offset: offset + (count - seen) };
        seen += length;
      }
      offset += length;
    }
  }
  throw new Error("The text is shorter than that.");
}

const all = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [block, ...all(block.children ?? [])]);

function childrenOf(doc: Doc, parentId: string | null): readonly Block[] {
  return parentId === null ? doc.blocks : (all(doc.blocks).find((block) => block.id === parentId)!.children ?? []);
}

function run(doc: Doc, edit: Edit, accepted: Doc, actor: Actor, isSuggesting: boolean): Editor | null {
  // Blocks are picked by how the document reads once accepted.
  const texts = [...textBlocks(accepted)];
  if (texts.length === 0) return null;
  const point = (index: number) => {
    const block = texts[index]!;
    const length = (block.content ?? []).reduce((sum, inline) => sum + ("text" in inline ? inline.text!.length : 1), 0);
    const count = Math.min(edit.offset, length);
    return isSuggesting ? pointAfter(joinedFrom(doc, block.id), count) : { blockId: block.id, offset: count };
  };
  const first = edit.at % texts.length;
  const anchor = point(first);
  // Enter in a line that another block is suggested to join puts the new block between the two (#702).
  if (edit.command === "splitBlock" && isSuggesting && joinedFrom(doc, texts[first]!.id).length > 1) return null;
  const isRange = edit.command === "toggleContainer" || edit.command === "toggleList" || edit.command === "deleteSelection" || edit.command === "indent" || edit.command === "outdent";
  const head = isRange ? point(Math.min(first + (edit.to % 3), texts.length - 1)) : anchor;
  // Taking away a line together with one that joined it, out of an item with a sub-list, leaves that item without a line (#659).
  const leavesItemWithoutLine = (id: string): boolean => {
    const joined = isSuggesting ? joinedFrom(doc, id).map((block) => block.id) : [];
    return joined.length > 1 && all(doc.blocks).some((block) => (block.type === "list_item" || block.type === "task_item") && block.children!.length > 1 && joined.includes(block.children![0]!.id));
  };
  if (edit.command === "deleteSelection" && head.blockId !== anchor.blockId && texts.slice(first, first + (edit.to % 3) + 1).some((block) => leavesItemWithoutLine(block.id))) return null;
  const editor = createEditor({ doc, actor, now: () => 0, selection: { kind: "text", anchor, head } });
  if (isSuggesting) expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
  const apply = (ops: Operation[]) => editor.apply({ ops, actor });
  const result = (() => {
    switch (edit.command) {
      case "insertText":
        return editor.run("insertText", { text: "X" });
      case "toggleContainer":
        return editor.run("toggleContainer", { type: "blockquote" });
      case "setBlockType":
        return editor.run("setBlockType", edit.to % 2 === 0 ? { type: "heading", attrs: { level: 1 } } : { type: "paragraph" });
      case "removeBlock": {
        const targets = all(accepted.blocks).filter((block) => childrenOf(accepted, null).length > 1 || !accepted.blocks.includes(block));
        const target = targets[edit.at % targets.length];
        const parent = all(accepted.blocks).find((block) => block.children?.some((child) => child.id === target!.id));
        if (!target) return null;
        // With all text gone, accepting adds an empty line for the caret, where depends on the order.
        if ([...textBlocks({ blocks: [target] })].length === texts.length) return null;
        // A raw removal must leave its parent a child.
        if (parent ? parent.children!.length === 1 : accepted.blocks.length === 1) return null;
        // As it must before its list has joined another, or the join has brought it siblings.
        if (all(doc.blocks).some((block) => block.children?.length === 1 && block.children[0]!.id === target.id)) return null;
        // Text suggested to join a block in a container, and the sub-list that goes with it, isn't removed with the container.
        if (target.children && isSuggesting) {
          const inside = new Set(all([all(doc.blocks).find((block) => block.id === target.id)!]).map((block) => block.id));
          if ([...textBlocks({ blocks: [target] })].some((text) => joinedFrom(doc, text.id).some((part) => !inside.has(part.id)))) return null;
        }
        if (target.content && leavesItemWithoutLine(target.id)) return null;
        // What reads as one block once accepted is removed block by block.
        const parts = isSuggesting && target.content ? joinedFrom(doc, target.id) : [target];
        return apply(parts.map((block) => ({ type: "remove_block", blockId: block.id })));
      }
      case "move": {
        const blocks = all(accepted.blocks);
        const moving = blocks[edit.at % blocks.length]!;
        const from = blocks.find((block) => block.children?.some((child) => child.id === moving.id));
        if ((from ? from.children! : accepted.blocks).length === 1) return null;
        const inside = new Set(all([moving]).map((block) => block.id));
        const parents = [null, ...blocks.filter((block) => block.children && !inside.has(block.id)).map((block) => block.id)];
        const parentId = parents[edit.to % parents.length]!;
        // Before the block that follows there once accepted, or at the end.
        const siblings = childrenOf(accepted, parentId).filter((block) => block.id !== moving.id);
        const before = siblings[(edit.offset * 7 + edit.to) % (siblings.length + 1)];
        const here = childrenOf(doc, parentId).filter((block) => block.id !== moving.id);
        // An item that takes the other item type once its sub-list joins another list: the list to move it to can't hold it before.
        if (all(doc.blocks).find((block) => block.id === moving.id)!.type !== moving.type) return null;
        // Into a sub-list that leaves this block only once its item's text has joined another: it can't go inside itself.
        if (all([all(doc.blocks).find((block) => block.id === moving.id)!]).some((block) => block.id === parentId)) return null;
        // Next to a sub-list that comes here only once its item's text has joined: there is no such place yet.
        if (siblings.some((sibling) => !here.some((block) => block.id === sibling.id))) return null;
        return apply([{ type: "move_block", blockId: moving.id, parentId, index: before ? here.findIndex((block) => block.id === before.id) : here.length }]);
      }
      case "toggleList":
        return editor.run("toggleList", { type: edit.offset === 3 ? "task_list" : "bullet_list" });
      default:
        return editor.run(edit.command);
    }
  })();
  if (result === null) return null;
  if (!result.ok) {
    if (isSuggesting) expect(["suggestion_unsupported", "command_not_applicable"]).toContain(result.error.code);
    return null;
  }
  return editor;
}

const hasItemWithoutLine = (doc: Doc): boolean => all(doc.blocks).some((block) => (block.type === "list_item" || block.type === "task_item") && block.children![0]!.type.endsWith("_list"));

const textsOf = (doc: Doc): string[] => all(doc.blocks).flatMap((block) => (block.content?.length ? [contentText(block.content)] : []));

function suggestEdits(original: Doc, edits: readonly Edit[]): Doc {
  let doc = original;
  for (const edit of edits) {
    const accepted = resolveAll(doc, true);
    // With no text left, accepting adds an empty line for the caret, which the document with suggestions doesn't have.
    const known = new Set(all(doc.blocks).map((block) => block.id));
    if (!all(accepted.blocks).every((block) => known.has(block.id))) break;
    const actor = authors[edit.author]!;
    const direct = run(accepted, edit, accepted, actor, false);
    if (!direct) continue;
    const suggesting = run(doc, edit, accepted, actor, true);
    if (!suggesting) continue;
    expect(validateDoc(suggesting.doc, suggesting.schema).ok).toBe(true);
    const resolved = resolveAll(suggesting.doc, true);
    // Removing lines can leave an item with only its sub-list (#659), directly or once accepted. Where the other way doesn't,
    // the sub-list is at another depth, with the same text.
    const removesLines = edit.command === "deleteSelection" || edit.command === "removeBlock";
    const isAtOtherDepth = hasItemWithoutLine(accepted) || hasItemWithoutLine(direct.doc) || (removesLines && hasItemWithoutLine(resolved));
    const shown = isAtOtherDepth ? textsOf : withoutIds;
    // Deleting everything makes the empty line that is left a paragraph, unless someone else's change to it is pending: it stays, as it is.
    const [left, ...others] = resolved.blocks;
    const pending = all(doc.blocks).find((block) => block.id === left!.id)?.suggestion;
    const keepsOthersType = edit.command === "deleteSelection" && others.length === 0 && left!.content?.length === 0 && pending !== undefined && pending.author.id !== actor.id;
    if (keepsOthersType) expect(withoutIds(direct.doc)).toEqual([{ type: "paragraph", content: [] }]);
    else expect(shown(resolved), `accepted after ${edit.command}`).toEqual(shown(direct.doc));
    expect(resolveAll(suggesting.doc, false), `rejected after ${edit.command}`).toEqual(original);
    doc = suggesting.doc;
  }
  return doc;
}

function check(original: Doc, edits: readonly Edit[], picks: readonly number[], decisions: readonly boolean[]): void {
  const suggested = suggestEdits(original, edits);
  expect(resolveOneByOne(suggested, picks, () => false)).toEqual(original);
  expect(withoutIds(resolveOneByOne(suggested, picks, () => true))).toEqual(withoutIds(resolveAll(suggested, true)));
  resolveOneByOne(suggested, picks, (step) => decisions[step % decisions.length]!);
}

describe("suggested moves (property)", () => {
  // The parts share the runs, so each has a time limit of its own.
  it.each([1, 2])("accepting everything gives the edits made directly, and rejecting everything the original, at once or one by one, in any order, part %s", () => {
    fc.assert(
      fc.property(docArb, fc.array(editArb, { maxLength: 8 }), fc.array(fc.nat(), { maxLength: 20 }), fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }), check),
      { numRuns: Math.ceil(propertyRuns() / 2) },
    );
  });

  // Recorded from the property above.
  const p = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
  const quote = (id: string, ...children: Block[]): Block => ({ id, type: "blockquote", children });
  const list = (id: string, ...items: Block[][]): Block => ({ id, type: "bullet_list", children: items.map((children, i) => ({ id: `${id}i${i}`, type: "list_item", children })) });
  const recorded: [string, Block[], Edit[]][] = [
    ["a list turned back into text, with an item suggested by Enter in it", [list("l", [p("a")]), p("z")], [{ author: 0, at: 0, to: 7, offset: 0, command: "move" }, { author: 0, at: 1, to: 0, offset: 0, command: "splitBlock" }, { author: 0, at: 25, to: 22, offset: 0, command: "toggleList" }]],
    ["a block moved into the author's new list, itself in a new quote suggested with that block", [p("a"), p("b"), p("z")], [{ author: 0, at: 0, to: 0, offset: 0, command: "toggleList" }, { author: 0, at: 0, to: 22, offset: 0, command: "toggleContainer" }, { author: 0, at: 10, to: 3, offset: 0, command: "move" }]],
    ["blocks moved into and out of another author's new list", [quote("q", quote("r", p("a"), p("b"))), p("z")], [{ author: 1, at: 0, to: 11, offset: 0, command: "toggleList" }, { author: 0, at: 12, to: 11, offset: 0, command: "move" }, { author: 1, at: 30, to: 14, offset: 0, command: "move" }, { author: 0, at: 26, to: 0, offset: 0, command: "deleteBackward" }]],
    ["Backspace after text that joined a block outside the quote", [p("a"), quote("q", p("b"), p("c")), quote("r", p("d")), p("z")], [{ author: 0, at: 18, to: 21, offset: 0, command: "move" }, { author: 0, at: 0, to: 16, offset: 0, command: "deleteSelection" }, { author: 0, at: 29, to: 0, offset: 0, command: "deleteBackward" }]],
    ["a new quote removed again, with a block moved to it out of a list that is in it too", [quote("q", quote("r", p("a"), p("b"), p("c")), p("d")), list("l", [p("e")], [quote("s", p("f")), p("g")]), p("h"), p("z")], [{ author: 1, at: 11, to: 2, offset: 0, command: "toggleContainer" }, { author: 1, at: 12, to: 22, offset: 0, command: "move" }, { author: 1, at: 0, to: 0, offset: 0, command: "removeBlock" }]],
    ["Enter in an item left empty, beside text that joined a block outside the list", [p("a"), list("l", [p("b"), { id: "e", type: "paragraph", content: [] }]), p("z")], [{ author: 0, at: 0, to: 4, offset: 0, command: "deleteSelection" }, { author: 0, at: 4, to: 0, offset: 0, command: "splitBlock" }]],
    ["a list moved into a quote whose former place is in one of its own items, moved by another author", [list("l", [quote("q", p("a"), p("b")), p("c")], [p("d")], [p("e")]), p("f"), p("z")], [{ author: 0, at: 3, to: 0, offset: 0, command: "deleteBackward" }, { author: 1, at: 0, to: 0, offset: 0, command: "outdent" }, { author: 0, at: 6, to: 3, offset: 0, command: "move" }]],
    ["a line joined up that the line of an item with a sub-list is to join", [p("a"), p("b"), list("l", [p("c"), list("m", [p("d")])]), p("z")], [{ author: 0, at: 2, to: 0, offset: 0, command: "outdent" }, { author: 0, at: 1, to: 1, offset: 0, command: "deleteSelection" }, { author: 0, at: 1, to: 0, offset: 0, command: "deleteBackward" }]],
    ["a range removed over the line of an item whose next item was suggested to move under it", [p("a"), p("b"), p("z")], [{ author: 0, at: 16, to: 1, offset: 0, command: "toggleList" }, { author: 0, at: 7, to: 0, offset: 1, command: "move" }, { author: 0, at: 11, to: 0, offset: 0, command: "indent" }, { author: 0, at: 0, to: 16, offset: 0, command: "deleteSelection" }]],
    ["the type of a list changed that an item of another type moved into", [{ id: "t", type: "task_list", children: [{ id: "i", type: "task_item", children: [p("a"), list("l", [p("b")])] }] }, p("z")], [{ author: 0, at: 1, to: 0, offset: 0, command: "deleteBackward" }, { author: 0, at: 0, to: 0, offset: 0, command: "toggleList" }]],
  ];
  for (const [name, blocks, edits] of recorded) it(name, () => check({ blocks }, edits, [], [false]));
});
