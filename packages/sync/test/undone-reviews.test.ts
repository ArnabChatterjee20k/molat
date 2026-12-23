// Undoing an accept makes a block a suggestion again. Rejecting it then leaves what someone else wrote in it
// meanwhile, and what was there before (#1026, #786). Two people, through real sync.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { contentText, findBlockSuggestions, findSuggestions, textBlocks, validateDoc } from "@molat/engine";
import type { Block, Doc, Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const texts = (doc: Doc): string[] => [...textBlocks(doc)].map((block) => contentText(block.content!));
const suggestionsIn = (doc: Doc): string[] => [...new Set([...findSuggestions(doc).map(({ id }) => id), ...findBlockSuggestions(doc).map(({ suggestion }) => suggestion)])];
const lineIds = (doc: Doc): string[] => [...textBlocks(doc)].map(({ id }) => id);

function select(editor: Editor, blockId: string, offset: number, to: [string, number] = [blockId, offset]): boolean {
  return editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId, offset }, head: { blockId: to[0], offset: to[1] } } }).ok;
}

function run(pair: Pair, editor: Editor, command: string, args?: Record<string, unknown>): void {
  const result = editor.run(command, args);
  if (!result.ok) throw new Error(`${command}: ${result.error.code}: ${result.error.message}`);
  pair.settle();
  expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
}

/** Ann and Ben on `blocks`, and what each does. */
function start(blocks: readonly Block[]) {
  const pair = new Pair(blocks);
  const [ann, ben] = [pair.sides[0].editor, pair.sides[1].editor];
  return {
    pair,
    ann,
    ben,
    does: (editor: Editor, command: string, args?: Record<string, unknown>) => run(pair, editor, command, args),
    acceptAll: (editor: Editor) => run(pair, editor, "acceptSuggestions", { suggestions: suggestionsIn(editor.doc) }),
    rejectAll: (editor: Editor) => run(pair, editor, "rejectSuggestions", { suggestions: suggestionsIn(editor.doc) }),
  };
}

describe("rejecting after an accept or a rejection was undone", () => {
  it("leaves the text someone typed directly in the table meanwhile", () => {
    const { pair, ann, ben, does, acceptAll, rejectAll } = start([p("a"), p("z")]);
    does(ann, "setSuggesting", { on: true });
    select(ann, "a", 1);
    does(ann, "insertTable", { rows: 2, columns: 2 });
    acceptAll(ann);
    select(ben, lineIds(ben.doc)[1]!, 0);
    does(ben, "insertText", { text: "Ben text" });
    does(ann, "undo");
    rejectAll(ann);
    expect(texts(ann.doc)).toEqual(["a", "Ben text", "z"]);
    expect(suggestionsIn(ann.doc)).toEqual([]);
    pair.expectEditorsMatch();
  });

  it("leaves only what was typed directly in a suggested line, also in two places", () => {
    const { ann, ben, does, acceptAll, rejectAll } = start([p("a"), p("z")]);
    does(ann, "setSuggesting", { on: true });
    select(ann, "a", 1);
    does(ann, "splitBlock");
    const line = lineIds(ann.doc)[1]!;
    does(ann, "insertText", { text: "anns" });
    acceptAll(ann);
    select(ben, line, 1);
    does(ben, "insertText", { text: "B1" });
    select(ben, line, 5);
    does(ben, "insertText", { text: "B2" });
    does(ann, "undo");
    rejectAll(ann);
    expect(texts(ann.doc).join("")).toBe("aB1B2z");
  });

  it("leaves a paragraph someone added directly in the quote, without the quote's own", () => {
    const { pair, ann, ben, does, acceptAll, rejectAll } = start([p("a"), p("z")]);
    does(ann, "setSuggesting", { on: true });
    ann.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "quote", type: "blockquote", children: [p("new"), p("new2")] } }], actor: ann.actor });
    pair.settle();
    acceptAll(ann);
    ben.apply({ ops: [{ type: "insert_block", parentId: "quote", index: 1, block: p("bens") }], actor: ben.actor });
    pair.settle();
    does(ann, "undo");
    rejectAll(ann);
    expect(texts(ann.doc)).toEqual(["a", "bens", "z"]);
  });

  it("leaves a line that was moved, and one that was joined, into the quote", () => {
    const { pair, ann, ben, does, acceptAll, rejectAll } = start([p("a"), p("b"), p("z")]);
    does(ann, "setSuggesting", { on: true });
    ann.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "quote", type: "blockquote", children: [p("new"), p("new2")] } }], actor: ann.actor });
    pair.settle();
    acceptAll(ann);
    ben.apply({ ops: [{ type: "move_block", blockId: "a", parentId: "quote", index: 1 }, { type: "merge_block", blockId: "b", intoBlockId: "new2" }], actor: ben.actor });
    pair.settle();
    does(ann, "undo");
    rejectAll(ann);
    expect(texts(ann.doc)).toEqual(["a", "b", "z"]);
  });

  it("leaves the paragraph that was there before a quote was put around it", () => {
    const { ann, ben, does, acceptAll } = start([p("plans", "Plans"), p("z")]);
    does(ben, "setSuggesting", { on: true });
    select(ben, "plans", 1);
    does(ben, "toggleContainer", { type: "blockquote" });
    acceptAll(ann);
    does(ann, "setSuggesting", { on: true });
    select(ann, "plans", 5);
    does(ann, "insertTable", { rows: 1, columns: 1 });
    does(ben, "undo");
    does(ann, "rejectSuggestion", { suggestion: findBlockSuggestions(ann.doc)[0]!.suggestion });
    expect(texts(ann.doc)).toContain("Plans");
    for (const id of suggestionsIn(ann.doc)) does(ann, "rejectSuggestion", { suggestion: id });
    expect(ann.doc.blocks).toEqual([p("plans", "Plans"), p("z")]);
  });

  it("leaves text typed directly in a line that a rejected table left behind, once the rejection was undone", () => {
    const { ann, ben, does, rejectAll } = start([p("a"), p("z")]);
    does(ann, "setSuggesting", { on: true });
    select(ann, "a", 1);
    does(ann, "insertTable", { rows: 1, columns: 2 });
    const line = lineIds(ann.doc)[1]!;
    does(ben, "setSuggesting", { on: true });
    select(ben, line, 0);
    does(ben, "insertText", { text: "suggested" });
    does(ann, "rejectSuggestion", { suggestion: findBlockSuggestions(ann.doc)[0]!.suggestion });
    does(ben, "setSuggesting", { on: false });
    select(ben, line, 0);
    does(ben, "insertText", { text: "direct" });
    does(ann, "undo");
    rejectAll(ann);
    expect(texts(ann.doc)).toEqual(["a", "direct", "z"]);
  });

  it("leaves text typed directly in a line that undoing an Enter joins into a suggested one", () => {
    const { ann, ben, does, acceptAll, rejectAll } = start([p("a"), p("z")]);
    does(ben, "setSuggesting", { on: true });
    select(ben, "a", 1);
    does(ben, "insertTable", { rows: 1, columns: 1 });
    does(ann, "setSuggesting", { on: true });
    select(ann, lineIds(ann.doc)[1]!, 0);
    does(ann, "splitBlock");
    acceptAll(ann);
    does(ben, "setSuggesting", { on: false });
    select(ben, lineIds(ben.doc)[2]!, 0);
    does(ben, "insertText", { text: "direct" });
    does(ann, "undo");
    does(ann, "undo");
    rejectAll(ann);
    expect(texts(ann.doc)).toEqual(["a", "direct", "z"]);
  });

  it("still removes what the table's author wrote in it, when someone takes back a line they added there directly", () => {
    const { pair, ann, ben, does, rejectAll } = start([p("a"), p("z")]);
    does(ann, "setSuggesting", { on: true });
    select(ann, "a", 1);
    does(ann, "insertTable", { rows: 1, columns: 2 });
    const cell = ben.doc.blocks[1]!.children!.at(-1)!.children![0]!.id;
    ben.apply({ ops: [{ type: "insert_block", parentId: cell, index: 0, block: p("bens") }], actor: ben.actor });
    pair.settle();
    select(ann, lineIds(ann.doc).at(-2)!, 0);
    does(ann, "insertText", { text: "anns" });
    does(ben, "undo");
    rejectAll(ann);
    expect(ann.doc.blocks).toEqual([p("a"), p("z")]);
  });

  it("removes all of it when nothing was added, and redo accepts it again", () => {
    const { ann, does, acceptAll, rejectAll } = start([p("a"), p("z")]);
    does(ann, "setSuggesting", { on: true });
    select(ann, "a", 1);
    does(ann, "insertTable", { rows: 1, columns: 2 });
    acceptAll(ann);
    const accepted = ann.doc;
    does(ann, "undo");
    does(ann, "redo");
    expect(ann.doc).toEqual(accepted);
    does(ann, "undo");
    rejectAll(ann);
    expect(ann.doc.blocks).toEqual([p("a"), p("z")]);
  });

  it("gives the accepted table back with the typed text when the undo is redone", () => {
    const { ann, ben, does, acceptAll } = start([p("a"), p("z")]);
    does(ann, "setSuggesting", { on: true });
    select(ann, "a", 1);
    does(ann, "insertTable", { rows: 1, columns: 2 });
    acceptAll(ann);
    select(ben, lineIds(ben.doc)[1]!, 0);
    does(ben, "insertText", { text: "Ben" });
    const typed = ann.doc;
    does(ann, "undo");
    does(ann, "redo");
    expect(ann.doc).toEqual(typed);
  });

  const edits: [string, [string, Record<string, unknown>?][]][] = [
    ["Enter", [["splitBlock"]]],
    ["Enter and Backspace", [["splitBlock"], ["deleteBackward"]]],
    ["a list", [["toggleList", { type: "bullet_list" }]]],
    ["a quote", [["toggleContainer", { type: "blockquote" }]]],
  ];
  for (const who of ["the author", "someone else"] as const) {
    for (const [name, commands] of edits) {
      for (const isUndone of who === "the author" ? [true] : [true, false]) {
        it(`removes all of a suggested table after ${name} by ${who}${isUndone ? ", undone" : ""}`, () => {
          const { ann, ben, does, acceptAll, rejectAll } = start([p("a"), p("z")]);
          const editor = who === "the author" ? ann : ben;
          does(ann, "setSuggesting", { on: true });
          select(ann, "a", 1);
          does(ann, "insertTable", { rows: 1, columns: 1 });
          does(ann, "insertText", { text: "anns" });
          const suggested = ann.doc;
          acceptAll(ann);
          does(ann, "setSuggesting", { on: false });
          select(editor, lineIds(editor.doc)[1]!, 2);
          for (const [command, args] of commands) does(editor, command, args);
          if (isUndone) for (const _ of commands) does(editor, "undo");
          does(ann, "undo");
          if (isUndone) expect(ann.doc).toEqual(suggested);
          rejectAll(ann);
          expect(ann.doc.blocks).toEqual([p("a"), p("z")]);
        });
      }
    }
  }

  it("leaves a quote from outside, with all in it, that someone moved into the suggested one and moved a line out of", () => {
    const { pair, ann, ben, does, acceptAll, rejectAll } = start([p("a"), { id: "old", type: "blockquote", children: [p("b"), p("c")] }, p("z")]);
    does(ann, "setSuggesting", { on: true });
    ann.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "quote", type: "blockquote", children: [p("new")] } }], actor: ann.actor });
    pair.settle();
    acceptAll(ann);
    ben.apply({ ops: [{ type: "move_block", blockId: "old", parentId: "quote", index: 1 }, { type: "move_block", blockId: "b", parentId: "quote", index: 0 }], actor: ben.actor });
    pair.settle();
    does(ann, "undo");
    rejectAll(ann);
    expect(texts(ann.doc).sort()).toEqual(["a", "b", "c", "z"]);
  });
});

interface Act {
  readonly side: 0 | 1;
  readonly isSuggesting: boolean;
  readonly at: number;
  readonly offset: number;
  readonly command: "insertText" | "splitBlock" | "toggleContainer" | "toggleList" | "insertTable" | "joinBackward" | "accept" | "reject" | "undo" | "redo";
}

const actArb = (side: fc.Arbitrary<0 | 1>, isSuggesting: fc.Arbitrary<boolean>, ...commands: Act["command"][]): fc.Arbitrary<Act> =>
  fc.record({ side, isSuggesting, at: fc.nat(30), offset: fc.nat(3), command: fc.constantFrom(...commands) });

const eitherSide = fc.constantFrom<0 | 1>(0, 1);
const edits: Act["command"][] = ["insertText", "insertText", "insertText", "splitBlock", "toggleContainer", "toggleList", "insertTable", "joinBackward"];

/** Something is suggested, one person accepts or rejects some of it, the other goes on, and the first undoes that. */
const roundArb: fc.Arbitrary<Act[]> = eitherSide.chain((reviewer) => {
  const one = fc.constant(reviewer);
  const other = fc.constant<0 | 1>(reviewer === 0 ? 1 : 0);
  return fc
    .tuple(
      fc.array(actArb(eitherSide, fc.constant(true), "insertText", "splitBlock", "toggleContainer", "toggleList", "insertTable"), { minLength: 1, maxLength: 2 }),
      fc.array(actArb(one, fc.constant(true), "accept", "accept", "accept", "reject"), { minLength: 1, maxLength: 2 }),
      fc.array(fc.oneof({ weight: 3, arbitrary: actArb(other, fc.boolean(), ...edits, "accept", "undo", "undo") }, { weight: 1, arbitrary: actArb(one, fc.boolean(), ...edits, "undo") }), { maxLength: 4 }),
      fc.array(actArb(one, fc.constant(true), "undo", "undo", "undo", "redo"), { minLength: 1, maxLength: 3 }),
    )
    .map((parts) => parts.flat());
});

/** The original text and all text typed directly is there after each act and once all is rejected. Text goes only with the undo of its own typing. */
function check(acts: readonly Act[]): void {
  let next = 0x4e00;
  const letters = (count: number) => Array.from({ length: count }, () => String.fromCharCode(next++)).join("");
  const pair = new Pair([p("a", letters(2)), p("b", letters(2)), { id: "q", type: "blockquote", children: [p("c", letters(2))] }, p("z", letters(2))]);
  const kept = new Set(texts(pair.sides[0].editor.doc).join(""));
  const missing = (editor: Editor) => {
    const left = texts(editor.doc).join("");
    return [...kept].filter((letter) => !left.includes(letter)).join("");
  };
  // For each person, what each of the steps they can undo typed directly.
  const typedIn: string[][] = [[], []];
  const reject = (editor: Editor, suggestion: string) => editor.run("rejectSuggestion", { suggestion });
  for (const { side, isSuggesting, at, offset, command } of acts) {
    const { editor } = pair.sides[side];
    const steps = typedIn[side]!;
    const count = () => editor.state.history.actors.get(`${editor.actor.kind}:${editor.actor.id}`)?.undo.length ?? 0;
    const before = count();
    let typed = "";
    if (command === "undo") {
      // A step with nothing left to take back is passed over, so one undo can take more than one.
      if (!editor.run("undo").ok) continue;
      for (const text of steps.splice(count())) for (const letter of text) kept.delete(letter);
    } else if (command === "redo") {
      if (editor.run("redo").ok) steps.push("");
    } else if (command === "accept" || command === "reject") {
      const found = suggestionsIn(editor.doc);
      if (found.length === 0) continue;
      const suggestion = found[at % found.length]!;
      if (command === "accept") editor.run("acceptSuggestion", { suggestion });
      else reject(editor, suggestion);
    } else {
      editor.run("setSuggesting", { on: isSuggesting });
      const lines = [...textBlocks(editor.doc)];
      const line = lines[at % lines.length]!;
      if (!select(editor, line.id, command === "joinBackward" ? 0 : Math.min(offset, contentText(line.content!).length))) continue;
      if (command === "insertText") {
        const text = letters(1);
        if (editor.run("insertText", { text }).ok && !isSuggesting) typed = text;
      } else if (command === "toggleContainer") editor.run(command, { type: "blockquote" });
      else if (command === "toggleList") editor.run(command, { type: "bullet_list" });
      else if (command === "insertTable") editor.run(command, { rows: 1, columns: 2 });
      else editor.run(command);
    }
    if (command !== "undo" && command !== "redo") {
      if (count() > before) steps.push(typed);
      else if (typed !== "" && steps.length > 0) steps[steps.length - 1] += typed;
    }
    for (const letter of typed) kept.add(letter);
    pair.settle();
    expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
    expect(missing(editor), `after ${command}`).toBe("");
  }
  pair.expectEditorsMatch();
  const { editor } = pair.sides[0];
  for (let found = suggestionsIn(editor.doc), round = 0; found.length > 0; found = suggestionsIn(editor.doc)) {
    expect(++round).toBeLessThan(200);
    // One that joins kept text into a suggested new block waits until that block is resolved.
    const inOrder = [...found.slice(round % found.length), ...found.slice(0, round % found.length)];
    expect(inOrder.some((suggestion) => reject(editor, suggestion).ok), "one can be rejected").toBe(true);
    expect(missing(editor), "all rejected").toBe("");
  }
  expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
}

describe("suggestions accepted, rejected and undone while someone else types (property)", () => {
  it("text that was there or was typed directly stays", () => {
    fc.assert(fc.property(fc.oneof({ weight: 5, arbitrary: fc.tuple(roundArb) }, { weight: 1, arbitrary: fc.tuple(roundArb, roundArb) }), (rounds) => check(rounds.flat())), {
      numRuns: propertyRuns(),
      // Text typed in an accepted table, in a line then suggested to move out of a list that goes, stays when the table is a suggestion again.
      examples: [[[[
        { side: 0, isSuggesting: true, at: 0, offset: 0, command: "insertTable" },
        { side: 0, isSuggesting: true, at: 0, offset: 0, command: "accept" },
        { side: 1, isSuggesting: false, at: 2, offset: 0, command: "insertText" },
        { side: 0, isSuggesting: false, at: 2, offset: 0, command: "toggleList" },
        { side: 1, isSuggesting: true, at: 14, offset: 0, command: "toggleList" },
        { side: 0, isSuggesting: true, at: 0, offset: 0, command: "undo" },
        { side: 0, isSuggesting: true, at: 0, offset: 0, command: "undo" },
      ]]]],
    });
  });

  it("undoing an accept gives every block and suggestion back when all edits since were undone", () => {
    const suggested = fc.array(actArb(eitherSide, fc.constant(true), "insertText", "splitBlock", "toggleContainer", "toggleList", "insertTable"), { minLength: 1, maxLength: 3 });
    // All by one person: undo around edits of both at the same spot has limits of its own.
    const since = eitherSide.chain((side) => fc.array(actArb(fc.constant(side), fc.constant(false), ...edits, "undo"), { minLength: 1, maxLength: 4 }));
    const apply = (pair: Pair, { side, isSuggesting, at, offset, command }: Act): void => {
      const { editor } = pair.sides[side];
      const lines = [...textBlocks(editor.doc)];
      const line = lines[at % lines.length]!;
      editor.run("setSuggesting", { on: isSuggesting });
      select(editor, line.id, command === "joinBackward" ? 0 : Math.min(offset, contentText(line.content!).length));
      const args = { insertText: { text: "x" }, toggleContainer: { type: "blockquote" }, toggleList: { type: "bullet_list" }, insertTable: { rows: 1, columns: 2 } };
      editor.run(command, args[command as keyof typeof args]);
      pair.settle();
    };
    fc.assert(
      fc.property(suggested, since, (first, later) => {
        // Without a quote to start with: someone else's undone edit can bring that back without what the accept took out of it.
        const pair = new Pair([p("a"), p("b"), p("c"), p("z")]);
        for (const act of first) apply(pair, act);
        const [ann] = pair.sides.map(({ editor }) => editor);
        const before = ann!.doc;
        const found = suggestionsIn(before);
        if (found.length === 0 || !ann!.run("acceptSuggestions", { suggestions: found }).ok) return;
        pair.settle();
        const accepted = JSON.stringify(ann!.doc);
        const depths = [depthOf(pair, 0), depthOf(pair, 1)] as const;
        // An undo in here can take the accept itself back.
        for (const act of later) if (act.command !== "undo" || depthOf(pair, act.side) > depths[act.side]!) apply(pair, act);
        for (const side of [1, 0] as const) {
          while (depthOf(pair, side) > depths[side]!) {
            if (!pair.sides[side].editor.run("undo").ok) return;
            pair.settle();
          }
        }
        // Undo around someone else's edits doesn't always give the same document.
        if (JSON.stringify(ann!.doc) !== accepted || depthOf(pair, 0) !== depths[0]) return;
        expect(ann!.run("undo").ok).toBe(true);
        expect(blocksById(ann!.doc)).toEqual(blocksById(before));
      }),
      { numRuns: propertyRuns() },
    );
  });
});

function depthOf(pair: Pair, side: 0 | 1): number {
  const { editor } = pair.sides[side];
  return editor.state.history.actors.get(`${editor.actor.kind}:${editor.actor.id}`)?.undo.length ?? 0;
}

/** Each block with its parent. Not their order: undoing around someone else's edits can put a container back on the other side of a line. */
function blocksById(doc: Doc): Map<string, unknown> {
  const found = new Map<string, unknown>();
  const stack = doc.blocks.map((block) => ({ block, parentId: null as string | null }));
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { children, ...rest } = next.block;
    found.set(rest.id, { ...rest, parentId: next.parentId });
    for (const child of children ?? []) stack.push({ block: child, parentId: rest.id });
  }
  return found;
}
