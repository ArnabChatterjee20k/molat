// How a Molat document is stored in a Y.Doc. LAYOUT.md describes the same thing for humans.
import * as Y from "yjs";
import type { Attrs, Block, BlockId, Inline, InlineAtom, JsonValue, Mark, SchemaSpec, TextRun } from "@molat/engine";
import type { Segment } from "./segments.ts";

/** Name of the top-level Y.Map holding every block by id. */
export const blocksKey = "blocks";

/** Name of the top-level Y.Map of shared texts: each a Y.Text holding several text blocks' content as segments (see segments.ts). */
export const textsKey = "texts";

export type BlockKind = "text" | "container" | "atom";

/** One block's entry in the Y.Doc. Keys of the block's Y.Map. */
export const field = {
  type: "type",
  attrs: "attrs",
  kind: "kind",
  parent: "parent",
  order: "order",
  /** Text blocks only: the key of the shared text that holds the block's content. */
  text: "text",
  /** Text blocks only: the token of the boundary that starts the block's segment in that text. */
  boundary: "boundary",
} as const;

export function blocksOf(ydoc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return ydoc.getMap(blocksKey);
}

export function textsOf(ydoc: Y.Doc): Y.Map<Y.Text> {
  return ydoc.getMap(textsKey);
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

/**
 * How a block entry with no type is read. Honest writes always store one, but an out-of-order
 * update can delete the old type while the new one waits for an earlier update, and a broken
 * peer can delete it for good. The block then reads as the first type of its kind that its
 * stored parent allows (`topLevel` at the top level) and that allows every child whose type is
 * stored. With no such type it reads as the schema's first type of that kind (`defaultBlock` for
 * text) when no child has a stored type, or else as unknown (""), which the editor accepts. It depends on stored state and the schema alone, so readers
 * that never saw the block's type agree, and the result fits under its parent.
 */
export interface MissingTypes {
  readonly schema: SchemaSpec | undefined;
  /** For each kind, the type used when the parent allows none of that kind. Empty when the schema has none. */
  readonly anyOfKind: Readonly<Record<BlockKind, string>>;
}

export function missingTypesFor(schema: SchemaSpec | undefined): MissingTypes {
  const firstOf = (kind: BlockKind): string => {
    for (const [type, spec] of Object.entries(schema?.blocks ?? {})) if (spec.kind === kind) return type;
    return "";
  };
  const defaultBlock = schema === undefined ? undefined : specOf(schema, schema.defaultBlock);
  return {
    schema,
    anyOfKind: { text: defaultBlock?.kind === "text" ? schema!.defaultBlock : firstOf("text"), container: firstOf("container"), atom: firstOf("atom") },
  };
}

/** Whether the entry holds a type (otherwise readers infer one, see MissingTypes). */
export function hasStoredType(entry: Y.Map<unknown>): boolean {
  return typeof entry.get(field.type) === "string";
}

/**
 * Types already settled for blocks with no stored type, by id: inferred earlier in the same read,
 * or (in the binding) the last type seen for a shown block whose new type is waiting.
 */
export interface InferredTypes {
  get(id: BlockId): string | undefined;
  set(id: BlockId, type: string): void;
}

/**
 * The type and attrs of stored block `id`, or for an entry with no type the one MissingTypes
 * infers, without attrs. Walks up through parents that have no type either, and a parent cycle
 * stops the walk. `inferred` remembers the types inferred so far; pass one for every block read
 * from one unchanged Y.Doc state, so a chain of typeless blocks is walked once (linear overall).
 */
export function readTypeAndAttrs(
  id: BlockId,
  entries: Y.Map<Y.Map<unknown>>,
  missing: MissingTypes,
  inferred: InferredTypes = new Map(),
  childrenOf: (id: BlockId) => Iterable<BlockId> = () => [],
): { type: string; attrs: Attrs | undefined } {
  const entry = entries.get(id);
  if (entry === undefined) return { type: "", attrs: undefined };
  const stored = entry.get(field.type);
  if (typeof stored === "string") return { type: stored, attrs: readAttrs(entry) };
  const known = inferred.get(id);
  if (known !== undefined) return { type: known, attrs: undefined };
  const allowedUnder = (type: string): readonly string[] | undefined => (missing.schema === undefined ? undefined : specOf(missing.schema, type)?.children);
  const chain: { id: BlockId; entry: Y.Map<unknown> }[] = [{ id, entry }];
  const seen = new Set<BlockId>([id]);
  let allowed: readonly string[] | undefined;
  for (let current = entry; ; ) {
    const parent = readParent(current);
    if (parent === null) {
      allowed = missing.schema?.topLevel;
      break;
    }
    const parentEntry = entries.get(parent);
    if (parentEntry === undefined || seen.has(parent)) break;
    const parentType = parentEntry.get(field.type);
    const parentInferred = typeof parentType === "string" ? parentType : inferred.get(parent);
    if (parentInferred !== undefined) {
      allowed = allowedUnder(parentInferred);
      break;
    }
    seen.add(parent);
    chain.push({ id: parent, entry: parentEntry });
    current = parentEntry;
  }
  const schema = missing.schema;
  let type = "";
  for (let i = chain.length - 1; i >= 0; i--) {
    const { id: blockId, entry: blockEntry } = chain[i]!;
    const kind = readKind(blockEntry);
    // Children that have their type must fit under the inferred one.
    const childTypes = new Set<string>();
    for (const child of childrenOf(blockId)) {
      const childType = entries.get(child)?.get(field.type);
      if (typeof childType === "string") childTypes.add(childType);
    }
    const fits = (candidate: string): boolean => {
      const spec = schema === undefined ? undefined : specOf(schema, candidate);
      return spec?.kind === kind && [...childTypes].every((child) => spec.children?.includes(child) === true);
    };
    const found = (allowed ?? Object.keys(schema?.blocks ?? {})).find(fits);
    // No type fits both: unknown (""), which every reader shows as is and the editor accepts from a peer.
    type = found ?? (childTypes.size === 0 ? missing.anyOfKind[kind] : "");
    inferred.set(blockId, type);
    allowed = allowedUnder(type);
  }
  return { type, attrs: undefined };
}

/** A block type's spec; names come from stored data, so only the schema's own keys count. */
function specOf(schema: SchemaSpec, type: string): SchemaSpec["blocks"][string] | undefined {
  return Object.hasOwn(schema.blocks, type) ? schema.blocks[type] : undefined;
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

/** Where a text block's content is: a shared text's key and its boundary's token. */
export interface TextPlace {
  readonly text: string;
  readonly token: string;
}

export function readTextPlace(entry: Y.Map<unknown>): TextPlace | undefined {
  const text = entry.get(field.text);
  const token = entry.get(field.boundary);
  return typeof text === "string" && typeof token === "string" ? { text, token } : undefined;
}

export function writeTextPlace(entry: Y.Map<unknown>, place: TextPlace): void {
  entry.set(field.text, place.text);
  entry.set(field.boundary, place.token);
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

/** A new block entry (without its children, which are entries of their own, or its content, which is in the shared text). */
export function createEntry(block: Block, parent: BlockId | null, order: string, place: TextPlace | undefined): Y.Map<unknown> {
  const entry = new Y.Map<unknown>();
  writeTypeAndAttrs(entry, block.type, block.attrs);
  entry.set(field.kind, kindOf(block));
  writePosition(entry, parent, order);
  if (place !== undefined) writeTextPlace(entry, place);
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

/** The inlines a segment holds, with runs of equal marks joined. */
export function segmentInlines(segment: Segment | undefined, encoding: MarkEncoding = noMarkRules): Inline[] {
  const inlines: Inline[] = [];
  for (const unit of segment?.units ?? []) {
    if (unit.kind === "end") continue;
    const marks = attributesToMarks(unit.attributes, encoding);
    if (unit.kind === "atom") {
      inlines.push(embedToAtom(unit.embed, marks));
      continue;
    }
    if (unit.text.length === 0) continue;
    const last = inlines[inlines.length - 1];
    if (last !== undefined && isText(last) && sameMarks(last.marks ?? [], marks)) {
      inlines[inlines.length - 1] = { ...last, text: last.text + unit.text };
    } else {
      inlines.push(marks.length > 0 ? { text: unit.text, marks } : { text: unit.text });
    }
  }
  return inlines;
}

export function sameMarks(a: readonly Mark[], b: readonly Mark[]): boolean {
  return a.length === b.length && a.every((mark, i) => compareMarks(mark, b[i]!) === 0);
}

/** A block as stored, without children. `content` is its segment's inlines for a text block. */
export function readShallowBlock(id: BlockId, entry: Y.Map<unknown>, content: readonly Inline[], typed: { type: string; attrs: Attrs | undefined }): Block {
  const { type, attrs } = typed;
  const block: { id: BlockId; type: string; attrs?: Attrs; content?: Inline[]; children?: Block[] } = { id, type };
  if (attrs !== undefined) block.attrs = attrs;
  const kind = readKind(entry);
  if (kind === "text") block.content = [...content];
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
