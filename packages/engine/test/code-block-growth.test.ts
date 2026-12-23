// Counts the steps of turning a paragraph with many line breaks into code, in its own file because the
// counter has to load the engine itself (test-support/step-count.ts). The toolbar and the slash menu
// ask whether that is possible after every change, and one ask took seconds with 4,000 breaks (#782).
import { describe, expect, it } from "vitest";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";
import type { Actor, EditorState, Inline } from "../src/index.ts";

const { applyTransaction, canRunCommand, createState, runCommand, undo } = await loadCounted(async () => ({ ...(await import("../src/index.ts")), ...(await import("../src/commands.ts")) }));

const user: Actor = { kind: "user", id: "u1" };
const toCode = { type: "code_block" };

function withContent(content: readonly Inline[], offset: number): EditorState {
  return createState({ doc: { blocks: [{ id: "p", type: "paragraph", content }] }, selection: { kind: "text", anchor: { blockId: "p", offset }, head: { blockId: "p", offset } } });
}

const lines = (count: number) => withContent(Array.from({ length: count }, (_, i): Inline[] => [{ text: `line ${i}` }, { type: "hard_break" }]).flat(), 3);

describe("a paragraph with line breaks turned into code", () => {
  it("takes steps that grow linearly with the line breaks, asked and done", () => {
    const [small, large] = [lines(250), lines(2_000)];
    const asked = measureGrowth(() => expect(canRunCommand(small, "setBlockType", toCode, user)).toBe(true), () => expect(canRunCommand(large, "setBlockType", toCode, user)).toBe(true));
    expect(asked.ratio, asked.text).toBeLessThan(LINEAR_LIMIT);
    const done = measureGrowth(() => runCommand(small, "setBlockType", toCode, user), () => runCommand(large, "setBlockType", toCode, user));
    expect(done.ratio, done.text).toBeLessThan(LINEAR_LIMIT);
  });

  it("gives operations that make the same block one by one, and one undo takes them back", () => {
    const mention: Inline = { type: "mention", attrs: { id: "ann" } };
    const before = withContent([mention, { text: "a" }, { type: "hard_break" }, { type: "hard_break", marks: [{ type: "bold" }] }, { text: "b", marks: [{ type: "bold" }] }, { type: "from_elsewhere" }, mention, { text: "c" }, { type: "hard_break" }], 5);
    const result = runCommand(before, "setBlockType", toCode, user);
    if (!result.ok) throw new Error(result.error.message);
    const { state, transaction } = result.value;
    expect(state.doc.blocks).toEqual([{ id: "p", type: "code_block", content: [{ text: "a\n\nb" }, { type: "from_elsewhere" }, { text: "c\n" }] }]);
    // The caret stays after "b".
    expect(state.selection).toEqual({ kind: "text", anchor: { blockId: "p", offset: 4 }, head: { blockId: "p", offset: 4 } });
    const oneByOne = applyTransaction(before, { ops: transaction.ops, actor: user });
    expect(oneByOne.ok && oneByOne.value.state.doc).toEqual(state.doc);
    expect(oneByOne.ok && oneByOne.value.transaction.ops).toEqual(transaction.ops);
    const undone = undo(state, user);
    expect(undone.ok && undone.value.state.doc).toEqual(before.doc);
  });
});
