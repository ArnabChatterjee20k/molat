// The document with every suggestion settled, for exports (#541). That it equals what the editor's accept and reject
// give is checked on random documents in suggested-and-direct.property.test.ts; here are the documents an editor doesn't make.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createEditor, findBlockSuggestions, withSuggestionsResolved } from "../src/index.ts";
import type { Block, BlockSuggestion, Doc } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { handmadeSuggestedDocs } from "../../../test-support/handmade-suggestions.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

const author = { kind: "user", id: "ann" } as const;
const suggestion = (kind: BlockSuggestion["kind"], more: Partial<BlockSuggestion> = {}): BlockSuggestion => ({ kind, suggestion: "s1", author, ...more });
const p = (id: string, more: Partial<Block> = {}): Block => ({ id, type: "paragraph", content: [{ text: id }], ...more });

describe("withSuggestionsResolved", () => {
  it("returns the document itself when nothing is suggested, and never changes it", () => {
    const plain: Doc = { blocks: [p("a", { content: [{ text: "a", marks: [{ type: "comment", attrs: { thread: "t1" } }] }] })] };
    expect(withSuggestionsResolved(plain, "original")).toBe(plain);
    const doc: Doc = { blocks: [p("a"), { id: "q", type: "blockquote", children: [p("b", { suggestion: suggestion("split", { from: "a" }) }), p("c")] }] };
    const before = structuredClone(doc);
    expect(withSuggestionsResolved(doc, "original")).toEqual({ blocks: [p("a", { content: [{ text: "ab" }] }), { id: "q", type: "blockquote", children: [p("c")] }] });
    expect(doc).toEqual(before);
  });

  it("settles suggestions on block types the default schema doesn't have", () => {
    const note = (id: string, more: Partial<Block> = {}): Block => p(id, { type: "note", ...more });
    const doc: Doc = {
      blocks: [
        note("a"),
        note("b", { suggestion: suggestion("split", { from: "a" }) }),
        { id: "box", type: "box", children: [p("spot", { content: [], suggestion: suggestion("remove", { moved: "card" }) }), p("c")] },
        { id: "card", type: "card", attrs: { url: "https://example.com" }, suggestion: suggestion("move", { from: "spot" }) },
        note("d", { suggestion: suggestion("set", { previous: { blockType: "tip", attrs: { tone: "calm" } } }) }),
      ],
    };
    const card: Block = { id: "card", type: "card", attrs: { url: "https://example.com" } };
    expect(withSuggestionsResolved(doc, "original")).toEqual({
      blocks: [note("a", { content: [{ text: "ab" }] }), { id: "box", type: "box", children: [card, p("c")] }, p("d", { type: "tip", attrs: { tone: "calm" } })],
    });
    expect(withSuggestionsResolved(doc, "accepted")).toEqual({ blocks: [note("a"), note("b"), { id: "box", type: "box", children: [p("c")] }, card, note("d")] });
  });

  it("ignores suggestions that aren't valid and keeps kinds it doesn't know", () => {
    const newer = { kind: "highlight", suggestion: "s1", author } as unknown as BlockSuggestion;
    const broken = [{ kind: "set", suggestion: "s1" }, { kind: "split", suggestion: "s1", author, from: 3 }, "insert", null] as unknown as BlockSuggestion[];
    const names = ["__proto__", "constructor", "hard_break"];
    const doc: Doc = { blocks: [...broken.map((bad, i) => p(`x${i}`, { suggestion: bad })), ...names.map((type, i) => p(`n${i}`, { type, suggestion: suggestion("split", { from: "x0" }) })), p("y", { suggestion: newer }), p("z", { suggestion: suggestion("insert") })] };
    const { blocks } = withSuggestionsResolved(doc, "original");
    expect(blocks.slice(0, 1).map((block) => block.suggestion)).toEqual([undefined]);
    expect(blocks.map((block) => block.id)).toEqual(expect.arrayContaining(["x0", "x1", "x2", "x3", "y"]));
    expect(blocks.map((block) => block.id)).not.toContain("z");
    expect(blocks.find((block) => block.id === "y")!.suggestion).toEqual(newer);
  });

  it("settles suggested text at any depth, and refuses blocks deeper than an editor holds with its own error", () => {
    const nested = (leaf: Block, depth: number): Doc => {
      let block = leaf;
      for (let i = 0; i < depth; i++) block = { id: `q${i}`, type: "blockquote", children: [block] };
      return { blocks: [block] };
    };
    const typed = p("a", { content: [{ text: "new", marks: [{ type: "insertion", attrs: { suggestion: "s1", author } }] }] });
    let block = withSuggestionsResolved(nested(typed, 50_000), "original").blocks[0]!;
    while (block.children) block = block.children[0]!;
    expect(block.content).toEqual([]);
    expect(() => withSuggestionsResolved(nested(p("a", { suggestion: suggestion("insert") }), 50_000), "original")).toThrowError(expect.objectContaining({ code: "too_deep" }));
  });

  it("settles thousands of edits in one paragraph and thousands of suggested blocks within the time budget", () => {
    const marks = (type: string, i: number) => [{ type, attrs: { suggestion: `s${i}`, author } }];
    const line = p("a", { content: Array.from({ length: 30_000 }, (_, i) => ({ text: "ab", marks: marks(i % 2 ? "insertion" : "deletion", i) })) });
    const blocks = Array.from({ length: 3000 }, (_, i) => [p(`a${i}`), p(`b${i}`, { suggestion: suggestion("split", { suggestion: `s${i}`, from: `a${i}` }) }), p(`c${i}`, { suggestion: suggestion("remove", { suggestion: `r${i}` }) })]).flat();
    for (const doc of [{ blocks: [line] }, { blocks }]) {
      for (const as of ["original", "accepted"] as const) {
        const settle = () => withSuggestionsResolved(doc, as);
        settle();
        expect(timeFastest(settle).ms).toBeLessThan(timeBudgetMs());
      }
    }
  });
});

describe("suggestions that can't be resolved as they are", () => {
  it("takes a split off itself as a split off nothing, in an export and in the editor", () => {
    const doc: Doc = { blocks: [p("x"), p("y", { suggestion: suggestion("split", { from: "y" }) }), p("z", { suggestion: suggestion("insert", { suggestion: "s2" }) })] };
    expect(withSuggestionsResolved(doc, "original")).toEqual({ blocks: [p("x"), p("y")] });
    const editor = createEditor({ doc });
    expect(editor.run("rejectSuggestion", { suggestion: "s1" })).toMatchObject({ ok: true });
    expect(editor.doc.blocks.slice(0, 2)).toEqual([p("x"), p("y")]);
  });

  it.each(["remove", "set"] as const)("rejects a new list whose item, itself suggested to %s, holds a moved block without a former place", (kind) => {
    const more = kind === "set" ? { previous: { blockType: "list_item" } } : {};
    const item: Block = { id: "i", type: "list_item", suggestion: suggestion(kind, more), children: [p("m", { suggestion: suggestion("move", { from: "gone" }) })] };
    const doc: Doc = { blocks: [p("a"), { id: "l", type: "bullet_list", suggestion: suggestion("insert"), children: [item] }, p("b")] };
    expect(withSuggestionsResolved(doc, "original")).toEqual({ blocks: [p("a"), p("m"), p("b")] });
    const editor = createEditor({ doc });
    expect(editor.run("rejectSuggestion", { suggestion: "s1" })).toMatchObject({ ok: true });
    expect(editor.doc).toEqual({ blocks: [p("a"), p("m"), p("b")] });
  });

  it("gives a document without suggestions for any document, and keeps the text nothing is suggested for", () => {
    const textOf = (blocks: readonly Block[]): string => JSON.stringify(blocks);
    const plainLines = (blocks: readonly Block[]): string[] => blocks.flatMap((block) => (block.suggestion ? [] : block.children ? plainLines(block.children) : block.content!.map((run) => (run as { text: string }).text)));
    fc.assert(
      fc.property(handmadeSuggestedDocs(), fc.constantFrom("original" as const, "accepted" as const), (doc, as) => {
        const resolved = withSuggestionsResolved(doc, as);
        expect(findBlockSuggestions(resolved)).toEqual([]);
        for (const line of plainLines(doc.blocks)) expect(textOf(resolved.blocks)).toContain(line);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
