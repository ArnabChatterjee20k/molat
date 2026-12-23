import { expect, it } from "vitest";
import { createEditor } from "../src/index.ts";
import type { Block, Inline } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

const list: Block = { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [{ id: "p", type: "paragraph", content: [{ text: "item" }] }] }] };
const author = { kind: "user", id: "u1" } as const;
const byOther = { kind: "user", id: "u2" };

/** A paste at the start of the first line of `blocks`, while suggesting. */
function paste(blocks: Block[]) {
  const caret = { blockId: "b0", offset: 0 };
  const editor = createEditor({ doc: { blocks }, selection: { kind: "text", anchor: caret, head: caret }, actor: author });
  editor.run("setSuggesting", { on: true });
  let result = editor.run("insertContent", { blocks: [list] });
  const fastest = timeFastest(() => {
    const again = createEditor({ doc: { blocks }, selection: { kind: "text", anchor: caret, head: caret }, actor: author });
    again.run("setSuggesting", { on: true });
    result = again.run("insertContent", { blocks: [list] });
  });
  return { result, ms: fastest.ms };
}

it("a paste before 20,000 lines suggested to join its line stays within the time budget", () => {
  const blocks = Array.from({ length: 20_000 }, (_, i): Block => ({ id: `b${i}`, type: "paragraph", content: [], ...(i > 0 ? { suggestion: { kind: "join", suggestion: `s${i}`, author } } : {}) }));
  const { result, ms } = paste(blocks);
  expect(result.ok).toBe(true);
  expect(ms).toBeLessThan(timeBudgetMs());
});

it("a paste in a new line that others struck in thousands of places stays within the time budget", () => {
  const content = Array.from({ length: 20_000 }, (_, i): Inline => (i % 2 ? { text: "a", marks: [{ type: "deletion", attrs: { suggestion: `s${i}`, author: byOther } }] } : { text: "b", marks: [{ type: "bold" }] }));
  // Bold text can't go in a code block, so the text after the caret can't be split off with its marks.
  const caret = { blockId: "b0", offset: 1 };
  const blocks: Block[] = [{ id: "b0", type: "paragraph", content, suggestion: { kind: "insert", suggestion: "new", author } }];
  const code: Block = { id: "c", type: "code_block", content: [{ text: "x" }] };
  let outcome = "";
  const { ms } = timeFastest(() => {
    const editor = createEditor({ doc: { blocks }, selection: { kind: "text", anchor: caret, head: caret }, actor: author });
    editor.run("setSuggesting", { on: true });
    const result = editor.run("insertContent", { blocks: [list, code] });
    outcome = result.ok ? "ok" : result.error.code;
  });
  expect(outcome).toBe("suggestion_unsupported");
  expect(ms).toBeLessThan(timeBudgetMs());
});
