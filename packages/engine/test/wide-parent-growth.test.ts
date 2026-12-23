// A command that makes one operation per block copied its parent's whole children list for each, so
// commands over a wide parent were quadratic (#643). V8's coverage doesn't see inside `slice`
// (test-support/step-count.ts), so this counts the blocks in the lists it copies.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createState, findBlockSuggestions, redo, runCommand, undo } from "../src/index.ts";
import type { Actor, Block, EditorState, Result } from "../src/index.ts";
import { createSuggestionMode } from "../src/suggest.ts";

const user: Actor = { kind: "user", id: "u1" };
/** The most the copied blocks may grow for 8x the blocks: linear work gives about 8x, a copy per block 64x. */
const LINEAR_LIMIT = 10;

afterEach(() => vi.restoreAllMocks());

const isBlock = (item: unknown): boolean => typeof item === "object" && item !== null && "id" in item && "type" in item;

/** How many blocks the lists of blocks copied by `slice` during `run` hold in all. */
function countCopied(run: () => unknown): number {
  const { slice } = Array.prototype;
  let copied = 0;
  const spy = vi.spyOn(Array.prototype, "slice").mockImplementation(function (this: unknown[], ...range: [number?, number?]) {
    const copy = Reflect.apply(slice, this, range) as unknown[];
    if (isBlock(copy[0])) copied += copy.length;
    return copy;
  });
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return copied;
}

function must(result: Result<{ readonly state: EditorState }>): EditorState {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value.state;
}

const many = <T>(count: number, make: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => make(i));
const paragraph = (i: number): Block => ({ id: `p${i}`, type: "paragraph", content: [{ text: "text" }] });
const item = (i: number): Block => ({ id: `i${i}`, type: "list_item", children: [paragraph(i)] });
const paragraphs = (count: number) => many(count, paragraph);
const oneList = (count: number): Block[] => [{ id: "list", type: "bullet_list", children: many(count, item) }];
const oneItemLists = (count: number) => many(count, (i): Block => ({ id: `l${i}`, type: "bullet_list", children: [item(i)] }));

/** All the text of `count` paragraphs in `blocks` selected. */
function selected(count: number, blocks: Block[]): EditorState {
  return createState({ doc: { blocks }, selection: { kind: "text", anchor: { blockId: "p0", offset: 0 }, head: { blockId: `p${count - 1}`, offset: 4 } } });
}

describe("commands over a wide parent", () => {
  const cases: [name: string, blocks: (count: number) => Block[], command: string, args?: Record<string, unknown>][] = [
    ["toggleList off one-item lists", oneItemLists, "toggleList", { type: "bullet_list" }],
    ["toggleList on paragraphs", paragraphs, "toggleList", { type: "bullet_list" }],
    ["toggleList off one list", oneList, "toggleList", { type: "bullet_list" }],
    ["Shift-Tab over one list", oneList, "outdent"],
    ["Tab over one list", oneList, "indent"],
    ["setBlockType on paragraphs", paragraphs, "setBlockType", { type: "heading", attrs: { level: 1 } }],
    ["setBlockType in one list", oneList, "setBlockType", { type: "heading", attrs: { level: 1 } }],
    ["deleting paragraphs", paragraphs, "deleteSelection"],
    ["deleting one list", oneList, "deleteSelection"],
  ];
  for (const [name, blocksOf, command, args] of cases) {
    for (const isSuggesting of [false, true]) {
      const run = (state: EditorState) => runCommand(state, command, args, user, isSuggesting ? { suggesting: createSuggestionMode(user, null) } : {});
      // Suggestion mode refuses the list commands that move blocks.
      if (!run(selected(3, blocksOf(3))).ok) continue;
      it(`copies lists that grow linearly with the blocks: ${name}${isSuggesting ? ", as a suggestion" : ""}, undo and redo`, () => {
        const steps: [string, (state: EditorState) => EditorState][] = [["run", (state) => must(run(state))], ["undo", (state) => must(undo(state, user))], ["redo", (state) => must(redo(state, user))]];
        let small = selected(200, blocksOf(200));
        let large = selected(1_600, blocksOf(1_600));
        for (const [step, apply] of steps) {
          const [before, after] = [countCopied(() => apply(small)), countCopied(() => apply(large))];
          expect(after / before, `${step}: ${after} blocks copied for 1,600 blocks, ${before} for 200`).toBeLessThan(LINEAR_LIMIT);
          [small, large] = [apply(small), apply(large)];
        }
      });
    }
  }

  // Each of these moves every paragraph, as one suggestion (#543).
  for (const [name, command, type] of [["a quote", "toggleContainer", "blockquote"], ["a list", "toggleList", "bullet_list"]] as const) {
    for (const resolve of ["acceptSuggestions", "rejectSuggestions"]) {
      it(`copies lists that grow linearly with the blocks: ${resolve} of ${name} put around paragraphs`, () => {
        const copied = [200, 1_600].map((count) => {
          const state = must(runCommand(selected(count, paragraphs(count)), command, { type }, user, { suggesting: createSuggestionMode(user, null) }));
          const suggestions = [...new Set(findBlockSuggestions(state.doc).map((found) => found.suggestion))];
          return countCopied(() => must(runCommand(state, resolve, { suggestions }, user)));
        });
        expect(copied[1]! / copied[0]!, `${copied[1]} blocks copied for 1,600 blocks, ${copied[0]} for 200`).toBeLessThan(LINEAR_LIMIT);
      });
    }
  }

  it("copies lists that grow linearly with the lines of inserted text, in a paragraph and in a list item", () => {
    for (const blocksOf of [paragraphs, oneList]) {
      const insert = (count: number) => countCopied(() => must(runCommand(selected(1, blocksOf(1)), "insertText", { text: many(count, () => "line").join("\n") }, user)));
      const [before, after] = [insert(200), insert(1_600)];
      expect(after / before, `${after} blocks copied for 1,600 lines, ${before} for 200`).toBeLessThan(LINEAR_LIMIT);
    }
  });
});
