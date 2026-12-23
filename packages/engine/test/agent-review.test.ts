import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { agentLimits, createState, findBlock, findBlockSuggestions, findCommentThreads, findSuggestions, normalizeDoc, planAgentEdit, readDoc, runAgentEdit, undo } from "../src/index.ts";
import type { Actor, Block, Doc, EditorState, Inline, MolatError, Operation, Result } from "../src/index.ts";
import { deletion, insertion, outline } from "./suggest-doc.ts";

const agent = { kind: "agent", id: "writer", model: "test-model", runId: "run-1" } as const;
const ada: Actor = { kind: "user", id: "ada" };

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const stateOf = (...blocks: Block[]): EditorState => createState({ doc: { blocks } });

function valueOf<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function errorOf<T>(result: Result<T>): MolatError {
  if (result.ok) throw new Error("expected a failure");
  return result.error;
}

/** The hashes a read gives, page by page: every block it shows, and the top level. */
function hashes(state: EditorState): Record<string, string> {
  const all: Record<string, string> = {};
  let after: string | undefined;
  do {
    const read = valueOf(readDoc(state.doc, after === undefined ? {} : { after }));
    all.$root = read.rootHash;
    for (const block of read.blocks) all[block.id] = block.hash;
    after = read.next;
  } while (after !== undefined);
  return all;
}

const edit = (state: EditorState, request: Record<string, unknown>, actor: Actor = agent) => runAgentEdit(state, { expectedBlocks: hashes(state), ...request }, actor);

const resolveAll = (state: EditorState, accept: boolean): Doc => {
  const ids = [...new Set([...findSuggestions(state.doc).map((found) => found.id), ...findBlockSuggestions(state.doc).map((found) => found.suggestion)])];
  return ids.length === 0 ? state.doc : valueOf(edit(state, { kind: "resolve", suggestions: ids, accept }, ada)).state.doc;
};

describe("suggesting", () => {
  it("replaces text as one suggestion by the agent: the old words struck, the new ones after them", () => {
    const state = stateOf(paragraph("p", "The quick fox"));
    const result = valueOf(edit(state, { kind: "replace", blockId: "p", from: 4, to: 9, text: "slow", suggest: true }));
    expect(outline(result.state.doc)).toEqual(["The {-1:quick}{+1:slow} fox"]);
    const id = result.suggestions![0]!;
    expect(result.suggestions).toEqual([id]);
    expect(findBlock(result.state.doc, "p")!.content).toEqual([{ text: "The " }, { text: "quick", marks: [deletion(id, agent)] }, { text: "slow", marks: [insertion(id, agent)] }, { text: " fox" }]);
    expect(result.blocks.map((block) => block.id)).toEqual(["p"]);
    expect(resolveAll(result.state, true)).toEqual(stateOf(paragraph("p", "The slow fox")).doc);
    expect(resolveAll(result.state, false)).toEqual(state.doc);
    expect(valueOf(undo(result.state, agent)).state.doc).toEqual(state.doc);
  });

  it("takes text the agent suggested itself back for real, and puts the new text in its place", () => {
    const state = stateOf({ id: "p", type: "paragraph", content: [{ text: "ab" }, { text: "mine", marks: [insertion("s1", agent)] }, { text: "theirs", marks: [insertion("s2", ada)] }, { text: "cd" }] });
    const result = valueOf(edit(state, { kind: "replace", blockId: "p", from: 1, to: 13, text: "X", suggest: true }));
    expect(outline(result.state.doc)[0]).toBe("a{-1:b}{+2-1:theirs}{-1:c}{+1:X}d");
  });

  it("suggests new blocks, and says which suggestions an edit made", () => {
    const state = stateOf(paragraph("a", "One"), paragraph("b", "Two"));
    const result = valueOf(edit(state, { kind: "insert", at: { after: "a" }, blocks: [paragraph("x", "New"), paragraph("y", "Newer")], suggest: true }));
    expect(result.state.doc.blocks.map((block) => block.id)).toEqual(["a", "x", "y", "b"]);
    expect(findBlockSuggestions(result.state.doc).map(({ blockId, kind, author }) => ({ blockId, kind, author }))).toEqual(["x", "y"].map((blockId) => ({ blockId, kind: "insert", author: agent })));
    expect(result.suggestions).toEqual([findBlockSuggestions(result.state.doc)[0]!.suggestion]);
    expect(resolveAll(result.state, false)).toEqual(state.doc);
  });

  it("suggests every change to structure a patch makes, with indexes that count what a read shows", () => {
    const state = stateOf(paragraph("a", "One"), paragraph("b", "Two"), paragraph("c", "Three"), paragraph("d", "Four five"));
    const ops: Operation[] = [
      { type: "move_block", blockId: "a", parentId: null, index: 2 },
      { type: "insert_block", parentId: null, index: 3, block: paragraph("n", "New") },
      { type: "remove_block", blockId: "b" },
      { type: "set_block", blockId: "c", blockType: "heading", attrs: { level: 2 } },
      { type: "split_block", blockId: "d", offset: 4, newBlockId: "e" },
    ];
    const result = valueOf(edit(state, { kind: "patch", ops, suggest: true }));
    expect(valueOf(readDoc(result.state.doc)).blocks.map((block) => `${block.id}:${block.suggestion?.kind ?? "-"}`)).toEqual(["b:remove", "c:set", "a:move", "n:insert", "d:-", "e:split"]);
    expect(resolveAll(result.state, true)).toEqual(valueOf(edit(state, { kind: "patch", ops })).state.doc);
    expect(resolveAll(result.state, false)).toEqual(state.doc);
  });

  it("asks for the hash of everything in a block it suggests removing", () => {
    const state = stateOf(paragraph("a", "One"), { id: "q", type: "blockquote", children: [paragraph("in", "Inside")] });
    const { q } = hashes(state);
    const request = { kind: "patch", ops: [{ type: "remove_block", blockId: "q" }], suggest: true };
    expect(errorOf(edit(state, { ...request, expectedBlocks: { q } }))).toMatchObject({ code: "expected_blocks_missing", details: { blockIds: ["in"] } });
    expect(findBlockSuggestions(valueOf(edit(state, request)).state.doc)).toMatchObject([{ blockId: "q", kind: "remove" }]);
  });

  it("refuses formatting, raw review marks, and a stale or missing hash, with the operation at fault", () => {
    const state = stateOf(paragraph("a", "One"), paragraph("b", "Two"));
    const patch = (...ops: object[]) => edit(state, { kind: "patch", ops, suggest: true });
    const text = { type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "x" }] };
    for (const op of [
      { type: "add_mark", blockId: "a", from: 0, to: 2, mark: { type: "bold" } },
      { type: "remove_mark", blockId: "a", from: 0, to: 2, markType: "bold" },
      { type: "add_mark", blockId: "a", from: 0, to: 2, mark: insertion("s", ada) },
      { type: "set_block", blockId: "a", suggestion: null },
    ]) expect(errorOf(patch(text, op)), JSON.stringify(op)).toMatchObject({ code: "suggestion_unsupported", details: { opIndex: 1 } });
    expect(errorOf(patch(text, { type: "remove_inline", blockId: "a", offset: 2, length: 9 }))).toMatchObject({ details: { opIndex: 1 } });
    expect(errorOf(patch(null as never)).code).toBe("invalid_request");
    const replace = { kind: "replace", blockId: "a", text: "x", suggest: true };
    expect(errorOf(edit(state, { ...replace, expectedBlocks: { a: "old" } })).code).toBe("version_conflict");
    expect(errorOf(edit(state, { kind: "patch", ops: [text], suggest: true, expectedBlocks: { a: "old" } })).code).toBe("version_conflict");
    expect(errorOf(edit(state, { ...replace, expectedBlocks: {} })).code).toBe("expected_blocks_missing");
    expect(errorOf(edit(state, { ...replace, suggest: "yes" })).code).toBe("invalid_request");
  });

  it("drops suggestion marks from the text it is given, so an edit can't speak for someone else", () => {
    const state = stateOf(paragraph("a", "One"));
    const result = valueOf(edit(state, { kind: "replace", blockId: "a", from: 3, content: [{ text: "x", marks: [insertion("s", ada)] }], suggest: true }));
    expect(findSuggestions(result.state.doc)).toMatchObject([{ author: agent }]);
    expect(errorOf(edit(state, { kind: "insert", at: { after: "a" }, blocks: [{ id: "n", type: "paragraph", content: [{ text: "x", marks: [insertion("s", ada)] }] }], suggest: true })).code).toBe("suggestion_unsupported");
  });
});

describe("commenting", () => {
  const state = stateOf(paragraph("a", "One two"), { id: "r", type: "horizontal_rule" }, paragraph("empty", ""));

  it("anchors a thread on the range, and undo leaves the anchor", () => {
    const result = valueOf(edit(state, { kind: "comment", blockId: "a", from: 4, to: 7, thread: "t1" }));
    expect(findCommentThreads(result.state.doc)).toMatchObject([{ thread: "t1" }]);
    expect(findBlock(result.state.doc, "a")!.content).toEqual([{ text: "One " }, { text: "two", marks: [{ type: "comment", attrs: { thread: "t1" } }] }]);
    expect(undo(result.state, agent).ok).toBe(false);
    // A second thread may lie over the first.
    const both = valueOf(edit(result.state, { kind: "comment", blockId: "a", thread: "t2" }));
    expect(findCommentThreads(both.state.doc).map((found) => found.thread).sort()).toEqual(["t1", "t2"]);
  });

  it("refuses a range without text, a bad thread id and a stale hash", () => {
    const comment = (more: object) => errorOf(edit(state, { kind: "comment", blockId: "a", thread: "t", ...more })).code;
    expect(comment({ from: 2, to: 2 })).toBe("empty_range");
    expect(comment({ blockId: "empty" })).toBe("empty_range");
    expect(comment({ blockId: "r" })).toBe("not_a_text_block");
    expect(comment({ to: 99 })).toBe("offset_out_of_range");
    for (const thread of ["", "a b", "x".repeat(65), 7, undefined]) expect(comment({ thread })).toBe("invalid_request");
    expect(comment({ expectedBlocks: { a: "old" } })).toBe("version_conflict");
    expect(comment({ expectedBlocks: {} })).toBe("expected_blocks_missing");
    expect(comment({ suggest: true })).toBe("invalid_request");
  });
});

describe("resolving suggestions", () => {
  it("accepts one and leaves the other, and asks for the hash of each block that changes", () => {
    let state = stateOf(paragraph("a", "One"), paragraph("b", "Two"));
    const first = valueOf(edit(state, { kind: "replace", blockId: "a", text: "1", suggest: true }));
    const second = valueOf(edit(first.state, { kind: "replace", blockId: "b", text: "2", suggest: true }));
    state = second.state;
    const request = { kind: "resolve", suggestions: first.suggestions, accept: true };
    expect(errorOf(edit(state, { ...request, expectedBlocks: {} }))).toMatchObject({ code: "expected_blocks_missing", details: { blockIds: ["a"] } });
    const before = state.doc;
    expect(valueOf(edit(state, { ...request, dryRun: true })).dryRun).toBe(true);
    expect(state.doc).toBe(before);
    const accepted = valueOf(edit(state, request));
    expect(outline(accepted.state.doc)).toEqual(["1", "{-1:Two}{+1:2}"]);
    expect(outline(valueOf(undo(accepted.state, agent)).state.doc)).toEqual(outline(before));
    expect(errorOf(edit(accepted.state, request)).code).toBe("suggestion_not_found");
  });

  it("refuses a malformed request and too many blocks", () => {
    const state = stateOf(paragraph("a", "One"));
    const resolve = (more: object) => errorOf(edit(state, { kind: "resolve", suggestions: ["s"], accept: true, ...more })).code;
    expect(resolve({ accept: "yes" })).toBe("invalid_request");
    expect(resolve({ suggestions: [] })).toBe("invalid_request");
    expect(resolve({ suggestions: "s" })).toBe("invalid_request");
    expect(resolve({ suggestions: [7] })).toBe("invalid_arguments");
    expect(resolve({ suggestions: Array.from({ length: 1001 }, (_, i) => `s${i}`) })).toBe("too_large");
    const many = stateOf(...Array.from({ length: agentLimits.expectedBlocks + 1 }, (_, i): Block => ({ id: `b${i}`, type: "paragraph", content: [{ text: "x", marks: [insertion("s", ada)] }] })));
    expect(errorOf(runAgentEdit(many, { kind: "resolve", suggestions: ["s"], accept: true, expectedBlocks: {} }, agent)).code).toBe("too_large");
  });
});

// One edit in a document of paragraphs, given by numbers in [0, 1) that pick its parts.
const fraction = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });
const words = fc.string({ unit: fc.constantFrom("a", "b", " "), maxLength: 8 });
const opPicks = fc.record({ kind: fc.integer({ min: 0, max: 5 }), a: fraction, b: fraction, c: fraction, text: words.map((text) => text || "x") });

describe("suggested edits (property)", () => {
  it("rejecting all of a suggested edit gives the document back, accepting all of it gives the direct edit, and a dry run previews it", () => {
    fc.assert(
      fc.property(fc.array(words, { minLength: 1, maxLength: 5 }), opPicks, (texts, { kind, a, b, c, text }) => {
        const state = createState({ doc: normalizeDoc({ blocks: texts.map((words, i) => paragraph(`b${i}`, words)) }) });
        const { blocks } = state.doc;
        const at = Math.floor(a * blocks.length);
        const target = blocks[at]!;
        const length = texts[at]!.length;
        const from = Math.floor(b * (length + 1));
        const to = from + Math.floor(c * (length - from + 1));
        const op: Record<string, unknown> = [
          { kind: "replace", blockId: target.id, from, to, text },
          { kind: "insert", at: { after: target.id }, blocks: [paragraph("new", text)] },
          { kind: "patch", ops: [{ type: "split_block", blockId: target.id, offset: from, newBlockId: "new" }] },
          { kind: "patch", ops: [{ type: "set_block", blockId: target.id, blockType: "heading", attrs: { level: 1 } }] },
          { kind: "patch", ops: [{ type: "move_block", blockId: target.id, parentId: null, index: Math.floor(b * blocks.length) }] },
          { kind: "patch", ops: blocks.length > 1 ? [{ type: "remove_block", blockId: target.id }] : [] },
        ][kind]!;
        const suggested = valueOf(edit(state, { ...op, suggest: true }));
        expect(resolveAll(suggested.state, false)).toEqual(state.doc);
        expect(resolveAll(suggested.state, true)).toEqual(valueOf(edit(state, op)).state.doc);
        const preview = valueOf(edit(state, { ...op, suggest: true, dryRun: true }));
        expect(outline(preview.state.doc)).toEqual(outline(suggested.state.doc));
        // The plan's operations are the suggestions themselves.
        const plan = valueOf(planAgentEdit(state, { ...op, suggest: true, expectedBlocks: hashes(state) } as never, agent));
        expect(plan.ops.map((planned) => planned.type)).toEqual(suggested.transaction.ops.map((made) => made.type));
      }),
      { numRuns: propertyRuns() },
    );
  });
});

describe("work is bounded", () => {
  it("the largest suggested patches finish in time", () => {
    // One block of many stretches, plain and the agent's own in turn, and as many single edits as fit.
    const content: Inline[] = Array.from({ length: 8000 }, (_, i) => (i % 2 ? { text: "ab" } : { text: "cd", marks: [insertion(`s${i}`, agent)] }));
    const striped = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content }] } });
    const removals = Array.from({ length: agentLimits.patchOps }, (_, i): Operation => ({ type: "remove_inline", blockId: "p", offset: 13 * i, length: 7 }));
    const blocks = Array.from({ length: 5000 }, (_, i) => paragraph(`b${i}`, "text"));
    const long = stateOf(...blocks);
    const moves = Array.from({ length: agentLimits.patchOps - 1 }, (_, i): Operation => ({ type: "move_block", blockId: `b${i * 2}`, parentId: null, index: 4900 - i }));
    for (const [name, state, ops] of [["removals", striped, removals], ["moves", long, moves]] as const) {
      const expectedBlocks = Object.fromEntries(Object.entries(hashes(state)).filter(([id]) => id === "$root" || ops.some((op) => "blockId" in op && op.blockId === id)));
      const run = () => runAgentEdit(state, { kind: "patch", ops, suggest: true, expectedBlocks }, agent);
      run();
      const { ms, value } = timeFastest(run);
      expect(value.ok ? "ok" : value.error, name).toBe("ok");
      expect(ms, name).toBeLessThan(timeBudgetMs());
    }
  });
});
