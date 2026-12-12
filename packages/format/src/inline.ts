import { isTextRun } from "@molat/engine";
import type { Attrs, Inline, Mark } from "@molat/engine";

/** A stable string for a JSON value, with object keys sorted, so equal values give equal keys. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Identifies a mark by type and attrs. */
export function markKey(mark: Mark): string {
  return mark.attrs && Object.keys(mark.attrs).length ? `${mark.type} ${stableJson(mark.attrs)}` : mark.type;
}

export function sameMarkSet(a: readonly Mark[] | undefined, b: readonly Mark[] | undefined): boolean {
  const left = (a ?? []).map(markKey).sort();
  const right = (b ?? []).map(markKey).sort();
  return left.length === right.length && left.every((key, i) => key === right[i]);
}

export function hasAttrs(attrs: Attrs | undefined): attrs is Attrs {
  return !!attrs && Object.keys(attrs).length > 0;
}

/** Merges adjacent text runs with the same marks and drops empty runs and duplicate marks. */
export function normalizeInlines(inlines: readonly Inline[]): Inline[] {
  const result: Inline[] = [];
  for (const inline of inlines) {
    const marks = uniqueMarks(inline.marks);
    if (isTextRun(inline)) {
      if (inline.text === "") continue;
      const last = result[result.length - 1];
      if (last && isTextRun(last) && sameMarkSet(last.marks, marks)) {
        result[result.length - 1] = withMarks({ text: last.text + inline.text }, last.marks);
        continue;
      }
      result.push(withMarks({ text: inline.text }, marks));
    } else {
      result.push(withMarks({ type: inline.type, ...(hasAttrs(inline.attrs) ? { attrs: inline.attrs } : {}) }, marks));
    }
  }
  return result;
}

export function uniqueMarks(marks: readonly Mark[] | undefined): Mark[] {
  const seen = new Set<string>();
  return (marks ?? []).filter((mark) => {
    const key = markKey(mark);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function withMarks<T extends Inline>(inline: T, marks: readonly Mark[] | undefined): T {
  return marks && marks.length ? { ...inline, marks } : inline;
}

/** Plain Mark object without empty attrs. */
export function mark(type: string, attrs?: Attrs): Mark {
  return hasAttrs(attrs) ? { type, attrs } : { type };
}
