import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { applyTransaction, contentText, createState, findSuggestions, invertOperation, redo, runCommand, undo } from "../src/index.ts";
import type { Actor, Block, EditorState, Mark, Operation, Result } from "../src/index.ts";
import { logRange } from "../src/history.ts";
import { LongChain, Rebase } from "../src/rebase.ts";

const ann: Actor = { kind: "user", id: "ann" };
const bob: Actor = { kind: "user", id: "bob" };

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

/** Paragraphs in which Bob suggested to replace `words` words each. */
const reviewed = (paragraphs: number, words: number): Block[] => {
  const mark = (type: "insertion" | "deletion", suggestion: string): Mark[] => [{ type, attrs: { suggestion, author: { kind: "user", id: "bob" } } }];
  return Array.from({ length: paragraphs }, (_, p) => ({
    id: `p${p}`,
    type: "paragraph",
    content: Array.from({ length: words }, (_, w) => [{ text: "keep " }, { text: "old", marks: mark("deletion", `s${p}_${w}`) }, { text: "newer", marks: mark("insertion", `s${p}_${w}`) }, { text: " " }]).flat(),
  }));
};

describe("undo of a large accept or reject after someone else edited (#1038)", () => {
  const edits: Record<string, (length: number) => Operation[]> = {
    "pressed Enter": (length) => [{ type: "split_block", blockId: "p75", offset: length / 2, newBlockId: "new" }, { type: "insert_inline", blockId: "new", offset: 0, inlines: [{ text: "BOB" }] }],
    "joined two paragraphs": () => [{ type: "merge_block", blockId: "p76", intoBlockId: "p75" }],
  };
  const cases = (["acceptSuggestions", "rejectSuggestions"] as const).flatMap((command) => Object.keys(edits).map((edit) => [command, edit] as const));

  it.each(cases)("%s of 3,000 suggestions in 300 paragraphs comes back in time after the other person %s", (command, edit) => {
    const blocks = reviewed(300, 10);
    const suggestions = blocks.flatMap((_, p) => Array.from({ length: 10 }, (_, w) => `s${p}_${w}`));
    const resolved = must(runCommand(createState({ doc: { blocks } }), command, { suggestions }, ann)).state;
    expect(findSuggestions(resolved.doc)).toEqual([]);
    const edited = must(applyTransaction(resolved, { ops: edits[edit]!(contentText(resolved.doc.blocks[75]!.content!).length), actor: bob })).state;

    const { ms, value } = timeFastest(() => undo(edited, ann));
    const { doc } = must(value).state;
    expect(new Set(findSuggestions(doc).map(({ id }) => id)).size).toBe(3000);
    const lines = doc.blocks.map(({ id, content }) => [id, contentText(content!)]);
    const line = contentText(blocks[0]!.content!);
    const changed = edit === "pressed Enter" ? [["p75", line.slice(0, line.length / 2)], ["new", `BOB${line.slice(line.length / 2)}`], ["p76", line]] : [["p75", line + line]];
    expect(lines).toEqual([...blocks.slice(0, 75).map(({ id }) => [id, line]), ...changed, ...blocks.slice(77).map(({ id }) => [id, line])]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("finds the undo that brings a line back in the middle of a long chain", () => {
    const quote: Block = { id: "quote", type: "blockquote", children: [{ id: "line", type: "paragraph", content: [{ text: "word" }] }] };
    let state: EditorState = createState({ doc: { blocks: [{ id: "a", type: "paragraph", content: [] }, quote] } });
    state = must(applyTransaction(state, { ops: [{ type: "remove_block", blockId: "quote" }], actor: ann })).state;
    const type = () => (state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "x" }] }], actor: bob })).state);
    for (let i = 0; i < 300; i++) type();
    state = must(undo(state, ann)).state;
    for (let i = 0; i < 300; i++) type();
    const [removal, ...since] = logRange(state.history, state.history.log.base);
    const typed: Operation = { type: "insert_inline", blockId: "line", offset: 2, inlines: [{ text: "!" }] };
    const gone = new Rebase([typed]).through([removal!]);
    expect(gone.result()).toEqual([]);
    expect(gone.through(new LongChain(since)).result()).toEqual([typed]);
  });

  it("follows a long chain to the same places as link by link (property)", () => {
    let moved = 0;
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(9), fc.nat(30), fc.nat(30), fc.nat(11)), { minLength: 300, maxLength: 420, size: "max" }), fc.nat(1000), (changes, at) => {
        let state: EditorState = createState({ doc: { blocks: Array.from({ length: 12 }, (_, i) => ({ id: `b${i}`, type: "paragraph", content: [{ text: "some text" }] })) } });
        for (const [n, [kind, a, b, c]] of changes.entries()) {
          const { blocks } = state.doc;
          // Most edits are in a few blocks, so that whole parts of the chain don't touch the others.
          const index = (n < 200 ? a % 2 : a) % blocks.length;
          const { id: blockId, content } = blocks[index]!;
          const { length } = contentText(content!);
          const from = b % (length + 1);
          const op: Operation | null =
            kind < 4 ? { type: "insert_inline", blockId, offset: from, inlines: [{ text: "xyz".slice(c % 3) }] }
            : kind < 6 ? (from < length ? { type: "remove_inline", blockId, offset: from, length: Math.min(length - from, 1 + (c % 5)) } : null)
            : kind === 6 ? { type: "split_block", blockId, offset: from, newBlockId: `n${n}` }
            : kind === 7 ? (index > 0 ? { type: "merge_block", blockId, intoBlockId: blocks[index - 1]!.id } : null)
            : kind === 8 && c < 4 && blocks.length > 4 ? { type: "remove_block", blockId }
            : null;
          const next = op ? applyTransaction(state, { ops: [op], actor: ann }, { time: n * 10_000 }) : c % 3 ? undo(state, ann) : redo(state, ann);
          if (next.ok) state = next.value.state;
        }
        const links = logRange(state.history, state.history.log.base);
        const chain = new LongChain(links);
        for (let k = at % 7; k < links.length; k += 7) {
          const inverse = must(invertOperation(links[k]!.applied.op));
          const expected = new Rebase(inverse, links[k]).through(links.slice(k + 1)).result();
          expect(new Rebase(inverse, links[k]).through(chain.from(k + 1)).result()).toEqual(expected);
          if (JSON.stringify(expected) !== JSON.stringify(inverse)) moved++;
        }
      }),
      { numRuns: Math.max(20, propertyRuns() / 10), endOnFailure: true },
    );
    expect(moved).toBeGreaterThan(100);
  });
});
