// Counts the work of the longest press of undo that goes past steps nothing is left of (test-support/step-count.ts).
// Each such step looks through everything logged after it, so a press stops after a number of looks (#1287).
// undo-empty-steps.test.ts times a press with 500 edits since; one with 5,000 may not take much more work.
import { expect, it } from "vitest";
import { countSteps, loadCounted } from "../../../test-support/step-count.ts";
import { withEmptySteps } from "./support/empty-steps.ts";

const { createEditor } = await loadCounted(() => import("../src/index.ts"));

/** Presses undo until nothing is left to undo: how often, the steps of the longest press, and what Ann's line says then. */
function pressAll(kind: "bold" | "typing", edits: number) {
  const editor = withEmptySteps(createEditor, kind, 20, edits, 0);
  const presses: number[] = [];
  while (editor.can("undo")) presses.push(countSteps(() => editor.run("undo")));
  return { count: presses.length, longest: Math.max(...presses), line: editor.doc.blocks[0]!.content };
}

it.each(["bold", "typing"] as const)("a press past empty steps of %s takes at most 3 times the work with 10 times the edits since, and 10 presses get past 20", (kind) => {
  const few = pressAll(kind, 500);
  const many = pressAll(kind, 5_000);
  expect(many.longest / few.longest, `${many.longest} steps in the longest press, ${few.longest} with 500 edits`).toBeLessThan(3);
  expect(many.count).toBeLessThanOrEqual(10);
  expect(many.line).toEqual([{ text: "Eggs" }]);
}, 60_000);
