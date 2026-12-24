import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { applyTransaction, createState, discardHistoryStep, findBlockSuggestions, runCommand, textBlocks } from "../src/index.ts";
import type { Actor, AppliedTransaction, Block, EditorState, Operation, Result } from "../src/index.ts";
import { replay } from "../src/commands.ts";
import { historyOf } from "../src/history.ts";
import { createSuggestionMode } from "../src/suggest.ts";

// Undo after someone else edited around the step, with the commands people use: deleting across
// lines, pasting into a line, making and leaving lists and quotes (#741).

type Path = "auto" | "mapped";
type Sharing = "one shared history" | "a history each";
const ways = (["auto", "mapped"] as const).flatMap((path) => (["one shared history", "a history each"] as const).map((sharing) => [path, sharing] as const));

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const quote = (id: string, ...children: Block[]): Block => ({ id, type: "blockquote", children });
const list = (id: string, ...texts: string[]): Block => ({ id, type: "bullet_list", children: texts.map((text, i) => ({ id: `${id}-item${i}`, type: "list_item", children: [paragraph(`${id}-line${i}`, text)] })) });

const short: Readonly<Record<string, string>> = { bullet_list: "list", list_item: "item", blockquote: "quote" };
/** The document in one line: text as it is, containers by name, `_` for an empty line. */
const shown = (blocks: readonly Block[]): string =>
  blocks.map((block) => (block.children ? `${short[block.type]}(${shown(block.children)})` : block.content ? block.content.map((inline) => ("text" in inline ? inline.text : "*")).join("") || "_" : `[${block.type}]`)).join(" ");

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

/** An op without what applying it filled in, as others receive it. */
function asSent(op: Operation): Operation {
  if (op.type === "merge_block") return { type: op.type, blockId: op.blockId, intoBlockId: op.intoBlockId };
  if (op.type === "move_block") return { type: op.type, blockId: op.blockId, parentId: op.parentId, index: op.index };
  if (op.type === "remove_inline") return { type: op.type, blockId: op.blockId, offset: op.offset, length: op.length };
  return op.type === "remove_block" ? { type: op.type, blockId: op.blockId } : op;
}

const actors: readonly Actor[] = [{ kind: "user", id: "ann" }, { kind: "user", id: "ben" }];
const [ann, ben] = [0, 1];
type Place = readonly [line: number, offset: number];

class Session {
  private readonly path: Path;
  private readonly states: EditorState[];
  private time = 0;

  constructor(path: Path, sharing: Sharing, ...blocks: Block[]) {
    this.path = path;
    this.states = (sharing === "a history each" ? actors : [null]).map(() => createState({ doc: { blocks } }));
  }

  private indexOf(who: number): number {
    return this.states.length > 1 ? who : 0;
  }

  get shown(): string {
    const [mine, ...others] = this.states.map(({ doc }) => shown(doc.blocks));
    for (const theirs of others) expect(theirs).toBe(mine);
    return mine!;
  }

  get lineLengths(): number[] {
    return [...textBlocks(this.states[0]!.doc)].map((block) => block.content!.reduce((length, inline) => length + ("text" in inline ? inline.text.length : 1), 0));
  }

  /** Runs a command with a selection. False when it doesn't apply there. */
  run(who: number, command: string, args?: Readonly<Record<string, unknown>>, from: Place = [0, 0], to: Place = from): boolean {
    const actor = actors[who]!;
    const state = this.states[this.indexOf(who)]!;
    const blocks = [...textBlocks(state.doc)];
    const at = ([line, offset]: Place) => ({ blockId: blocks[line]!.id, offset });
    const selected = must(applyTransaction(state, { ops: [], actor, selectionAfter: { kind: "text", anchor: at(from), head: at(to) } })).state;
    const result = runCommand(selected, command, args, actor, { time: (this.time += 5000) });
    if (result.ok) this.share(who, result.value);
    return result.ok;
  }

  /** Moves a block to another place at the top level, as dragging it does. */
  move(who: number, blockId: string, index: number): void {
    const state = this.states[this.indexOf(who)]!;
    this.share(who, must(applyTransaction(state, { ops: [{ type: "move_block", blockId, parentId: null, index }], actor: actors[who]! }, { time: (this.time += 5000) })));
  }

  hasUndo(who: number): boolean {
    return historyOf(this.states[this.indexOf(who)]!.history, actors[who]!).undo.length > 0;
  }

  /** Undoes, or drops a step that no longer applies, as the editor does. */
  undo(who: number): "done" | "refused" {
    const index = this.indexOf(who);
    const result = replay(this.states[index]!, actors[who]!, "undo", { time: (this.time += 5000) }, this.path);
    if (result.ok) {
      this.share(who, result.value);
      return "done";
    }
    expect(result.error.code).toBe("undo_conflict");
    this.states[index] = discardHistoryStep(this.states[index]!, actors[who]!, "undo");
    return "refused";
  }

  private share(who: number, { state, transaction }: AppliedTransaction): void {
    const mine = this.indexOf(who);
    this.states.forEach((other, i) => {
      this.states[i] = i === mine ? state : must(applyTransaction(other, { ops: transaction.ops.map(asSent), actor: transaction.actor, addToHistory: false }, { time: this.time, origin: "remote" })).state;
    });
  }
}

describe.each(ways)("undo after someone else's command (%s, %s)", (path, sharing) => {
  const start = (...blocks: Block[]) => new Session(path, sharing, ...blocks);

  it("puts deleted lines back in order after an Enter at the end of the line that was left", () => {
    const session = start(paragraph("a", "0123"), paragraph("b", "4567"), paragraph("c", "89"));
    session.run(ann, "deleteBackward", undefined, [0, 2], [2, 1]);
    session.run(ben, "splitBlock", undefined, [0, 3]);
    expect(session.shown).toBe("019 _");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("0123 _ 4567 89");
  });

  it("puts deleted lines back in order after an Enter at the start of the line below", () => {
    const session = start(paragraph("a", "0123"), paragraph("b", "4567"), paragraph("c", "89"), paragraph("d", "end"));
    session.run(ann, "insertText", { text: "X" }, [0, 2], [2, 1]);
    session.run(ben, "splitBlock", undefined, [1, 0]);
    expect(session.shown).toBe("01X9 _ end");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("0123 _ 4567 89 end");
  });

  it.each([
    ["deleteBackward", undefined],
    ["outdent", undefined],
    ["toggleList", { type: "bullet_list" }],
  ])("keeps lines in order when a list is undone after %s took an item out of it", (command, args) => {
    for (const isTakenBack of [false, true]) {
      const session = start(paragraph("a", "0123"), paragraph("b", "4567"));
      session.run(ann, "toggleList", { type: "bullet_list" }, [0, 0], [1, 4]);
      expect(session.run(ben, command, args, [1, 0])).toBe(true);
      expect(session.shown).toBe("list(item(0123)) 4567");
      if (isTakenBack) session.undo(ben);
      expect(session.undo(ann)).toBe("done");
      expect(session.shown).toBe("0123 4567");
    }
  });

  it("puts the rest of a line back once when someone deleted a letter of it and took that back", () => {
    const session = start(paragraph("a", "01234567"));
    session.run(ann, "insertContent", { blocks: [paragraph("x", "AA"), paragraph("y", "BB")] }, [0, 3]);
    session.run(ben, "deleteBackward", undefined, [1, 5]);
    expect(session.shown).toBe("012AA BB3467");
    session.undo(ben);
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("01234567");
  });

  it("puts the rest of a line back once when someone pasted into it and took that back", () => {
    const session = start(paragraph("a", "01234567"));
    session.run(ann, "insertContent", { blocks: [paragraph("x", "AA"), paragraph("y", "BB")] }, [0, 3]);
    session.run(ben, "insertContent", { blocks: [paragraph("x", "CC"), paragraph("y", "DD")] }, [1, 4]);
    session.undo(ben);
    expect(session.shown).toBe("012AA BB34567");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("01234567");
  });

  // Not what it should do: the rest belongs in the document once. An attempt to fix it lost text in rarer cases (#1292).
  // Whoever fixes it: expect each rest once here, and take `leftTwice` out of the property below.
  it.each([
    { where: "at its start", offset: 0, end: "list(item(0123) item(4567) item(B) item(B) item(4567))" },
    { where: "in the middle of it", offset: 2, end: "list(item(0123) item(4567) item(B) item(B) item(67))" },
  ])("still leaves the rest of a list item twice when someone pasted a second list $where (#1292)", ({ offset, end }) => {
    const session = start(list("l", "0123", "4567"));
    session.run(ann, "insertContent", { blocks: [list("x", "A", "A")] }, [1, 0]);
    expect(session.shown).toBe("list(item(0123) item(_) item(A) item(A) item(4567))");
    session.run(ben, "insertContent", { blocks: [list("y", "B", "B")] }, [4, offset]);
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe(end);
  });

  it("puts the rest of a line back once when someone joined it to a pasted quote", () => {
    const session = start(paragraph("a", "01234567"));
    session.run(ann, "insertContent", { blocks: [paragraph("x", "AA"), quote("q", paragraph("y", "BB"))] }, [0, 3]);
    expect(session.shown).toBe("012AA quote(BB) 34567");
    session.run(ben, "deleteBackward", undefined, [2, 0]);
    expect(session.shown).toBe("012AA quote(BB34567)");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("01234567");
  });

  it("puts the rest of a line back once when someone pasted into it (#811)", () => {
    const session = start(paragraph("a", "0123"));
    session.run(ann, "insertContent", { blocks: [paragraph("x", "A"), paragraph("y", "A")] }, [0, 1]);
    session.run(ben, "insertContent", { blocks: [paragraph("x", "B"), paragraph("y", "B")] }, [1, 2]);
    expect(session.shown).toBe("0A A1B B23");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("01B B23");
    expect(session.undo(ben)).toBe("done");
    expect(session.shown).toBe("0123");
  });

  it("puts the rest of a line back after the Enter above a paste was undone (#811)", () => {
    const session = start(paragraph("a", "0127"));
    session.run(ann, "splitBlock", undefined, [0, 1]);
    session.run(ben, "insertContent", { blocks: [list("x", "AA", "BB")] }, [1, 2]);
    expect(session.shown).toBe("0 12 list(item(AA) item(BB)) 7");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("012 list(item(AA) item(BB)) 7");
    expect(session.undo(ben)).toBe("done");
    expect(session.shown).toBe("0127");
  });

  it("joins a line again after someone undid moving it, which parted the two halves (#771)", () => {
    const session = start(paragraph("a", "01"), paragraph("b", "234"));
    session.move(ann, "b", 0);
    session.run(ben, "splitBlock", undefined, [0, 1]);
    expect(session.shown).toBe("2 34 01");
    expect(session.undo(ann)).toBe("done");
    expect(session.undo(ben)).toBe("done");
    expect(session.shown).toBe("01 234");
  });

  it("doesn't join lines that someone brought next to each other with a pasted one", () => {
    const session = start(paragraph("a", "0123"), paragraph("b", "4567"));
    session.run(ann, "insertContent", { blocks: [paragraph("x", "AA"), { id: "r", type: "blockquote", children: [paragraph("y", "BB")] }] }, [1, 0]);
    expect(session.shown).toBe("0123 AA quote(BB) 4567");
    session.run(ben, "joinBackward", undefined, [1, 0]);
    expect(session.shown).toBe("0123AA quote(BB) 4567");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("0123 4567");
  });

  it("keeps the rest of a line when someone deleted the line it came from", () => {
    const session = start(paragraph("a", "0123"), paragraph("b", "4567"));
    session.run(ann, "insertContent", { blocks: [paragraph("x", "AA"), paragraph("y", "BB")] }, [1, 2]);
    session.run(ben, "deleteBackward", undefined, [0, 2], [2, 2]);
    expect(session.shown).toBe("0167");
    session.undo(ann);
    expect(session.shown).toContain("67");
  });

  it("puts a line back above an image someone put below it", () => {
    const session = start(paragraph("a", "0123"), paragraph("b", "4567"));
    session.run(ann, "deleteBackward", undefined, [1, 0]);
    session.run(ben, "insertAtom", { type: "horizontal_rule" }, [0, 8]);
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toMatch(/^0123 4567 \[horizontal_rule\]/);
  });

  it("changes nothing when a list pasted into a list item is undone after someone put a rule on the empty line it left", () => {
    const session = start(list("list", "67"));
    session.run(ann, "insertContent", { blocks: [paragraph("x", "AA"), { id: "y", type: "horizontal_rule" }] }, [0, 1]);
    session.run(ann, "insertContent", { blocks: [list("l", "CC")] }, [1, 0]);
    session.run(ben, "insertAtom", { type: "horizontal_rule" }, [1, 0]);
    const before = session.shown;
    expect(before).toBe("list(item(6AA [horizontal_rule] [horizontal_rule] _) item(CC) item(7))");
    expect(session.undo(ann)).toBe("refused");
    expect(session.shown).toBe(before);
  });

  it("refuses to undo a list pasted over selected text when someone else's paste took the emptied line, rather than losing that text (#1300)", () => {
    const session = start(list("l", "1234", "5678"));
    const paste = (who: number, letter: string, from: Place, to: Place = from) => session.run(who, "insertContent", { blocks: [list("new", letter)] }, from, to);
    paste(ann, "A", [1, 0], [1, 2]);
    const afterAnn = session.shown;
    expect(afterAnn).toBe("list(item(1234) item(_) item(A) item(78))");
    paste(ben, "B", [3, 0]);
    paste(ben, "C", [1, 0]);
    const before = session.shown;
    expect(before).toBe("list(item(1234) item(C) item(A) item(_) item(B) item(78))");
    expect(session.undo(ann)).toBe("refused");
    expect(session.shown).toBe(before);
    expect([session.undo(ben), session.undo(ben)]).toEqual(["done", "done"]);
    expect(session.shown).toBe(afterAnn);
  });

  it.each([
    { where: "start", at: 0 as const, left: "list(item(C) item(B) item(5678))" },
    { where: "start, with some of it selected", at: 2 as const, left: null },
  ])("undoes a list pasted at a line's $where only when no text is lost, after others replaced both halves of the line", ({ at, left }) => {
    const session = start(list("l", "1234", "5678"));
    const paste = (who: number, letter: string, from: Place, to: Place = from) => session.run(who, "insertContent", { blocks: [list("new", letter)] }, from, to);
    paste(ann, "A", [0, 0], [0, at]);
    paste(ben, "C", [0, 0]);
    session.run(ben, "insertText", { text: "B" }, [2, 0], [2, 4 - at]);
    const before = session.shown;
    expect(before).toBe("list(item(C) item(A) item(B) item(5678))");
    // Ben replaced the text that Ann's paste moved down. Only text that her paste took out is lost.
    expect(session.undo(ann)).toBe(left === null ? "refused" : "done");
    expect(session.shown).toBe(left ?? before);
  });

  it("refuses to undo a removal across lines when someone else's paste took the emptied line", () => {
    const session = start(paragraph("a", "0123"), paragraph("b", "4567"), paragraph("c", "89"));
    session.run(ann, "deleteBackward", undefined, [0, 0], [1, 4]);
    expect(session.shown).toBe("_ 89");
    session.run(ben, "insertContent", { blocks: [list("new", "B")] }, [0, 0]);
    const before = session.shown;
    expect(before).toBe("list(item(B)) 89");
    expect(session.undo(ann)).toBe("refused");
    expect(session.shown).toBe(before);
  });

  it.each([
    ["a list", [list("new", "A")]],
    ["lines", [paragraph("new", "A"), paragraph("new2", "Z")]],
  ])("refuses to undo %s pasted over selected text when someone else's paste took what was left of the line", (_name, blocks) => {
    const session = start(list("l", "1234", "5678"));
    session.run(ann, "insertContent", { blocks }, [1, 1], [1, 3]);
    session.run(ben, "insertContent", { blocks: [list("new", "B")] }, [1, 0], [1, session.lineLengths[1]!]);
    const before = session.shown;
    expect(before).not.toMatch(/[567]/);
    expect(session.undo(ann)).toBe("refused");
    expect(session.shown).toBe(before);
  });

  it("refuses to undo a paste over letters that the pasted text holds too, when their line is gone", () => {
    const session = start(paragraph("a", "e x"), paragraph("b", "end"));
    session.run(ann, "insertContent", { blocks: [list("new", "hello")] }, [0, 0], [0, 1]);
    session.run(ben, "insertContent", { blocks: [list("new", "B")] }, [0, 0]);
    const before = session.shown;
    expect(session.undo(ann)).toBe("refused");
    expect(session.shown).toBe(before);
  });

  it("still puts back what it can of a removal when someone else removed a line that had text left", () => {
    const session = start(paragraph("z", "zz"), paragraph("a", "0123"), paragraph("b", "4567"), paragraph("c", "89"));
    session.run(ann, "deleteBackward", undefined, [1, 2], [2, 4]);
    expect(session.shown).toBe("zz 01 89");
    session.run(ben, "deleteBackward", undefined, [0, 2], [1, 2]);
    expect(session.shown).toBe("zz 89");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toContain("4567");
  });

  it("puts a line with a nested list back together after someone else's Enter in it", () => {
    const session = start({ id: "outer", type: "bullet_list", children: [{ id: "item", type: "list_item", children: [paragraph("a", "0123"), list("inner", "4567")] }] });
    session.run(ann, "splitBlock", undefined, [0, 2]);
    session.run(ben, "splitBlock", undefined, [0, 2]);
    expect(session.shown).toBe("list(item(01) item(_) item(23 list(item(4567))))");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("list(item(0123 list(item(4567))) item(_))");
  });

  it("removes an empty line made by Enter, whatever others put above it", () => {
    const session = start(paragraph("a", "0123"));
    session.run(ann, "splitBlock", undefined, [0, 4]);
    session.run(ben, "insertContent", { blocks: [paragraph("x", "AA"), paragraph("y", "BB")] }, [0, 2]);
    expect(session.shown).toBe("01AA BB23 _");
    expect(session.undo(ann)).toBe("done");
    expect(session.shown).toBe("01AA BB23");
  });
});

it.each(["auto", "mapped"] as const)("leaves a line's text that a suggested paste moved to an item of its own, when the paste is undone (%s)", (path) => {
  const actor = actors[ann]!;
  let state = createState({ doc: { blocks: [list("list", "0123", "4567")] } });
  const caret = { blockId: "list-line0", offset: 1 };
  state = must(applyTransaction(state, { ops: [], actor, selectionAfter: { kind: "text", anchor: caret, head: caret } })).state;
  state = must(runCommand(state, "insertContent", { blocks: [list("l", "A", "A")] }, actor, { suggesting: createSuggestionMode(actor, null) })).state;
  const lines = [...textBlocks(state.doc)].map((block) => block.id);
  expect(shown(state.doc.blocks)).toBe("list(item(0) item(A) item(A) item(123) item(4567))");
  state = must(applyTransaction(state, { ops: [], actor: actors[ben]!, selectionAfter: { kind: "text", anchor: { blockId: lines[0]!, offset: 1 }, head: { blockId: lines[3]!, offset: 2 } } })).state;
  state = must(runCommand(state, "deleteBackward", undefined, actors[ben]!)).state;
  expect(shown(state.doc.blocks)).toBe("list(item(03) item(4567))");
  const undone = replay(state, actor, "undo", {}, path);
  if (undone.ok) expect(shown(undone.value.state.doc.blocks)).toContain("03");
});

it.each(["auto", "mapped"] as const)("leaves the last copy of a line's text when a step that struck it and put a copy in another item is undone (%s)", (path) => {
  const actor = actors[ann]!;
  let state = createState({ doc: { blocks: [list("list", "0123", "4567")] } });
  const caret = { blockId: "list-line0", offset: 1 };
  state = must(applyTransaction(state, { ops: [], actor, selectionAfter: { kind: "text", anchor: caret, head: caret } })).state;
  const by = (type: "insertion" | "deletion") => ({ type, attrs: { suggestion: "s", author: { kind: "user", id: actor.id } } });
  const copy = list("l", "A", "A", "123").children!.map((item, i): Block => ({ ...item, children: [{ ...item.children![0]!, content: [{ text: ["A", "A", "123"][i]!, marks: [by("insertion")] }] }] }));
  state = must(applyTransaction(state, { ops: [{ type: "add_mark", blockId: "list-line0", from: 1, to: 4, mark: by("deletion") }, ...copy.map((block, i): Operation => ({ type: "insert_block", parentId: "list", index: i + 1, block }))], actor })).state;
  const lines = [...textBlocks(state.doc)].map((block) => block.id);
  expect(shown(state.doc.blocks)).toBe("list(item(0123) item(A) item(A) item(123) item(4567))");
  state = must(applyTransaction(state, { ops: [], actor: actors[ben]!, selectionAfter: { kind: "text", anchor: { blockId: lines[0]!, offset: 1 }, head: { blockId: lines[3]!, offset: 2 } } })).state;
  state = must(runCommand(state, "deleteBackward", undefined, actors[ben]!)).state;
  expect(shown(state.doc.blocks)).toBe("list(item(03) item(4567))");
  const undone = replay(state, actor, "undo", {}, path);
  if (undone.ok) expect(shown(undone.value.state.doc.blocks)).toContain("03");
});

it.each(["auto", "mapped"] as const)("undoes a list of 32,000 items someone typed in, in time (%s)", (path) => {
  const session = new Session(path, "one shared history", paragraph("p", "hello"));
  const items = list("list", ...Array.from({ length: 32_000 }, () => "text"));
  const { states } = session as unknown as { states: EditorState[] };
  const edit = (who: number, op: Operation) => (states[0] = must(applyTransaction(states[0]!, { ops: [op], actor: actors[who]! }, { time: who })).state);
  edit(ann, { type: "insert_block", parentId: null, index: 1, block: items });
  edit(ben, { type: "insert_inline", blockId: "list-line7", offset: 2, inlines: [{ text: "BEN" }] });
  const before = states[0]!;
  const { ms, value } = timeFastest(() => {
    states[0] = before;
    return session.undo(ann);
  });
  expect(value).toBe("done");
  expect(ms).toBeLessThan(16 * timeBudgetMs());
  expect(session.shown).toContain("BEN");
}, 60_000);

it("takes in edits from elsewhere that put the same text back somewhere else, in time", () => {
  let state = createState({ doc: { blocks: [paragraph("p", "z".repeat(50))] } });
  const edit = (op: Operation) => (state = must(applyTransaction(state, { ops: [op], actor: actors[ben]!, addToHistory: false }, { origin: "remote" })).state);
  const run = () => {
    for (let i = 0; i < 2500; i++) {
      // Few enough removals that each insertion is looked for as far back as it can be.
      if (i % 200 === 0) edit({ type: "remove_inline", blockId: "p", offset: 0, length: 1 });
      edit({ type: "insert_inline", blockId: "p", offset: 20, inlines: [{ text: "z" }] });
    }
  };
  run();
  expect(timeFastest(run).ms).toBeLessThan(5 * timeBudgetMs());
}, 60_000);

it("undoes a deletion in time after someone put in a very large quote and took the end of the line out bit by bit", () => {
  let state = createState({ doc: { blocks: [paragraph("a", "one" + "z".repeat(5000)), paragraph("b", "bye")] } });
  state = must(runCommand({ ...state, selection: { kind: "text", anchor: { blockId: "a", offset: 5003 }, head: { blockId: "b", offset: 3 } } }, "deleteBackward", undefined, actors[ann]!)).state;
  // Each removal could be the text that one of the new lines ends with.
  const ops: Operation[] = [{ type: "insert_block", parentId: null, index: 1, block: { id: "quote", type: "blockquote", children: Array.from({ length: 150_000 }, (_, i) => paragraph(`y${i}`, "y")) } }];
  for (let i = 0; i < 2000; i++) ops.push({ type: "remove_inline", blockId: "a", offset: 5002 - i, length: 1 });
  state = must(applyTransaction(state, { ops, actor: actors[ben]!, addToHistory: false }, { origin: "remote" })).state;
  const run = () => {
    const undone = replay(state, actors[ann]!, "undo", { time: 1e6 });
    if (!undone.ok) expect(undone.error.code).toBe("undo_conflict");
  };
  run();
  expect(timeFastest(run).ms).toBeLessThan(4 * timeBudgetMs());
}, 60_000);

it.each(["auto", "mapped"] as const)("undoes a paste in time after someone typed all over it and moved its text back and forth a thousand times (%s)", (path) => {
  let state = createState({ doc: { blocks: [paragraph("a", "one")] } });
  const change = (who: number, ...ops: Operation[]) => (state = must(applyTransaction(state, { ops, actor: actors[who]!, addToHistory: who === ann }, { origin: who === ann ? "local" : "remote" })).state);
  const text = "ab".repeat(4000);
  change(ann, { type: "insert_block", parentId: null, index: 1, block: quote("quote", paragraph("x", text), paragraph("y", "end")) });
  for (let i = 0; i < 100; i++) change(ben, { type: "insert_inline", blockId: "x", offset: 80 * i + 1, inlines: [{ text: "a" }] });
  // The same text goes from one line to the other and back, as sync tells of a join and its undo.
  for (let i = 0; i < 1000; i++) {
    const [from, to] = i % 2 ? ["y", "x"] : ["x", "y"];
    change(ben, { type: "insert_inline", blockId: to!, offset: 0, inlines: [{ text: i % 2 ? "abababab" : "aabaabaa" }] }, { type: "remove_inline", blockId: from!, offset: 0, length: 8 });
  }
  const run = () => {
    const undone = replay(state, actors[ann]!, "undo", { time: 1e6 }, path);
    // What was typed in it stays, and so does the block.
    expect(shown(must(undone).state.doc.blocks)).toContain("quote(");
  };
  run();
  expect(timeFastest(run).ms).toBeLessThan(4 * timeBudgetMs());
}, 60_000);

it.each(ways)("keeps what someone typed in a pasted list after they deleted as much from another item (%s, %s)", (path, sharing) => {
  const session = new Session(path, sharing, paragraph("a", "one"), paragraph("b", "end"));
  session.run(ann, "insertContent", { blocks: [list("new", "AA", "BBB")] }, [0, 3]);
  const [first, second] = session.lineLengths[0] === 3 ? [1, 2] : [0, 1];
  session.run(ben, "insertText", { text: "x" }, [first!, 2]);
  session.run(ben, "deleteBackward", undefined, [second!, 2]);
  session.undo(ann);
  expect(session.shown).toContain("x");
  expect(session.shown).not.toMatch(/[AB]/);
});

it.each(ways.flatMap((way) => ([["splitBlock", undefined], ["toggleContainer", { type: "blockquote" }]] as const).map(([command, args]) => [command, args, ...way] as const)))("undoes an outdent that moved a line below text after its list, once %s with %j there is undone (%s, %s)", (command, args, path, sharing) => {
  const nested: Block = { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("a", "one"), list("n", "sub"), paragraph("b", "after")] }] };
  const session = new Session(path, sharing, nested);
  const before = session.shown;
  expect(session.run(ann, "outdent", undefined, [1, 0])).toBe(true);
  expect(session.shown).toBe("list(item(one after) item(sub))");
  for (const who of [ann, ben]) {
    expect(session.run(who, command, args, [2, 1])).toBe(true);
    expect(session.undo(who)).toBe("done");
  }
  expect(session.undo(ann)).toBe("done");
  expect(session.shown).toBe(before);
});

describe("undo of a suggested quote that someone else pressed Enter in", () => {
  const [annSuggests, benSuggests] = actors.map((actor) => createSuggestionMode(actor, null));
  const start: readonly Block[] = [paragraph("a", "ab"), paragraph("b", "tail")];

  /** Runs a command as someone, with a selection in one block. */
  function runIn(state: EditorState, who: number, command: string, args: Readonly<Record<string, unknown>> | undefined, blockId: string, from: number, to: number, suggesting?: typeof annSuggests): EditorState {
    const selected = must(applyTransaction(state, { ops: [], actor: actors[who]!, selectionAfter: { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } } })).state;
    return must(runCommand(selected, command, args, actors[who]!, { time: state.history.length * 5000, ...(suggesting ? { suggesting } : {}) })).state;
  }
  const rejected = (state: EditorState, suggestions = [...new Set(findBlockSuggestions(state.doc).map((found) => found.suggestion))]) => shown(must(runCommand(state, "rejectSuggestions", { suggestions }, { kind: "user", id: "reviewer" })).state.doc.blocks);

  it.each([
    ["directly", undefined, "a b tail"],
    ["as a suggestion", benSuggests, "ab tail"],
  ] as const)("keeps the text when the suggestion is rejected after that (Enter %s)", (_, suggesting, left) => {
    for (const path of ["auto", "mapped"] as const) {
      let state = runIn(createState({ doc: { blocks: start } }), ann, "toggleContainer", { type: "blockquote" }, "a", 0, 2, annSuggests);
      state = runIn(state, ben, "splitBlock", undefined, "a", 1, 1, suggesting);
      state = must(replay(state, actors[ann]!, "undo", { time: 1e6 }, path)).state;
      expect(shown(state.doc.blocks)).toBe("quote(a b) tail");
      expect(rejected(state)).toBe(left);
    }
  });

  it("still takes out what is new in it, when the undone step moved a line into a suggested quote", () => {
    for (const path of ["auto", "mapped"] as const) {
      const apply = (state: EditorState, op: Operation, time: number) => must(applyTransaction(state, { ops: [op], actor: actors[ann]! }, { time, suggesting: annSuggests! })).state;
      let state = apply(createState({ doc: { blocks: start } }), { type: "insert_block", parentId: null, index: 2, block: quote("quote", paragraph("new", "new")) }, 0);
      const suggestion = findBlockSuggestions(state.doc)[0]!.suggestion;
      state = apply(state, { type: "move_block", blockId: "a", parentId: "quote", index: 1 }, 5000);
      state = runIn(state, ben, "splitBlock", undefined, "a", 1, 1);
      state = must(replay(state, actors[ann]!, "undo", { time: 1e6 }, path)).state;
      expect(rejected(state, [suggestion])).toBe("a tail b");
    }
  });
});

const commands = ["deleteBackward", "insertText", "splitBlock", "insertContent", "toggleList", "toggleContainer", "outdent"] as const;
const keepsText: ReadonlySet<string> = new Set(["splitBlock", "toggleList", "toggleContainer", "outdent"]);
const starts = [
  () => [paragraph("a", "0123"), paragraph("b", "4567"), paragraph("c", "89")],
  () => [list("list", "0123", "4567"), paragraph("c", "89")],
  () => [quote("quote", paragraph("a", "0123"), paragraph("b", "4567")), paragraph("c", "89")],
];
const step = fc.record({ command: fc.constantFrom(...commands), line: fc.nat(20), offset: fc.nat(20), lines: fc.nat(2), end: fc.nat(20), kind: fc.nat(3) });
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

/**
 * The digits that main leaves in the document twice once Ann's paste is undone (#1292), "" when there are none.
 * Her list went into a list item, and its rest moved to an item of its own. Ben then pasted a list into that rest: what was after his caret moved on once more.
 */
function leftTwice(start: readonly Block[], first: Step, second: Step): string {
  const isListPaste = ({ command, kind }: Step) => command === "insertContent" && kind === 2;
  if (!isListPaste(first) || !isListPaste(second)) return "";
  const texts = start.flatMap((block) => [...textBlocks({ blocks: [block] })].map((line) => ({ text: shown([line]), isInList: block.type === "bullet_list" })));
  const from = first.line % texts.length;
  const { text, isInList } = texts[from]!;
  const rest = text.slice(first.offset % (text.length + 1));
  // Two lines with an A and the one with the rest came after hers.
  const isInRest = second.line % (texts.length + 3) === from + 3;
  return isInList && rest !== "" && isInRest ? rest.slice(second.offset % (rest.length + 1)) : "";
}

/** The digits without the second copy of `twice`, when all of that is there twice. */
function withoutSecondCopy(digits: string, twice: string): string {
  const at = digits.lastIndexOf(twice);
  return twice !== "" && digits.indexOf(twice) < at ? digits.slice(0, at) + digits.slice(at + twice.length) : digits;
}

/** Runs a random command that puts in only `letter`s. */
function runStep(session: Session, who: number, { command, line, offset, lines, end, kind }: Step, letter: string): void {
  const lengths = session.lineLengths;
  const from = line % lengths.length;
  const to = Math.min(from + lines, lengths.length - 1);
  const pasted = [[paragraph("x", letter), paragraph("y", letter)], [paragraph("x", letter), quote("q", paragraph("y", letter))], [list("l", letter, letter)], [paragraph("x", letter)]][kind]!;
  const args: Partial<Record<(typeof commands)[number], Record<string, unknown>>> = { insertText: { text: letter }, insertContent: { blocks: pasted }, toggleList: { type: "bullet_list" }, toggleContainer: { type: "blockquote" } };
  const isCaret = command === "splitBlock" || command === "insertContent";
  session.run(who, command, args[command], [from, offset % (lengths[from]! + 1)], isCaret ? undefined : [to, end % (lengths[to]! + 1)]);
}

describe.each(ways)("undoing one command after someone else's (property) (%s, %s)", (path, sharing) => {
  it("keeps every letter once and in order, or changes nothing", () => {
    fc.assert(
      fc.property(fc.constantFrom(...starts), step, step, fc.boolean(), (blocks, first, second, isTakenBack) => {
        const session = new Session(path, sharing, ...blocks());
        runStep(session, ann, first, "A");
        const hasStep = session.hasUndo(ann);
        runStep(session, ben, second, "B");
        if (isTakenBack && session.hasUndo(ben)) session.undo(ben);
        const before = session.shown;
        if (!hasStep) return;
        if (session.undo(ann) === "refused") return void expect(session.shown).toBe(before);
        // The digits were there from the start, and the Bs are what Ben put in.
        // Only the second copy that main leaves of one text is let through: once #1292 is solved, `leftTwice` can go.
        const twice = isTakenBack ? "" : leftTwice(blocks(), first, second);
        const digits = withoutSecondCopy(session.shown.replace(/\D/g, ""), twice);
        expect(digits).toHaveLength(new Set(digits).size);
        // A line it joined to a quote or list can still come back on the wrong side of a neighbouring change (#771).
        if (keepsText.has(first.command)) expect(digits).toBe([...digits].sort().join(""));
        for (const letter of before.replace(/\D/g, "")) expect(digits).toContain(letter);
        expect(session.shown.replace(/[^B]/g, "")).toBe(before.replace(/[^B]/g, ""));
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);
});
