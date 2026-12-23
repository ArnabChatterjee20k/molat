import { isTextRun } from "@molat/engine";
import type { Attrs, Inline, JsonValue, Mark } from "@molat/engine";

/** The `extra` fields of a block, inline or mark: kept and passed on unchanged, never interpreted. */
export type Extra = { readonly [key: string]: JsonValue };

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

/** Identifies a mark by type, attrs and extra. */
export function markKey(mark: Mark): string {
  let key = markKeys.get(mark);
  if (key === undefined) {
    key = mark.attrs && Object.keys(mark.attrs).length ? `${mark.type} ${stableJson(mark.attrs)}` : mark.type;
    if (hasAttrs(mark.extra)) key += `\u0000${stableJson(mark.extra)}`;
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

/** Whether two `extra` values are equal (missing and `{}` are). */
export function sameExtra(a: Extra | undefined, b: Extra | undefined): boolean {
  return a === b || stableJson(hasAttrs(a) ? a : {}) === stableJson(hasAttrs(b) ? b : {});
}

/** The inline with `extra` set, or without it when `extra` is empty. */
export function withExtra<T extends Inline | Mark>(item: T, extra: Extra | undefined): T {
  return hasAttrs(extra) ? { ...item, extra } : item;
}

/** A run's marks without duplicates, and their keys sorted, for comparing mark sets. */
interface MarkSet {
  marks: Mark[];
  keys: string[];
}

const noMarks: MarkSet = { marks: [], keys: [] };

/** The sets of the marks arrays readers made. They never change one, so its set is worked out once, however many blocks it is on. */
const readMarkSets = new WeakMap<readonly Mark[], MarkSet>();

/** `normalizeInlines` for inlines a reader made. */
export function normalizeReadInlines(inlines: readonly Inline[]): Inline[] {
  return normalizeInlines(inlines, readMarkSets);
}

/**
 * Merges adjacent text runs with the same marks and drops empty runs and duplicate marks.
 *
 * Runs that share one marks array (as readers give every run under the same open tags) are keyed
 * and sorted once, so many short runs under many marks cost time linear in the input.
 */
export function normalizeInlines(inlines: readonly Inline[], known?: WeakMap<readonly Mark[], MarkSet>): Inline[] {
  const result: Inline[] = [];
  let sets: Pick<WeakMap<readonly Mark[], MarkSet>, "get" | "set"> | undefined = known;
  const markSetOf = (marks: readonly Mark[] | undefined): MarkSet => {
    if (!marks || marks.length === 0) return noMarks;
    sets ??= new Map();
    let set = sets.get(marks);
    if (!set) {
      const unique = uniqueMarks(marks);
      set = { marks: unique, keys: unique.map(markKey).sort() };
      sets.set(marks, set);
      sets.set(unique, set);
    }
    return set;
  };
  let lastSet: MarkSet = noMarks;
  for (const inline of inlines) {
    const set = markSetOf(inline.marks);
    if (isTextRun(inline)) {
      if (inline.text === "") continue;
      const last = result[result.length - 1];
      if (last && isTextRun(last) && sameKeys(lastSet.keys, set.keys) && sameExtra(last.extra, inline.extra)) {
        result[result.length - 1] = withExtra(withMarks({ text: last.text + inline.text }, last.marks), last.extra);
        continue;
      }
      result.push(withExtra(withMarks({ text: inline.text }, set.marks), inline.extra));
    } else {
      result.push(withExtra(withMarks({ type: inline.type, ...(hasAttrs(inline.attrs) ? { attrs: inline.attrs } : {}) }, set.marks), inline.extra));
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

/** Plain Mark object without empty attrs or extra. */
export function mark(type: string, attrs?: Attrs, extra?: Extra): Mark {
  return withExtra(hasAttrs(attrs) ? { type, attrs } : { type }, extra);
}

/**
 * While reading, the `extra` of a text run travels as a stand-in mark, so it follows the same open
 * tags as marks do; withRunExtras turns it back into `extra`. Its type only keeps its markKey apart
 * from real marks.
 */
const runExtraType = "\u0000run-extra";
// Stand-ins are told apart by identity, so a real mark of any type, "" included, is never taken for one.
const runExtraMarks = new WeakSet<Mark>();

/** The stand-in mark for a text run's `extra`, read from `<span data-extra>`. */
export function runExtraMark(extra: Extra): Mark {
  const standIn: Mark = { type: runExtraType, extra };
  runExtraMarks.add(standIn);
  return standIn;
}

const isRunExtraMark = (m: Mark): boolean => runExtraMarks.has(m);

/** Marks without their stand-ins, and the `extra` the last of those holds. */
interface RunMarks {
  readonly marks: readonly Mark[];
  readonly extra: Extra | undefined;
}

/** Each marks array a reader made, looked at once. */
const runMarks = new WeakMap<readonly Mark[], RunMarks>();

function runMarksOf(marks: readonly Mark[]): RunMarks {
  let known = runMarks.get(marks);
  if (!known) {
    const standIn = marks.findLast(isRunExtraMark);
    known = standIn ? { marks: marks.filter((m) => !isRunExtraMark(m)), extra: standIn.extra } : { marks, extra: undefined };
    runMarks.set(marks, known);
  }
  return known;
}

/** The inlines a reader made, with each run-extra stand-in mark turned into the run's `extra` (atoms drop it). */
export function withRunExtras(inlines: readonly Inline[]): Inline[] {
  return inlines.map((inline) => {
    if (!inline.marks) return inline;
    const { marks, extra } = runMarksOf(inline.marks);
    if (marks === inline.marks) return inline;
    const { marks: _all, ...rest } = inline;
    const kept = withMarks(rest as Inline, marks);
    return isTextRun(inline) ? withExtra(kept, extra) : kept;
  });
}

/** A heading's level; one without `level` is level 1, the default of the default schema, which the readers leave out. */
export function headingLevelOf(attrs: { readonly level?: unknown } | undefined): unknown {
  return attrs?.level ?? 1;
}
