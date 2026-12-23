// Undoing an accept after very many direct edits in what was accepted stays fast, and keeps their text (#1026).
import { expect, it } from "vitest";
import { applyTransaction, contentText, createState, runCommand, textBlocks } from "../src/index.ts";
import type { Actor, Block, EditorState, Operation, Result } from "../src/index.ts";
import { replay } from "../src/commands.ts";
import { createSuggestionMode } from "../src/suggest.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

const ann: Actor = { kind: "user", id: "ann" };
const ben: Actor = { kind: "user", id: "ben" };

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

/** A quote Ann suggested and accepted, where Ben then made each of `edits`. */
function editedQuote(lines: readonly string[], edits: readonly Operation[]): { state: EditorState; suggestion: string } {
  const quote: Block = { id: "quote", type: "blockquote", children: lines.map((text, i): Block => ({ id: `l${i}`, type: "paragraph", content: [{ text }] })) };
  let state = createState({ doc: { blocks: [{ id: "a", type: "paragraph", content: [{ text: "a" }] }] } });
  state = must(applyTransaction(state, { ops: [{ type: "insert_block", parentId: null, index: 1, block: quote }], actor: ann }, { time: 0, suggesting: createSuggestionMode(ann, null) })).state;
  const suggestion = state.doc.blocks[1]!.suggestion!.suggestion;
  state = must(runCommand(state, "acceptSuggestion", { suggestion }, ann)).state;
  for (let i = 0; i < edits.length; i += 500) state = must(applyTransaction(state, { ops: edits.slice(i, i + 500), actor: ben }, { time: 10_000 + i * 10_000 })).state;
  return { state, suggestion };
}

const type = (blockId: string, offset: number): Operation => ({ type: "insert_inline", blockId, offset, inlines: [{ text: "B" }] });

it.each([
  ["one in each of 4,000 lines", Array.from({ length: 4000 }, () => "xy"), Array.from({ length: 4000 }, (_, i) => type(`l${i}`, 1)), "B".repeat(4000)],
  // In more pieces than are told apart, so the line's own text stays as well.
  ["8,000 all over one line", ["x".repeat(16_000)], Array.from({ length: 8000 }, (_, i) => type("l0", i * 3 + 1)), "xBx".repeat(8000)],
])("%s", (_, lines, edits, left) => {
  const { state, suggestion } = editedQuote(lines, edits);
  let undone = must(replay(state, ann, "undo", { time: 1e9 }));
  const time = timeFastest(() => (undone = must(replay(state, ann, "undo", { time: 1e9 }))));
  expect(time.ms, "undo in ms").toBeLessThan(timeBudgetMs());
  const rejected = must(runCommand(undone.state, "rejectSuggestion", { suggestion }, ann)).state;
  expect([...textBlocks(rejected.doc)].map((line) => contentText(line.content!)).join("")).toBe(`a${left}`);
});
