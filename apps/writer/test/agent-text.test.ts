import { contentText, createEditor, textBlocks } from "@molat/engine";
import type { Actor, Block, Editor, Operation } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { caretAfter, endOfBlock } from "../src/agent-caret.ts";
import { agentWordsAfterConversion, createAgentText, readWordRanges, type AgentText } from "../src/agent-text.ts";

const you: Actor = { kind: "user", id: "you" };
const agent: Actor = { kind: "agent", id: "molat-writer", model: "demo", runId: "run-1" };
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });

function followed(...blocks: Block[]): { editor: Editor; words: AgentText } {
  const editor = createEditor({ doc: { blocks }, actor: you });
  const words = createAgentText();
  editor.subscribe((change) => void words.follow(change));
  return { editor, words };
}
const agentWordsIn = (editor: Editor, words: AgentText): string[] => [...textBlocks(editor.doc)].flatMap((block) => words.in(block.id).map(({ from, to }) => contentText(block.content!).slice(from, to)));
const insert = (blockId: string, offset: number, text: string): Operation => ({ type: "insert_inline", blockId, offset, inlines: [{ text }] });

describe("which words the agent wrote", () => {
  test("follows typing inside and around them, a split, a join, and undo of a deletion", () => {
    const { editor, words } = followed(paragraph("a", "Mine. "));
    editor.apply({ ops: [insert("a", 6, "Agent wrote this.")], actor: agent });
    editor.apply({ ops: [insert("a", 0, "All ")], actor: you });
    editor.apply({ ops: [insert("a", 15, " really")], actor: you });
    expect(agentWordsIn(editor, words)).toEqual(["Agent", " wrote this."]);
    expect(words.covers("a", 10, 15)).toBe(true);
    expect(words.covers("a", 10, 25)).toBe(false);
    editor.apply({ ops: [{ type: "split_block", blockId: "a", offset: 12, newBlockId: "b" }], actor: you });
    expect(agentWordsIn(editor, words)).toEqual(["Ag", "ent", " wrote this."]);
    editor.apply({ ops: [{ type: "merge_block", blockId: "b", intoBlockId: "a" }], actor: you });
    expect(agentWordsIn(editor, words)).toEqual(["Agent", " wrote this."]);
    editor.apply({ ops: [{ type: "remove_inline", blockId: "a", offset: 0, length: 20 }], actor: you });
    editor.run("undo");
    expect(agentWordsIn(editor, words)).toEqual(["Agent", " wrote this."]);
    editor.apply({ ops: [{ type: "remove_block", blockId: "a" }, { type: "insert_block", parentId: null, index: 0, block: paragraph("a", "Typed anew") }], actor: you });
    expect(agentWordsIn(editor, words)).toEqual([]);
    editor.run("undo");
    expect(agentWordsIn(editor, words)).toEqual(["Agent", " wrote this."]);
  });

  test.each([["Backspace", "deleteBackward", 14], ["Delete", "deleteForward", 7]] as const)("words deleted letter by letter with %s are the agent's again after undo, in one step or in several", (_key, command, caret) => {
    for (const stops of [[7], [3, 4]]) {
      const { editor, words } = followed(paragraph("a", "Now we "));
      editor.apply({ ops: [insert("a", 7, "utilize")], actor: agent });
      const point = { blockId: "a", offset: caret };
      editor.apply({ ops: [], actor: you, selectionAfter: { kind: "text", anchor: point, head: point } });
      for (const count of stops) {
        for (let i = 0; i < count; i++) editor.run(command);
        // Moving the caret away and back starts another undo step.
        const here = editor.selection;
        editor.apply({ ops: [], actor: you, selectionAfter: { kind: "text", anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 0 } } });
        editor.apply({ ops: [], actor: you, selectionAfter: here });
      }
      expect(agentWordsIn(editor, words)).toEqual([]);
      for (let i = 0; i < 9; i++) editor.run("undo");
      expect(contentText(editor.doc.blocks[0]!.content!)).toBe("Now we utilize");
      expect(agentWordsIn(editor, words)).toEqual(["utilize"]);
    }
  });

  test("words the person pastes are theirs, also when they were in the agent's line that was deleted last", () => {
    const { editor, words } = followed(paragraph("notes", "Mine "), paragraph("a", "x"));
    editor.apply({ ops: [insert("a", 1, " turn on offline mode in settings")], actor: agent });
    editor.apply({ ops: [{ type: "remove_inline", blockId: "a", offset: 1, length: 33 }], actor: you });
    editor.apply({ ops: [insert("notes", 5, "offline mode")], actor: you });
    editor.apply({ ops: [insert("a", 0, "offline mode")], actor: you });
    editor.apply({ ops: [insert("a", 13, "offline mode")], actor: you });
    expect(agentWordsIn(editor, words)).toEqual([]);
    // The whole line is still known wherever it goes.
    editor.apply({ ops: [insert("notes", 5, " turn on offline mode in settings")], actor: you });
    expect(agentWordsIn(editor, words)).toEqual([" turn on offline mode in settings"]);
  });

  test("in a list made from the person's text, only the words that are new are the agent's", () => {
    const item = (id: string, text: string): Block => ({ id: `i${id}`, type: "list_item", children: [paragraph(id, text)] });
    const list: Block = { id: "l", type: "bullet_list", children: [item("1", "zebra point, very clearly!"), item("2", "Yonder point"), item("3", "point")] };
    const text = "Zebra point. Agent wrote: yonder point";
    const ranges = agentWordsAfterConversion([paragraph("p", text)], [list], () => [{ from: 26, to: 32 }]);
    const wordsOf = (id: string, content: string): string[] => ranges.get(id)!.map(({ from, to }) => content.slice(from, to));
    expect(wordsOf("1", "zebra point, very clearly!")).toEqual(["very clearly"]);
    expect(wordsOf("2", "Yonder point")).toEqual(["Yonder"]);
    expect(wordsOf("3", "point")).toEqual(["point"]);
  });

  test("whose words a long conversion has is known quickly", () => {
    const long = paragraph("p", "the same word' ".repeat(20_000));
    const everySecond = Array.from({ length: 1_000 }, (_, index) => ({ from: index * 4, to: index * 4 + 3 }));
    const run = () => agentWordsAfterConversion([long], [{ ...long, id: "q" }], () => everySecond);
    run();
    expect(timeFastest(run).ms).toBeLessThan(timeBudgetMs());
  });

  test("another wording the person picks from the agent's suggestion is still the agent's", () => {
    const { editor, words } = followed(paragraph("a", "We utilize it"));
    editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 10, inlines: [{ text: "apply", marks: [{ type: "insertion", attrs: { suggestion: "s1", author: { ...agent } } }] }] }], actor: you });
    expect(agentWordsIn(editor, words)).toEqual(["apply"]);
  });

  test("after any edits, exactly the agent's words are the agent's", () => {
    // The agent writes capitals and the person small letters, so the text itself says who wrote it.
    const step = fc.record({ kind: fc.constantFrom("agent", "you", "you", "remove", "split", "merge", "block", "take", "undo", "redo"), block: fc.nat(), at: fc.nat(), length: fc.integer({ min: 1, max: 6 }) });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 30 }), (steps) => {
        const { editor, words } = followed(paragraph("p", "start"));
        let count = 0;
        for (const { kind, block, at, length } of steps) {
          const blocks = [...textBlocks(editor.doc)];
          const target = blocks[block % blocks.length]!;
          const size = contentText(target.content!).length;
          const offset = at % (size + 1);
          count++;
          const text = Array.from({ length }, (_, index) => String.fromCharCode((kind === "agent" || (kind === "block" && at % 2) ? 65 : 97) + ((count * 7 + index) % 26))).join("");
          const by = text < "a" ? agent : you;
          if (kind === "agent" || kind === "you") editor.apply({ ops: [insert(target.id, offset, text)], actor: by });
          else if (kind === "remove" && offset < size) editor.apply({ ops: [{ type: "remove_inline", blockId: target.id, offset, length: Math.min(length, size - offset) }], actor: you });
          else if (kind === "split") editor.apply({ ops: [{ type: "split_block", blockId: target.id, offset, newBlockId: `n${count}` }], actor: you });
          else if (kind === "merge" && blocks.length > 1 && blocks[0] !== target) editor.apply({ ops: [{ type: "merge_block", blockId: target.id, intoBlockId: blocks[blocks.indexOf(target) - 1]!.id }], actor: you });
          else if (kind === "block") editor.apply({ ops: [{ type: "insert_block", parentId: null, index: at % (blocks.length + 1), block: paragraph(`n${count}`, text) }], actor: by });
          else if (kind === "take" && blocks.length > 1) editor.apply({ ops: [{ type: "remove_block", blockId: target.id }], actor: you });
          else if (kind === "undo" || kind === "redo") editor.run(kind);
        }
        for (const block of textBlocks(editor.doc)) {
          const text = contentText(block.content!);
          // Text of one or two letters that is put back counts as typed anew, so only what is known can be compared there.
          for (const { from, to } of words.in(block.id)) expect(text.slice(from, to)).toMatch(/^[A-Z]+$/);
          const missed = [...text].filter((letter, index) => letter < "a" && !words.covers(block.id, index, index + 1)).length;
          expect(missed === 0 || steps.some(({ kind }) => kind === "undo" || kind === "redo")).toBe(true);
        }
      }),
      { numRuns: propertyRuns() },
    );
  });

  test("typing in a block with many ranges stays quick, and kept ranges that make no sense are not read", () => {
    const { editor, words } = followed(paragraph("a", "x".repeat(5_000)));
    words.set("a", Array.from({ length: 5_000 }, (_, index) => ({ from: index * 2, to: index * 2 + 1 })));
    expect(words.in("a")).toHaveLength(1_000);
    const type = () => {
      for (let i = 0; i < 200; i++) editor.apply({ ops: [insert("a", 1, "y")], actor: you });
    };
    type();
    expect(timeFastest(type).ms).toBeLessThan(timeBudgetMs());
    expect(readWordRanges([0, 3, 5, 9], 9)).toEqual([{ from: 0, to: 3 }, { from: 5, to: 9 }]);
    for (const bad of [null, "0,3", { 0: 0, 1: 3 }, [3, 1], [-1, 2], [0, 99], [0.5, 2], ["0", "3"], [0]]) expect(readWordRanges(bad, 9)).toEqual([]);
    expect(readWordRanges([0, 3, 2, 5], 9)).toEqual([{ from: 0, to: 3 }]);
    const huge = Array.from({ length: 2_000_000 }, (_, index) => index);
    expect(timeFastest(() => readWordRanges(huge, Infinity)).ms).toBeLessThan(timeBudgetMs());
  });
});

test("the agent's caret is after the last text it put in", () => {
  const list: Block = { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("t", "Last")] }] };
  expect(caretAfter([insert("a", 2, "xyz"), { type: "set_block", blockId: "a", attrs: {} }])).toEqual({ blockId: "a", offset: 5 });
  expect(caretAfter([{ type: "insert_block", parentId: null, index: 0, block: list }])).toEqual({ blockId: "t", offset: 4 });
  expect(caretAfter([{ type: "remove_block", blockId: "a" }])).toBeNull();
  expect(endOfBlock({ id: "d", type: "divider" })).toBeNull();
});
