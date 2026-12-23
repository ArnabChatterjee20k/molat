// Someone who may only suggest never changes for good what others wrote, also in blocks they suggested
// themselves, where others write too, directly or as suggestions.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { contentText, createEditor, findBlockSuggestions, findSuggestions, textBlocks, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, Editor, Operation, Result } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { outline } from "./suggest-doc.ts";

const agent: Actor = { kind: "agent", id: "writer" };
const ada: Actor = { kind: "user", id: "ada" };
const reviewer: Actor = { kind: "user", id: "cara" };

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const item = (id: string, ...children: Block[]): Block => ({ id, type: "list_item", children });
const list = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });
const quote = (id: string, ...children: Block[]): Block => ({ id, type: "blockquote", children });
const table = (id: string, ...rows: string[][]): Block => ({ id, type: "table", children: rows.map((texts, row) => ({ id: `${id}r${row}`, type: "table_row", children: texts.map((text, cell) => ({ id: `${id}r${row}c${cell}`, type: "table_cell", children: [paragraph(`${id}p${row}${cell}`, text)] })) })) });

const all = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [block, ...all(block.children ?? [])]);
const textOf = (doc: Doc): string => [...textBlocks(doc)].map((block) => contentText(block.content!)).join("");

function succeed(result: Result): void {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
}

function editorOf(doc: Doc, actor: Actor, isSuggesting: boolean): Editor {
  const editor = createEditor({ doc, actor, now: () => 0 });
  if (isSuggesting) succeed(editor.run("setSuggesting", { on: true }));
  return editor;
}

/** `doc` after `ops` by `actor`, or an error's code. */
function edited(doc: Doc, actor: Actor, isSuggesting: boolean, ...ops: Operation[]): Doc | string {
  const editor = editorOf(doc, actor, isSuggesting);
  const result = editor.apply({ ops, actor });
  if (!result.ok) return result.error.code;
  expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
  return editor.doc;
}

function made(result: Doc | string): Doc {
  if (typeof result === "string") throw new Error(result);
  return result;
}

/** The document once every suggestion in it is accepted. */
function accepted(doc: Doc): Doc {
  const suggestions = [...new Set([...findSuggestions(doc).map(({ id }) => id), ...findBlockSuggestions(doc).map(({ suggestion }) => suggestion)])];
  const editor = editorOf(doc, reviewer, false);
  if (suggestions.length > 0) succeed(editor.run("acceptSuggestions", { suggestions }));
  return editor.doc;
}

/** The document once every suggestion by the agent is rejected. */
function withoutAgent(doc: Doc): Doc {
  const isAgents = ({ author }: { readonly author?: unknown }) => (author as Actor | undefined)?.id === agent.id;
  const suggestions = [...new Set([...findSuggestions(doc).filter(isAgents).map(({ id }) => id), ...findBlockSuggestions(doc).filter(isAgents).map(({ suggestion }) => suggestion)])];
  const editor = editorOf(doc, reviewer, false);
  if (suggestions.length > 0) succeed(editor.run("rejectSuggestions", { suggestions }));
  return editor.doc;
}

/** What others than the agent wrote: each text block with such words, the blocks around it, and those words with their marks. In order of id. A suggested join depends on places too. */
function writtenByOthers(doc: Doc, isAgents: (character: string) => boolean, hasPlaces: boolean): unknown[] {
  const found: { id: string; path: string[]; words: unknown[]; suggestion?: unknown }[] = [];
  const visit = (blocks: readonly Block[], around: readonly string[]): void => {
    for (const { id, type, content, children, suggestion } of blocks) {
      const path = [...around, `${type} ${id}`];
      const words = (content ?? []).flatMap((inline) => [...contentText([inline])].filter((character) => !isAgents(character)).map((character) => [character, inline.marks ?? []]));
      if (words.length > 0) found.push({ id, path: hasPlaces ? path : [], words, ...(suggestion && suggestion.kind !== "insert" && (hasPlaces || suggestion.kind !== "join") ? { suggestion } : {}) });
      visit(children ?? [], path);
    }
  };
  visit(doc.blocks, []);
  return found.sort((a, b) => (a.id < b.id ? -1 : 1));
}

describe("what others wrote in a block the agent suggested", () => {
  const start: Doc = { blocks: [paragraph("p", "Old")] };
  const suggest = (doc: Doc, ...ops: Operation[]) => edited(doc, agent, true, ...ops);
  const expectKept = (before: Doc, after: Doc) => expect([withoutAgent(after), accepted(withoutAgent(after))]).toEqual([withoutAgent(before), accepted(withoutAgent(before))]);

  it("an item someone added to the agent's list stays when the agent removes it, suggested for removal", () => {
    const listed = made(suggest(start, { type: "insert_block", parentId: null, index: 1, block: list("l", item("i1", paragraph("a", "agent item"))) }));
    const before = made(edited(listed, ada, false, { type: "insert_block", parentId: "l", index: 1, block: item("i2", paragraph("b", "Ada item")) }));
    const after = made(suggest(before, { type: "remove_block", blockId: "i2" }));
    expect(findBlockSuggestions(after).filter(({ kind }) => kind === "remove")).toMatchObject([{ blockId: "b", author: agent }]);
    expect(all(after.blocks).map(({ id }) => id)).toEqual(["p", "l", "i1", "a", "i2", "b"]);
    expectKept(before, after);
    // Accepted, the item goes with its text.
    const editor = editorOf(after, reviewer, false);
    succeed(editor.run("acceptSuggestions", { suggestions: [...new Set(findBlockSuggestions(after).map(({ suggestion }) => suggestion))] }));
    expect(all(editor.doc.blocks).map(({ id }) => id)).toEqual(["p", "l", "i1", "a"]);
  });

  it("an item someone else suggested removing from the agent's list stays where it is, with that suggestion", () => {
    const listed = made(suggest(start, { type: "insert_block", parentId: null, index: 1, block: list("l", item("i1", paragraph("a", "agent item"))) }));
    const added = made(edited(listed, ada, false, { type: "insert_block", parentId: "l", index: 1, block: item("i2", paragraph("b", "Ada item")) }));
    const before = made(edited(added, ada, true, { type: "remove_block", blockId: "i2" }));
    expect(suggest(before, { type: "remove_block", blockId: "i2" })).toEqual(before);
  });

  it("in an item that holds both, only the agent's own goes at once", () => {
    const listed = made(suggest(start, { type: "insert_block", parentId: null, index: 1, block: list("l", item("i1", paragraph("a", "agent item")), item("i2", paragraph("c", "more"))) }));
    const before = made(edited(listed, ada, false, { type: "insert_block", parentId: "i1", index: 1, block: paragraph("b", "Ada line") }));
    const after = made(suggest(before, { type: "remove_block", blockId: "i1" }));
    expect(all(after.blocks).map(({ id }) => id)).toEqual(["p", "l", "i1", "b", "i2", "c"]);
    expectKept(before, after);
    // The agent's other item is its own to take back.
    expect(all(made(suggest(before, { type: "remove_block", blockId: "i2" })).blocks).map(({ id }) => id)).toEqual(["p", "l", "i1", "a", "b"]);
  });

  it("a row or cell of the agent's table that someone wrote in can't be removed on its own", () => {
    const tabled = made(suggest(start, { type: "insert_block", parentId: null, index: 1, block: table("t", ["a", "b"], ["c", "d"]) }));
    const before = made(edited(tabled, ada, false, { type: "insert_inline", blockId: "tp11", offset: 1, inlines: [{ text: "Ada" }] }));
    expect(suggest(before, { type: "remove_block", blockId: "tr1" })).toBe("suggestion_unsupported");
    expect(typeof suggest(before, { type: "remove_block", blockId: "tr0" })).toBe("object");
    expectKept(before, made(suggest(before, { type: "remove_block", blockId: "t" })));
  });

  describe("words someone suggested in the agent's paragraph", () => {
    const listed = made(suggest(start, { type: "insert_block", parentId: null, index: 1, block: paragraph("a", "agent text") }));
    const before = made(edited(listed, ada, true, { type: "insert_inline", blockId: "a", offset: 5, inlines: [{ text: " Ada" }] }));

    it.each<[string, Operation[], string]>([
      ["replaced", [{ type: "remove_inline", blockId: "a", offset: 0, length: 14 }, { type: "insert_inline", blockId: "a", offset: 4, inlines: [{ text: "new" }] }], "{+1-2: Ada}new"],
      ["removed", [{ type: "remove_inline", blockId: "a", offset: 3, length: 9 }], "age{+1-2: Ada}xt"],
    ])("%s, they are struck and stay", (_, ops, expected) => {
      const after = made(suggest(before, ...ops));
      expect(outline(after)).toEqual(["Old", expected]);
      expectKept(before, after);
    });

    it("they keep the block from being removed, also in the agent's list", () => {
      expect(suggest(before, { type: "remove_block", blockId: "a" })).toBe("suggestion_unsupported");
      const inList = made(suggest(start, { type: "insert_block", parentId: null, index: 1, block: list("l", item("i", paragraph("b", "agent item"))) }));
      const suggested = made(edited(inList, ada, true, { type: "insert_inline", blockId: "b", offset: 0, inlines: [{ text: "Ada" }] }));
      for (const blockId of ["b", "i", "l"]) expect(suggest(suggested, { type: "remove_block", blockId }), blockId).toBe("suggestion_unsupported");
    });

    it("joined to the paragraph before, they stay theirs alone", () => {
      const after = made(suggest(before, { type: "merge_block", blockId: "a", intoBlockId: "p" }));
      expect(outline(after)).toEqual(["Old{+1:agent}{+2: Ada}{+1: text}"]);
      expect(outline(withoutAgent(after))).toEqual(["Old{+1: Ada}"]);
    });
  });
});

type Kind = "text" | "removeText" | "remove" | "insert" | "insertItem" | "join" | "split" | "move" | "type";
interface Edit {
  readonly by: "agent" | "ada" | "ada suggesting";
  readonly kind: Kind;
  readonly at: number;
  readonly to: number;
  readonly offset: number;
}
const editArb: fc.Arbitrary<Edit> = fc.record({
  by: fc.constantFrom<Edit["by"]>("agent", "agent", "ada", "ada suggesting"),
  kind: fc.constantFrom<Kind>("text", "text", "text", "removeText", "removeText", "remove", "remove", "remove", "insert", "insert", "insertItem", "insertItem", "join", "split", "move", "type"),
  at: fc.nat(40),
  to: fc.nat(40),
  offset: fc.nat(6),
});

/** Edits that change where words are, or what kind of block they are in, which is the agent's to choose in a block it suggested. */
const reshapes: ReadonlySet<Kind> = new Set<Kind>(["join", "split", "move", "type"]);

/** Every character is a different one, so none can go missing unseen. */
class Characters {
  private next = 0x4e00;
  take(count: number): string {
    return Array.from({ length: count }, () => String.fromCharCode(this.next++)).join("");
  }
}

function opsOf(doc: Doc, { kind, at, to, offset }: Edit, characters: Characters): Operation[] {
  const blocks = all(doc.blocks);
  const texts = [...textBlocks(doc)];
  const text = texts[at % texts.length]!;
  const length = contentText(text.content!).length;
  const from = offset % (length + 1);
  const id = () => `n${characters.take(1).charCodeAt(0)}`;
  const line = () => paragraph(id(), characters.take(2));
  const siblingsOf = (parent: Block | null) => parent?.children ?? doc.blocks;
  switch (kind) {
    case "text":
      return [{ type: "insert_inline", blockId: text.id, offset: from, inlines: [{ text: characters.take(2) }] }];
    case "removeText":
      return length === from ? [] : [{ type: "remove_inline", blockId: text.id, offset: from, length: 1 + (to % (length - from)) }];
    case "remove":
      return [{ type: "remove_block", blockId: blocks[at % blocks.length]!.id }];
    case "insert": {
      const parents = [null, ...blocks.filter(({ type }) => type === "blockquote" || type === "list_item" || type === "table_cell")];
      const parent = parents[at % parents.length]!;
      const block = [line, () => list(id(), item(id(), line()), item(id(), line())), () => quote(id(), line(), line()), () => quote(id(), list(id(), item(id(), line()), item(id(), line(), line()))), () => table(id(), [characters.take(1), characters.take(1)])][to % 5]!();
      return [{ type: "insert_block", parentId: parent?.id ?? null, index: offset % (siblingsOf(parent).length + 1), block }];
    }
    case "insertItem": {
      const lists = blocks.filter(({ type }) => type === "bullet_list");
      const parent = lists[at % lists.length];
      return parent ? [{ type: "insert_block", parentId: parent.id, index: offset % (parent.children!.length + 1), block: item(id(), line()) }] : [];
    }
    case "join":
      return texts.length < 2 ? [] : [{ type: "merge_block", blockId: texts[1 + (at % (texts.length - 1))]!.id, intoBlockId: texts[at % (texts.length - 1)]!.id }];
    case "split":
      return [{ type: "split_block", blockId: text.id, offset: from, newBlockId: id() }];
    case "type":
      return [{ type: "set_block", blockId: text.id, blockType: "heading", attrs: { level: 1 } }];
    case "move": {
      const moving = blocks[at % blocks.length]!;
      const parents = [null, ...blocks.filter(({ children }) => children)];
      const parent = parents[to % parents.length]!;
      return [{ type: "move_block", blockId: moving.id, parentId: parent?.id ?? null, index: offset % (siblingsOf(parent).length + 1) }];
    }
  }
}

describe("suggesting as an access limit (property)", () => {
  it("after any suggested edit, rejecting all of its author's suggestions leaves what others wrote as rejecting them before it did", () => {
    fc.assert(
      fc.property(fc.nat(4), fc.array(editArb, { minLength: 1, maxLength: 10 }), (first, more) => {
        const edits: Edit[] = [{ by: "agent", kind: "insert", at: 0, to: first, offset: 1 }, ...more];
        const characters = new Characters();
        const agents = new Set<string>();
        let doc: Doc = { blocks: [paragraph("p", characters.take(3)), list("l", item("i", paragraph("q", characters.take(2)))), paragraph("last", characters.take(3))] };
        for (const edit of edits) {
          const ops = opsOf(doc, edit, characters);
          if (edit.by === "agent") for (const character of JSON.stringify(ops)) agents.add(character);
          if (ops.length === 0) continue;
          const result = edited(doc, edit.by === "agent" ? agent : ada, edit.by !== "ada", ...ops);
          if (typeof result === "string") continue;
          if (edit.by === "agent") {
            const [before, after] = [withoutAgent(doc), withoutAgent(result)];
            const others = (of: Doc) => [...textOf(of)].filter((character) => !agents.has(character)).sort().join("");
            expect(others(after), JSON.stringify(ops)).toBe(others(before));
            if (!reshapes.has(edit.kind)) {
              // What is kept out of a new container goes beside its neighbour there, or where that container is. Which of these
              // can differ once the container is gone, or while a move is suggested.
              const isGone = ops.some((op) => op.type === "remove_block" && !all(result.blocks).some(({ id }) => id === op.blockId));
              const hasPlaces = !isGone && !findBlockSuggestions(doc).some(({ kind }) => kind === "move");
              const ways = (of: Doc) => (hasPlaces ? [of, accepted(of)] : [of]).map((way) => writtenByOthers(way, (character) => agents.has(character), hasPlaces));
              expect(ways(after), JSON.stringify(ops)).toEqual(ways(before));
            }
          }
          doc = result;
        }
      }),
      { numRuns: propertyRuns() },
    );
  });
});
