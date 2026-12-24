// An editor with undo steps that nothing is left of, for the tests of how long a press takes to get past them (#1287).
import { expect } from "vitest";
import type { Actor, createEditor, Operation } from "../../src/index.ts";

const ben: Actor = { kind: "user", id: "ben" };

/** An editor in which Ann typed "!" after "Eggs", and then took `steps` steps that Ben left nothing of. Ben typed and deleted letters in the same line `edits` times since. `lines` more lines follow. */
export function withEmptySteps(create: typeof createEditor, kind: "bold" | "typing", steps: number, edits: number, lines: number) {
  let time = 0;
  const line = (id: string, text: string) => ({ id, type: "paragraph", content: [{ text }] });
  const editor = create({ doc: { blocks: [line("a", "Eggs"), line("b", "Milk"), ...Array.from({ length: lines }, (_, i) => line(`more${i}`, "Bread"))] }, now: () => (time += 5000) });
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
