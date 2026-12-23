import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createEditor, createSchema, defaultSchemaSpec, findSuggestions } from "../src/index.ts";
import type { Block, Doc, Inline, Point, Selection } from "../src/index.ts";
import { parse, render } from "./doc-text.ts";
import { positionalTable } from "./table-doc.ts";

/** The document of `text`, whose `[` and `]` hold the text to move, and `*` marks the place it goes to. */
function placed(text: string): { doc: Doc; range: Selection & { kind: "text" }; to: Point } {
  const { doc, selection } = parse(text.replace("*", ""));
  const { doc: marked } = parse(text.replace(/[[\]]/g, ""));
  let to: Point | undefined;
  const pending: Block[] = [...marked.blocks];
  for (let block = pending.pop(); block; block = pending.pop()) {
    pending.push(...(block.children ?? []));
    const at = (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "\uFFFC")).join("").indexOf("*");
    if (at >= 0) to = { blockId: block.id, offset: at };
  }
  // `[`, `]` and `|` take no room in the text; only the ids and offsets of `*` matter here.
  return { doc, range: selection as Selection & { kind: "text" }, to: to! };
}

function editorOf(text: string) {
  const { doc, range, to } = placed(text);
  const editor = createEditor({ doc, selection: range, now: () => 0 });
  const move = (isCopy = false) => editor.run("moveContent", { anchor: range.anchor, head: range.head, to, ...(isCopy ? { isCopy } : {}) });
  return { editor, move, before: render(doc, range) };
}

const shown = (editor: ReturnType<typeof createEditor>) => render(editor.doc, editor.selection);

describe("moveContent", () => {
  const moves: [name: string, before: string, after: string][] = [
    ["forward in its block", "<p>one [two ]three* four</p>", "<p>one three[two ] four</p>"],
    ["back in its block", "<p>*one [two]</p>", "<p>[two]one </p>"],
    ["to another block, with its formatting", "<p>a[b<b>c</b>]d</p><p>x*y</p>", "<p>ad</p><p>x[b<b>c</b>]y</p>"],
    ["out of a heading, taking the type of the place", "<h1>[Big] one</h1><p>x*</p>", "<h1> one</h1><p>x[Big]</p>"],
    ["parts of two blocks, forward", "<p>a[b</p><p>c]d</p><p>x*y</p>", "<p>ad</p><p>x[b</p><p>c]y</p>"],
    ["parts of two blocks, back", "<p>x*y</p><p>a[b</p><p>c]d</p>", "<p>x[b</p><p>c]y</p><p>ad</p>"],
    ["parts of two blocks, to the rest of the last one", "<p>a[b</p><p>c]de*f</p>", "<p>ade[b</p><p>c]f</p>"],
    ["parts of two blocks, to the rest of the first one", "<p>*a[b</p><p>c]d</p>", "<p>[b</p><p>c]ad</p>"],
    ["a whole line and its break", "<p>[one</p><p>]two</p><p>*three</p>", "<p>two</p><p>[one</p><p>]three</p>"],
    ["text of one list item, without the item", "<ul><li><p>[one] a</p></li></ul><p>x*</p>", "<ul><li><p> a</p></li></ul><p>x[one]</p>"],
    ["parts of a quote, without the quote", "<bq><p>a[b</p><p>c]d</p></bq><p>x*</p>", "<bq><p>ad</p></bq><p>x[b</p><p>c]</p>"],
    ["into code, as plain text", "<p>[<b>a</b>] b</p><pre>x*</pre>", "<p> b</p><pre>x[a]</pre>"],
  ];
  for (const [name, before, after] of moves) {
    it(`moves text ${name}, and one undo puts it back`, () => {
      const { editor, move, before: original } = editorOf(before);
      expect(move()).toEqual({ ok: true, value: undefined });
      expect(shown(editor)).toBe(after);
      expect(editor.run("undo").ok).toBe(true);
      expect(shown(editor)).toBe(original);
      expect(editor.can("undo")).toBe(false);
    });
  }

  it("moves list items as a list", () => {
    const { editor, move } = editorOf("<ul><li><p>one</p></li><li><p>[two</p></li><li><p>three]</p></li></ul><p>x*</p>");
    expect(move().ok).toBe(true);
    expect(shown(editor)).toBe("<ul><li><p>one</p></li><li><p></p></li></ul><p>x[</p><ul><li><p>two</p></li><li><p>three]</p></li></ul>");
  });

  it("selects only what moved when the empty line it went to is gone", () => {
    const { editor, move } = editorOf("<p>Intro</p><p>between</p><p>*</p><ul><li><p>[one</p></li><li><p>two]</p></li></ul>");
    expect(move().ok).toBe(true);
    expect(shown(editor)).toContain("<p>Intro</p><p>between</p><ul><li><p>[one</p></li><li><p>two]</p></li></ul>");
  });

  describe("into code or a block that can't hold it all, changes nothing", () => {
    const author = { kind: "user", id: "ben" };
    const text = (id: string, ...content: Inline[]): Block => ({ id, type: "paragraph", content });
    const cases: [name: string, blocks: Block[]][] = [
      ["a mention", [text("a", { text: "hi " }, { type: "mention", attrs: { id: "ana", label: "Ana" } }), text("z", { text: "z" })]],
      ["an image between paragraphs", [text("a", { text: "a" }), { id: "i", type: "image", attrs: { src: "https://example.com/a.png" } }, text("z", { text: "z" })]],
      ["a comment", [text("a", { text: "a", marks: [{ type: "comment", attrs: { thread: "t1" } }] }), text("z", { text: "z" })]],
      ["text suggested for removal", [text("a", { text: "a", marks: [{ type: "deletion", attrs: { suggestion: "s1", author } }] }), text("z", { text: "z" })]],
    ];
    for (const [name, blocks] of cases) {
      it(name, () => {
        const editor = createEditor({ doc: { blocks: [...blocks, { id: "code", type: "code_block", content: [{ text: "x" }] }] } });
        const before = editor.doc;
        const args = { anchor: { blockId: "a", offset: 0 }, head: { blockId: "z", offset: 1 }, to: { blockId: "code", offset: 1 } };
        expect(editor.run("moveContent", args)).toMatchObject({ ok: false, error: { code: "schema_violation" } });
        expect(editor.doc).toBe(before);
        expect(editor.run("moveContent", { ...args, isCopy: true }).ok).toBe(true);
      });
    }

    it("a mention, in a block type that takes no mentions", () => {
      const schema = createSchema({ ...defaultSchemaSpec, blocks: { ...defaultSchemaSpec.blocks, heading: { ...defaultSchemaSpec.blocks["heading"]!, atoms: ["hard_break"] } } });
      const editor = createEditor({ schema, doc: { blocks: [cases[0]![1][0]!, { id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "x" }] }] } });
      expect(editor.run("moveContent", { anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 4 }, to: { blockId: "h", offset: 1 } })).toMatchObject({ ok: false, error: { code: "schema_violation" } });
    });
  });

  it("copies with isCopy, also right beside the text", () => {
    const apart = editorOf("<p>a[b]c</p><p>x*</p>");
    expect(apart.move(true).ok).toBe(true);
    expect(shown(apart.editor)).toBe("<p>abc</p><p>x[b]</p>");
    const beside = editorOf("<p>a[b]*c</p>");
    expect(beside.move(true).ok).toBe(true);
    expect(shown(beside.editor)).toBe("<p>ab[b]c</p>");
  });

  it("changes nothing when the place is in the text or at its edge", () => {
    for (const text of ["<p>a[b*c]d</p>", "<p>a[bc]*d</p>", "<p>a*[bc]d</p>", "<p>a[b</p><p>*c</p><p>d]</p>"]) {
      const { editor, move, before } = editorOf(text);
      expect(move()).toMatchObject({ ok: false, error: { code: "command_not_applicable" } });
      expect(shown(editor)).toBe(before);
    }
  });

  it("leaves a table whole: part of it can't leave, one cell's text and the whole table can", () => {
    const table = positionalTable([["one", "two"], ["three", "four"]]);
    const cells: Block[] = [];
    const pending: Block[] = [table];
    for (let block = pending.shift(); block; block = pending.shift()) {
      if (block.content) cells.push(block);
      pending.push(...(block.children ?? []));
    }
    const doc: Doc = { blocks: [{ id: "a", type: "paragraph", content: [{ text: "a" }] }, table, { id: "z", type: "paragraph", content: [{ text: "z" }] }, { id: "end", type: "paragraph", content: [{ text: "end" }] }] };
    const run = (anchor: Point, head: Point) => {
      const editor = createEditor({ doc });
      return { editor, result: editor.run("moveContent", { anchor, head, to: { blockId: "end", offset: 3 } }) };
    };
    const [first, second] = cells as [Block, Block];
    expect(run({ blockId: first.id, offset: 0 }, { blockId: second.id, offset: 1 }).result.ok).toBe(false);
    expect(run({ blockId: "a", offset: 0 }, { blockId: second.id, offset: 1 }).result.ok).toBe(false);
    const cell = run({ blockId: first.id, offset: 0 }, { blockId: first.id, offset: 3 });
    expect(cell.result.ok).toBe(true);
    expect(render(cell.editor.doc)).toContain("<p>endone</p>");
    const whole = run({ blockId: "a", offset: 0 }, { blockId: "z", offset: 1 });
    expect(whole.result.ok).toBe(true);
    expect(render(whole.editor.doc)).toMatch(/^<p><\/p><p>enda<\/p><table>.*three.*<\/table><p>z<\/p>$/);
  });

  describe("comments and suggestions", () => {
    const ben = { kind: "user", id: "ben" };
    const insertion = { type: "insertion", attrs: { suggestion: "s1", author: ben } };
    const deletion = { type: "deletion", attrs: { suggestion: "s2", author: ben } };
    const comment = { type: "comment", attrs: { thread: "t1" } };
    const reviewed: Inline[] = [{ text: "ab", marks: [comment] }, { text: "in", marks: [insertion] }, { text: "out", marks: [deletion] }];
    const docOf = (content: Inline[]): Doc => ({ blocks: [{ id: "a", type: "paragraph", content }, { id: "b", type: "paragraph", content: [{ text: "x" }] }] });
    const args = { anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 7 }, to: { blockId: "b", offset: 1 } };

    it("come along with moved text", () => {
      const editor = createEditor({ doc: docOf(reviewed) });
      expect(editor.run("moveContent", args)).toMatchObject({ ok: true });
      expect(editor.doc.blocks[1]!.content!.slice(1)).toEqual(reviewed);
    });

    it("are left out of a copy, with the text suggested for removal", () => {
      const editor = createEditor({ doc: docOf(reviewed) });
      expect(editor.run("moveContent", { ...args, isCopy: true })).toMatchObject({ ok: true });
      expect(editor.doc.blocks[1]!.content).toEqual([{ text: "xabin" }]);
      expect(editor.doc.blocks[0]!.content).toEqual(reviewed);
    });

    it("make a move while suggesting a suggestion: rejecting it leaves the text where it was", () => {
      const editor = createEditor({ doc: docOf([{ text: "one two" }]) });
      editor.run("setSuggesting", { on: true });
      expect(editor.run("moveContent", args)).toMatchObject({ ok: true });
      expect(editor.doc.blocks[0]!.content!.map((inline) => inline.marks?.[0]?.type)).toEqual(["deletion"]);
      const suggestions = findSuggestions(editor.doc).map((suggestion) => suggestion.id);
      const accepted = createEditor({ doc: editor.doc });
      expect(accepted.run("acceptSuggestions", { suggestions })).toMatchObject({ ok: true });
      expect(render(accepted.doc)).toBe("<p></p><p>xone two</p>");
      const rejected = createEditor({ doc: editor.doc });
      expect(rejected.run("rejectSuggestions", { suggestions })).toMatchObject({ ok: true });
      expect(render(rejected.doc)).toBe("<p>one two</p><p>x</p>");
    });
  });

  it("refuses text holding content the schema doesn't know, and points that aren't in the document", () => {
    const editor = createEditor({ doc: { blocks: [{ id: "a", type: "paragraph", content: [{ text: "a" }, { type: "newer" }, { text: "b" }] }, { id: "n", type: "newer_block" }, { id: "b", type: "paragraph", content: [{ text: "x" }] }] } });
    const before = editor.doc;
    const at = (blockId: string, offset: number) => ({ blockId, offset });
    expect(editor.run("moveContent", { anchor: at("a", 0), head: at("a", 3), to: at("b", 1) })).toMatchObject({ ok: false, error: { code: "read_only_content" } });
    expect(editor.run("moveContent", { anchor: at("a", 2), head: at("b", 0), to: at("b", 1) })).toMatchObject({ ok: false, error: { code: "read_only_content" } });
    for (const bad of [undefined, null, 3, {}, at("gone", 0), at("n", 0), at("b", 2), at("b", -1), at("b", 0.5), at("b", Number.NaN), { blockId: ["b"], offset: 0 }]) {
      expect(editor.run("moveContent", { anchor: at("a", 0), head: at("a", 1), to: bad })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    }
    expect(editor.doc).toBe(before);
  });

  it("finds its text fast in a long document, and refuses more than an insert may hold", () => {
    const doc: Doc = { blocks: Array.from({ length: 50_000 }, (_, i) => ({ id: `p${i}`, type: "paragraph", content: [{ text: "word" }] })) };
    const editor = createEditor({ doc });
    const to = { blockId: "p0", offset: 0 };
    let i = 49_000;
    expect(timeFastest(() => {
      expect(editor.run("moveContent", { anchor: { blockId: `p${i}`, offset: 0 }, head: { blockId: `p${i++}`, offset: 4 }, to }).ok).toBe(true);
    }).ms).toBeLessThan(timeBudgetMs());
    expect(editor.run("moveContent", { anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p49999", offset: 4 }, to })).toMatchObject({ ok: false, error: { code: "too_large" } });
  });
});
