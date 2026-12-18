// Structural list commands over a whole long list: consecutive items move together, so the list is
// split once, not once per item (#307). Before, toggling off a 2,000-item list took about 14 s.
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createState, runCommand } from "../src/index.ts";
import type { Actor, Block, EditorState, Result } from "../src/index.ts";

const user: Actor = { kind: "user", id: "u1" };
const ITEMS = 2_000;

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function items(n: number): Block[] {
  return Array.from({ length: n }, (_, i) => ({ id: `i${i}`, type: "list_item", children: [{ id: `p${i}`, type: "paragraph", content: [{ text: `item ${i}` }] }] }));
}

/** `blocks` with every item's text selected, from p0 to the last item's end. */
function selectingItems(blocks: Block[], n: number): EditorState {
  return createState({ doc: { blocks }, selection: { kind: "text", anchor: { blockId: "p0", offset: 0 }, head: { blockId: `p${n - 1}`, offset: `item ${n - 1}`.length } } });
}

const topLevel = (n: number) => selectingItems([{ id: "list", type: "bullet_list", children: items(n) }], n);
const nested = (n: number) =>
  selectingItems([{ id: "outer", type: "bullet_list", children: [{ id: "top", type: "list_item", children: [{ id: "tp", type: "paragraph", content: [{ text: "top" }] }, { id: "list", type: "bullet_list", children: items(n) }] }] }], n);

describe("list structure over a long list", () => {
  const cases: [name: string, state: () => EditorState, command: "toggleList" | "outdent", check: (state: EditorState) => void][] = [
    ["toggleList off a top-level list", () => topLevel(ITEMS), "toggleList", (state) => expect(state.doc.blocks.map((b) => b.type)).toEqual(Array(ITEMS).fill("paragraph"))],
    ["Shift-Tab over a top-level list", () => topLevel(ITEMS), "outdent", (state) => expect(state.doc.blocks.length).toBe(ITEMS)],
    ["toggleList off a nested list", () => nested(ITEMS), "toggleList", (state) => expect(state.doc.blocks[0]!.children!.length).toBe(ITEMS + 1)],
    ["Shift-Tab over a nested list", () => nested(ITEMS), "outdent", (state) => expect(state.doc.blocks[0]!.children!.length).toBe(ITEMS + 1)],
  ];
  for (const [name, stateOf, command, check] of cases) {
    it(`${name} of ${ITEMS} items runs within the time budget`, () => {
      const state = stateOf();
      const run = () => must(runCommand(state, command, command === "toggleList" ? { type: "bullet_list" } : undefined, user)).state;
      check(run());
      const { ms } = timeFastest(run);
      expect(ms).toBeLessThan(timeBudgetMs());
    });
  }
});
