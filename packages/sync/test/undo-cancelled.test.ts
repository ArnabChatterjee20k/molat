// Undo in an editor that hears of the other person's undos as plain edits, when what cancels out is
// taken from between those edits: it gives what mapping around everything gives, or what one document shared by both gives (#833).
import fc from "fast-check";
import { expect, it } from "vitest";
import { applyTransaction, createState, redo, runCommand, textBlocks, undo, type Block, type Doc, type EditorState } from "@molat/engine";
import { replay } from "../../engine/src/commands.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const start = [p("p", "Buy milk today"), p("q", "Call the bank"), p("r", "Book a flight")];
const textOf = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("");
const linesOf = (doc: Doc): string => [...textBlocks(doc)].map(textOf).join("\n");
const step = fc.record({ who: fc.constantFrom(0 as const, 1 as const), what: fc.constantFrom("undo", "undo", "redo", "type", "type", "enter", "join", "cut"), line: fc.nat(), from: fc.nat(), to: fc.nat(), word: fc.constantFrom("Write ", "the ", "report ", "please ") });

it("undo through sync gives what mapping around everything gives, or what it gives in one document, or is refused", () => {
  let differing = 0;
  fc.assert(
    fc.property(fc.array(step, { minLength: 4, maxLength: 14 }), (steps) => {
      const pair = new Pair(start);
      const actors = pair.sides.map(({ editor }) => editor.actor);
      let shared: EditorState = createState({ doc: { blocks: start } });
      let time = 0;
      for (const { who, what, line, from, to, word } of steps) {
        const { editor } = pair.sides[who];
        const actor = actors[who]!;
        time += 1;
        if (what === "undo" || what === "redo") {
          editor.run(what);
          const result = (what === "undo" ? undo : redo)(shared, actor, { time });
          if (result.ok) shared = result.value.state;
        } else {
          const lines = [...textBlocks(editor.doc)];
          const index = line % lines.length;
          const text = textOf(lines[index]!);
          const stops = [0, ...[...text].flatMap((letter, i) => (letter === " " ? [i, i + 1] : [])), text.length];
          const at = stops[from % stops.length]!;
          const end = what === "cut" ? stops[to % stops.length]! : at;
          const caret = (blockId: string) => ({ ops: [], actor, selectionAfter: { kind: "text" as const, anchor: { blockId, offset: at }, head: { blockId, offset: end } } });
          const name = what === "type" ? "insertText" : what === "enter" ? "splitBlock" : "deleteBackward";
          const args = what === "type" ? { text: word } : undefined;
          editor.apply(caret(lines[index]!.id));
          editor.run(name, args);
          const placed = applyTransaction(shared, caret([...textBlocks(shared.doc)][index]!.id));
          if (!placed.ok) throw new Error(placed.error.message);
          const result = runCommand(placed.value.state, name, args, actor, { time });
          shared = result.ok ? result.value.state : placed.value.state;
        }
        pair.settle();
        // The two can part where an undo works in one and is refused in the other: from there on there is nothing to compare.
        if (linesOf(shared.doc) !== linesOf(editor.doc)) return;
      }
      for (const who of [0, 1] as const) {
        for (const mode of ["undo", "redo"] as const) {
          const { state } = pair.sides[who].editor;
          const shortened = replay(state, actors[who]!, mode, { time }, "shortened");
          if (!shortened.ok) continue;
          const others = [replay(state, actors[who]!, mode, { time }, "mapped"), replay(shared, actors[who]!, mode, { time }, "mapped")];
          if (others.some((other) => other.ok) && !others.some((other) => other.ok && linesOf(other.value.state.doc) === linesOf(shortened.value.state.doc))) differing++;
        }
      }
    }),
    { numRuns: Math.ceil(propertyRuns() / 5) },
  );
  // About 1 session of 4,000 puts text back somewhere else than both of them.
  expect(differing).toBeLessThanOrEqual(2);
}, 60_000);

it.each([
  { name: "before what Ann typed ends", line: "Buy milk today", bens: [4, 9], typed: "Please ", at: 0, anns: [0, 11] },
  { name: "right after what Ann deleted", line: "Buy tea today", bens: [7, 13], typed: "green ", at: 4, anns: [4, 13] },
])("takes typing back after someone's deletion came back $name", ({ line, bens, typed, at, anns }) => {
  const pair = new Pair([p("p", line)]);
  const [ann, ben] = pair.sides.map(({ editor }) => editor);
  const run = (editor: typeof ann, [from, to]: readonly number[], name: string, args?: { text: string }): void => {
    editor!.apply({ ops: [], actor: editor!.actor, selectionAfter: { kind: "text", anchor: { blockId: "p", offset: from! }, head: { blockId: "p", offset: to! } } });
    expect(editor!.run(name, args).ok).toBe(true);
    pair.settle();
  };
  run(ben, bens, "deleteBackward");
  run(ann, [at, at], "insertText", { text: typed });
  run(ann, anns, "deleteBackward");
  for (const editor of [ben, ann, ann]) {
    expect(editor!.run("undo").ok).toBe(true);
    pair.settle();
  }
  expect(pair.sides.map(({ editor }) => linesOf(editor.doc))).toEqual([line, line]);
});

it.each([
  { name: "inside", line: "Buy milk today", anns: [0, 9], typed: "xx", at: 4, undone: [0, 1, 0], end: "Buy milk today" },
  { name: "right after", line: "Buy milk", anns: [0, 4], typed: "!", at: 6, undone: [0, 0], end: "!Buy milk" },
])("takes typing back after someone typed $name it once it came back", ({ line, anns, typed, at, undone, end }) => {
  const pair = new Pair([p("p", line)]);
  const [ann, ben] = pair.sides.map(({ editor }) => editor);
  const run = (editor: typeof ann, [from, to]: readonly number[], name: string, args?: { text: string }): void => {
    editor!.apply({ ops: [], actor: editor!.actor, selectionAfter: { kind: "text", anchor: { blockId: "p", offset: from! }, head: { blockId: "p", offset: to! } } });
    expect(editor!.run(name, args).ok).toBe(true);
    pair.settle();
  };
  const undo = (editor: typeof ann): void => {
    expect(editor!.run("undo").ok).toBe(true);
    pair.settle();
  };
  run(ann, [0, 0], "insertText", { text: "Please " });
  run(ben, [0, 7], "deleteBackward");
  run(ann, anns, "deleteBackward");
  undo(ben);
  run(ben, [at, at], "insertText", { text: typed });
  for (const who of undone) undo(who === 0 ? ann : ben);
  expect(pair.sides.map(({ editor }) => linesOf(editor.doc))).toEqual([end, end]);
});

it.each([
  { where: "start", at: 0, rest: "4567" },
  { where: "middle", at: 2, rest: "67" },
])("leaves the rest of a list item where someone else's paste put it, when the paste before it at its $where is undone", ({ at, rest }) => {
  const items = (id: string, ...texts: string[]): Block => ({ id, type: "bullet_list", children: texts.map((text, i) => ({ id: `${id}-item${i}`, type: "list_item", children: [p(`${id}-line${i}`, text)] })) });
  const pair = new Pair([items("list", "0123", "4567")]);
  const paste = (who: 0 | 1, letter: string, line: number, offset: number): void => {
    const { editor } = pair.sides[who];
    const point = { blockId: [...textBlocks(editor.doc)][line]!.id, offset };
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point } });
    expect(editor.run("insertContent", { blocks: [items("new", letter, letter)] }).ok).toBe(true);
    pair.settle();
  };
  paste(0, "A", 1, at);
  paste(1, "B", 4, 0);
  expect(pair.sides[0].editor.run("undo").ok).toBe(true);
  pair.settle();
  const left = ["0123", "4567".slice(0, at), "B", "B", rest].join("\n");
  expect(pair.sides.map(({ editor }) => linesOf(editor.doc))).toEqual([left, left]);
});
