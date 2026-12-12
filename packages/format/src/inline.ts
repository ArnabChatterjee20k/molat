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

/** Each mark's key, computed once per mark object (marks are never changed after they're made). */
const markKeys = new WeakMap<Mark, string>();

/** Identifies a mark by type and attrs. */
export function markKey(mark: Mark): string {
  let key = markKeys.get(mark);
  if (key === undefined) {
    key = mark.attrs && Object.keys(mark.attrs).length ? `${mark.type} ${stableJson(mark.attrs)}` : mark.type;
    markKeys.set(mark, key);
  }
  return key;
}

export function sameMarkSet(a: readonly Mark[] | undefined, b: readonly Mark[] | undefined): boolean {
  const left = (a ?? []).map(markKey).sort();
  const right = (b ?? []).map(markKey).sort();
  return left.length === right.length && left.every((key, i) => key === right[i]);
}

export function hasAttrs(attrs: Attrs | undefined): attrs is Attrs {
  return !!attrs && Object.keys(attrs).length > 0;
}

/** A run's marks without duplicates, and their keys sorted, for comparing mark sets. */
interface MarkSet {
  marks: Mark[];
  keys: string[];
}

const noMarks: MarkSet = { marks: [], keys: [] };

/**
 * Merges adjacent text runs with the same marks and drops empty runs and duplicate marks.
 *
 * Runs that share one marks array (as readers give every run under the same open tags) are keyed
 * and sorted once, so many short runs under many marks cost time linear in the input.
 */
export function normalizeInlines(inlines: readonly Inline[]): Inline[] {
  const result: Inline[] = [];
  const sets = new Map<readonly Mark[], MarkSet>();
  const markSetOf = (marks: readonly Mark[] | undefined): MarkSet => {
    if (!marks || marks.length === 0) return noMarks;
    let set = sets.get(marks);
    if (!set) {
      const unique = uniqueMarks(marks);
      set = { marks: unique, keys: unique.map(markKey).sort() };
      sets.set(marks, set);
    }
    return set;
  };
  let lastSet: MarkSet = noMarks;
  for (const inline of inlines) {
    const set = markSetOf(inline.marks);
    if (isTextRun(inline)) {
      if (inline.text === "") continue;
      const last = result[result.length - 1];
      if (last && isTextRun(last) && sameKeys(lastSet.keys, set.keys)) {
        result[result.length - 1] = withMarks({ text: last.text + inline.text }, last.marks);
        continue;
      }
      result.push(withMarks({ text: inline.text }, set.marks));
    } else {
      result.push(withMarks({ type: inline.type, ...(hasAttrs(inline.attrs) ? { attrs: inline.attrs } : {}) }, set.marks));
    }
    lastSet = set;
  }
  return result;
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  return left === right || (left.length === right.length && left.every((key, i) => key === right[i]));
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
