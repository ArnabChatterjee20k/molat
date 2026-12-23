// Find and replace: matches in a document, and the replaceText command that changes them in one step.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { contentText, createEditor, createTextSearch, findSuggestions, firstMatchFrom, MAX_REPLACED_RANGES, MAX_SEARCHED_TEXT } from "../src/index.ts";
import type { Actor, Block, Doc, Editor, Inline, TextQuery } from "../src/index.ts";
import { deletion, insertion, outline } from "./suggest-doc.ts";

const user: Actor = { kind: "user", id: "u" };
const peer: Actor = { kind: "user", id: "peer" };
const p = (id: string, ...content: (string | Inline)[]): Block => ({ id, type: "paragraph", content: content.map((part) => (typeof part === "string" ? { text: part } : part)) });
const docOf = (...blocks: Block[]): Doc => ({ blocks });
const matchesOf = (doc: Doc, query: TextQuery, limit = MAX_REPLACED_RANGES) => createTextSearch(query).matchesOf(doc, limit).matches;
const found = (doc: Doc, query: TextQuery) => matchesOf(doc, query).map(({ blockId, from, to }) => `${blockId}:${from}-${to}`);
const editorOf = (doc: Doc): Editor => createEditor({ doc, actor: user });
const replaceAll = (editor: Editor, query: TextQuery, text: string) => editor.command("replaceText", { ranges: matchesOf(editor.doc, query), text });
const textsOf = (editor: Editor) => editor.doc.blocks.map((block) => contentText(block.content ?? []));

describe("createTextSearch", () => {
  it("finds plain text in every text block, in document order, across marks, without overlap", () => {
    const doc = docOf(
      p("a", "one t", { text: "wo", marks: [{ type: "bold" }] }, " two"),
      { id: "list", type: "bullet_list", children: [{ id: "item", type: "list_item", children: [p("b", "Two")] }] },
      p("c", "aaaa .* two"),
    );
    expect(found(doc, { text: "two" })).toEqual(["a:4-7", "a:8-11", "b:0-3", "c:8-11"]);
    expect(found(doc, { text: "two", matchCase: true })).toEqual(["a:4-7", "a:8-11", "c:8-11"]);
    expect(found(doc, { text: "aa" })).toEqual(["c:0-2", "c:2-4"]);
    expect(found(doc, { text: ".*" })).toEqual(["c:5-7"]);
  });

  it("finds whole words only when asked, in any script, and next to punctuation", () => {
    const doc = docOf(p("a", "cat cats (cat) _cat bobcat cat"), p("b", "мир миру 𝒳cat cat𝒳 cat😀"));
    expect(found(doc, { text: "cat", wholeWord: true })).toEqual(["a:0-3", "a:10-13", "a:27-30", "b:21-24"]);
    expect(found(doc, { text: "мир", wholeWord: true })).toEqual(["b:0-3"]);
    expect(found(doc, { text: "(cat)", wholeWord: true })).toEqual(["a:9-14"]);
  });

  it("a place turned down for not being a whole word doesn't hide one that overlaps it", () => {
    expect(found(docOf(p("a", "xa a a")), { text: "a a", wholeWord: true })).toEqual(["a:3-6"]);
  });

  it("never matches an atom, across one, or text suggested for deletion", () => {
    const doc = docOf(p("a", "on", { type: "hard_break" }, "e one\uFFFC"), p("b", "one ", { text: "one", marks: [deletion("s1", peer)] }, { text: "one", marks: [insertion("s2", peer)] }));
    expect(found(doc, { text: "one" })).toEqual(["a:5-8", "b:0-3", "b:7-10"]);
    // The character the engine shows an atom as is found only where it is text.
    expect(found(doc, { text: "\uFFFC" })).toEqual(["a:8-9"]);
  });

  it("finds nothing for an empty query, one over the length limit, or half an emoji", () => {
    const doc = docOf(p("a", "😀".repeat(MAX_SEARCHED_TEXT)));
    for (const text of ["", "😀"[0]!, "😀"[1]!, "😀".repeat(MAX_SEARCHED_TEXT / 2 + 1)]) expect(found(doc, { text })).toEqual([]);
    expect(found(doc, { text: "😀".repeat(MAX_SEARCHED_TEXT / 2) })).toHaveLength(2);
  });

  it("stops at the limit and says so", () => {
    const search = createTextSearch({ text: "a" });
    expect(search.matchesOf(docOf(p("a", "aaa")), 2)).toMatchObject({ matches: [{ from: 0 }, { from: 1 }], isComplete: false });
    expect(search.matchesOf(docOf(p("a", "aaa")), 3).isComplete).toBe(true);
  });

  it("gives the same matches for a block it has read before", () => {
    const search = createTextSearch({ text: "a" });
    const block = p("a", "banana");
    expect(search.matchesIn(block)).toBe(search.matchesIn(block));
  });

  it("property: matches read as the query, don't overlap, and are where indexOf finds them", () => {
    const text = fc.string({ unit: fc.constantFrom("a", "b", "A", " ", "é", "😀"), maxLength: 40 });
    fc.assert(
      fc.property(text, fc.string({ unit: fc.constantFrom("a", "b", "A", " ", "é", "😀"), minLength: 1, maxLength: 3 }), (content, query) => {
        const expected: number[] = [];
        for (let at = content.indexOf(query); at >= 0; at = content.indexOf(query, at + query.length)) expected.push(at);
        expect(matchesOf(docOf(p("a", content)), { text: query, matchCase: true }).map(({ from }) => from)).toEqual(expected);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("stays linear on text and queries made to be slow", () => {
    const doc = docOf(p("a", "a".repeat(400_000)), p("b", "é".repeat(200_000)));
    const query = `${"a".repeat(MAX_SEARCHED_TEXT - 1)}b`;
    const run = () => [
      matchesOf(doc, { text: query }).length,
      matchesOf(doc, { text: `${"é".repeat(MAX_SEARCHED_TEXT - 1)}e`, wholeWord: true }).length,
      matchesOf(doc, { text: "a", wholeWord: true }).length,
    ];
    run();
    const { ms, value } = timeFastest(run);
    expect(value).toEqual([0, 0, 0]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("firstMatchFrom", () => {
  it("is the first match at or after a point in document order, and -1 when the point's block is gone", () => {
    const doc = docOf(p("a", "x x"), { id: "q", type: "blockquote", children: [p("b", "none")] }, p("c", "x"));
    const matches = matchesOf(doc, { text: "x" });
    const from = (blockId: string, offset: number) => firstMatchFrom(doc, matches, { blockId, offset });
    expect([from("a", 0), from("a", 1), from("a", 3), from("b", 2), from("c", 1), from("gone", 0)]).toEqual([0, 1, 2, 2, 3, -1]);
  });
});

describe("replaceText", () => {
  it("replaces every match as one undo step, keeping the marks each starts with", () => {
    const bold = { type: "bold" };
    const link = { type: "link", attrs: { href: "https://example.com" } };
    const start = docOf(p("a", "cat ", { text: "ca", marks: [bold] }, "t cat"), p("b", { text: "cat", marks: [link] }, "."));
    const editor = editorOf(start);
    const before = editor.doc;
    expect(replaceAll(editor, { text: "cat" }, "horse")).toEqual({ ok: true });
    expect(editor.doc.blocks.map((block) => block.content)).toEqual([[{ text: "horse " }, { text: "horse", marks: [bold] }, { text: " horse" }], [{ text: "horse", marks: [link] }, { text: "." }]]);
    editor.command("undo");
    expect(editor.doc).toEqual(before);
    expect(editor.can("undo")).toBe(false);
    editor.command("redo");
    expect(textsOf(editor)).toEqual(["horse horse horse", "horse."]);
  });

  it("doesn't join the typing before it into its undo step", () => {
    const editor = editorOf(docOf(p("a", "")));
    editor.command("insertText", { text: "cat" });
    replaceAll(editor, { text: "cat" }, "dog");
    editor.command("undo");
    expect(textsOf(editor)).toEqual(["cat"]);
  });

  it("deletes the matches for an empty text, and leaves a match that already reads so alone", () => {
    const editor = editorOf(docOf(p("a", "Cat cat")));
    replaceAll(editor, { text: "cat" }, "cat");
    expect(textsOf(editor)).toEqual(["cat cat"]);
    replaceAll(editor, { text: "cat" }, "");
    expect(textsOf(editor)).toEqual([" "]);
  });

  it("in suggestion mode, makes each replacement a suggestion, and the old text is no longer found", () => {
    const editor = editorOf(docOf(p("a", "cat and cat"), p("b", { text: "cat", marks: [insertion("s0", user)] })));
    editor.command("setSuggesting", { on: true });
    replaceAll(editor, { text: "cat" }, "dog");
    expect(outline(editor.doc)).toEqual(["{-1:cat}{+1:dog} and {-2:cat}{+2:dog}", "{+3:dog}"]);
    expect(findSuggestions(editor.doc)).toHaveLength(3);
    expect(found(editor.doc, { text: "cat" })).toEqual([]);
    editor.command("undo");
    expect(textsOf(editor)).toEqual(["cat and cat", "cat"]);
  });

  it("skips what can't be edited: unknown blocks and, while suggesting, blocks suggested for removal", () => {
    const unknown = { id: "x", type: "future", content: [{ text: "cat" }] } as Block;
    const removed: Block = { ...p("r", "cat"), suggestion: { kind: "remove", suggestion: "s1", author: peer } };
    const editor = editorOf(docOf(p("a", "cat"), unknown, removed));
    editor.command("setSuggesting", { on: true });
    expect(replaceAll(editor, { text: "cat" }, "dog").ok).toBe(true);
    expect(textsOf(editor)).toEqual(["catdog", "cat", "cat"]);
    const only = editorOf(docOf(p("a", ""), unknown));
    expect(replaceAll(only, { text: "cat" }, "dog")).toMatchObject({ ok: false, error: { code: "command_not_applicable" } });
  });

  it("skips ranges the block no longer has, that hold an atom, or that cut an emoji", () => {
    const editor = editorOf(docOf(p("a", "ab", { type: "hard_break" }, "😀")));
    const ranges = [{ blockId: "a", from: 0, to: 1 }, { blockId: "a", from: 1, to: 3 }, { blockId: "a", from: 3, to: 4 }, { blockId: "a", from: 4, to: 9 }, { blockId: "gone", from: 0, to: 1 }];
    expect(editor.command("replaceText", { ranges, text: "X" }).ok).toBe(true);
    expect(textsOf(editor)).toEqual(["Xb\uFFFC😀"]);
  });

  it("refuses arguments that make no sense with the engine's own errors", () => {
    const editor = editorOf(docOf(p("a", "abc")));
    const code = (args: unknown) => {
      const result = editor.run("replaceText", args as Record<string, unknown>);
      return result.ok ? "ok" : result.error.code;
    };
    const range = { blockId: "a", from: 0, to: 2 };
    for (const args of [undefined, { ranges: [range] }, { ranges: [], text: "" }, { ranges: [null], text: "" }, { ranges: [{ ...range, from: 2 }], text: "" }, { ranges: [range, { ...range, from: 1 }], text: "" }, { ranges: [range], text: "a\nb" }, { ranges: [{ ...range, to: 1.5 }], text: "" }]) expect(code(args), JSON.stringify(args)).toBe("invalid_arguments");
    expect(code({ ranges: Array.from({ length: MAX_REPLACED_RANGES + 1 }, () => range), text: "" })).toBe("too_large");
    expect(code({ ranges: [range], text: "x".repeat(1_000_001) })).toBe("too_large");
    expect(textsOf(editor)).toEqual(["abc"]);
  });

  it("replaces thousands of matches in one block within the time budget, and refuses as many suggestions there", () => {
    const doc = docOf(p("a", "cat dog ".repeat(MAX_REPLACED_RANGES)));
    const ranges = matchesOf(doc, { text: "cat" }, MAX_REPLACED_RANGES / 2);
    const editor = editorOf(doc);
    const run = () => editor.can("replaceText", { ranges, text: "horse" });
    run();
    const direct = timeFastest(run);
    expect(direct.value).toBe(true);
    expect(direct.ms).toBeLessThan(timeBudgetMs());
    editor.command("setSuggesting", { on: true });
    expect(editor.command("replaceText", { ranges, text: "horse" })).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(editor.command("replaceText", { ranges: ranges.slice(0, 500), text: "horse" }).ok).toBe(true);
  });
});
