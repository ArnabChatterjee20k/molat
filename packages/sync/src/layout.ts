// How a Molat document is stored in a Y.Doc. LAYOUT.md describes the same thing for humans.
import * as Y from "yjs";
import type { Attrs, Block, BlockId, Inline, InlineAtom, JsonValue, Mark, SchemaSpec, TextRun } from "@molat/engine";

/** Name of the top-level Y.Map holding every block by id. */
export const blocksKey = "blocks";

export type BlockKind = "text" | "container" | "atom";

/** One block's entry in the Y.Doc. Keys of the block's Y.Map. */
export const field = {
  type: "type",
  attrs: "attrs",
  kind: "kind",
  parent: "parent",
  order: "order",
  content: "content",
} as const;

export function blocksOf(ydoc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return ydoc.getMap(blocksKey);
}

export function kindOf(block: Block): BlockKind {
  if (block.content !== undefined) return "text";
  if (block.children !== undefined) return "container";
  return "atom";
}

export function readKind(entry: Y.Map<unknown>): BlockKind {
  const kind = entry.get(field.kind);
  return kind === "text" || kind === "container" ? kind : "atom";
}

export function readType(entry: Y.Map<unknown>): string {
  const type = entry.get(field.type);
  return typeof type === "string" ? type : "";
}

/** A block's attrs, or undefined when it has none. */
export function readAttrs(entry: Y.Map<unknown>): Attrs | undefined {
  const attrs = entry.get(field.attrs);
  if (attrs === null || typeof attrs !== "object" || Array.isArray(attrs)) return undefined;
  return Object.keys(attrs).length > 0 ? (attrs as Attrs) : undefined;
}

export function readParent(entry: Y.Map<unknown>): BlockId | null {
  const parent = entry.get(field.parent);
  return typeof parent === "string" ? parent : null;
}

export function readOrder(entry: Y.Map<unknown>): string {
  const order = entry.get(field.order);
  return typeof order === "string" ? order : "";
}

export function contentOf(entry: Y.Map<unknown>): Y.Text | undefined {
  const content = entry.get(field.content);
  return content instanceof Y.Text ? content : undefined;
}

/** Type and attrs are always written together, so concurrent changes keep a matching pair. */
export function writeTypeAndAttrs(entry: Y.Map<unknown>, type: string, attrs: Attrs | undefined): void {
  entry.set(field.type, type);
  entry.set(field.attrs, { ...(attrs ?? {}) });
}

/** Parent and order are always written together, so concurrent moves keep a matching pair. */
export function writePosition(entry: Y.Map<unknown>, parent: BlockId | null, order: string): void {
  entry.set(field.parent, parent);
  entry.set(field.order, order);
}

/** A new block entry (without its children, which are entries of their own). */
export function createEntry(block: Block, parent: BlockId | null, order: string, marks: MarkEncoding): Y.Map<unknown> {
  const entry = new Y.Map<unknown>();
  writeTypeAndAttrs(entry, block.type, block.attrs);
  entry.set(field.kind, kindOf(block));
  writePosition(entry, parent, order);
  if (block.content !== undefined) {
    const text = new Y.Text();
    // A Y.Text must be edited after it is part of a document; prelim content is applied on integration.
    text.applyDelta(inlinesToDelta(block.content, marks));
    entry.set(field.content, text);
  }
  return entry;
}

// ---- Marks ----------------------------------------------------------------------------------

/**
 * Marks are Y.Text formatting attributes. The attribute key is the mark type, so a second
 * mark of that type replaces the first. Types whose spec allows overlap (e.g. comments) get
 * one key per attrs value, `type` + separator + canonical JSON of the attrs, so they stack.
 */
export interface MarkEncoding {
  readonly overlapping: ReadonlySet<string>;
  /** For each mark type, the types it cannot share text with (its `excludes`, and types that exclude it). */
  readonly conflicts: ReadonlyMap<string, ReadonlySet<string>>;
  /** Each mark type's own `excludes`. */
  readonly excludes: ReadonlyMap<string, ReadonlySet<string>>;
}

const noMarkRules: MarkEncoding = { overlapping: new Set(), conflicts: new Map(), excludes: new Map() };

const overlapSeparator = "\u001f";

export function markEncodingFor(schema: SchemaSpec | undefined): MarkEncoding {
  const overlapping = new Set<string>();
  const conflicts = new Map<string, Set<string>>();
  const excludes = new Map<string, Set<string>>();
  const conflict = (a: string, b: string): void => {
    let set = conflicts.get(a);
    if (set === undefined) conflicts.set(a, (set = new Set()));
    set.add(b);
  };
  for (const [type, spec] of Object.entries(schema?.marks ?? {})) {
    if (spec.allowsOverlap) overlapping.add(type);
    excludes.set(type, new Set(spec.excludes ?? []));
    for (const excluded of spec.excludes ?? []) {
      if (excluded === type) continue;
      conflict(type, excluded);
      conflict(excluded, type);
    }
  }
  return { overlapping, conflicts, excludes };
}

export function markKey(mark: Mark, marks: MarkEncoding): string {
  return marks.overlapping.has(mark.type) ? mark.type + overlapSeparator + canonicalJson(mark.attrs ?? {}) : mark.type;
}

function markValue(mark: Mark): JsonValue {
  return mark.attrs !== undefined && Object.keys(mark.attrs).length > 0 ? (mark.attrs as JsonValue) : true;
}

/** The mark type a formatting key stands for. */
export function markTypeOfKey(key: string): string {
  const at = key.indexOf(overlapSeparator);
  return at === -1 ? key : key.slice(0, at);
}

export function markFromAttribute(key: string, value: unknown): Mark {
  const type = markTypeOfKey(key);
  if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0) {
    return { type, attrs: value as Attrs };
  }
  return { type };
}

export function marksToAttributes(marks: readonly Mark[] | undefined, encoding: MarkEncoding): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  for (const mark of marks ?? []) attributes[markKey(mark, encoding)] = markValue(mark);
  return attributes;
}

/**
 * The marks text shows for a set of formatting attributes. Concurrent edits can store two marks
 * that exclude each other (bold added while code was added); only one is shown, the same one on
 * every replica: the mark whose spec excludes the other, or on a tie the smaller type name.
 */
export function attributesToMarks(attributes: Record<string, unknown> | undefined, encoding: MarkEncoding = noMarkRules): Mark[] {
  const marks: Mark[] = [];
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value === null || value === undefined) continue;
    marks.push(markFromAttribute(key, value));
  }
  if (encoding.conflicts.size === 0) return marks.sort(compareMarks);
  const shown = marks.filter((mark) => !marks.some((other) => beats(other.type, mark.type, encoding)));
  return shown.sort(compareMarks);
}

/** Whether a mark of type `a` hides a mark of type `b` on the same text. */
function beats(a: string, b: string, encoding: MarkEncoding): boolean {
  if (a === b || !encoding.conflicts.get(a)?.has(b)) return false;
  const aExcludesB = encoding.excludes.get(a)?.has(b) === true;
  const bExcludesA = encoding.excludes.get(b)?.has(a) === true;
  return aExcludesB === bExcludesA ? a < b : aExcludesB;
}

export function compareMarks(a: Mark, b: Mark): number {
  if (a.type !== b.type) return a.type < b.type ? -1 : 1;
  const left = canonicalJson(a.attrs ?? {});
  const right = canonicalJson(b.attrs ?? {});
  return left < right ? -1 : left > right ? 1 : 0;
}

// ---- Inlines ---------------------------------------------------------------------------------

/** One entry of a Y.Text delta. */
export interface DeltaInsert {
  insert: string | object;
  attributes?: Record<string, unknown>;
}

/** An inline atom is stored as a Y.Text embed: `{ type, attrs? }`. */
export function atomToEmbed(atom: InlineAtom): Record<string, unknown> {
  return atom.attrs !== undefined && Object.keys(atom.attrs).length > 0 ? { type: atom.type, attrs: atom.attrs } : { type: atom.type };
}

export function embedToAtom(embed: object, marks: Mark[]): InlineAtom {
  const { type, attrs } = embed as { type?: unknown; attrs?: unknown };
  const atom: { type: string; attrs?: Attrs; marks?: Mark[] } = { type: typeof type === "string" ? type : "" };
  if (attrs !== null && typeof attrs === "object" && Object.keys(attrs).length > 0) atom.attrs = attrs as Attrs;
  if (marks.length > 0) atom.marks = marks;
  return atom;
}

export function inlinesToDelta(inlines: readonly Inline[], encoding: MarkEncoding): DeltaInsert[] {
  const delta: DeltaInsert[] = [];
  for (const inline of inlines) {
    const attributes = marksToAttributes(inline.marks, encoding);
    if (isText(inline)) {
      if (inline.text.length > 0) delta.push({ insert: inline.text, attributes });
    } else {
      delta.push({ insert: atomToEmbed(inline), attributes });
    }
  }
  return delta;
}

export function deltaToInlines(delta: readonly DeltaInsert[], encoding: MarkEncoding = noMarkRules): Inline[] {
  const inlines: Inline[] = [];
  for (const { insert, attributes } of delta) {
    const marks = attributesToMarks(attributes, encoding);
    if (typeof insert === "string") {
      if (insert.length === 0) continue;
      inlines.push(marks.length > 0 ? { text: insert, marks } : { text: insert });
    } else {
      inlines.push(embedToAtom(insert, marks));
    }
  }
  return inlines;
}

export function readInlines(text: Y.Text, encoding: MarkEncoding = noMarkRules): Inline[] {
  return deltaToInlines(text.toDelta() as DeltaInsert[], encoding);
}

/** Inline units in a Y.Text delta entry: string length, or 1 for an embed. */
export function deltaLength(insert: string | object): number {
  return typeof insert === "string" ? insert.length : 1;
}

/** A block as stored, without children. */
export function readShallowBlock(id: BlockId, entry: Y.Map<unknown>, encoding: MarkEncoding = noMarkRules): Block {
  const block: { id: BlockId; type: string; attrs?: Attrs; content?: Inline[]; children?: Block[] } = { id, type: readType(entry) };
  const attrs = readAttrs(entry);
  if (attrs !== undefined) block.attrs = attrs;
  const kind = readKind(entry);
  if (kind === "text") block.content = readInlines(contentOf(entry) ?? new Y.Text(), encoding);
  if (kind === "container") block.children = [];
  return block;
}

function isText(inline: Inline): inline is TextRun {
  return typeof (inline as TextRun).text === "string";
}

/** JSON with object keys sorted, so equal values give equal strings. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
}
