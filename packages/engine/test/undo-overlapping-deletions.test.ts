import { describe, expect, it } from "vitest";
import { applyTransaction, createState, runCommand, textBlocks } from "../src/index.ts";
import type { Actor, Block, EditorState, Point } from "../src/index.ts";
import { replay } from "../src/commands.ts";

const ann: Actor = { kind: "user", id: "ann" };
const ben: Actor = { kind: "user", id: "ben" };
const paths = ["auto", "mapped"] as const;

const textOf = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");
const linesOf = (state: EditorState): string => [...textBlocks(state.doc)].map(textOf).join("/");
const lettersOf = (state: EditorState): string => [...linesOf(state).replaceAll("/", "")].sort().join("");
const written = (lines: string): EditorState => createState({ doc: { blocks: lines.split("/").map((text, i) => ({ id: `line${i}`, type: "paragraph", content: [{ text }] })) } });

/** Deletes from one place in the text to another, where a line break counts as one letter. */
function deleted(state: EditorState, actor: Actor, from: number, to: number, time: number): EditorState {
  const points: Point[] = [...textBlocks(state.doc)].flatMap((block) => Array.from({ length: textOf(block).length + 1 }, (_, offset) => ({ blockId: block.id, offset })));
  const selected = applyTransaction(state, { ops: [], actor, selectionAfter: { kind: "text", anchor: points[from]!, head: points[to]! } });
  if (!selected.ok) throw new Error(selected.error.message);
  const result = runCommand(selected.value.state, "deleteBackward", undefined, actor, { time });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.state;
}

function run(state: EditorState, actor: Actor, mode: "undo" | "redo", path: (typeof paths)[number]): EditorState {
  const result = replay(state, actor, mode, { time: 100_000 }, path);
  if (!result.ok) throw new Error(`${mode}: ${result.error.message}`);
  return result.value.state;
}

/** Every pair of deletions, Ann's and then Ben's in what is left. */
function* deletions(lines: string): Generator<{ state: EditorState; what: string }> {
  const start = written(lines);
  for (let from = 0; from < lines.length; from++) for (let to = from + 1; to <= lines.length; to++) {
    const once = deleted(start, ann, from, to, 1000);
    const left = linesOf(once).length;
    for (let from2 = 0; from2 < left; from2++) for (let to2 = from2 + 1; to2 <= left; to2++) {
      yield { state: deleted(once, ben, from2, to2, 3000), what: `Ann ${from}-${to}, Ben ${from2}-${to2}` };
    }
  }
}

describe("two people's deletions that meet or go around each other", () => {
  it.each(["abcde", "ab/cd"])("in %s come back as they were when the last one is undone first, and go again", (lines) => {
    for (const { state, what } of deletions(lines)) for (const path of paths) {
      const undone = run(run(state, ben, "undo", path), ann, "undo", path);
      expect(linesOf(undone), what).toBe(lines);
      expect(linesOf(run(run(undone, ann, "redo", path), ben, "redo", path)), what).toBe(linesOf(state));
    }
  });

  it.each(["abcde", "ab/cd"])("in %s lose and double nothing when the first one is undone first, on both paths alike", (lines) => {
    for (const { state, what } of deletions(lines)) {
      const [fast, mapped] = paths.map((path) => run(run(state, ann, "undo", path), ben, "undo", path));
      expect(lettersOf(fast!), what).toBe(lettersOf(written(lines)));
      expect(linesOf(fast!), what).toBe(linesOf(mapped!));
    }
  });

  it.each([
    { name: "Ben deletes right after what Ann deleted", lines: "abcdef", anns: [1, 3], bens: [1, 3], between: "abcf" },
    { name: "Ben deletes right before what Ann deleted", lines: "abcdef", anns: [3, 5], bens: [1, 3], between: "adef" },
    { name: "Ann joined two lines and Ben deletes further on", lines: "abc/def", anns: [2, 5], bens: [3, 4], between: "abc/de" },
  ])("come back in the order they were written: $name", ({ lines, anns, bens, between }) => {
    const state = deleted(deleted(written(lines), ann, anns[0]!, anns[1]!, 1000), ben, bens[0]!, bens[1]!, 3000);
    for (const path of paths) {
      const first = run(state, ann, "undo", path);
      expect(linesOf(first)).toBe(between);
      expect(linesOf(run(first, ben, "undo", path))).toBe(lines);
    }
  });
});
