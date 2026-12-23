import { createEditor, defaultSchema, findSuggestions, textBlocks, blockHash } from "@molat/engine";
import type { Actor, Block, BlockId } from "@molat/engine";
import { fromMarkdown, toMarkdown } from "@molat/format";
import { describe, expect, test } from "vitest";
import { applyCheckEdits, parseCheckResult } from "../src/check-result.ts";
import { createStubModel, stubCheckAnswer, stubDraft, stubFixes, stubModelName } from "../src/stub-model.ts";
import { collectAnswer } from "../src/writer-model.ts";

const you: Actor = { kind: "user", id: "you" };
const agent: Actor = { kind: "agent", id: "molat-writer", model: stubModelName, runId: "run-1" };

describe("the demo model", () => {
  const model = createStubModel({ pieceDelayMs: 0, pieceChars: 7 });

  test("a draft is the canned draft, in pieces, every time", async () => {
    expect(await collectAnswer(model.run({ kind: "draft", brief: "anything" }), 100_000)).toBe(stubDraft);
    expect(await collectAnswer(model.run({ kind: "draft", brief: "something else" }), 100_000)).toBe(stubDraft);
    const pieces: string[] = [];
    for await (const piece of model.run({ kind: "draft", brief: "x" })) pieces.push(piece);
    expect(pieces.length).toBeGreaterThan(20);
    expect(Math.max(...pieces.map((piece) => piece.length))).toBe(7);
  });

  test("the canned check finds each slip of the canned draft once, by block id, and the answer reads and applies", async () => {
    const drafted = fromMarkdown(stubDraft, defaultSchema.spec);
    if (!drafted.ok) throw new Error(drafted.error.message);
    const editor = createEditor({ doc: drafted.value, actor: you });
    const markdown = toMarkdown(editor.doc, { ids: true });
    const answer = await collectAnswer(model.run({ kind: "check", markdown }), 100_000);
    expect(answer).toBe(stubCheckAnswer(markdown));
    const parsed = parseCheckResult(answer);
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(parsed.value.dropped).toBe(0);
    expect(parsed.value.edits).toHaveLength(stubFixes.length);
    const shown = new Map<BlockId, string>([...textBlocks(editor.doc)].map((block) => [block.id, blockHash(block)]));
    const outcome = await applyCheckEdits(editor, parsed.value.edits, { actor: agent, shown, saveDetails: async () => {} });
    expect(outcome.skipped).toEqual([]);
    expect(findSuggestions(editor.doc)).toHaveLength(stubFixes.length);
    const text = toMarkdown(editor.doc, { suggestions: "accepted" });
    expect(text).toContain("To keep writing on a plane");
    expect(text).toContain("your editor has to use a local copy");
    expect(text).toContain("there are many teams");
    expect(text).toContain("Your changes are never lost");
  });

  test("the canned check finds nothing in a document without the slips", () => {
    expect(JSON.parse(stubCheckAnswer("Plain words. <!-- b:p1 -->\n"))).toEqual({ edits: [] });
  });

  test("commands answer deterministically", async () => {
    const text = "We utilize tools. They help a lot.";
    expect(await collectAnswer(model.run({ kind: "command", command: "shorten", text }), 1000)).toBe("We utilize tools.");
    expect(await collectAnswer(model.run({ kind: "command", command: "rewrite", text }), 1000)).toBe("Put simply, we utilize tools. They help a lot.");
    expect(await collectAnswer(model.run({ kind: "command", command: "expand", text }), 2000)).toContain("In practice");
  });

  test("aborting stops the stream", async () => {
    const abort = new AbortController();
    const slow = createStubModel({ pieceDelayMs: 5, pieceChars: 5 });
    const pieces: string[] = [];
    for await (const piece of slow.run({ kind: "draft", brief: "x" }, abort.signal)) {
      pieces.push(piece);
      if (pieces.length === 3) abort.abort();
    }
    expect(pieces).toHaveLength(3);
  });
});

test("the check reads a block something is suggested for, too", () => {
  const { find } = stubFixes[0]!;
  const block: Block = { id: "b2", type: "paragraph", content: [{ text: `We ${find} it.` }], suggestion: { kind: "insert", suggestion: "s1", author: agent } };
  const answer = JSON.parse(stubCheckAnswer(toMarkdown({ blocks: [block] }, { ids: true }))) as { edits: { blockId: string }[] };
  expect(answer.edits.map(({ blockId }) => blockId)).toContain("b2");
});
