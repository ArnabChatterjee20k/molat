// Two people on one document, each suggesting or editing directly, and each accepting or rejecting, before
// they hear of the other's changes. Whatever arrives in whatever order, no text that was there or that
// either of them typed directly goes missing, and suggested text goes only when it is rejected.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { contentText, findBlockSuggestions, findSuggestions, textBlocks, validateDoc, type Block, type Doc, type Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Pair } from "./support/editor-pair.ts";

type Command = "insertText" | "splitBlock" | "joinBackward" | "toggleContainer" | "toggleList" | "setBlockType" | "indent" | "outdent" | "accept" | "reject";

interface Step {
  readonly side: 0 | 1;
  readonly at: number;
  readonly to: number;
  readonly offset: number;
  readonly command: Command;
  /** How many of the updates in flight arrive after it. */
  readonly delivers: number;
}

const stepArb: fc.Arbitrary<Step> = fc.record({
  side: fc.constantFrom<0 | 1>(0, 1),
  at: fc.nat(20),
  to: fc.nat(20),
  offset: fc.nat(2),
  command: fc.constantFrom<Command>("insertText", "splitBlock", "splitBlock", "joinBackward", "toggleContainer", "toggleContainer", "toggleContainer", "toggleList", "setBlockType", "indent", "indent", "outdent", "accept", "accept", "reject", "reject"),
  delivers: fc.constantFrom(0, 0, 0, 1, 50),
});

type Shape = "text" | "quote" | "list" | "long quote" | "outline";
const textOf = (doc: Doc): string => [...textBlocks(doc)].map((block) => contentText(block.content!)).join("");
const idsOf = (doc: Doc): string[] => [...new Set([...findSuggestions(doc).map((found) => found.id), ...findBlockSuggestions(doc).map((found) => found.suggestion)])];

function build(shapes: readonly Shape[], take: () => string): Block[] {
  let count = 0;
  const p = (): Block => ({ id: `b${++count}`, type: "paragraph", content: [{ text: take() + take() }] });
  const blocks = shapes.map((shape): Block => {
    if (shape === "text") return p();
    const id = `c${++count}`;
    if (shape === "list") return { id, type: "bullet_list", children: [{ id: `${id}i`, type: "list_item", children: [p()] }] };
    if (shape === "outline") {
      const item = (name: string, ...nested: Block[]): Block => ({ id: `${id}${name}`, type: "list_item", children: [p(), ...nested] });
      return { id, type: "bullet_list", children: [item("a"), item("b", { id: `${id}n`, type: "bullet_list", children: [item("c"), item("d")] })] };
    }
    return { id, type: "blockquote", children: shape === "quote" ? [p()] : [p(), p()] };
  });
  return [...blocks, { id: "last", type: "paragraph", content: [{ text: take() }] }];
}

/** The blocks suggested as new or removed. Not the empty lines that keep the former place of what was moved: text typed there stays. */
function passingBlocks(blocks: readonly Block[]): string[] {
  return blocks.flatMap((block) => {
    const { kind, moved } = block.suggestion ?? {};
    const isPassing = kind === "insert" || (kind === "remove" && moved === undefined);
    return [...(isPassing ? [block.id] : []), ...passingBlocks(block.children ?? [])];
  });
}

/** Makes one step; the text it typed, or "" when it typed none or was refused. */
function make(editor: Editor, step: Step, passing: ReadonlySet<string>, take: () => string): string {
  if (step.command === "accept" || step.command === "reject") {
    const ids = idsOf(editor.doc);
    if (ids.length > 0) editor.run(step.command === "accept" ? "acceptSuggestion" : "rejectSuggestion", { suggestion: ids[step.at % ids.length]! });
    return "";
  }
  const texts = [...textBlocks(editor.doc)];
  const point = (index: number, offset: number) => ({ blockId: texts[index]!.id, offset: Math.min(offset, contentText(texts[index]!.content!).length) });
  const first = step.at % texts.length;
  const isRange = step.command === "toggleContainer" || step.command === "toggleList" || step.command === "indent" || step.command === "outdent";
  const anchor = point(first, step.command === "joinBackward" ? 0 : step.offset);
  const head = isRange ? point(Math.min(first + (step.to % 2), texts.length - 1), step.offset) : anchor;
  if (!editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor, head } }).ok) return "";
  switch (step.command) {
    case "insertText": {
      if (passing.has(anchor.blockId)) return "";
      const text = take();
      return editor.run("insertText", { text }).ok ? text : "";
    }
    case "toggleContainer":
      editor.run("toggleContainer", { type: "blockquote" });
      return "";
    case "toggleList":
      editor.run("toggleList", { type: "bullet_list" });
      return "";
    case "setBlockType":
      editor.run("setBlockType", { type: "heading", attrs: { level: 1 } });
      return "";
    default:
      editor.run(step.command);
      return "";
  }
}

function check(shapes: readonly Shape[], suggests: readonly [boolean, boolean], steps: readonly Step[], picks: readonly number[]): void {
  // Every character is a different one, so none can go missing unseen.
  let next = 0x4e00;
  const take = () => String.fromCharCode(next++);
  const pair = new Pair(build(shapes, take));
  let kept = textOf(pair.sides[0].editor.doc);
  let suggested = "";
  let rejects = false;
  pair.sides.forEach(({ editor }, i) => {
    if (suggests[i]) expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
  });
  // The lines suggested as new or removed, also once someone accepted them: text typed in one while someone else
  // removes it goes with it, as in any removed block, so nothing is typed there.
  const passing = new Set<string>();
  for (const [at, step] of steps.entries()) {
    const typed = make(pair.sides[step.side].editor, step, passing, take);
    if (suggests[step.side]) suggested += typed;
    else kept += typed;
    if (step.command === "reject") rejects = true;
    for (const { editor } of pair.sides) for (const id of passingBlocks(editor.doc.blocks)) passing.add(id);
    for (let i = 0; i < step.delivers && pair.isBusy; i++) pair.deliver(picks[(at + i) % Math.max(picks.length, 1)] ?? 0);
  }
  pair.settle();
  pair.expectEditorsMatch();
  const [{ editor }, other] = pair.sides;
  expect(other.editor.doc).toEqual(editor.doc);
  const expectKept = (doc: Doc, text: string, when: string) => {
    expect(validateDoc(doc, editor.schema).ok).toBe(true);
    for (const character of text) expect(textOf(doc), when).toContain(character);
  };
  expectKept(editor.doc, rejects ? kept : kept + suggested, "once everything arrived");
  if (suggests.includes(true)) editor.run("setSuggesting", { on: false });
  const suggestions = idsOf(editor.doc);
  if (suggestions.length === 0) return;
  expect(editor.run("rejectSuggestions", { suggestions })).toMatchObject({ ok: true });
  expect(idsOf(editor.doc)).toEqual([]);
  expectKept(editor.doc, kept, "all rejected");
}

describe("two people suggest, edit and resolve at the same time (property)", () => {
  it("no text that was there or was typed directly is lost, and suggested text only when it is rejected", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom<Shape>("text", "quote", "list", "long quote", "outline"), { minLength: 1, maxLength: 3 }),
        fc.constantFrom<[boolean, boolean]>([true, true], [true, false]),
        fc.array(stepArb, { maxLength: 8 }),
        fc.array(fc.nat(), { maxLength: 10 }),
        check,
      ),
      {
        numRuns: propertyRuns(),
        examples: [
          // Enter at the start of a line that someone else joins to the one before (#786).
          [["text"], [true, false], [
            { side: 0, at: 3, to: 0, offset: 0, command: "splitBlock", delivers: 0 },
            { side: 1, at: 7, to: 0, offset: 0, command: "joinBackward", delivers: 0 },
          ], []],
          // Someone types where an item was just moved from, while the move is accepted.
          [["outline"], [true, false], [
            { side: 0, at: 0, to: 1, offset: 0, command: "indent", delivers: 0 },
            { side: 0, at: 0, to: 0, offset: 0, command: "accept", delivers: 0 },
            { side: 0, at: 0, to: 0, offset: 0, command: "insertText", delivers: 1 },
            { side: 1, at: 4, to: 0, offset: 0, command: "insertText", delivers: 0 },
          ], []],
          // The same for an item moved out of its list, before the one who types hears that the move is accepted (#1122).
          [["text", "long quote", "outline"], [true, false], [
            { side: 0, at: 13, to: 0, offset: 0, command: "outdent", delivers: 50 },
            { side: 1, at: 5, to: 0, offset: 0, command: "insertText", delivers: 0 },
            { side: 0, at: 0, to: 0, offset: 0, command: "accept", delivers: 0 },
          ], []],
          // Enter in a line joined to the one before while suggesting, then one of the suggestions is accepted (#1381).
          [["quote"], [true, true], [
            { side: 0, at: 3, to: 0, offset: 0, command: "joinBackward", delivers: 0 },
            { side: 0, at: 7, to: 0, offset: 1, command: "splitBlock", delivers: 0 },
            { side: 0, at: 1, to: 0, offset: 0, command: "accept", delivers: 0 },
          ], []],
        ],
      },
    );
  }, 60_000);
});
