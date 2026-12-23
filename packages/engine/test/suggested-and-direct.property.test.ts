// One author suggests while the other edits directly, in the same blocks. Whatever is accepted or
// rejected then, in any order, the text that was there and the text typed directly stay (until a removal is
// accepted), and rejecting everything leaves nothing that was only suggested.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { contentText, createEditor, findBlockSuggestions, findSuggestions, textBlocks, validateDoc, withSuggestionsResolved } from "../src/index.ts";
import type { Actor, Block, Doc, Editor, Operation, Result } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

const suggester: Actor = { kind: "user", id: "ann" };
const direct: Actor = { kind: "user", id: "bob" };
const reviewer: Actor = { kind: "user", id: "cara" };

interface Edit {
  readonly isDirect: boolean;
  readonly at: number;
  readonly to: number;
  readonly offset: number;
  readonly command: "insertText" | "splitBlock" | "joinBackward" | "toggleContainer" | "toggleList" | "setBlockType" | "move" | "insert" | "insertTable" | "deleteSelection" | "indent" | "outdent";
}

const editArb: fc.Arbitrary<Edit> = fc.record({
  isDirect: fc.boolean(),
  at: fc.nat(30),
  to: fc.nat(30),
  offset: fc.nat(3),
  command: fc.constantFrom<Edit["command"]>("insertText", "insertText", "splitBlock", "splitBlock", "joinBackward", "toggleContainer", "toggleContainer", "toggleList", "setBlockType", "move", "insert", "insertTable", "deleteSelection", "indent", "indent", "outdent"),
});

const edit = (isDirect: boolean, command: Edit["command"], at: number, to = 0, offset = 0): Edit => ({ isDirect, command, at, to, offset });

type Shape = "text" | "empty" | { readonly quote: readonly Shape[] } | { readonly list: readonly Shape[] } | { readonly outline: readonly (readonly Shape[])[] };
const textArb = fc.constantFrom<Shape>("text", "text", "empty");
const shapeArb = fc.oneof(
  { weight: 3, arbitrary: textArb },
  { weight: 1, arbitrary: fc.record({ quote: fc.array(textArb, { minLength: 1, maxLength: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ list: fc.array(textArb, { minLength: 1, maxLength: 3 }) }) },
  // Each item with a sub-list of the lines after its first.
  { weight: 1, arbitrary: fc.record({ outline: fc.array(fc.array(textArb, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 3 }) }) },
);

/** Every character in these documents is a different one, so none can go missing unseen. */
class Characters {
  private next = 0x4e00;
  take(): string {
    return String.fromCharCode(this.next++);
  }
}

function build(shapes: readonly Shape[], characters: Characters): Doc {
  let count = 0;
  const block = (shape: Shape): Block => {
    const id = `b${++count}`;
    if (typeof shape === "string") return { id, type: "paragraph", content: shape === "text" ? [{ text: characters.take() + characters.take() }] : [] };
    if ("quote" in shape) return { id, type: "blockquote", children: shape.quote.map(block) };
    if ("outline" in shape) return { id, type: "bullet_list", children: shape.outline.map(([line, ...nested]) => ({ id: `b${++count}`, type: "list_item", children: [block(line!), ...(nested.length > 0 ? [block({ list: nested })] : [])] })) };
    return { id, type: "bullet_list", children: shape.list.map((item) => ({ id: `b${++count}`, type: "list_item", children: [block(item)] })) };
  };
  return { blocks: [...shapes.map(block), { id: "last", type: "paragraph", content: [{ text: characters.take() }] }] };
}

const textOf = (doc: Doc): string => [...textBlocks(doc)].map((block) => contentText(block.content!)).join("");
const idsOf = (doc: Doc): string[] => [...new Set([...findSuggestions(doc).map((found) => found.id), ...findBlockSuggestions(doc).map((found) => found.suggestion)])];
const all = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [block, ...all(block.children ?? [])]);

/** `doc` with the ids of blocks that aren't in `before` (a line made for a cell or document left empty) all the same. */
function withoutNewIds(doc: Doc, before: Doc): Block[] {
  const known = new Set(all(before.blocks).map((block) => block.id));
  const renamed = (block: Block): Block => ({ ...block, id: known.has(block.id) ? block.id : "new", ...(block.children ? { children: block.children.map(renamed) } : {}) });
  return doc.blocks.map(renamed);
}

/** The text that is there only because of suggestion `id`: marked as inserted by it, or unmarked in the new block nearest around it. */
function textNewWith(doc: Doc, id: string): string {
  const visit = (blocks: readonly Block[], around: string | undefined): string =>
    blocks
      .map((block): string => {
        const own = block.suggestion?.kind === "insert" ? block.suggestion.suggestion : block.suggestion?.kind === "move" || block.suggestion?.kind === "split" ? undefined : around;
        // Where a new block holds something that was kept, only what carries its suggestion is new.
        const inside = block.suggestion?.kind === "insert" && block.suggestion.holdsKept ? undefined : own;
        const text = (block.content ?? []).map((inline) => {
          const mark = inline.marks?.find((mark) => mark.type === "insertion");
          return (mark ? mark.attrs!.suggestion : own) === id && !inline.marks?.some((mark) => mark.type === "deletion") ? contentText([inline]) : "";
        });
        return text.join("") + visit(block.children ?? [], inside);
      })
      .join("");
  return visit(doc.blocks, undefined);
}

function succeed(result: Result): void {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
}

/** Makes one edit; the text it typed, or "" when it typed none or was refused. */
function make(editor: Editor, edit: Edit, characters: Characters): string {
  const texts = [...textBlocks(editor.doc)];
  const point = (index: number, offset: number) => {
    const block = texts[index]!;
    return { blockId: block.id, offset: Math.min(offset, contentText(block.content!).length) };
  };
  const first = edit.at % texts.length;
  const isRange = edit.command === "toggleContainer" || edit.command === "toggleList" || edit.command === "deleteSelection" || edit.command === "indent" || edit.command === "outdent";
  const anchor = point(first, edit.command === "joinBackward" ? 0 : edit.offset);
  const head = isRange ? point(Math.min(first + (edit.to % 3), texts.length - 1), edit.offset) : anchor;
  if (!editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor, head } }).ok) return "";
  const apply = (op: Operation) => editor.apply({ ops: [op], actor: editor.actor });
  switch (edit.command) {
    case "insertText": {
      const text = characters.take();
      return editor.run("insertText", { text }).ok ? text : "";
    }
    case "toggleContainer":
      editor.run("toggleContainer", { type: "blockquote" });
      return "";
    case "toggleList":
      editor.run("toggleList", { type: "bullet_list" });
      return "";
    case "setBlockType":
      editor.run("setBlockType", edit.to % 2 === 0 ? { type: "heading", attrs: { level: 1 } } : { type: "paragraph" });
      return "";
    case "joinBackward":
    case "indent":
    case "outdent":
    case "splitBlock":
    case "deleteSelection":
      editor.run(edit.command);
      return "";
    case "insertTable":
      // Only as a suggestion, so none may be left once all are rejected.
      if (!edit.isDirect) editor.run("insertTable", { rows: 2, columns: 2 });
      return "";
    case "insert": {
      const containers = [null, ...all(editor.doc.blocks).filter((block) => block.type === "blockquote" || block.type === "list_item")];
      const parent = containers[edit.to % containers.length]!;
      const siblings = parent?.children ?? editor.doc.blocks;
      const text = characters.take();
      return apply({ type: "insert_block", parentId: parent?.id ?? null, index: edit.offset % (siblings.length + 1), block: { id: `n${text.charCodeAt(0)}`, type: "paragraph", content: [{ text }] } }).ok ? text : "";
    }
    case "move": {
      const blocks = all(editor.doc.blocks);
      const moving = blocks[edit.at % blocks.length]!;
      const from = blocks.find((block) => block.children?.includes(moving));
      if ((from?.children ?? editor.doc.blocks).length === 1) return "";
      const inside = new Set(all([moving]).map((block) => block.id));
      const parents = [null, ...blocks.filter((block) => block.children && !inside.has(block.id))];
      const parent = parents[edit.to % parents.length]!;
      const siblings = (parent?.children ?? editor.doc.blocks).filter((block) => block !== moving);
      apply({ type: "move_block", blockId: moving.id, parentId: parent?.id ?? null, index: edit.offset % (siblings.length + 1) });
      return "";
    }
  }
}

function check(shapes: readonly Shape[], edits: readonly Edit[], picks: readonly number[], decisions: readonly boolean[]): void {
  const characters = new Characters();
  const original = build(shapes, characters);
  let doc = original;
  let kept = textOf(original);
  let suggested = "";
  let removes = false;
  for (const edit of edits) {
    const editor = createEditor({ doc, actor: edit.isDirect ? direct : suggester, now: () => 0 });
    if (!edit.isDirect) expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
    const typed = make(editor, edit, characters);
    if (edit.isDirect) kept += typed;
    else suggested += typed;
    doc = editor.doc;
    expect(validateDoc(doc, editor.schema).ok).toBe(true);
    if (edit.command === "deleteSelection") {
      const left = textOf(doc);
      const isLeft = (character: string) => left.includes(character);
      // A suggested removal only takes away the author's own suggested text; a direct one takes what it covers.
      if (edit.isDirect) kept = [...kept].filter(isLeft).join("");
      else removes = true;
      suggested = [...suggested].filter(isLeft).join("");
    }
    for (const character of kept + suggested) expect(textOf(doc), `after ${edit.command}`).toContain(character);
  }
  const resolved = (accepts: boolean): string => {
    const editor = createEditor({ doc, actor: reviewer });
    const suggestions = idsOf(doc);
    if (suggestions.length > 0) succeed(editor.run(accepts ? "acceptSuggestions" : "rejectSuggestions", { suggestions }));
    expect(idsOf(editor.doc)).toEqual([]);
    // An export writes the document exactly as the editor would leave it.
    expect(withoutNewIds(withSuggestionsResolved(doc, accepts ? "accepted" : "original"), doc)).toEqual(withoutNewIds(editor.doc, doc));
    expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
    if (!accepts) expect(all(editor.doc.blocks).filter((block) => block.type === "table")).toEqual([]);
    return textOf(editor.doc);
  };
  const sorted = (text: string) => [...text].sort().join("");
  const accepted = resolved(true);
  if (!removes) expect(sorted(accepted), "all accepted").toBe(sorted(kept + suggested));
  expect(sorted(resolved(false)), "all rejected").toBe(sorted(kept));

  const editor = createEditor({ doc, actor: reviewer });
  for (let step = 0, ids = idsOf(doc); ids.length > 0; step++, ids = idsOf(editor.doc)) {
    expect(step).toBeLessThan(200);
    const id = ids[(picks[step % Math.max(picks.length, 1)] ?? 0) % ids.length]!;
    // One that waits for another to be accepted can always be rejected.
    const added = textNewWith(editor.doc, id);
    if (removes || !decisions[step % decisions.length] || !editor.run("acceptSuggestion", { suggestion: id }).ok) succeed(editor.run("rejectSuggestion", { suggestion: id }));
    // Accepted text is there to stay, whatever is rejected around it afterwards.
    else kept += added;
    expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
    for (const character of kept) expect(textOf(editor.doc), "one by one").toContain(character);
  }
}

describe("suggestions and direct edits in the same blocks (property)", () => {
  it("accepting and rejecting never delete text that was there or was typed directly, and rejecting all leaves no suggested text", () => {
    fc.assert(
      fc.property(fc.array(shapeArb, { minLength: 1, maxLength: 3 }), fc.array(editArb, { maxLength: 8 }), fc.array(fc.nat(), { maxLength: 20 }), fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }), check),
      {
        numRuns: propertyRuns(),
        examples: [
          // Text typed in a former place, joined into the block before it.
          [[{ quote: ["text", "text"] }], [edit(false, "toggleList", 4), edit(true, "insertText", 30), edit(true, "joinBackward", 14)], [], [false]],
          // A suggested Enter whose first half is now a suggested new block.
          [["text", { list: ["text"] }], [edit(false, "insert", 0), edit(false, "splitBlock", 5, 0, 1), edit(true, "deleteSelection", 0, 22, 1)], [], [false]],
          // An item made directly in a suggested list, moved out of it by the list's author.
          [["text", "text"], [edit(false, "toggleList", 0, 23), edit(true, "splitBlock", 2), edit(false, "splitBlock", 2)], [], [false]],
          // A paragraph put directly in a suggested list inside a suggested table.
          [["text"], [edit(false, "insertTable", 0), edit(false, "toggleList", 6, 10), edit(true, "insert", 0, 11)], [], [false]],
          // Text typed directly after a suggested Enter that is taken back into a suggested new block.
          [[{ quote: ["text"] }], [edit(false, "splitBlock", 9, 0, 1), edit(true, "insertText", 2), edit(false, "insert", 0), edit(true, "deleteSelection", 0, 26, 1), edit(false, "deleteSelection", 0, 1, 1)], [], [false]],
          // Text typed directly in a suggested table inside a suggested quote: the table is accepted, then the quote rejected (#851).
          [["text"], [edit(false, "insertTable", 0), edit(false, "toggleContainer", 7, 1), edit(true, "insertText", 1)], [1, 0], [true, false]],
          // A suggested paragraph wrapped in a suggested list: the paragraph is accepted, then the list rejected.
          [["text"], [edit(false, "insert", 0), edit(false, "toggleList", 0)], [1, 0], [true, false]],
          // Text typed directly on the empty line a suggested table took the place of, joined into the block above (#1098).
          [["text", "text", "empty"], [edit(false, "insertTable", 30), edit(true, "insertText", 2), edit(true, "joinBackward", 2)], [], [false]],
          // A suggested Enter, rejected once the item it was made in is suggested for removal (#1123).
          [[{ list: ["text", "text"] }], [edit(false, "splitBlock", 22, 0, 1), edit(true, "splitBlock", 5), edit(false, "deleteSelection", 0, 11)], [1155347271], [false]],
          // An item made directly in a suggested list, with a suggested paragraph in it: rejecting takes out the item, without the paragraph (#1124).
          [[{ list: ["text", "text"] }], [edit(false, "indent", 1), edit(true, "splitBlock", 1), edit(false, "insert", 0, 3)], [], [false]],
          // The same with suggested tables, in a list inside a suggested one.
          [["text"], [edit(false, "toggleList", 0), edit(true, "toggleList", 0, 22), edit(false, "insertTable", 0), edit(false, "insertTable", 0), edit(true, "insertText", 9)], [], [false]],
          // The same in an item moved out of its list directly.
          [["text", { outline: [["text", "text"]] }], [edit(false, "joinBackward", 21), edit(false, "toggleList", 21, 22), edit(true, "outdent", 16), edit(false, "insertTable", 22)], [], [false]],
          // Text joined to a suggested empty line in a suggested quote: the join is accepted, then the quote rejected.
          [["text"], [edit(false, "splitBlock", 0), edit(false, "toggleContainer", 0), edit(false, "joinBackward", 10)], [1665319037], [true, false]],
        ],
      },
    );
  });
});
