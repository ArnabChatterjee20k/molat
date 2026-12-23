import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createEditor, findSuggestions, findBlockSuggestions, MAX_INSERT_BLOCKS, MAX_INSERT_TEXT, validateDoc } from "../src/index.ts";
import type { Block, Doc, Editor } from "../src/index.ts";
import { parse, render } from "./doc-text.ts";

function editorOn(text: string): Editor {
  const { doc, selection } = parse(text);
  return createEditor({ doc, ...(selection ? { selection } : {}) });
}

const shown = (editor: Editor): string => render(editor.doc, editor.selection);

/** The document alone, as text. */
const textOf = (doc: Doc): string => render(doc);

/** The lines put in the way a person would type them: text, Enter, text, … */
function typeLines(editor: Editor, lines: readonly string[]): void {
  lines.forEach((line, i) => {
    if (i > 0) expect(editor.run("splitBlock").ok).toBe(true);
    if (line) expect(editor.run("insertText", { text: line }).ok).toBe(true);
  });
}

const places: [name: string, before: string][] = [
  ["in the middle of a paragraph", "<p>a|b</p><p>z</p>"],
  ["at the start of a paragraph", "<p>|ab</p>"],
  ["at the end of a heading", "<h2>ab|</h2><p>z</p>"],
  ["in the middle of a heading", "<h2>a|b</h2>"],
  ["in bold text", "<p><b>a|b</b></p>"],
  ["in an empty paragraph", "<p>|</p>"],
  ["in a quote", "<bq><p>a|b</p></bq>"],
  ["in a list item", "<ul><li><p>a|b</p></li><li><p>z</p></li></ul>"],
  ["in a list item with a list in it", "<ul><li><p>a|b</p><ul><li><p>in</p></li></ul></li></ul>"],
  ["in code", "<pre>a|b</pre>"],
];

describe("insertText with several lines", () => {
  for (const [name, before] of places) {
    it(`gives what typing the lines gives ${name}, as one undo step`, () => {
      const typed = editorOn(before);
      typeLines(typed, ["one", "two", "three", "four"]);
      const editor = editorOn(before);
      expect(editor.run("insertText", { text: "one\ntwo\nthree\nfour" }).ok).toBe(true);
      expect(shown(editor)).toBe(shown(typed));
      expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
      expect(editor.run("undo").ok).toBe(true);
      expect(textOf(editor.doc)).toBe(before.replace("|", ""));
      expect(editor.can("undo")).toBe(false);
    });
  }

  it("is undone with what others typed in its lines since kept, joined to the text around it", () => {
    for (const [before, after] of [["<p>a|b</p><p>z</p>", "<p>aAb</p><p>z</p>"], ["<ul><li><p>a|b</p></li><li><p>z</p></li></ul>", "<ul><li><p>aAb</p></li><li><p>z</p></li></ul>"]] as const) {
      for (const line of ["two", "three", "four"]) {
        const editor = editorOn(before);
        editor.run("insertText", { text: "one\ntwo\nthree\nfour" });
        const blocks = editor.doc.blocks[0]!.children?.map((item) => item.children![0]!) ?? editor.doc.blocks;
        const edited = blocks.find((block) => JSON.stringify(block.content).includes(`"${line}`))!;
        expect(editor.apply({ ops: [{ type: "insert_inline", blockId: edited.id, offset: 0, inlines: [{ text: "A" }] }], actor: { kind: "user", id: "someone-else" } }).ok).toBe(true);
        expect(editor.run("undo").ok).toBe(true);
        expect(textOf(editor.doc)).toBe(after);
      }
    }
  });

  it("keeps empty lines, the first and last included", () => {
    const editor = editorOn("<p>a|b</p>");
    editor.run("insertText", { text: "\none\n\ntwo\n" });
    expect(shown(editor)).toBe("<p>a</p><p>one</p><p></p><p>two</p><p>|b</p>");
  });

  it("goes in a caption as one line", () => {
    const table: Block = {
      id: "t",
      type: "table",
      children: [
        { id: "cap", type: "table_caption", content: [{ text: "ab" }] },
        { id: "r", type: "table_row", children: [{ id: "c", type: "table_cell", children: [{ id: "p", type: "paragraph", content: [] }] }] },
      ],
    };
    const point = { blockId: "cap", offset: 1 };
    const editor = createEditor({ doc: { blocks: [table] }, selection: { kind: "text", anchor: point, head: point } });
    expect(editor.run("insertText", { text: "x\ny\nz" }).ok).toBe(true);
    expect(editor.doc.blocks[0]!.children![0]!.content).toEqual([{ text: "ax y zb" }]);
  });

  for (const [name, before] of places) {
    it(`while suggesting ${name}, is accepted as the typed lines and rejected to nothing`, () => {
      const typed = editorOn(before);
      typeLines(typed, ["one", "two", "three", "four"]);
      for (const answer of ["acceptSuggestions", "rejectSuggestions"] as const) {
        const editor = editorOn(before);
        editor.run("setSuggesting", { on: true });
        expect(editor.run("insertText", { text: "one\ntwo\nthree\nfour" }).ok).toBe(true);
        const suggestions = [...new Set([...findSuggestions(editor.doc).map((found) => found.id), ...findBlockSuggestions(editor.doc).map((found) => found.suggestion)])];
        expect(suggestions.length).toBeGreaterThan(0);
        expect(editor.run(answer, { suggestions }).ok).toBe(true);
        expect(textOf(editor.doc)).toBe(answer === "acceptSuggestions" ? textOf(typed.doc) : before.replace("|", ""));
      }
    });
  }

  it("refuses more lines or characters than one insert may hold, and changes nothing", () => {
    for (const text of ["\n".repeat(MAX_INSERT_BLOCKS), "a".repeat(MAX_INSERT_TEXT + 1)]) {
      const editor = editorOn("<p>a|b</p>");
      const result = editor.run("insertText", { text });
      expect(result.ok || result.error.code).toBe("too_large");
      expect(shown(editor)).toBe("<p>a|b</p>");
    }
  });

  it("while suggesting, makes as many edits for each line however many there are, and the text after the caret follows the last", () => {
    for (const [before, most] of [["<p>a|b</p>", 3], ["<ul><li><p>a|b</p></li></ul>", 6]] as const) {
      const editor = editorOn(before);
      editor.run("setSuggesting", { on: true });
      const editsOf = (lines: number): number => {
        let edits = 0;
        const stop = editor.subscribe(({ transaction }) => void (edits += transaction?.ops.length ?? 0));
        expect(editor.run("insertText", { text: "x\n".repeat(lines) }).ok).toBe(true);
        stop();
        return edits;
      };
      const added = editsOf(120) - editsOf(20);
      expect(added / 100, before).toBeLessThanOrEqual(most);
    }
    const editor = editorOn("<p>a|b</p>");
    editor.run("setSuggesting", { on: true });
    editor.run("insertText", { text: "one\ntwo\nthree\n" });
    expect(editor.doc.blocks.map(({ suggestion }) => suggestion?.from)).toEqual([undefined, ...editor.doc.blocks.slice(0, -1).map(({ id }) => id)]);
  });

  for (const [name, before, isSuggesting, lines] of [
    ["in a paragraph", "<p>a|b</p>", false, 10_000],
    ["in a list", "<ul><li><p>a|b</p></li></ul>", false, 10_000],
    ["while suggesting", "<p>a|b</p>", true, 10_000],
    ["in a list while suggesting", "<ul><li><p>a|b</p></li></ul>", true, 5_000],
  ] as const) {
    it(`puts in ${lines} lines ${name} within the time budget`, () => {
      const text = "a line of some text\n".repeat(lines);
      const insert = () => {
        const editor = editorOn(before);
        if (isSuggesting) editor.run("setSuggesting", { on: true });
        return editor.run("insertText", { text }).ok;
      };
      insert();
      const { ms, value } = timeFastest(insert);
      expect(value).toBe(true);
      expect(ms).toBeLessThan(timeBudgetMs());
    });
  }
});
