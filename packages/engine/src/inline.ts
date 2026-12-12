import { attrsEqual, canonicalJson } from "./json.ts";
import { isTextRun } from "./model.ts";
import type { Attrs, Inline, InlineAtom, Mark, TextRun } from "./model.ts";
import type { MarkSpan } from "./operation.ts";

// Inline content helpers. Canonical content: no empty text runs, adjacent runs with equal
// marks merged, marks sorted by type then attrs with no duplicates, empty attrs and marks omitted.

export function inlineLength(inline: Inline): number {
  return isTextRun(inline) ? inline.text.length : 1;
}

export function contentLength(content: readonly Inline[]): number {
  let length = 0;
  for (const inline of content) length += inlineLength(inline);
  return length;
}

export function markEqual(a: Mark, b: Mark): boolean {
  return a.type === b.type && attrsEqual(a.attrs, b.attrs) && attrsEqual(a.extra, b.extra);
}

export function marksEqual(a: readonly Mark[] | undefined, b: readonly Mark[] | undefined): boolean {
  const aLength = a?.length ?? 0;
  if (aLength !== (b?.length ?? 0)) return false;
  for (let i = 0; i < aLength; i++) if (!markEqual(a![i]!, b![i]!)) return false;
  return true;
}

function hasAttrs(attrs: Attrs | undefined): attrs is Attrs {
  return typeof attrs === "object" && attrs !== null && Object.keys(attrs).length > 0;
}

/** Whether `attrs` or `extra` is present but empty (canonical form leaves it out). */
function isEmptyPresent(value: Attrs | undefined): boolean {
  return value !== undefined && !hasAttrs(value);
}

/** Whether an object has only the given keys (anything else is dropped by normalization). */
function hasOnlyKeys(value: object, keys: readonly string[]): boolean {
  for (const key in value) if (!keys.includes(key)) return false;
  return true;
}

const MARK_KEYS = ["type", "attrs", "extra"];

function canonicalMark(mark: Mark): Mark {
  if (!isEmptyPresent(mark.attrs) && !isEmptyPresent(mark.extra) && hasOnlyKeys(mark, MARK_KEYS)) return mark;
  return { type: mark.type, ...(hasAttrs(mark.attrs) ? { attrs: mark.attrs } : {}), ...(hasAttrs(mark.extra) ? { extra: mark.extra } : {}) };
}

/** A key that is equal for equal marks: type, attrs and extra. */
export function markKey(mark: Mark): string {
  return mark.type + "\u0000" + canonicalJson(mark.attrs ?? {}) + (hasAttrs(mark.extra) ? "\u0000" + canonicalJson(mark.extra) : "");
}

function compareMarks(a: Mark, b: Mark): number {
  if (a.type !== b.type) return a.type < b.type ? -1 : 1;
  const aKey = markKey(a);
  const bKey = markKey(b);
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
}

function isCanonicalMarkList(marks: readonly Mark[]): boolean {
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i]!;
    if (isEmptyPresent(mark.attrs) || isEmptyPresent(mark.extra) || !hasOnlyKeys(mark, MARK_KEYS)) return false;
    if (i > 0 && compareMarks(marks[i - 1]!, mark) >= 0) return false;
  }
  return true;
}

/** Sorted, de-duplicated marks, or undefined when there are none. */
export function canonicalMarks(marks: readonly Mark[] | undefined): readonly Mark[] | undefined {
  if (marks === undefined || marks.length === 0) return undefined;
  if (isCanonicalMarkList(marks)) return marks;
  const sorted = marks.map(canonicalMark).sort(compareMarks);
  const out: Mark[] = [];
  for (const mark of sorted) if (out.length === 0 || compareMarks(out[out.length - 1]!, mark) !== 0) out.push(mark);
  return out;
}

/** The same inline with other marks (canonicalized). */
export function withMarks(inline: Inline, marks: readonly Mark[] | undefined): Inline {
  const canonical = canonicalMarks(marks);
  const extra = hasAttrs(inline.extra) ? { extra: inline.extra } : {};
  if (isTextRun(inline)) return canonical ? { text: inline.text, marks: canonical, ...extra } : { text: inline.text, ...extra };
  const atom: { type: string; attrs?: Attrs; marks?: readonly Mark[]; extra?: Attrs } = { type: inline.type };
  if (hasAttrs(inline.attrs)) atom.attrs = inline.attrs;
  if (canonical) atom.marks = canonical;
  if (hasAttrs(inline.extra)) atom.extra = inline.extra;
  return atom;
}

function isCanonicalInline(inline: Inline): boolean {
  if (inline.marks !== undefined && (inline.marks.length === 0 || !isCanonicalMarkList(inline.marks))) return false;
  if (!isTextRun(inline) && isEmptyPresent(inline.attrs)) return false;
  if (isEmptyPresent(inline.extra)) return false;
  return hasOnlyKeys(inline, isTextRun(inline) ? ["text", "marks", "extra"] : ["type", "attrs", "marks", "extra"]);
}

/** Canonical content. Returns the same array when it already is canonical. */
export function normalizeContent(content: readonly Inline[]): readonly Inline[] {
  let out: Inline[] | null = null;
  for (let i = 0; i < content.length; i++) {
    const raw = content[i]!;
    const inline = isCanonicalInline(raw) ? raw : withMarks(raw, raw.marks);
    const previous = out ? out[out.length - 1] : i > 0 ? content[i - 1] : undefined;
    const isEmptyText = isTextRun(inline) && inline.text.length === 0;
    const joinsPrevious = !isEmptyText && isTextRun(inline) && previous !== undefined && isTextRun(previous) && marksEqual(previous.marks, inline.marks) && attrsEqual(previous.extra, inline.extra);
    if (out === null && inline === raw && !isEmptyText && !joinsPrevious) continue;
    if (out === null) out = content.slice(0, i) as Inline[];
    if (isEmptyText) continue;
    if (joinsPrevious) {
      const prev = previous as TextRun;
      out[out.length - 1] = withMarks({ ...prev, text: prev.text + (inline as TextRun).text }, prev.marks);
      continue;
    }
    out.push(inline);
  }
  return out ?? content;
}

/** The inlines covering [from, to); text runs are cut at the edges. Not normalized. */
export function sliceContent(content: readonly Inline[], from: number, to: number): Inline[] {
  const out: Inline[] = [];
  if (from >= to) return out;
  let pos = 0;
  for (const inline of content) {
    const length = inlineLength(inline);
    const start = pos;
    const end = pos + length;
    pos = end;
    if (end <= from) continue;
    if (start >= to) break;
    if (isTextRun(inline)) {
      const cutStart = Math.max(from, start) - start;
      const cutEnd = Math.min(to, end) - start;
      out.push(cutStart === 0 && cutEnd === length ? inline : withMarks({ ...inline, text: inline.text.slice(cutStart, cutEnd) }, inline.marks));
    } else {
      out.push(inline);
    }
  }
  return out;
}

export function insertContent(content: readonly Inline[], offset: number, inlines: readonly Inline[]): readonly Inline[] {
  const length = contentLength(content);
  return normalizeContent([...sliceContent(content, 0, offset), ...inlines, ...sliceContent(content, offset, length)]);
}

export function removeContent(content: readonly Inline[], from: number, to: number): readonly Inline[] {
  const length = contentLength(content);
  return normalizeContent([...sliceContent(content, 0, from), ...sliceContent(content, to, length)]);
}

/** Replaces the marks of every inline in [from, to). */
export function mapMarks(content: readonly Inline[], from: number, to: number, change: (marks: readonly Mark[]) => readonly Mark[]): readonly Inline[] {
  if (from >= to) return content;
  const length = contentLength(content);
  const middle = sliceContent(content, from, to).map((inline) => withMarks(inline, change(inline.marks ?? [])));
  return normalizeContent([...sliceContent(content, 0, from), ...middle, ...sliceContent(content, to, length)]);
}

/** Every span in [from, to) where a mark matching `matches` is present, merged where contiguous. */
export function markSpans(content: readonly Inline[], from: number, to: number, matches: (mark: Mark) => boolean): MarkSpan[] {
  const spans: MarkSpan[] = [];
  const open = new Map<string, { from: number; to: number; mark: Mark }>();
  let pos = 0;
  for (const inline of content) {
    const start = pos;
    const end = pos + inlineLength(inline);
    pos = end;
    if (end <= from) continue;
    if (start >= to) break;
    const spanStart = Math.max(from, start);
    const spanEnd = Math.min(to, end);
    const seen = new Set<string>();
    for (const mark of inline.marks ?? []) {
      if (!matches(mark)) continue;
      const key = markKey(mark);
      seen.add(key);
      const current = open.get(key);
      if (current && current.to === spanStart) current.to = spanEnd;
      else {
        if (current) spans.push(current);
        open.set(key, { from: spanStart, to: spanEnd, mark });
      }
    }
    for (const [key, span] of open) {
      if (!seen.has(key)) {
        spans.push(span);
        open.delete(key);
      }
    }
  }
  spans.push(...open.values());
  return spans.sort((a, b) => a.from - b.from || compareMarks(a.mark, b.mark));
}

/** The inline that covers [offset, offset + 1), if any. */
export function inlineAt(content: readonly Inline[], offset: number): Inline | undefined {
  let pos = 0;
  for (const inline of content) {
    const end = pos + inlineLength(inline);
    if (offset < end) return offset >= pos ? inline : undefined;
    pos = end;
  }
  return undefined;
}

/** Plain text of content; atoms become U+FFFC. */
export function contentText(content: readonly Inline[]): string {
  let text = "";
  for (const inline of content) text += isTextRun(inline) ? inline.text : "\uFFFC";
  return text;
}

export function isInlineAtom(inline: Inline): inline is InlineAtom {
  return !isTextRun(inline);
}
