// Undo with many steps that nothing is left of: a press goes past them, but not for longer than a press may take (#1287).
// undo-empty-steps-growth.test.ts has the cases with 5,000 edits since.
import { expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { createEditor } from "../src/index.ts";
import { withEmptySteps } from "./support/empty-steps.ts";

it.each([
  { kind: "bold", steps: 150, edits: 0, lines: 0, presses: 1, end: "Eggs" },
  { kind: "typing", steps: 150, edits: 0, lines: 0, presses: 1, end: "Eggs" },
  { kind: "typing", steps: 150, edits: 0, lines: 20_000, presses: 1, end: "Eggs" },
  { kind: "bold", steps: 150, edits: 0, lines: 20_000, presses: 1, end: "Eggs" },
  // Only the last 200 steps can be undone at all.
  { kind: "bold", steps: 10_000, edits: 0, lines: 0, presses: 2, end: "Eggs!" },
  { kind: "bold", steps: 20, edits: 500, lines: 0, presses: 1, end: "Eggs" },
  { kind: "typing", steps: 20, edits: 500, lines: 0, presses: 1, end: "Eggs" },
] as const)("gets past $steps empty steps of $kind with $edits edits since and $lines more lines, in $presses presses at most", ({ kind, steps, edits, lines, presses, end }) => {
  const editor = withEmptySteps(createEditor, kind, steps, edits, lines);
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
