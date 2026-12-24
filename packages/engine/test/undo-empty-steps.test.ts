// Undo with many steps that nothing is left of: a press goes past them, but not for longer than a press may take (#1287).
import { expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { createEditor, type Actor, type Operation } from "../src/index.ts";

const ben: Actor = { kind: "user", id: "ben" };

/** An editor in which Ann typed "!" after "Eggs", and then took `steps` steps that Ben left nothing of. Ben typed and deleted letters in the same line `edits` times since. `lines` more lines follow. */
function open(kind: "bold" | "typing", steps: number, edits: number, lines: number) {
  let time = 0;
  const line = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });
  const editor = createEditor({ doc: { blocks: [line("a", "Eggs"), line("b", "Milk"), ...Array.from({ length: lines }, (_, i) => line(`more${i}`, "Bread"))] }, now: () => (time += 5000) });
  const apply = (who: Actor, op: Operation) => void expect(editor.apply({ ops: [op], actor: who }).ok).toBe(true);
  const put = (who: Actor, blockId: string, offset: number, text: string) => apply(who, { type: "insert_inline", blockId, offset, inlines: [{ text }] });
  const take = (offset: number) => apply(ben, { type: "remove_inline", blockId: "b", offset, length: 1 });
  put(editor.actor, "a", 4, "!");
  for (let i = 0; i < steps; i++) {
    put(kind === "typing" ? editor.actor : ben, "b", 4, "x");
    if (kind === "bold") apply(editor.actor, { type: "add_mark", blockId: "b", from: 4, to: 5, mark: { type: "bold" } });
    take(4);
  }
  for (let i = 0; i < edits; i++) {
    put(ben, "b", 0, "y");
    take(0);
  }
  return editor;
}

it.each([
  { kind: "bold", steps: 150, edits: 0, lines: 0, presses: 1, end: "Eggs" },
  { kind: "typing", steps: 150, edits: 0, lines: 0, presses: 1, end: "Eggs" },
  { kind: "typing", steps: 150, edits: 0, lines: 20_000, presses: 1, end: "Eggs" },
  { kind: "bold", steps: 150, edits: 0, lines: 20_000, presses: 1, end: "Eggs" },
  // Only the last 200 steps can be undone at all.
  { kind: "bold", steps: 10_000, edits: 0, lines: 0, presses: 2, end: "Eggs!" },
  { kind: "bold", steps: 20, edits: 5_000, lines: 0, presses: 10, end: "Eggs" },
  { kind: "typing", steps: 20, edits: 5_000, lines: 0, presses: 10, end: "Eggs" },
] as const)("gets past $steps empty steps of $kind with $edits edits since and $lines more lines, in $presses presses at most", ({ kind, steps, edits, lines, presses, end }) => {
  const editor = open(kind, steps, edits, lines);
  let pressed = 0;
  let slowest = 0;
  while (editor.can("undo")) {
    const began = performance.now();
    editor.run("undo");
    slowest = Math.max(slowest, performance.now() - began);
    pressed++;
  }
  expect(pressed).toBeLessThanOrEqual(presses);
  expect(editor.doc.blocks[0]!.content).toEqual([{ text: end }]);
  expect(slowest).toBeLessThan(timeBudgetMs());
}, 60_000);
