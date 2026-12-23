// Runs of text as read from a file, joined where nothing sets them apart.
import { isTextRun } from "@molat/engine";
import type { Inline, Mark, TextRun } from "@molat/engine";

/** Mark by mark; review marks of neighbouring runs are usually the same objects, so most compare by reference. */
function sameMarks(a: readonly Mark[] | undefined, b: readonly Mark[] | undefined): boolean {
  if (a === b) return true;
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every((mark, index) => mark === right[index] || JSON.stringify(mark) === JSON.stringify(right[index]));
}

/** Merges neighbouring runs with the same marks and drops empty ones. */
export function normalizeInlines(content: readonly Inline[]): Inline[] {
  const result: Inline[] = [];
  for (const inline of content) {
    if (isTextRun(inline)) {
      if (!inline.text) continue;
      const last = result[result.length - 1];
      if (last && isTextRun(last) && sameMarks(last.marks, inline.marks)) {
        result[result.length - 1] = { ...last, text: last.text + inline.text } satisfies TextRun;
        continue;
      }
    }
    result.push(inline);
  }
  return result;
}
