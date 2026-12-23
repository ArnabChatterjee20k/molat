// Suggestions on blocks as Word's own tracked changes (#598): what Word makes of an exported file when it accepts or
// rejects every change, and what comes back when the file is read again.
import { createEditor, findBlockSuggestions, isBlockSuggestion, withSuggestionsResolved } from "@molat/engine";
import type { Block, BlockSuggestion, Doc, Inline } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { handmadeSuggestedDocs } from "../../../test-support/handmade-suggestions.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { plainDoc, suggestedEdits } from "../../../test-support/suggested-edits.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { exportDocx, importDocx } from "../src/index.ts";
import { buildDocx, withoutIds } from "./kit.ts";
import { resolvedInWord, trackedChangeProblems } from "./word-review.ts";

const throughWord = async (doc: Doc): Promise<unknown> => withoutIds(await importDocx(await exportDocx(doc)));

describe.each(suggestedEdits)("%s", (name, suggested, direct) => {
  it("is what Word gives back when every change is rejected, and when every one is accepted", async () => {
    const file = await exportDocx(suggested, { suggestionsAs: "markup" });
    expect(trackedChangeProblems(file)).toEqual([]);
    expect(withoutIds(await importDocx(resolvedInWord(file, false)))).toEqual(await throughWord(plainDoc));
    expect(withoutIds(await importDocx(resolvedInWord(file, true)))).toEqual(await throughWord(direct));
  });

  it("reads back as the same suggestions", async () => {
    const back = await importDocx(await exportDocx(suggested, { suggestionsAs: "markup" }));
    const kinds = (doc: Doc) => findBlockSuggestions(doc).map(({ kind, holdsKept, moved }) => `${kind}${holdsKept ? " holds" : ""}${moved ? " place" : ""}`);
    // A paragraph with nothing but new text between two new breaks is a new paragraph, whichever way it came about.
    expect(kinds(back)).toEqual(name === "a line split twice, with text typed" ? ["insert", "split"] : kinds(suggested));
    for (const { suggestion } of everyBlock(back.blocks)) if (suggestion) expect(isBlockSuggestion(suggestion)).toBe(true);
    expect(await throughWord(withSuggestionsResolved(back, "original"))).toEqual(await throughWord(plainDoc));
    expect(await throughWord(withSuggestionsResolved(back, "accepted"))).toEqual(await throughWord(direct));
  });
});

/** A line break counts the same as a newline in the text, which is what one typed in a code block becomes in a heading. */
const textOf = (content: readonly Inline[]): string => content.map((inline) => ("text" in inline ? inline.text : inline.type === "hard_break" ? "\n" : "")).join("");

/** The text of each block that has any, in order, with its type. Line breaks at the ends of a line aren't kept in a file. */
const linesOf = (doc: Doc): string[] => {
  const lines: string[] = [];
  const visit = (block: Block): void => {
    const text = textOf(block.content ?? []).trim();
    if (text) lines.push(`${block.type}${block.attrs?.level ?? ""} ${text}`);
    block.children?.forEach(visit);
  };
  doc.blocks.forEach(visit);
  return lines;
};

const untyped = (doc: Doc): string[] => linesOf(doc).map((line) => line.slice(line.indexOf(" ") + 1));

type Edit = { readonly at: { readonly from: number; readonly to: number; readonly start: number; readonly end: number }; readonly kind: number; readonly index: number };

/** The plain document after each edit that suggestion mode allows. */
function editedInSuggestionMode(edits: readonly Edit[]): Doc {
  const actor = { kind: "user", id: "ann" } as const;
  const editor = createEditor({ doc: plainDoc, actor });
  const run = editor.run as (name: string, args: Record<string, unknown>) => unknown;
  run("setSuggesting", { on: true });
  for (const { at, kind, index } of edits) {
    const lines = everyBlock(editor.doc.blocks).filter((block) => block.content && (block.content.length > 0 || !block.suggestion));
    const from = at.from % lines.length;
    const anchor = { blockId: lines[from]!.id, offset: Math.min(at.start, textOf(lines[from]!.content!).length) };
    const head = lines[Math.min(from + at.to, lines.length - 1)]!;
    editor.apply({ ops: [], actor, selectionAfter: { kind: "text", anchor, head: kind < 3 ? anchor : { blockId: head.id, offset: Math.min(at.end, textOf(head.content!).length) } } });
    if (kind === 0) run("splitBlock", {});
    else if (kind === 1) run("joinBackward", {});
    else if (kind === 2) run("insertText", { text: `new${index}` });
    else if (kind === 3) run("deleteSelection", {});
    else if (kind === 4) run("setBlockType", { type: "heading", attrs: { level: 2 } });
    else if (kind === 5) run("setBlockType", { type: "code_block" });
    else if (kind === 6) run("toggleContainer", { type: "blockquote" });
    else if (kind === 7) run("toggleList", { type: "bullet_list" });
    else if (kind === 8) run("toggleList", { type: "ordered_list" });
    else if (kind === 9) editor.apply({ ops: [{ type: "remove_block", blockId: anchor.blockId }], actor });
    else if (kind === 10) editor.apply({ ops: [{ type: "move_block", blockId: anchor.blockId, parentId: null, index }], actor });
    else editor.apply({ ops: [{ type: "remove_block", blockId: editor.doc.blocks[index % editor.doc.blocks.length]!.id }], actor });
  }
  return editor.doc;
}

/** Whether a line is to join one on the other side of a table that goes: Word has no paragraph mark there to track. */
function hasJoinAcrossTable(doc: Doc): boolean {
  const blocks = everyBlock(doc.blocks);
  const tables = new Set(blocks.filter((block) => block.type === "table").map((block) => block.id));
  let isAfterTable = false;
  for (const { id, content, suggestion } of blocks) {
    if (tables.has(id) || (suggestion?.moved && tables.has(suggestion.moved))) isAfterTable = true;
    else if (content && suggestion?.kind === "join" && isAfterTable) return true;
    else if (content && suggestion?.kind !== "remove") isAfterTable = false;
  }
  return false;
}

const everyBlock = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [block, ...everyBlock(block.children ?? [])]);

describe("a move with something to write at one of its places only", () => {
  const author = { kind: "user", id: "ann" } as const;

  /** The file is one Word can open, with every text of the document, whichever way its changes are resolved. The order isn't checked: a list item left in a quote has no set place. */
  async function expectWhole(doc: Doc): Promise<void> {
    const file = await exportDocx(doc, { suggestionsAs: "markup" });
    expect(trackedChangeProblems(file)).toEqual([]);
    for (const way of ["original", "accepted"] as const) {
      const expected = untyped(withSuggestionsResolved(doc, way)).sort();
      expect(untyped(await importDocx(resolvedInWord(file, way === "accepted"))).sort(), way).toEqual(expected);
      expect(untyped(await importDocx(await exportDocx(doc, { suggestionsAs: way }))).sort(), way).toEqual(expected);
    }
  }

  it("is written with the text of a line that holds blocks, as rejecting a type that never fit leaves it", async () => {
    // From a random run (seed 2016628159): the item n10 was a paragraph before, so rejecting that gives a paragraph around n11.
    await expectWhole({
      blocks: [
        { id: "a", type: "bullet_list", children: [
          { id: "b", type: "list_item", children: [
            { id: "c", type: "paragraph", content: [{ text: "<c>" }] },
            { id: "d", type: "blockquote", children: [
              { id: "e", type: "paragraph", suggestion: { kind: "remove", suggestion: "s1", author, moved: "g" }, content: [] },
              { id: "f", type: "paragraph", content: [{ text: "<f>" }] },
            ] },
          ] },
          { id: "g", type: "list_item", suggestion: { kind: "move", suggestion: "s1", author, from: "e" }, children: [
            { id: "h", type: "blockquote", children: [
              { id: "i", type: "blockquote", suggestion: { kind: "insert", suggestion: "s1", author }, children: [
                { id: "j", type: "bullet_list", suggestion: { kind: "move", suggestion: "s1", author, from: "a" }, children: [
                  { id: "n10", type: "list_item", suggestion: { kind: "set", suggestion: "s1", author, previous: { blockType: "paragraph" } }, children: [
                    { id: "n11", type: "paragraph", content: [{ text: "<n11>" }] },
                  ] },
                ] },
                { id: "n12", type: "bullet_list", children: [
                  { id: "n13", type: "list_item", children: [
                    { id: "n14", type: "paragraph", content: [{ text: "<n14>" }] },
                  ] },
                ] },
              ] },
            ] },
          ] },
        ] },
        { id: "n15", type: "blockquote", children: [
          { id: "n16", type: "paragraph", content: [{ text: "<n16>" }] },
        ] },
      ],
    });
  });

  it("is an insertion when a quote is moved that held only a block of an unknown type, and a new line", async () => {
    const editor = createEditor({ actor: author, doc: { blocks: [{ id: "q", type: "blockquote", children: [{ id: "k", type: "mystery", attrs: { a: 1 } }] }, { id: "p", type: "paragraph", content: [{ text: "after" }] }] } });
    expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
    expect(editor.apply({ actor: author, ops: [{ type: "insert_block", parentId: "q", index: 1, block: { id: "new", type: "paragraph", content: [{ text: "new" }] } }] }).ok).toBe(true);
    expect(editor.apply({ actor: author, ops: [{ type: "move_block", blockId: "q", parentId: null, index: 1 }] }).ok).toBe(true);
    expect(findBlockSuggestions(editor.doc).map(({ kind }) => kind)).toContain("move");
    await expectWhole(editor.doc);
  });
});

describe("a line split in a list item that is then moved", () => {
  const edit = (from: number, kind: number): Edit => ({ at: { from, to: 0, start: 0, end: 0 }, kind, index: 0 });

  it.each([
    // The line is split before its first letter, then the list is turned off for the half with the text.
    ["with the text left behind", [edit(5, 0), edit(6, 7)]],
    // From a random run (seed -232315988).
    ["with other changes around it", [edit(7, 10), edit(6, 0), edit(7, 7), edit(0, 0)]],
  ])("comes back once when the changes are rejected, %s", async (_name, edits) => {
    const suggested = editedInSuggestionMode(edits);
    expect(findBlockSuggestions(suggested).map(({ kind }) => kind)).toEqual(expect.arrayContaining(["move", "split"]));
    const file = await exportDocx(suggested, { suggestionsAs: "markup" });
    expect(trackedChangeProblems(file)).toEqual([]);
    for (const way of ["original", "accepted"] as const) {
      const expected = untyped(withSuggestionsResolved(suggested, way));
      expect(untyped(await importDocx(resolvedInWord(file, way === "accepted")))).toEqual(expected);
      expect(untyped(withSuggestionsResolved(await importDocx(file), way))).toEqual(expected);
    }
  });
});

describe("any combination", () => {
  it("writes what Word can open, and reads all of its text back, for suggestions no editor would make", async () => {
    await fc.assert(
      fc.asyncProperty(handmadeSuggestedDocs(), async (doc) => {
        const file = await exportDocx(doc, { suggestionsAs: "markup" });
        expect(trackedChangeProblems(file)).toEqual([]);
        const back = await importDocx(file);
        for (const { suggestion } of everyBlock(back.blocks)) if (suggestion) expect(isBlockSuggestion(suggestion)).toBe(true);
        for (const { id, content } of everyBlock(doc.blocks)) if (content?.length) expect(linesOf(back).join("\n")).toContain(`<${id}>`);
      }),
      { numRuns: Math.ceil(propertyRuns() / 4) },
    );
  });

  it("gives in Word, and when read back, what the document gives, after several edits in suggestion mode", async () => {
    const place = fc.record({ from: fc.nat(20), to: fc.nat(3), start: fc.nat(8), end: fc.nat(8) });
    const edit = fc.record({ at: place, kind: fc.nat(11), index: fc.nat(8) });
    await fc.assert(
      fc.asyncProperty(fc.array(edit, { minLength: 1, maxLength: 5 }), async (edits) => {
        const suggested = editedInSuggestionMode(edits);
        fc.pre(!hasJoinAcrossTable(suggested));
        const file = await exportDocx(suggested, { suggestionsAs: "markup" });
        expect(trackedChangeProblems(file)).toEqual([]);
        const back = await importDocx(file);
        for (const way of ["original", "accepted"] as const) {
          const expected = untyped(withSuggestionsResolved(suggested, way));
          expect(untyped(await importDocx(resolvedInWord(file, way === "accepted")))).toEqual(expected);
          expect(untyped(withSuggestionsResolved(back, way))).toEqual(expected);
        }
      }),
      // Each case is written once and read four times.
      { numRuns: Math.ceil(propertyRuns() / 8) },
    );
  });

  const change = fc.option(fc.constantFrom("ins", "del"), { nil: undefined, freq: 2 });
  const paragraph = fc.record({ style: fc.constantFrom("", "Heading1", "Heading2"), list: fc.boolean(), runs: fc.array(change, { maxLength: 3 }), mark: change });
  const items = fc.array(fc.oneof({ weight: 8, arbitrary: paragraph }, { weight: 1, arbitrary: fc.record({ cells: fc.array(fc.array(paragraph, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 2 }), row: change }) }), { minLength: 1, maxLength: 8 });
  type Item = typeof items extends fc.Arbitrary<(infer T)[]> ? T : never;

  /** Checks a file of these paragraphs and tables. `days` is how many different dates the changes have: those with one date are one suggestion. */
  const expectAsInWord = async (content: readonly Item[], days = 3): Promise<readonly [Doc, Uint8Array]> => {
    let count = 0;
    const attrs = () => `w:id="${++count}" w:author="Jane" w:date="2024-01-0${1 + (count % days)}T00:00:00Z"`;
    const written = (p: { style: string; list: boolean; runs: (string | undefined)[]; mark: string | undefined }): string => {
      const props = (p.style ? `<w:pStyle w:val="${p.style}"/>` : "") + (p.list ? `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>` : "") + (p.mark ? `<w:rPr><w:${p.mark} ${attrs()}/></w:rPr>` : "");
      const runs = p.runs.map((kind) => {
        const name = kind === "del" ? "delText" : "t";
        const run = `<w:r><w:${name}>&lt;${++count}&gt;</w:${name}></w:r>`;
        return kind ? `<w:${kind} ${attrs()}>${run}</w:${kind}>` : run;
      });
      return `<w:p><w:pPr>${props}</w:pPr>${runs.join("")}</w:p>`;
    };
    const body = content.map((item) => ("cells" in item ? `<w:tbl><w:tr>${item.row ? `<w:trPr><w:${item.row} ${attrs()}/></w:trPr>` : ""}${item.cells.map((cell) => `<w:tc>${cell.map(written).join("")}</w:tc>`).join("")}</w:tr></w:tbl>` : written(item))).join("");
    const file = buildDocx({ body, numbering: `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` });
    const back = await importDocx(file);
    for (const { suggestion } of everyBlock(back.blocks)) if (suggestion) expect(isBlockSuggestion(suggestion)).toBe(true);
    expect(untyped(withSuggestionsResolved(back, "original"))).toEqual(untyped(await importDocx(resolvedInWord(file, false))));
    expect(untyped(withSuggestionsResolved(back, "accepted"))).toEqual(untyped(await importDocx(resolvedInWord(file, true))));
    return [back, file];
  };

  it("reads tracked paragraphs so that rejecting and accepting give what Word gives", async () => {
    await fc.assert(
      fc.asyncProperty(items, fc.integer({ min: 1, max: 3 }), async (content, days) => {
        await expectAsInWord(content, days);
      }),
      { numRuns: Math.ceil(propertyRuns() / 4) },
    );
  });

  // The inserted row with deleted marks and inserted text is what the property found with seed -1191246033.
  it.each(
    (["ins", "del", undefined] as const).flatMap((row) => (["ins", "del"] as const).flatMap((mark) => (["ins", "del", undefined] as const).map((run) => [row, mark, run] as const))),
  )("joins lines in a row that is %s, whose marks are %s and whose first text is %s, as Word does", async (row, mark, run) => {
    const line = (runs: (typeof run)[], own: typeof run) => ({ style: "" as const, list: false, runs, mark: own });
    const [back, file] = await expectAsInWord([{ row, cells: [[line([run, run], mark), line([], mark), line([undefined], undefined)]] }], 1);
    // Empty lines too, which the property leaves out.
    const lineCount = ({ blocks }: Doc) => everyBlock(blocks).filter((block) => block.content).length;
    for (const way of ["original", "accepted"] as const) expect(lineCount(withSuggestionsResolved(back, way)), way).toBe(lineCount(await importDocx(resolvedInWord(file, way === "accepted"))));
  });

});

it("writes thousands of suggestions that depend on each other in bounded time", async () => {
  const author = { kind: "user", id: "ann" } as const;
  const block = (id: string, suggestion?: BlockSuggestion): Block => ({ id, type: "paragraph", content: suggestion?.moved ? [] : [{ text: "x" }], ...(suggestion ? { suggestion } : {}) });
  const count = 2_500;
  const each = (make: (index: number) => Block): Block[] => Array.from({ length: count }, (_, index) => make(index));
  const documents: Block[][] = [
    // Splits of a block that comes after them all, splits in a chain, joins, and moves in the opposite order.
    [...each((i) => block(`b${i}`, { kind: "split", suggestion: "s", author, from: "last" })), block("last")],
    [block("b-1"), ...each((i) => block(`b${i}`, { kind: "split", suggestion: "s", author, from: `b${i - 1}` }))],
    [block("first"), ...each((i) => block(`b${i}`, i % 2 ? { kind: "join", suggestion: "s", author } : { kind: "remove", suggestion: "s", author }))],
    [...each((i) => block(`f${i}`, { kind: "remove", suggestion: "s", author, moved: `b${i}` })), ...each((i) => block(`b${count - 1 - i}`, { kind: "move", suggestion: "s", author, from: `f${count - 1 - i}` }))],
  ];
  for (const blocks of documents) {
    await exportDocx({ blocks }, { suggestionsAs: "markup" });
    const { ms } = await timeFastestAsync(() => exportDocx({ blocks }, { suggestionsAs: "markup" }));
    expect(ms).toBeLessThan(timeBudgetMs());
  }
});
