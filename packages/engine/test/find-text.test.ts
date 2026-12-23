import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createEditor, findBlock, findSuggestions, findText, MAX_FIND_LENGTH } from "../src/index.ts";
import type { Block, Doc, Inline, Mark, TextRange } from "../src/index.ts";
import { parse, render } from "./doc-text.ts";

const paragraph = (id: string, ...content: Inline[]): Block => ({ id, type: "paragraph", content });
const doc = (...blocks: Block[]): Doc => ({ blocks });
const text = (content: string): Doc => doc(paragraph("p", { text: content }));
const range = (blockId: string, from: number, to: number): TextRange => ({ blockId, from, to });
const author = { kind: "user", id: "ben" } as const;

describe("findText", () => {
  it("finds every match in document order, in nested blocks and across formatting", () => {
    const { doc: parsed } = parse("<p>one <b>o</b>ne</p><ul><li><p>One</p></li></ul><p>none</p>");
    const ids = [parsed.blocks[0]!.id, parsed.blocks[1]!.children![0]!.children![0]!.id, parsed.blocks[2]!.id];
    expect(findText(parsed, "one")).toEqual([range(ids[0]!, 0, 3), range(ids[0]!, 4, 7), range(ids[1]!, 0, 3), range(ids[2]!, 1, 4)]);
  });

  it("tells case apart only when asked to", () => {
    expect(findText(text("Molat molat"), "MOLAT")).toHaveLength(2);
    expect(findText(text("Molat molat"), "molat", { matchCase: true })).toEqual([range("p", 6, 11)]);
  });

  it("finds whole words only when asked, in any script and next to punctuation", () => {
    const starts = (content: string, query: string) => findText(text(content), query, { wholeWord: true }).map(({ from }) => from);
    expect(starts("cat cats (cat) _cat bobcat cat", "cat")).toEqual([0, 10, 27]);
    expect(starts("мир миру \u{1D4B3}cat cat\u{1D4B3} cat\u{1F600}", "cat")).toEqual([21]);
    expect(starts("мир миру", "МИР")).toEqual([0]);
    expect(starts("a (cat)s", "(cat)")).toEqual([2]);
    // A place turned down doesn't hide one that overlaps it.
    expect(starts("xa a a", "a a")).toEqual([3]);
  });

  it("matches no part of a character: a letter without its separate accent, or an emoji without its skin tone or the rest of a family", () => {
    const starts = (content: string, query: string) => findText(text(content), query).map(({ from }) => from);
    expect(starts("The cafe\u0301 is a cafe", "cafe")).toEqual([15]);
    expect(starts("The cafe\u0301 is open", "cafe\u0301")).toEqual([4]);
    expect(starts("cafe\u0301", "\u0301")).toEqual([]);
    expect(starts("\u{1F44D}\u{1F3FD} \u{1F44D}", "\u{1F44D}")).toEqual([5]);
    expect(starts("\u{1F468}\u200D\u{1F469} \u{1F469}", "\u{1F469}")).toEqual([6]);
    // These go on with a letter, or a part of the word, of their own.
    expect(starts("हिन्दी", "हिन्द")).toEqual([0]);
    expect(starts("می\u200Cخواهم", "می")).toEqual([0]);
  });

  it("keeps offsets right after letters whose lower case is longer, and matches every sigma", () => {
    expect(findText(text("İİ end"), "END")).toEqual([range("p", 3, 6)]);
    expect(findText(text("ΟΔΟΣ οδος"), "οδοσ")).toHaveLength(2);
  });

  it("finds curly quotes and no-break spaces with the keys people type", () => {
    expect(findText(text("It\u2019s \u201Chere\u201D\u00A0now"), `it's "here" now`)).toEqual([range("p", 0, 15)]);
    expect(findText(text("it's"), "It\u2019s")).toHaveLength(1);
  });

  it("doesn't count overlapping matches twice", () => {
    expect(findText(text("aaaaa"), "aa")).toEqual([range("p", 0, 2), range("p", 2, 4)]);
  });

  it("matches neither an atom nor text on both sides of one", () => {
    const withAtom = doc(paragraph("p", { text: "ab" }, { type: "hard_break" }, { text: "cd" }));
    expect(findText(withAtom, "bc")).toEqual([]);
    expect(findText(withAtom, "\uFFFC")).toEqual([]);
    expect(findText(withAtom, "cd")).toEqual([range("p", 3, 5)]);
  });

  it("finds nothing for an empty text, half a character, or one over the limit", () => {
    for (const query of ["", "\uD83D", "a".repeat(MAX_FIND_LENGTH + 1)]) expect(findText(text(`\u{1F600}${"a".repeat(2000)}`), query)).toEqual([]);
  });

  it("leaves out text and blocks suggested for removal, and blocks the caller leaves out", () => {
    const deletion = { type: "deletion", attrs: { suggestion: "s1", author: { ...author } } };
    const reviewed = doc(
      paragraph("p", { text: "word " }, { text: "word", marks: [deletion] }, { text: " word" }),
      { ...paragraph("gone", { text: "word" }), suggestion: { kind: "remove", suggestion: "s2", author } },
      { id: "box", type: "newer_box", children: [paragraph("inside", { text: "word" })] },
    );
    expect(findText(reviewed, "word", { leavesOut: (block) => block.type === "newer_box" })).toEqual([range("p", 0, 4), range("p", 10, 14)]);
  });

  it("stays linear on text that nearly matches everywhere", () => {
    const large = text("a".repeat(400_000));
    const find = () => [...findText(large, `${"a".repeat(999)}b`), ...findText(large, "a".repeat(1000), { wholeWord: true })];
    find();
    const { ms, value } = timeFastest(find);
    expect(value).toEqual([]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("replaceText", () => {
  it("replaces every range in one undo step, each with the formatting of what it replaces", () => {
    const { doc: parsed } = parse("<p>cat <b>cat</b> cat</p><h1>A cat</h1>");
    const editor = createEditor({ doc: parsed });
    expect(editor.run("replaceText", { ranges: findText(editor.doc, "cat"), text: "tiger" })).toEqual({ ok: true });
    expect(render(editor.doc)).toBe("<p>tiger <b>tiger</b> tiger</p><h1>A tiger</h1>");
    editor.run("undo");
    expect(editor.doc).toEqual(parsed);
  });

  it("deletes the ranges when the text is empty, and keeps the caret where it was", () => {
    const { doc: parsed, selection } = parse("<p>a, b, c|</p>");
    const editor = createEditor({ doc: parsed, selection: selection! });
    editor.run("replaceText", { ranges: findText(editor.doc, ", "), text: "" });
    expect(render(editor.doc, editor.selection)).toBe("<p>abc|</p>");
  });

  it("keeps a link and a comment on the text it replaces", () => {
    const marks: Mark[] = [{ type: "comment", attrs: { thread: "t1" } }, { type: "link", attrs: { href: "https://example.com" } }];
    const editor = createEditor({ doc: doc(paragraph("p", { text: "see " }, { text: "docs", marks })) });
    editor.run("replaceText", { ranges: [range("p", 4, 8)], text: "guide" });
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: "see " }, { text: "guide", marks }]);
  });

  it("suggests each replacement while suggesting: one suggestion per range, and the old text isn't found again", () => {
    const editor = createEditor({ doc: text("cat and cat") });
    editor.run("setSuggesting", { on: true });
    expect(editor.run("replaceText", { ranges: findText(editor.doc, "cat"), text: "dog" }).ok).toBe(true);
    const suggestions = findSuggestions(editor.doc);
    expect(suggestions).toHaveLength(2);
    expect(findText(editor.doc, "cat")).toEqual([]);
    editor.run("acceptSuggestions", { suggestions: suggestions.map(({ id }) => id) });
    expect(render(editor.doc)).toBe("<p>dog and dog</p>");
  });

  it("leaves a range that holds the new text already as it is, also while suggesting", () => {
    const editor = createEditor({ doc: text("Cat and cat") });
    editor.run("setSuggesting", { on: true });
    expect(editor.run("replaceText", { ranges: findText(editor.doc, "cat"), text: "Cat" }).ok).toBe(true);
    expect(findSuggestions(editor.doc)).toHaveLength(1);
    const before = editor.doc;
    expect(editor.run("replaceText", { ranges: [range("p", 0, 3)], text: "Cat" })).toEqual({ ok: true });
    expect(editor.doc).toEqual(before);
  });

  it("refuses, with the document untouched, what isn't a range of text", () => {
    const before = doc(paragraph("p", { text: "ab\u{1F600}" }, { type: "hard_break" }), { id: "new", type: "newer_text", content: [{ text: "abc" }] });
    const editor = createEditor({ doc: before });
    const code = (ranges: unknown, replacement: unknown = "x") => {
      const result = editor.run("replaceText", { ranges, text: replacement } as Record<string, unknown>);
      return result.ok ? "ok" : result.error.code;
    };
    const refused = [[], null, [null], [{ blockId: "p", from: 1, to: 1 }], [range("p", 0, 9)], [range("p", 0, 2), range("p", 1, 2)], [range("p", 0, 3)], [range("p", 4, 5)]];
    for (const ranges of refused) expect(code(ranges)).toBe("invalid_arguments");
    expect(code([range("p", 0, 1)], "two\nlines")).toBe("invalid_arguments");
    expect(code([range("nowhere", 0, 1)])).toBe("block_not_found");
    expect(code([range("p", 0, 1), range("new", 0, 1)])).toBe("command_not_applicable");
    expect(editor.doc).toEqual(before);
  });

  it("replaces 3,000 matches in one paragraph in time, and refuses more than it can", () => {
    const replaceAll = (count: number, isSuggesting: boolean) => {
      const editor = createEditor({ doc: text("a cat ".repeat(count)) });
      if (isSuggesting) editor.run("setSuggesting", { on: true });
      return timeFastest(() => editor.run("replaceText", { ranges: findText(editor.doc, "cat"), text: "dog" }), 1);
    };
    replaceAll(100, false);
    const { ms, value } = replaceAll(3000, false);
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(timeBudgetMs());
    const refused = replaceAll(20_000, true);
    expect(refused.value).toMatchObject({ ok: false, error: { code: "too_complex" } });
    expect(refused.ms).toBeLessThan(timeBudgetMs());
  });
});
