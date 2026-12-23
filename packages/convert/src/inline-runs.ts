// Runs of text as read from a file, joined where nothing sets them apart.
import { isTextRun } from "@molat/engine";
import type { Inline, Mark, TextRun } from "@molat/engine";

/** Mark by mark; review marks of neighbouring runs are usually the same objects, so most compare by reference. */
export function sameMarks(a: readonly Mark[] | undefined, b: readonly Mark[] | undefined): boolean {
  if (a === b) return true;
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every((mark, index) => isSameMark(mark, right[index]!));
}

/** Attribute by attribute: a file can use one long link on many runs, and that is the same string each time. */
function isSameMark(a: Mark, b: Mark): boolean {
  if (a === b) return true;
  const left = Object.entries(a.attrs ?? {});
  const right = new Map(Object.entries(b.attrs ?? {}));
  if (a.type !== b.type || left.length !== right.size) return false;
  return left.every(([name, value]) => value === right.get(name) || (typeof value === "object" && JSON.stringify(value) === JSON.stringify(right.get(name))));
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
