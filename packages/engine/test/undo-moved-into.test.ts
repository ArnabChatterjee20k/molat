import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, createState } from "../src/index.ts";
import type { Actor, Block, EditorState, Operation, Result } from "../src/index.ts";
import { replay } from "../src/commands.ts";

// Undoing the insertion of a quote or list leaves blocks others moved into it where they are (#780).

const ann: Actor = { kind: "user", id: "ann" };
const bob: Actor = { kind: "user", id: "bob" };

const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const quote = (...children: Block[]): Block => ({ id: "quote", type: "blockquote", children });
const item = (id: string, ...children: Block[]): Block => ({ id, type: "list_item", children });
const list = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });
const insert = (block: Block): Operation => ({ type: "insert_block", parentId: null, index: 1, block });
const move = (blockId: string, parentId: string | null, index: number): Operation => ({ type: "move_block", blockId, parentId, index });

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

/** The blocks as ids, with text after a colon and children in brackets. */
function outline(blocks: readonly Block[]): string {
  return blocks.map((block) => block.id + (block.children ? `(${outline(block.children)})` : block.content?.length ? `:${block.content.map((inline) => ("text" in inline ? inline.text : "")).join("")}` : "")).join(" ");
}

let time = 0;
const edit = (state: EditorState, actor: Actor, ...ops: Operation[]) => must(applyTransaction(state, { ops, actor }, { time: (time += 5000) })).state;

describe.each(["auto", "mapped"] as const)("undoing an insertion others moved blocks into (%s)", (path) => {
  it.each([
    { what: "a paragraph", moved: paragraph("theirs", "text"), left: "quote(own theirs:text) z:z" },
    { what: "an empty paragraph", moved: paragraph("theirs"), left: "quote(own theirs) z:z" },
    { what: "a rule", moved: { id: "theirs", type: "horizontal_rule" }, left: "quote(own theirs) z:z" },
    { what: "a list", moved: list("theirs", item("i", paragraph("p", "text"))), left: "quote(own theirs(i(p:text))) z:z" },
  ])("keeps $what in an inserted quote", ({ moved, left }) => {
    let state = createState({ doc: { blocks: [moved, paragraph("z", "z")] } });
    state = edit(state, ann, insert(quote(paragraph("own", "own"))));
    state = edit(state, bob, move("theirs", "quote", 1));
    const undone = must(replay(state, ann, "undo", { time: (time += 5000) }, path)).state;
    expect(outline(undone.doc.blocks)).toBe(left);
    expect(outline(must(replay(undone, ann, "redo", { time: (time += 5000) }, path)).state.doc.blocks)).toBe(outline(state.doc.blocks));
  });

  it("keeps a list item in an inserted list", () => {
    let state = createState({ doc: { blocks: [list("old", item("theirs", paragraph("p", "text")), item("rest", paragraph("q", "q"))), paragraph("z", "z")] } });
    state = edit(state, ann, insert(list("new", item("own", paragraph("o", "own")))));
    state = edit(state, bob, move("theirs", "new", 1));
    expect(outline(must(replay(state, ann, "undo", { time: (time += 5000) }, path)).state.doc.blocks)).toBe("old(rest(q:q)) new(own(o) theirs(p:text)) z:z");
  });

  it("removes the quote when others only moved its own blocks around in it", () => {
    let state = createState({ doc: { blocks: [paragraph("y", "y"), paragraph("z", "z")] } });
    state = edit(state, ann, insert(quote(paragraph("one", "1"), paragraph("two"))));
    state = edit(state, bob, move("two", "quote", 0));
    expect(outline(must(replay(state, ann, "undo", { time: (time += 5000) }, path)).state.doc.blocks)).toBe("y:y z:z");
  });

  it("removes the quote when what was moved in has been moved out again", () => {
    let state = createState({ doc: { blocks: [paragraph("theirs", "text"), paragraph("z", "z")] } });
    state = edit(state, ann, insert(quote(paragraph("own", "own"))));
    state = edit(state, bob, move("theirs", "quote", 1));
    state = edit(state, bob, { type: "move_block", blockId: "theirs", parentId: null, index: 0 });
    expect(outline(must(replay(state, ann, "undo", { time: (time += 5000) }, path)).state.doc.blocks)).toBe("theirs:text z:z");
  });

  it("never removes a block that was there before (property)", () => {
    const names = ["a", "b", "c", "d"];
    const moves = fc.array(fc.record({ block: fc.constantFrom(...names, "own", "two"), into: fc.constantFrom("quote", null), index: fc.nat(6) }), { minLength: 1, maxLength: 4 });
    fc.assert(
      fc.property(fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }), moves, (hasText, steps) => {
        let state = createState({ doc: { blocks: names.map((id, i) => paragraph(id, hasText[i] ? id : "")) } });
        state = edit(state, ann, insert(quote(paragraph("own", "own"), paragraph("two"))));
        for (const { block, into, index } of steps) {
          const moved = applyTransaction(state, { ops: [move(block, into, index)], actor: bob }, { time: (time += 5000) });
          if (moved.ok) state = moved.value.state;
        }
        const undone = replay(state, ann, "undo", { time: (time += 5000) }, path);
        if (!undone.ok) return void expect(undone.error.code).toBe("undo_conflict");
        const left = ` ${outline(undone.value.state.doc.blocks).replace(/[()]/g, " ")} `;
        for (const [i, id] of names.entries()) expect(left).toContain(hasText[i] ? ` ${id}:${id} ` : ` ${id} `);
        expect(left).not.toContain("own:own");
      }),
      { numRuns: propertyRuns() },
    );
  });
});
