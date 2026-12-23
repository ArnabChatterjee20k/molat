// Text that was there before a suggestion ends up in a line suggested as new, because someone joined it while someone else
// added or removed that line (#786). Rejecting the suggestion leaves it. Two people, through real sync.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { contentText, findBlockSuggestions, findSuggestions, textBlocks, validateDoc } from "@molat/engine";
import type { Block, Doc, Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: [{ text }] });
const lines = (doc: Doc): string[] => [...textBlocks(doc)].map((block) => contentText(block.content!));
const suggestionsIn = (doc: Doc): string[] => [...new Set([...findSuggestions(doc).map(({ id }) => id), ...findBlockSuggestions(doc).map(({ suggestion }) => suggestion)])];

function putCaret(editor: Editor, blockId: string, offset: number): void {
  const point = { blockId, offset };
  expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point } }).ok).toBe(true);
}

function run(editor: Editor, command: string, args?: Record<string, unknown>): void {
  expect(editor.run(command, args), command).toMatchObject({ ok: true });
}

for (const isAnnFirst of [true, false]) {
  describe(`text joined into a suggested new line at the same moment, with ${isAnnFirst ? "its author's" : "the other's"} client id lower`, () => {
    /** Ann suggests; Ben edits directly unless a test says otherwise. */
    function start(...blocks: Block[]) {
      const pair = new Pair(blocks);
      const [first, second] = pair.sides;
      const [ann, ben] = isAnnFirst ? [first.editor, second.editor] : [second.editor, first.editor];
      const repairs: string[] = [];
      for (const { name, editor } of pair.sides) editor.subscribe(({ actor, isRemote }) => void (actor.id === "suggestion-repair" && !isRemote && repairs.push(name)));
      run(ann, "setSuggesting", { on: true });
      const settle = () => {
        pair.settle();
        pair.expectEditorsMatch();
        expect(ann.doc).toEqual(ben.doc);
        expect(validateDoc(ann.doc, ann.schema).ok).toBe(true);
      };
      const rejectAll = () => {
        const suggestions = suggestionsIn(ann.doc);
        if (suggestions.length > 0) run(ann, "rejectSuggestions", { suggestions });
        settle();
        expect(suggestionsIn(ann.doc)).toEqual([]);
      };
      return { ann, ben, repairs, settle, rejectAll };
    }

    /** Ann suggests a new line above "original", and Ben, suggesting, joins "original" into it and accepts that. */
    function joinIntoNewLine(meanwhile: (ann: Editor, line: string) => void) {
      const session = start(p("o", "original"), p("d"));
      const { ann, ben, settle } = session;
      putCaret(ann, "o", 0);
      run(ann, "splitBlock");
      settle();
      const line = [...textBlocks(ann.doc)][0]!.id;
      run(ben, "setSuggesting", { on: true });
      putCaret(ben, "o", 0);
      run(ben, "joinBackward");
      run(ben, "acceptSuggestion", { suggestion: findBlockSuggestions(ben.doc).find(({ kind }) => kind === "join")!.suggestion });
      meanwhile(ann, line);
      settle();
      expect(lines(ann.doc).join("|")).toContain("original");
      return session;
    }

    it("stays when its author presses Enter in the line", () => {
      const { ann, rejectAll } = joinIntoNewLine((editor, line) => {
        putCaret(editor, line, 0);
        run(editor, "splitBlock");
      });
      rejectAll();
      expect(lines(ann.doc)).toEqual(["", "original", "d"]);
    });

    it("stays without the text its author typed in the line and took to the next one with Enter", () => {
      const { ann, rejectAll } = joinIntoNewLine((editor, line) => {
        putCaret(editor, line, 0);
        run(editor, "insertText", { text: "new" });
        putCaret(editor, line, 1);
        run(editor, "splitBlock");
      });
      rejectAll();
      expect(lines(ann.doc).slice(1)).toEqual(["original", "d"]);
    });

    it("stays when the line is removed", () => {
      const { ann, rejectAll } = joinIntoNewLine((editor, line) => {
        expect(editor.apply({ ops: [{ type: "remove_block", blockId: line }], actor: editor.actor }).ok).toBe(true);
      });
      rejectAll();
      expect(lines(ann.doc)).toEqual(["original", "d"]);
    });

    it("stays when the line is rejected", () => {
      const { ann, rejectAll } = joinIntoNewLine((editor) => run(editor, "rejectSuggestions", { suggestions: suggestionsIn(editor.doc) }));
      rejectAll();
      expect(lines(ann.doc)).toEqual(["original", "d"]);
    });

    it("stays when it was joined to the line before the place where the new line goes", () => {
      const { ann, ben, settle, rejectAll } = start(p("ef"), p("ab"));
      putCaret(ann, "ab", 0);
      run(ann, "splitBlock");
      putCaret(ben, "ef", 2);
      run(ben, "deleteForward");
      settle();
      rejectAll();
      expect(lines(ann.doc).join("")).toBe("efab");
    });

    it("stays when it was joined to the line where two paragraphs are pasted, and those go", () => {
      const { ann, ben, settle, rejectAll } = start(p("gh"), p("ij"));
      putCaret(ann, "gh", 2);
      run(ann, "insertContent", { blocks: [p("x", "P"), p("y", "Q")] });
      putCaret(ben, "ij", 0);
      run(ben, "deleteBackward");
      settle();
      rejectAll();
      expect(lines(ann.doc).join("")).toBe("ghij");
    });

    it("needs no repair when each hears of the other's change first", () => {
      const { ann, ben, repairs, settle, rejectAll } = start(p("gh"), p("ij"));
      putCaret(ann, "gh", 1);
      run(ann, "insertContent", { blocks: [p("x", "P"), p("y", "Q")] });
      settle();
      putCaret(ben, "ij", 0);
      run(ben, "deleteBackward");
      settle();
      putCaret(ann, [...textBlocks(ann.doc)][1]!.id, 1);
      run(ann, "splitBlock");
      settle();
      rejectAll();
      expect(lines(ann.doc).join("")).toBe("ghij");
      expect(repairs).toEqual([]);
    });
  });
}

/** One thing the only person editing does. `line` and `offset` say where. */
interface Act {
  readonly does: keyof typeof acts | "suggest" | "edit directly" | "accept" | "reject" | "undo" | "redo";
  readonly line: number;
  readonly offset: number;
}

const acts = {
  type: ["insertText", { text: "x" }],
  Enter: ["splitBlock"],
  "Backspace at the start": ["deleteBackward"],
  "Delete at the end": ["deleteForward"],
  "paste two lines": ["insertContent", { blocks: [p("x", "Eggs"), p("y", "Tea")] }],
  "list on or off": ["toggleList", { type: "bullet_list" }],
  "quote on or off": ["toggleContainer", { type: "blockquote" }],
  "add a table": ["insertTable", { rows: 1, columns: 2 }],
} satisfies Record<string, [string, Record<string, unknown>?]>;

/** Does it all as one person, each change arriving before the next. Returns the repairs the other person's client wrote, and the lines once all is rejected. */
function watched(isAnnFirst: boolean, does: readonly Act[]) {
  const pair = new Pair([p("a", "Milk"), p("b", "Thanks"), { id: "q", type: "blockquote", children: [p("c", "Bye")] }]);
  const [first, second] = pair.sides;
  const [ann, ben] = isAnnFirst ? [first.editor, second.editor] : [second.editor, first.editor];
  const repairs: unknown[] = [];
  ben.subscribe(({ actor, isRemote, transaction }) => void (actor.id === "suggestion-repair" && !isRemote && repairs.push(transaction.ops)));
  ann.run("setSuggesting", { on: true });
  for (const { does: what, line, offset } of does) {
    if (what === "suggest" || what === "edit directly") ann.run("setSuggesting", { on: what === "suggest" });
    else if (what === "undo" || what === "redo") ann.run(what);
    else if (what === "accept" || what === "reject") {
      const found = suggestionsIn(ann.doc);
      if (found.length > 0) ann.run(`${what}Suggestion`, { suggestion: found[line % found.length]! });
    } else {
      const all = [...textBlocks(ann.doc)];
      const { id, content } = all[line % all.length]!;
      const { length } = contentText(content!);
      putCaret(ann, id, what === "Backspace at the start" ? 0 : what === "Delete at the end" ? length : Math.min(offset, length));
      ann.run(...(acts[what] as [string, Record<string, unknown>?]));
    }
    pair.settle();
  }
  pair.expectEditorsMatch();
  expect(ann.doc).toEqual(ben.doc);
  const suggestions = suggestionsIn(ben.doc);
  if (suggestions.length > 0) run(ben, "rejectSuggestions", { suggestions });
  return { repairs, rejected: lines(ben.doc) };
}

describe("one person edits and someone else only watches", () => {
  const act = (does: Act["does"], line = 0, offset = 9): Act => ({ does, line, offset });
  const original = ["Milk", "Thanks", "Bye"];

  for (const isAnnFirst of [true, false]) {
    it.each<[string, Act[]]>([
      ["undoes Backspace between two pasted lines", [act("paste two lines"), act("Backspace at the start", 1), act("undo")]],
      ["undoes Delete between two pasted lines", [act("paste two lines"), act("Delete at the end"), act("undo")]],
      ["undoes that, redoes it and undoes it again", [act("paste two lines"), act("Backspace at the start", 1), act("undo"), act("redo"), act("undo")]],
      ["undoes a direct join of a suggested line", [act("paste two lines"), act("edit directly"), act("Backspace at the start", 1), act("undo")]],
      ["undoes Enter in a suggested line, and redoes it", [act("paste two lines"), act("Enter", 1, 1), act("undo"), act("redo")]],
      ["joins a line of one suggestion into a line of another", [act("Enter", 1, 0), act("paste two lines"), act("type", 0, 0), act("paste two lines", 2, 0), act("Backspace at the start", 3)]],
    ])(`rejecting removes all that was suggested, without a repair, when that person %s (their client id ${isAnnFirst ? "lower" : "higher"})`, (_name, does) => {
      expect(watched(isAnnFirst, does)).toEqual({ repairs: [], rejected: original });
    });
  }

  // Three tests that share the runs, so each has a time limit of its own.
  const parts = [1, 2, 3];
  it.each(parts)("the watching client writes no repair, whatever is edited, undone and redone (property), part %s", () => {
    const names = [...(Object.keys(acts) as Act["does"][]), "Backspace at the start", "Delete at the end", "paste two lines", "undo", "undo", "undo", "redo", "accept", "reject", "suggest", "edit directly"] as const;
    fc.assert(
      fc.property(fc.boolean(), fc.array(fc.record({ does: fc.constantFrom(...names), line: fc.nat(12), offset: fc.nat(4) }), { minLength: 3, maxLength: 12 }), (isAnnFirst, does) => {
        expect(watched(isAnnFirst, does).repairs).toEqual([]);
      }),
      { numRuns: Math.ceil(propertyRuns() / parts.length) },
    );
  });
});
