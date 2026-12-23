import { describe, expect, it } from "vitest";
import { applyTransaction, createState, textBlocks, undo } from "../src/index.ts";
import type { Actor, EditorState, Operation } from "../src/index.ts";

const user = (id: string): Actor => ({ kind: "user", id });

function edit(state: EditorState, actor: Actor, op: Operation): EditorState {
  const result = applyTransaction(state, { ops: [op], actor });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.state;
}

function undone(state: EditorState, actor: Actor): EditorState {
  const result = undo(state, actor);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value.state;
}

const textOf = (state: EditorState): string => [...textBlocks(state.doc)].map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("")).join(" / ");

function orders<T>(items: readonly T[]): T[][] {
  if (items.length < 2) return [[...items]];
  return items.flatMap((item, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

describe("removals next to each other, undone in any order (#682)", () => {
  it.each([["abc", "abcd"], ["bcde", "abcdef"]])("puts each of %s back where it was in %s, and the typing still goes whole", { timeout: 30_000 }, (letters, written) => {
    for (const removed of orders([...letters])) for (const back of orders([...letters])) {
      let state = createState({ doc: { blocks: [{ id: "s", type: "paragraph", content: [] }] } });
      state = edit(state, user("ann"), { type: "insert_inline", blockId: "s", offset: 0, inlines: [{ text: written }] });
      for (const letter of removed) state = edit(state, user(letter), { type: "remove_inline", blockId: "s", offset: textOf(state).indexOf(letter), length: 1 });
      const gone = new Set(removed);
      for (const letter of back) {
        expect(textOf(undone(state, user("ann")))).toBe("");
        state = undone(state, user(letter));
        gone.delete(letter);
        expect(textOf(state), `removed ${removed.join("")}, undone ${back.join("")}`).toBe([...written].filter((each) => !gone.has(each)).join(""));
      }
      expect(textOf(undone(state, user("ann")))).toBe("");
    }
  });
});
