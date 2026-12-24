// Two people suggest new lines in one paragraph at the same moment. Rejecting them puts the text back in its order (#1043).
import { describe, expect, it } from "vitest";
import { contentText, findBlockSuggestions, findSuggestions, textBlocks, type Doc, type Editor } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const TEXT = "one two three";

const lines: Record<string, (editor: Editor) => void> = {
  Enter: (editor) => ok(editor.run("splitBlock")),
  "three typed lines": (editor) => ok(editor.run("insertText", { text: "AA\nBB\nCC" })),
  "three pasted lines": (editor) => ok(editor.run("insertContent", { blocks: ["AA", "BB", "CC"].map((text, i) => ({ id: `x${i}`, type: "paragraph", content: [{ text }] })) })),
};
const pairsOfLines = Object.keys(lines).flatMap((ann, i, all) => all.slice(i).map((ben) => [ann, ben] as const));

function ok(result: { ok: boolean; error?: { message: string } }): void {
  if (!result.ok) throw new Error(result.error?.message);
}

const textsOf = (doc: Doc): string[] => [...textBlocks(doc)].map((block) => contentText(block.content ?? []));
/** Every suggestion, or those of one author. */
const suggestionsIn = (doc: Doc, author?: string): string[] => {
  const found = [...findSuggestions(doc), ...findBlockSuggestions(doc).map(({ suggestion, author }) => ({ id: suggestion, author }))];
  return [...new Set(found.filter((each) => author === undefined || each.author?.id === author).map(({ id }) => id))];
};

/** Both have suggested lines in the paragraph before either saw the other's. */
function bothSuggest(annAt: number, ann: string, benAt: number, ben: string): Pair {
  const pair = new Pair([{ id: "p", type: "paragraph", content: [{ text: TEXT }] }]);
  for (const [i, offset, add] of [[0, annAt, lines[ann]!], [1, benAt, lines[ben]!]] as const) {
    const { editor } = pair.sides[i];
    ok(editor.run("setSuggesting", { on: true }));
    const caret = { blockId: "p", offset };
    ok(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } }));
    add(editor);
  }
  pair.settle();
  return pair;
}

function resolve(pair: Pair, how: "accept" | "reject", suggestions: string[]): void {
  if (suggestions.length > 0) ok(pair.sides[0].editor.run(`${how}Suggestions`, { suggestions }));
  pair.settle();
  pair.expectEditorsMatch();
}

const places = [0, 1, 4, 8, TEXT.length];
const eachPlace = (check: (annAt: number, benAt: number) => void): void => places.forEach((annAt) => places.forEach((benAt) => check(annAt, benAt)));

describe("lines two people suggest in one paragraph at the same moment", () => {
  it.each(pairsOfLines)("%s and %s: rejecting everything gives back the text", (ann, ben) => {
    eachPlace((annAt, benAt) => {
      const pair = bothSuggest(annAt, ann, benAt, ben);
      resolve(pair, "reject", suggestionsIn(pair.sides[0].editor.doc));
      for (const { editor } of pair.sides) expect(textsOf(editor.doc), `${annAt}, ${benAt}`).toEqual([TEXT]);
    });
  });

  it.each(pairsOfLines)("%s and %s: so does rejecting one after the other, in both orders", (ann, ben) => {
    eachPlace((annAt, benAt) => {
      for (const isReversed of [false, true]) {
        const pair = bothSuggest(annAt, ann, benAt, ben);
        const suggestions = suggestionsIn(pair.sides[0].editor.doc);
        for (const suggestion of isReversed ? suggestions.reverse() : suggestions) resolve(pair, "reject", [suggestion]);
        expect(textsOf(pair.sides[1].editor.doc), `${annAt}, ${benAt}, ${isReversed}`).toEqual([TEXT]);
      }
    });
  });

  it.each(pairsOfLines)("%s and %s: accepting one person's and rejecting the other's keeps the order", (ann, ben) => {
    eachPlace((annAt, benAt) => {
      for (const accepted of [0, 1]) {
        const pair = bothSuggest(annAt, ann, benAt, ben);
        resolve(pair, "accept", suggestionsIn(pair.sides[0].editor.doc, `u${accepted}`));
        resolve(pair, "reject", suggestionsIn(pair.sides[0].editor.doc, `u${1 - accepted}`));
        const { doc } = pair.sides[1].editor;
        expect(textsOf(doc).join("").replace(/[A-Z]/g, ""), `${annAt}, ${benAt}, ${accepted}`).toBe(TEXT);
        expect(suggestionsIn(doc)).toEqual([]);
      }
    });
  });

  it("undoing the reject shows both suggestions again, and rejecting again gives back the text", () => {
    const pair = bothSuggest(1, "Enter", 4, "three typed lines");
    const { editor } = pair.sides[0];
    const suggested = textsOf(editor.doc);
    const suggestions = suggestionsIn(editor.doc);
    resolve(pair, "reject", suggestions);
    ok(editor.run("undo"));
    pair.settle();
    expect(textsOf(pair.sides[1].editor.doc)).toEqual(suggested);
    resolve(pair, "reject", suggestions);
    expect(textsOf(pair.sides[1].editor.doc)).toEqual([TEXT]);
  });

  /** Several changes each, before either sees the other's: "\n" for Enter, or the lines put in. */
  function bothMake(text: string, ann: readonly (readonly [number, string])[], ben: readonly (readonly [number, string])[]): Pair {
    const pair = new Pair([{ id: "p", type: "paragraph", content: [{ text }] }]);
    for (const [i, changes] of [ann, ben].entries()) {
      const { editor } = pair.sides[i as 0 | 1];
      ok(editor.run("setSuggesting", { on: true }));
      // From the end back, so each place is still in the first paragraph.
      for (const [offset, put] of [...changes].sort(([a], [b]) => b - a)) {
        const caret = { blockId: "p", offset };
        ok(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } }));
        ok(put === "\n" ? editor.run("splitBlock") : editor.run("insertText", { text: put }));
      }
    }
    pair.settle();
    return pair;
  }

  const letters = "abcdefgh";
  const inside = [1, 2, 3, 4, 5, 6, 7];
  const two = inside.flatMap((first) => inside.filter((second) => second > first).map((second) => [first, second]));
  it.each([
    ["one and two", inside.map((at) => [at]), two],
    ["two and two", two, two],
  ])("%s Enters, wherever they are: rejecting everything gives back the text", (_name, annPlaces, benPlaces) => {
    for (const ann of annPlaces) {
      for (const ben of benPlaces) {
        const pair = bothMake(letters, ann.map((at) => [at, "\n"] as const), ben.map((at) => [at, "\n"] as const));
        const { editor } = pair.sides[0];
        ok(editor.run("rejectSuggestions", { suggestions: suggestionsIn(editor.doc) }));
        expect(textsOf(editor.doc), `${ann} and ${ben}`).toEqual([letters]);
      }
    }
  });

  it("rejecting only one person's lines keeps the other's, on both sides of them", () => {
    for (const [rejected, left] of [[0, ["a", "bc", "defgh"]], [1, ["ab", "cdefgh"]]] as const) {
      const pair = bothMake(letters, [[2, "\n"]], [[1, "\n"], [3, "\n"]]);
      resolve(pair, "reject", suggestionsIn(pair.sides[0].editor.doc, `u${rejected}`));
      expect(textsOf(pair.sides[1].editor.doc)).toEqual(left);
      resolve(pair, "reject", suggestionsIn(pair.sides[0].editor.doc));
      expect(textsOf(pair.sides[1].editor.doc)).toEqual([letters]);
    }
  });

  it("accepting lines in the middle of someone's, then rejecting the rest, keeps the order", () => {
    const pair = bothMake(letters, [[5, "\n"]], [[1, "1\n2"], [3, "\n"]]);
    const { editor } = pair.sides[0];
    const suggestionOf = (text: string): string => findBlockSuggestions(editor.doc).find(({ blockId }) => [...textBlocks(editor.doc)].some((block) => block.id === blockId && contentText(block.content ?? []) === text))!.suggestion;
    expect(textsOf(editor.doc)).toEqual(["a1", "2bc", "de", "fgh"]);
    resolve(pair, "accept", [suggestionOf("2bc")]);
    resolve(pair, "reject", suggestionsIn(editor.doc));
    expect(textsOf(pair.sides[1].editor.doc).join("").replace(/[0-9]/g, "")).toBe(letters);
  });

  it("several lines put in at places around each other's", () => {
    const alphabet = "abcdefghijklmnopqrstuvwxyz";
    const pair = bothMake(alphabet, [[2, "1\n2"], [3, "3\n4"]], [[3, "5\n6"], [25, "\n"]]);
    resolve(pair, "reject", suggestionsIn(pair.sides[0].editor.doc));
    expect(textsOf(pair.sides[1].editor.doc)).toEqual([alphabet]);
  });
});
