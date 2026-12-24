import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyOperation, applyTransaction, contentLength, createEditor, createState, redo, runCommand, setHistoryStepAside, undo } from "../src/index.ts";
import type { Actor, Block, EditorState, Operation } from "../src/index.ts";
import { withoutCancelled } from "../src/cancelled.ts";
import { replay } from "../src/commands.ts";
import { actorKey, createHistory, logRange, nextStep, setNextAside } from "../src/history.ts";
import type { History, HistoryStep } from "../src/history.ts";
import type { SuggestionMode } from "../src/state.ts";
import { createSuggestionMode } from "../src/suggest.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

// Undoing everything and redoing it gives back the same document, whoever else edits meanwhile (#833).

const ann: Actor = { kind: "user", id: "ann" };
const ben: Actor = { kind: "user", id: "ben" };
const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
type Args = Readonly<Record<string, unknown>>;

function linesOf(state: EditorState): Block[] {
  const lines: Block[] = [];
  const visit = (blocks: readonly Block[]): void => blocks.forEach((block) => (block.children ? visit(block.children) : block.content && lines.push(block)));
  visit(state.doc.blocks);
  return lines;
}

const textOf = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("");

class Session {
  state: EditorState;
  time = 0;
  suggesting: SuggestionMode | undefined;

  constructor(blocks: readonly Block[] = [paragraph("p")]) {
    this.state = createState({ doc: { blocks } });
  }

  run(who: Actor, name: string, args?: Args, wait = 8): boolean {
    this.time += wait;
    const mode = who === ann ? this.suggesting : undefined;
    const result = runCommand(this.state, name, args, who, { time: this.time, ...(mode ? { suggesting: mode } : {}) });
    if (result.ok) this.state = result.value.state;
    return result.ok;
  }

  caret(who: Actor, blockId: string, offset: number, end = offset): void {
    const result = applyTransaction(this.state, { ops: [], actor: who, selectionAfter: { kind: "text", anchor: { blockId, offset }, head: { blockId, offset: end } } });
    if (!result.ok) throw new Error(result.error.message);
    this.state = result.value.state;
  }

  /** Puts a caret in the line that says `text`, and runs a command there. */
  runIn(who: Actor, text: string, offset: number, name: string, args?: Args): void {
    const line = linesOf(this.state).find((block) => textOf(block) === text);
    if (!line) throw new Error(`No line says ${JSON.stringify(text)}.`);
    this.caret(who, line.id, offset);
    if (!this.run(who, name, args, 1000)) throw new Error(`${name} failed in ${JSON.stringify(text)}.`);
  }

  type(who: Actor, lines: number, from = 0): void {
    for (let i = from; i < from + lines; i++) {
      if (i > 0) this.run(who, "splitBlock");
      for (const text of `Line ${i} of it`) this.run(who, "insertText", { text });
    }
  }

  /** Takes back (or redoes) up to `most` steps, and says how many and why it stopped. */
  steps(which: "undo" | "redo", most = Infinity): { count: number; stop: string | null } {
    for (let count = 0; ; count++) {
      if (count >= most) return { count, stop: null };
      const result = (which === "undo" ? undo : redo)(this.state, ann, { time: (this.time += 1000) });
      if (!result.ok) return { count, stop: result.error.code };
      this.state = result.value.state;
    }
  }

  undoAndRedoAll(between?: () => void): void {
    const undone = this.steps("undo");
    expect(undone.stop).toBe("nothing_to_undo");
    between?.();
    expect(this.steps("redo")).toEqual({ count: undone.count, stop: "nothing_to_redo" });
  }
}

const commands: readonly (readonly [string, Args?])[] = [
  ["insertText", { text: "ab" }], ["insertText", { text: "c" }], ["splitBlock"], ["splitBlock"], ["deleteBackward"], ["deleteForward"], ["toggleMark", { type: "bold" }],
  ["toggleList", { type: "bullet_list" }], ["toggleContainer", { type: "blockquote" }], ["indent"], ["outdent"], ["insertTable", { rows: 2, columns: 2 }], ["addRowAfter"], ["deleteColumn"],
  ["setBlockType", { type: "heading", attrs: { level: 2 } }], ["insertContent", { blocks: [paragraph("x", "one"), paragraph("y", "two")] }],
];
const edit = fc.record({ command: fc.constantFrom(...commands), line: fc.nat(), from: fc.nat(), to: fc.nat(), isRange: fc.boolean() });
type Edit = { command: readonly [string, Args?]; line: number; from: number; to: number; isRange: boolean };

function runEdit(session: Session, who: Actor, { command, line, from, to, isRange }: Edit): void {
  const lines = linesOf(session.state);
  const block = lines[line % lines.length]!;
  const length = contentLength(block.content!);
  session.caret(who, block.id, from % (length + 1), isRange ? to % (length + 1) : from % (length + 1));
  session.run(who, command[0], command[1], 1000);
}

/** Reads a step like "Ann types 'xy' at 3", "Ben deletes 0-4" or "Ann undoes". */
function stepOf(text: string): { who: string; type?: string; from: number; to: number; isUndo: boolean } {
  const [, who, , typed, at, until, from, to] = /^(Ann|Ben) (undoes|types '(.*)' (?:at|over) (\d+)(?:-(\d+))?|deletes (\d+)-(\d+))$/.exec(text)!;
  return { who: who!, ...(typed === undefined ? {} : { type: typed }), from: Number(at ?? from ?? 0), to: Number(until ?? at ?? to ?? 0), isUndo: text.endsWith("undoes") };
}

describe("undoing everything and redoing it", () => {
  it("gives back 300 short lines in time", () => {
    const session = new Session();
    session.type(ann, 300);
    const typed = session.state;
    const { ms } = timeFastest(() => {
      session.state = typed;
      session.undoAndRedoAll();
    });
    expect(session.state.doc).toEqual(typed.doc);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("gives back the lines after many rounds, some of them partial", () => {
    const session = new Session();
    session.type(ann, 12);
    const typed = session.state.doc;
    for (let round = 0; round < 12; round++) {
      session.steps("undo", 3 + round);
      session.steps("redo", 2 + (round % 3));
      session.steps("redo");
      session.undoAndRedoAll();
      expect(session.state.doc).toEqual(typed);
    }
  });

  it.each<{ name: string; edit: (session: Session) => void; blocks?: readonly Block[] }>([
    { name: "a list", edit: (s) => {
      s.run(ann, "toggleList", { type: "bullet_list" });
      s.type(ann, 15);
      s.run(ann, "indent");
      s.type(ann, 5, 15);
    } },
    { name: "a table", edit: (s) => {
      s.run(ann, "insertTable", { rows: 3, columns: 3 });
      for (const line of linesOf(s.state).slice(0, 6)) {
        s.caret(ann, line.id, 0);
        s.type(ann, 3);
      }
    } },
    { name: "suggestion mode", edit: (s) => {
      s.suggesting = createSuggestionMode(ann, null);
      s.type(ann, 15);
    }, blocks: [paragraph("p"), paragraph("q", "after")] },
    { name: "a paste, typed in", edit: (s) => {
      s.type(ann, 3);
      s.run(ann, "insertContent", { blocks: [paragraph("x", "one"), { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("y", "two")] }] }, paragraph("z", "three")] });
      s.type(ann, 12, 1);
    } },
  ])("gives back $name", ({ edit, blocks }) => {
    const session = new Session(blocks);
    edit(session);
    const typed = session.state.doc;
    for (let round = 0; round < 3; round++) {
      session.undoAndRedoAll();
      expect(session.state.doc).toEqual(typed);
    }
  });

  it.each([520, 3000])("takes back an outdent that moved a line below text after its list, once Enter and %i letters there are undone (#828)", (letters) => {
    const session = new Session([{ id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("a", "one"), { id: "n", type: "bullet_list", children: [{ id: "j", type: "list_item", children: [paragraph("b", "sub")] }] }, paragraph("c", "after")] }] }]);
    const start = session.state.doc;
    session.caret(ann, "b", 0);
    expect(session.run(ann, "outdent")).toBe(true);
    expect(session.run(ann, "splitBlock")).toBe(true);
    for (let i = 0; i < letters; i++) session.run(ann, "insertText", { text: "x" });
    const typed = session.state.doc;
    expect(session.steps("undo").stop).toBe("nothing_to_undo");
    expect(session.state.doc).toEqual(start);
    expect(session.steps("redo").stop).toBe("nothing_to_redo");
    expect(session.state.doc).toEqual(typed);
  });

  const around = [paragraph("before", "before"), paragraph("p", "start"), paragraph("after", "after")];
  it.each<[string, (session: Session) => void]>([
    ["types in the line Ann started in", (s) => s.runIn(ben, "start", 2, "insertText", { text: "BEN" })],
    ["types at the end of the line Ann started in", (s) => s.runIn(ben, "start", 5, "insertText", { text: "BEN" })],
    ["deletes a letter from it", (s) => s.runIn(ben, "start", 2, "deleteBackward")],
    ["presses Enter in it", (s) => s.runIn(ben, "start", 2, "splitBlock")],
    ["presses Enter in the line above", (s) => s.runIn(ben, "before", 3, "splitBlock")],
    ["presses Enter at the end of the line above", (s) => s.runIn(ben, "before", 6, "splitBlock")],
    ["presses Enter in the line below", (s) => s.runIn(ben, "after", 3, "splitBlock")],
    ["joins it to the line above", (s) => s.runIn(ben, "start", 0, "deleteBackward")],
    ["makes the line above a list", (s) => s.runIn(ben, "before", 0, "toggleList", { type: "bullet_list" })],
  ])("gives back 30 lines while Ben %s", (_name, edit) => {
    const session = new Session(around);
    session.caret(ann, "p", 5);
    session.type(ann, 30);
    session.undoAndRedoAll(() => edit(session));
    const text = linesOf(session.state).map(textOf).join("\n");
    for (let i = 1; i < 30; i++) expect(text).toContain(`Line ${i} of it`);
    // And once more, with Ben's edit now older than Ann's steps.
    const redone = session.state.doc;
    session.undoAndRedoAll();
    expect(session.state.doc).toEqual(redone);
  });

  it("gives back 30 lines while Ben types and presses Enter between Ann's steps", () => {
    const session = new Session(around);
    session.caret(ann, "p", 5);
    session.type(ann, 30);
    const turns = (which: "undo" | "redo"): void => {
      for (;;) {
        const { count, stop } = session.steps(which, 3);
        session.caret(ben, "before", 3);
        session.run(ben, "insertText", { text: "b" }, 1000);
        session.run(ben, "splitBlock");
        if (stop) expect(stop).toBe(`nothing_to_${which}`);
        if (count < 3) return;
      }
    };
    turns("undo");
    turns("redo");
    const text = linesOf(session.state).map(textOf);
    for (let i = 1; i < 30; i++) expect(text).toContain(`Line ${i} of it`);
    expect(text.filter((line) => line === "").length).toBe(0);
  });

  it("always gives back the same document for one person", () => {
    fc.assert(
      fc.property(fc.array(edit, { minLength: 1, maxLength: 25 }), fc.boolean(), fc.array(fc.nat(8), { maxLength: 4 }), (edits, isSuggesting, partial) => {
        const session = new Session([paragraph("p", "start"), paragraph("q", "more")]);
        if (isSuggesting) session.suggesting = createSuggestionMode(ann, null);
        for (const each of edits) runEdit(session, ann, each);
        const typed = session.state.doc;
        partial.forEach((count, i) => session.steps(i % 2 ? "redo" : "undo", count));
        session.steps("redo");
        expect(session.state.doc).toEqual(typed);
        session.undoAndRedoAll();
        expect(session.state.doc).toEqual(typed);
      }),
      {
        numRuns: propertyRuns(),
        // Enter undone and redone twice, then a paste redone above it: the pasted line went below the split-off one.
        examples: [[[{ command: ["splitBlock"], line: 0, from: 1, to: 0, isRange: false }, { command: ["insertContent", { blocks: [paragraph("x", "one"), paragraph("y", "two")] }], line: 0, from: 0, to: 0, isRange: false }, { command: ["insertText", { text: "ab" }], line: 0, from: 0, to: 0, isRange: false }], false, [3, 1, 1]]],
      },
    );
  }, 60_000);
});

/** The text and the nesting, without types. */
function placesIn(blocks: readonly Block[]): unknown[] {
  return blocks.map((block) => ({ id: block.id, inside: block.children ? placesIn(block.children) : textOf(block) }));
}

describe("a step that is too much work to take back", () => {
  it("stays while the steps after it are redone", () => {
    let now = 0;
    const editor = createEditor({ actor: ann, now: () => (now += 1000), doc: { blocks: [paragraph("p", "start"), paragraph("far", "far")] }, selection: { kind: "text", anchor: { blockId: "p", offset: 5 }, head: { blockId: "p", offset: 5 } } });
    const text = (): string => linesOf(editor.state).map(textOf).join("\n");
    const run = (name: string, args?: Args): string => {
      const result = editor.run(name, args);
      return result.ok ? "ok" : String((result.error.details?.cause as { code?: string } | undefined)?.code ?? result.error.code);
    };
    const remote = (op: Operation): void => expect(editor.applyRemote({ ops: [op], actor: ben }).ok).toBe(true);
    const pasted = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
    expect(run("insertText", { text: pasted })).toBe("ok");
    expect(editor.apply({ ops: [], actor: ann, selectionAfter: { kind: "text", anchor: { blockId: "far", offset: 3 }, head: { blockId: "far", offset: 3 } } }).ok).toBe(true);
    expect(run("insertText", { text: "!" })).toBe("ok");
    expect([run("undo"), run("undo")]).toEqual(["ok", "ok"]);
    remote({ type: "split_block", blockId: "p", offset: 2, newBlockId: "cut" });

    expect(run("redo")).toBe("too_complex");
    expect(run("redo")).toBe("ok");
    expect(text()).toBe("st\nart\nfar!");
    // Only the refused step is left. Refused again, it waits for a change, and the redo button turns off meanwhile.
    const heard: boolean[] = [];
    editor.subscribe(() => heard.push(editor.can("redo")));
    expect([run("redo"), run("redo"), heard]).toEqual(["too_complex", "nothing_to_redo", [false]]);
    remote({ type: "insert_inline", blockId: "far", offset: 0, inlines: [{ text: "so " }] });
    expect([editor.can("redo"), run("redo"), editor.can("undo"), run("undo")]).toEqual([true, "too_complex", true, "ok"]);
  });

  it("is redone once it can be", () => {
    const session = new Session([paragraph("p", "start")]);
    session.caret(ann, "p", 5);
    session.run(ann, "insertText", { text: Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n") });
    const pasted = session.state.doc;
    session.steps("undo");
    session.runIn(ben, "start", 2, "splitBlock");
    expect(session.steps("redo")).toEqual({ count: 0, stop: "redo_conflict" });
    session.state = setHistoryStepAside(session.state, ann, "redo");
    const undone = undo(session.state, ben);
    if (!undone.ok) throw new Error(undone.error.message);
    session.state = undone.value.state;
    expect(session.steps("redo")).toEqual({ count: 1, stop: "nothing_to_redo" });
    expect(session.state.doc).toEqual(pasted);
  });

  it("gives each its turn when several are set aside, and again after a change", () => {
    const step = (start: number): HistoryStep => ({ start, end: start + 1, selection: { kind: "text", anchor: { blockId: "p", offset: 0 }, head: { blockId: "p", offset: 0 } }, time: 0 });
    let history: History = { ...createHistory(), length: 3, actors: new Map([[actorKey(ann), { undo: [step(0), step(1), step(2)], redo: [] }]]) };
    const round = (): (number | undefined)[] =>
      [0, 1, 2, 3].map(() => {
        const next = nextStep(history, ann, "undo")?.start;
        history = setNextAside(history, ann, "undo");
        return next;
      });
    expect(round()).toEqual([2, 1, 0, undefined]);
    history = { ...history, length: 4 };
    expect(round()).toEqual([2, 1, 0, undefined]);
  });
});

describe("changes that were taken back", () => {
  it("leaves nothing to map once everything was undone and redone", () => {
    const session = new Session();
    session.type(ann, 5);
    const from = session.state.history.length;
    session.undoAndRedoAll();
    expect(logRange(session.state.history, from).length).toBeGreaterThan(100);
    expect(withoutCancelled(logRange(session.state.history, from), false)).toEqual([]);
  });

  it("leaves someone else's edit as it would have been without them", () => {
    const session = new Session([paragraph("p", "start")]);
    session.caret(ann, "p", 2);
    session.run(ann, "insertText", { text: "ANN" });
    const from = session.state.history.length;
    session.steps("undo", 1);
    session.runIn(ben, "start", 4, "insertText", { text: "B" });
    session.steps("redo", 1);
    expect(linesOf(session.state).map(textOf)).toEqual(["stANNarBt"]);
    const left = withoutCancelled(logRange(session.state.history, from), true).map((link) => link.applied.op);
    expect(left).toMatchObject([{ type: "insert_inline", blockId: "p", offset: 7 }]);
  });

  it("leaves edits that put everything where it is now, whatever others did between", () => {
    const step = fc.oneof(fc.constant("undo" as const), fc.constant("redo" as const), edit);
    fc.assert(
      fc.property(fc.array(edit, { minLength: 1, maxLength: 8 }), fc.array(step, { minLength: 3, maxLength: 16 }), (edits, steps) => {
        const session = new Session([paragraph("p", "start"), paragraph("q", "more"), paragraph("r", "last")]);
        for (const each of edits) runEdit(session, ann, each);
        const from = session.state.history.length;
        const start = session.state.doc;
        for (const each of steps) {
          if (typeof each === "string") session.steps(each, 1);
          else runEdit(session, ben, each);
        }
        for (const isAroundOthers of [false, true]) {
          let doc = start;
          const put = (op: Operation): void => {
            const result = applyOperation(doc, op, session.state.schema);
            if (!result.ok) throw new Error(`${JSON.stringify(op)}: ${result.error.message}`);
            doc = result.value.doc;
          };
          for (const { applied: { op, insertedAt } } of withoutCancelled(logRange(session.state.history, from), isAroundOthers)) {
            put(op);
            // Where the first line is back in a quote or list, the one Ben split off can be outside it.
            if (op.type === "split_block" && insertedAt) put({ type: "move_block", blockId: op.newBlockId, ...insertedAt });
          }
          // A line split off takes the type of the line it was in, which may be another one now.
          expect(placesIn(doc.blocks)).toEqual(placesIn(session.state.doc.blocks));
        }
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);

  it.each(["auto", "mapped", "shortened"] as const)("takes back a space that returned after text someone undid and redid (%s)", (path) => {
    const session = new Session([paragraph("p", "Buy milk")]);
    const typeAt = (who: Actor, offset: number, text: string): void => {
      session.caret(who, "p", offset);
      session.run(who, "insertText", { text }, 1000);
    };
    const back = (who: Actor, mode: "undo" | "redo"): void => {
      const result = replay(session.state, who, mode, { time: (session.time += 1000) }, path);
      if (!result.ok) throw new Error(result.error.message);
      session.state = result.value.state;
    };
    typeAt(ann, 0, "Write ");
    typeAt(ben, 5, " two");
    back(ben, "undo");
    session.caret(ann, "p", 5, 6);
    session.run(ann, "deleteBackward", undefined, 1000);
    back(ben, "redo");
    back(ann, "undo");
    expect(linesOf(session.state).map(textOf)).toEqual(["Write two Buy milk"]);
    back(ann, "undo");
    expect(linesOf(session.state).map(textOf)).toEqual([" twoBuy milk"]);
  });

  it.each(["auto", "mapped", "shortened"] as const)("takes back a letter that returned before the text someone deleted around it (%s)", (path) => {
    const session = new Session([paragraph("p", "Call the bank")]);
    const step = (who: Actor, mode: "undo" | "redo"): void => {
      const result = replay(session.state, who, mode, { time: (session.time += 1000) }, path);
      if (!result.ok) throw new Error(result.error.message);
      session.state = result.value.state;
    };
    session.caret(ann, "p", 0);
    session.run(ann, "insertText", { text: "Write " }, 1000);
    session.caret(ann, "p", 5);
    session.run(ann, "deleteBackward", undefined, 1000);
    session.caret(ben, "p", 0, "Writ Call".length);
    session.run(ben, "deleteBackward", undefined, 1000);
    step(ann, "undo");
    step(ben, "undo");
    step(ann, "undo");
    expect(linesOf(session.state).map(textOf)).toEqual(["Call the bank"]);
  });

  it.each([
    { name: "before what Ann typed ends", start: "Buy milk today", bens: [4, 9], typed: "Please ", at: 0, anns: [0, 11], texts: ["today", "milk today", "Please Buy milk today", "Buy milk today"] },
    { name: "right after what Ann deleted", start: "Buy tea today", bens: [7, 13], typed: "green ", at: 4, anns: [4, 13], texts: ["Buy ", "Buy  today", "Buy green tea today", "Buy tea today"] },
  ])("takes typing back after someone's deletion came back $name", ({ start, bens, typed, at, anns, texts }) => {
    for (const path of ["auto", "mapped", "shortened"] as const) {
      const session = new Session([paragraph("p", start)]);
      const said: string[] = [];
      session.caret(ben, "p", bens[0]!, bens[1]!);
      session.run(ben, "deleteBackward", undefined, 1000);
      session.caret(ann, "p", at);
      session.run(ann, "insertText", { text: typed }, 1000);
      session.caret(ann, "p", anns[0]!, anns[1]!);
      session.run(ann, "deleteBackward", undefined, 1000);
      said.push(textOf(linesOf(session.state)[0]!));
      for (const who of [ben, ann, ann]) {
        const result = replay(session.state, who, "undo", { time: (session.time += 1000) }, path);
        if (!result.ok) throw new Error(result.error.message);
        session.state = result.value.state;
        said.push(textOf(linesOf(session.state)[0]!));
      }
      expect(said, path).toEqual(texts);
    }
  });

  // Text that Ben deleted comes back between what Ann typed and deleted in several steps, or beside what she deleted next to it.
  it.each([
    { start: "abcd", anns: [[1, 3], [0, 1]] },
    { start: "abcd", anns: [[0, 3], [0, 1]] },
    { start: "abc", anns: [[1, 3], [0, 1], [0, 1]] },
    { start: "abc", anns: [[2, 3], [0, 2], [0, 1]] },
  ])("takes typing back after it was deleted in $anns.length steps and someone's deletion came back in $start", ({ start, anns }) => {
    for (const path of ["auto", "mapped", "shortened"] as const) {
      const session = new Session([paragraph("p", start)]);
      const deleted = (who: Actor, from: number, to: number): void => {
        session.caret(who, "p", from, to);
        session.run(who, "deleteBackward", undefined, 1000);
      };
      deleted(ben, 1, 2);
      session.caret(ann, "p", 0);
      session.run(ann, "insertText", { text: "XY" }, 1000);
      session.time += 5000;
      for (const [from, to] of anns) {
        deleted(ann, from!, to!);
        session.time += 5000;
      }
      for (const who of [ben, ann, ...anns.map(() => ann)]) {
        const result = replay(session.state, who, "undo", { time: (session.time += 1000) }, path);
        if (!result.ok) throw new Error(result.error.message);
        session.state = result.value.state;
      }
      expect(linesOf(session.state).map(textOf), path).toEqual([start]);
    }
  });

  // Someone types inside or beside text that came back, or deletes more around it, before the rest is undone.
  it.each([
    { name: "Ben typed inside text of Ann's that came back", start: "Buy milk today", steps: ["Ann types 'Please ' at 0", "Ben deletes 0-7", "Ann deletes 0-9", "Ben undoes", "Ben types 'xx' at 4", "Ann undoes", "Ben undoes", "Ann undoes"], end: "Buy milk today" },
    { name: "Ben typed right after text of Ann's that came back", start: "Buy milk", steps: ["Ann types 'Please ' at 0", "Ben deletes 0-7", "Ann deletes 0-4", "Ben undoes", "Ben types '!' at 6", "Ann undoes", "Ann undoes"], end: "!Buy milk" },
    { name: "Ben took back what he typed there", start: "Buy milk", steps: ["Ann types 'Please ' at 0", "Ben deletes 0-7", "Ann deletes 0-4", "Ben undoes", "Ben types '!' at 6", "Ann undoes", "Ben undoes", "Ann undoes"], end: "Buy milk" },
    { name: "Ann typed inside her own text that came back", start: "Buy milk", steps: ["Ann types 'Please ' at 0", "Ann deletes 0-7", "Ben deletes 0-4", "Ann undoes", "Ann types '!' at 3", "Ben undoes", "Ann undoes", "Ann undoes"], end: "Buy milk" },
    { name: "Ann typed inside Ben's text that came back", start: "ABCD", steps: ["Ben types 'cd' at 3", "Ann deletes 3-5", "Ben deletes 0-1", "Ben deletes 2-3", "Ann undoes", "Ann types 'ef' at 3", "Ben undoes", "Ben undoes", "Ben undoes"], end: "ABCefD" },
    { name: "nobody typed in between", start: "ABCD", steps: ["Ben deletes 1-2", "Ben deletes 2-3", "Ann types 'ab' at 1", "Ann deletes 0-3", "Ann deletes 0-1", "Ben undoes", "Ben undoes", "Ann undoes", "Ann undoes", "Ann undoes"], end: "ABCD" },
    { name: "Ann typed over what she typed", start: "ABCD", steps: ["Ben deletes 1-3", "Ann types 'a' over 1-2", "Ann types 'b' over 0-2", "Ben undoes", "Ben deletes 1-3", "Ann undoes", "Ben undoes", "Ann undoes"], end: "AaBCDb", shortened: "ABCDb" },
  ])("undoes every step where $name", ({ start, steps, end, shortened = end }) => {
    for (const path of ["auto", "mapped", "shortened"] as const) {
      const session = new Session([paragraph("p", start)]);
      for (const text of steps) {
        const { who, type, from, to, isUndo } = stepOf(text);
        const actor = who === "Ann" ? ann : ben;
        session.time += 5000;
        if (isUndo) {
          const result = replay(session.state, actor, "undo", { time: session.time }, path);
          if (!result.ok) throw new Error(`${path}, ${text}: ${result.error.message}`);
          session.state = result.value.state;
          continue;
        }
        session.caret(actor, "p", from, to);
        if (type === undefined) session.run(actor, "deleteBackward", undefined, 1000);
        else session.run(actor, "insertText", { text: type }, 1000);
      }
      expect(linesOf(session.state).map(textOf), path).toEqual([path === "shortened" ? shortened : end]);
    }
  });

  it.each(["auto", "mapped"] as const)("leaves a space from the start that came back inside what Ann typed (#1321, %s)", (path) => {
    const session = new Session([paragraph("p", "Buy milk today")]);
    const undo = (who: Actor) => {
      const result = replay(session.state, who, "undo", { time: (session.time += 5000) }, path);
      if (!result.ok) throw new Error(result.error.message);
      session.state = result.value.state;
      return result.value.transaction.selectionAfter;
    };
    session.caret(ann, "p", 4);
    session.run(ann, "insertText", { text: "Write " }, 5000);
    for (const [who, from, to] of [[ben, 8, 9], [ben, 3, 4], [ann, 0, 7]] as const) {
      session.caret(who, "p", from, to);
      session.run(who, "deleteBackward", undefined, 5000);
    }
    undo(ben);
    undo(ben);
    undo(ann);
    // The space of the start is inside Ann's text by now, which starts right after "Buy".
    expect(linesOf(session.state).map(textOf)).toEqual(["BuyWrit e milk today"]);
    const caret = undo(ann);
    expect(linesOf(session.state).map(textOf)).toEqual(["Buy milk today"]);
    expect(caret).toMatchObject({ kind: "text", anchor: { blockId: "p", offset: 3 }, head: { blockId: "p", offset: 3 } });
  });

  it("says that nothing is left of typing instead of taking another letter, so that a press goes on to the step below", () => {
    const session = new Session([paragraph("p", "Buy milk now")]);
    const cut = (who: Actor, from: number, to: number) => {
      session.caret(who, "p", from, to);
      expect(session.run(who, "deleteBackward", undefined, 5000)).toBe(true);
    };
    const step = (who: Actor, mode: "undo" | "redo") => replay(session.state, who, mode, { time: (session.time += 5000) });
    session.caret(ann, "p", 8);
    session.run(ann, "insertText", { text: "aa " }, 5000);
    cut(ann, 0, 1);
    cut(ann, 2, 3);
    cut(ben, 9, 13);
    cut(ben, 8, 9);
    cut(ben, 0, 8);
    for (const [who, mode] of [[ann, "undo"], [ben, "undo"], [ann, "undo"], [ben, "redo"]] as const) {
      const result = step(who, mode);
      if (!result.ok) throw new Error(result.error.message);
      session.state = result.value.state;
    }
    expect(linesOf(session.state).map(textOf)).toEqual(["B "]);
    expect(step(ann, "undo")).toMatchObject({ ok: false, error: { details: { cause: { code: "target_gone", details: { isNothingLeft: true } } } } });
  });

  it.each(["auto", "mapped", "shortened"] as const)("takes typing back whose space came back in the line below (#1321, %s)", (path) => {
    const session = new Session([paragraph("p", "milk today"), paragraph("q", "Call the bank")]);
    const step = (who: Actor, command: string, line: string, from: number, to = from, args?: Args): void => {
      session.caret(who, line, from, to);
      expect(session.run(who, command, args, 5000)).toBe(true);
    };
    step(ann, "insertText", "p", 0, 0, { text: "Write " });
    step(ann, "deleteBackward", "q", 0);
    step(ann, "deleteBackward", "p", 6);
    // Ben's deletion goes over both lines, and the space comes back while that is gone.
    step(ben, "deleteBackward", "p", 0, "Writemilk todayCall".length);
    const said = [ann, ben, ann, ann].map((who) => {
      const result = replay(session.state, who, "undo", { time: (session.time += 5000) }, path);
      if (!result.ok) throw new Error(result.error.message);
      session.state = result.value.state;
      return linesOf(session.state).map(textOf);
    });
    expect(said.slice(2)).toEqual([["Writemilk today", "Call  the bank"], ["milk today", "Call the bank"]]);
  });

  it("gives what mapping around everything gives, or a refusal, with ordinary words", () => {
    const words = ["Write ", "the ", "report ", "please ", "Friday "];
    const step = fc.record({ who: fc.constantFrom(ann, ben), what: fc.constantFrom("undo", "undo", "redo", "redo", "type", "type", "type", "enter", "join", "cut"), line: fc.nat(), from: fc.nat(), to: fc.nat(), word: fc.constantFrom(...words) });
    const letters = (state: EditorState): string => [...linesOf(state).map(textOf).join("")].sort().join("");
    let differing = 0;
    fc.assert(
      fc.property(fc.array(step, { minLength: 6, maxLength: 22 }), (steps) => {
        const session = new Session([paragraph("p", "Buy milk today"), paragraph("q", "Call the bank"), paragraph("r", "Book a flight")]);
        let isDiffering = false;
        for (const { who, what, line, from, to, word } of steps) {
          if (what === "undo" || what === "redo") session.run(who, what, undefined, 1000);
          else {
            const lines = linesOf(session.state);
            const block = lines[line % lines.length]!;
            const text = textOf(block);
            const stops = [0, ...[...text].flatMap((letter, i) => (letter === " " ? [i, i + 1] : [])), text.length];
            const at = stops[from % stops.length]!;
            session.caret(who, block.id, at, what === "cut" ? stops[to % stops.length]! : at);
            session.run(who, what === "type" ? "insertText" : what === "enter" ? "splitBlock" : "deleteBackward", what === "type" ? { text: word } : undefined, 1000);
          }
          for (const actor of [ann, ben]) {
            for (const mode of ["undo", "redo"] as const) {
              const [slow, shortened] = (["mapped", "shortened"] as const).map((path) => replay(session.state, actor, mode, { time: session.time }, path));
              if (!slow!.ok || !shortened!.ok) continue;
              expect(letters(shortened!.value.state)).toBe(letters(slow!.value.state));
              if (JSON.stringify(shortened!.value.state.doc) !== JSON.stringify(slow!.value.state.doc)) isDiffering = true;
            }
          }
        }
        if (isDiffering) differing++;
      }),
      {
        numRuns: propertyRuns(),
        // A space came back in the line below, and only one of the two found it (#1321).
        examples: [[[
          { who: ann, what: "enter", line: 0, from: 1604589380, to: 0, word: "Write " },
          { who: ann, what: "type", line: 1414273541, from: 0, to: 0, word: "Write " },
          { who: ann, what: "cut", line: 30, from: 0, to: 0, word: "Write " },
          { who: ann, what: "join", line: 1143196616, from: 0, to: 0, word: "Write " },
          { who: ann, what: "join", line: 1442973339, from: 920800008, to: 0, word: "Write " },
          { who: ben, what: "cut", line: 536870911, from: 13572, to: 3, word: "Write " },
          { who: ann, what: "undo", line: 0, from: 0, to: 0, word: "Write " },
          { who: ann, what: "undo", line: 0, from: 0, to: 0, word: "Write " },
          { who: ben, what: "undo", line: 0, from: 0, to: 0, word: "Write " },
          { who: ann, what: "undo", line: 0, from: 0, to: 0, word: "Write " },
          { who: ann, what: "undo", line: 0, from: 0, to: 0, word: "Write " },
          { who: ann, what: "undo", line: 0, from: 0, to: 0, word: "Write " },
        ]]],
      },
    );
    // In about 1 session of 20,000 the two put a word back on different sides of where others' text was deleted. Both are right.
    expect(differing).toBeLessThanOrEqual(2);
  }, 60_000);
});
