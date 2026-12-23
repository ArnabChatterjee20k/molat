// How a Molat document is stored in a Y.Doc. LAYOUT.md describes the same thing for humans.
import * as Y from "yjs";
import type { StoredText } from "./joined-text.ts";
import { defaultSchemaSpec, type Attrs, type Block, type BlockId, type BlockSuggestion, type Inline, type InlineAtom, type JsonValue, type Mark, type SchemaSpec, type TextRun } from "@molat/engine";
import type { Segment, Unit } from "./segments.ts";
import { canonicalJson, isPlainObject, readPeerAttrs, readPeerSuggestion } from "./peer-json.ts";
import { isOrderKey } from "./order-key.ts";

export { canonicalJson };

/** Name of the top-level Y.Map holding every block by id. */
export const blocksKey = "blocks";

/** Name of the top-level Y.Map of shared texts: each a Y.Text holding several text blocks' content as segments (see segments.ts). */
export const textsKey = "texts";

export type BlockKind = "text" | "container" | "atom";

/** One block's entry in the Y.Doc. Keys of the block's Y.Map. */
export const field = {
  type: "type",
  attrs: "attrs",
  /** Fields this editor does not interpret (`Block.extra`): one JSON object, written with the entry. */
  extra: "extra",
  /** `Block.suggestion`: a pending suggested change to the block's structure; absent when it has none. */
  suggestion: "suggestion",
  kind: "kind",
  parent: "parent",
  order: "order",
  /** Text blocks only: the key of the shared text that holds the block's content. */
  text: "text",
  /** Text blocks only: the token of the boundary that starts the block's segment in that text. */
  boundary: "boundary",
  /** `true` on a block split off another: it sorts by its text among its siblings (see placement.ts `textSortKeys`). */
  sortsByText: "sortsByText",
  /** `true` on a text block joined into another: shown only when that one is gone (see joined-text.ts). */
  joined: "joined",
  /** On a text block joined into one its text isn't next to: the token of the end marker that shows its text (see line-places.ts). */
  joinedAt: "joinedAt",
  /** `true` on a container that was removed: never shown, but blocks others put in it meanwhile show in its place (see placement.ts). */
  removed: "removed",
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

export function readType(entry: Y.Map<unknown>): string {
  const type = entry.get(field.type);
  return typeof type === "string" ? type : "";
}

/** The kind blocks of a type have in the schema (with none, the engine's default one), or undefined for a type it doesn't know. */
function kindOfType(type: string, schema: SchemaSpec | undefined): BlockKind | undefined {
  const { blocks } = schema ?? defaultSchemaSpec;
  return Object.hasOwn(blocks, type) ? blocks[type]!.kind : undefined;
}

/** Whether an entry's stored kind can't be taken as it is: it is missing or no kind at all, or its type has another. */
export function isKindInDoubt(entry: Y.Map<unknown>, schema: SchemaSpec | undefined): boolean {
  const kind = entry.get(field.kind);
  if (kind !== "text" && kind !== "container" && kind !== "atom") return true;
  const own = kindOfType(readType(entry), schema);
  return own !== undefined && own !== kind;
}

/**
 * The kind of a block whose stored one is in doubt: what it holds decides, so nothing in it is hidden.
 * With text of its own it is a text block, else with blocks stored under it a container, else what its type is.
 */
export function kindByContent(entry: Y.Map<unknown>, schema: SchemaSpec | undefined, holdsText: boolean, holdsBlocks: boolean): BlockKind {
  if (holdsText) return "text";
  return holdsBlocks ? "container" : (kindOfType(readType(entry), schema) ?? "atom");
}

/** Whether the engine takes this as a block's id. A block stored under another id can't be shown. */
export function isBlockId(id: string): boolean {
  return id.length > 0 && !id.startsWith("$");
}

/** The blocks no reader can show because of an id the engine refuses: those, and all stored under them. */
export function leftOutBlocks(refused: Iterable<BlockId>, storedChildrenOf: (id: BlockId) => Iterable<BlockId>): BlockId[] {
  const ids = new Set(refused);
  for (const id of ids) for (const child of storedChildrenOf(id)) ids.add(child);
  return [...ids];
}

/** Whether the schema (with none, the engine's default one) knows `type` as a container, which the editor refuses with no children. */
export function isContainerType(type: string, schema: SchemaSpec | undefined): boolean {
  const blocks = (schema ?? defaultSchemaSpec).blocks;
  return Object.hasOwn(blocks, type) && blocks[type]!.kind === "container";
}

/**
 * Attrs, extra and suggestions are stored as one JSON object under a fixed key. Yjs reads `value.constructor`
 * of an object it stores in a Y.Map, so an own key called "constructor" would make it throw.
 * The names of the object's own keys (top level only) therefore get a "\u001e" in front when they
 * are "constructor" or already start with one; readers take it off again.
 */
export function toStoredFields(fields: Attrs | undefined): Record<string, unknown> {
  const stored: Record<string, unknown> = {};
  for (const key of Object.keys(fields ?? {})) {
    const name = key === "constructor" || key.startsWith("\u001e") ? "\u001e" + key : key;
    Object.defineProperty(stored, name, { value: (fields as Record<string, unknown>)[key], enumerable: true, writable: true, configurable: true });
  }
  return stored;
}

function fromStoredFields(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(fields, key.startsWith("\u001e") ? key.slice(1) : key, { value: value[key], enumerable: true, writable: true, configurable: true });
  }
  return fields;
}

/** A block's `extra`, or undefined when it has none. */
export function readExtra(entry: Y.Map<unknown>): Attrs | undefined {
  return readPeerAttrs(fromStoredFields(entry.get(field.extra)));
}

/** A block's attrs, or undefined when it has none. */
export function readAttrs(entry: Y.Map<unknown>): Attrs | undefined {
  return attrsFromStored(entry.get(field.attrs));
}

/** Attrs as stored under `field.attrs`, or undefined when the value holds none. */
export function attrsFromStored(value: unknown): Attrs | undefined {
  return readPeerAttrs(fromStoredFields(value));
}

/** A block's pending suggestion, or undefined when it has none or a peer wrote one that isn't valid. */
export function readSuggestion(entry: Y.Map<unknown>): BlockSuggestion | undefined {
  return readPeerSuggestion(fromStoredFields(entry.get(field.suggestion)));
}

/**
 * Stores a block's suggestion, in an entry that is in the document, as every reader reads it (see
 * `readPeerSuggestion`). None (also one that isn't valid) is stored as `null`, never by deleting the
 * key: a missing key then only ever means a value not seen yet (an update that waits for an earlier
 * one), and readers that keep the last value seen don't take it for a cleared suggestion. Written on
 * its own key, apart from type and attrs, so setting or clearing it never undoes a peer's concurrent
 * type change, and a type change never brings back a suggestion a peer cleared at the same time.
 */
export function writeSuggestion(entry: Y.Map<unknown>, suggestion: BlockSuggestion | null | undefined): void {
  const read = readPeerSuggestion(suggestion);
  entry.set(field.suggestion, read === undefined ? null : toStoredFields(read as unknown as Attrs));
}

export function readParent(entry: Y.Map<unknown>): BlockId | null {
  const parent = entry.get(field.parent);
  return typeof parent === "string" ? parent : null;
}

export function readSortsByText(entry: Y.Map<unknown>): boolean {
  return entry.get(field.sortsByText) === true;
}

/** A block's order key; "" (sorts first) when a peer wrote something that is not an order key. */
export function readOrder(entry: Y.Map<unknown>): string {
  const order = entry.get(field.order);
  return isOrderKey(order) ? order : "";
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

/** Whether a block was joined into another. Only a text block can be. */
export const isJoined = (entry: unknown): boolean => entry instanceof Y.Map && entry.get(field.joined) === true && readKind(entry) === "text";

/** Whether an entry is a removed container's. Only a container's is kept. */
export const isRemovedContainer = (entry: unknown): entry is Y.Map<unknown> => entry instanceof Y.Map && entry.get(field.removed) === true && readKind(entry) === "container";

/** Keeps the entry of a removed container, with what is needed to place blocks others put in it meanwhile. */
export function markRemoved(entry: Y.Map<unknown>): void {
  entry.set(field.removed, true);
  for (const name of [field.attrs, field.extra, field.suggestion]) {
    const value = entry.get(name);
    if (value !== undefined && value !== null && !(isPlainObject(value) && Object.keys(value).length === 0)) entry.delete(name);
  }
}

/** Whether the schema lets a block of `parentType` (null: the top level) hold a `childType`. Types it doesn't know hold and go anywhere. */
export function isChildAllowed(schema: SchemaSpec | undefined, parentType: string | null, childType: string): boolean {
  const blocks = schema?.blocks;
  if (blocks === undefined || !Object.hasOwn(blocks, childType)) return true;
  if (parentType === null) return schema!.topLevel.includes(childType);
  if (!Object.hasOwn(blocks, parentType)) return true;
  const allowed = blocks[parentType]!.children;
  return allowed === undefined || allowed.includes(childType);
}

/** Whether a block shows something by itself: text, or a block such as an image or a line. A table's column shows nothing without the table. */
export function hasOwnContent(kind: BlockKind, type: string, textLength: number, schema: SchemaSpec | undefined): boolean {
  if (kind === "text") return textLength > 0;
  return kind === "atom" && isChildAllowed(schema ?? defaultSchemaSpec, null, type);
}

/** What a stored block's entry says about its text (see joined-text.ts). */
export function readStoredText(entry: unknown): StoredText | undefined {
  if (!(entry instanceof Y.Map)) return undefined;
  return { place: readTextPlace(entry), isJoined: isJoined(entry) };
}

/** The token of the end marker that shows a joined block's text, for a text block that still has its text itself. */
export function readJoinedAt(entry: unknown): string | undefined {
  if (!(entry instanceof Y.Map) || readKind(entry) !== "text" || isJoined(entry)) return undefined;
  const token = entry.get(field.joinedAt);
  return typeof token === "string" ? token : undefined;
}

export function writeTextPlace(entry: Y.Map<unknown>, place: TextPlace): void {
  entry.set(field.text, place.text);
  entry.set(field.boundary, place.token);
}

/** Type and attrs are always written together, so concurrent changes keep a matching pair. */
export function writeTypeAndAttrs(entry: Y.Map<unknown>, type: string, attrs: Attrs | undefined): void {
  entry.set(field.type, type);
  // Stored as every reader reads it (see peer-json.ts), so the writer and its peers agree.
  entry.set(field.attrs, toStoredFields(readPeerAttrs(attrs)));
}

/**
 * The values Yjs holds back for keys of block entries, because they arrived before an update they
 * depend on: for a key of an entry whose own value is gone, the value that will be there once they
 * land, or undefined when none waits. Make a new one after the Y.Doc changes.
 *
 * Yjs keeps a key's values in a list and shows the last one. Each names the value it replaced as its
 * origin, or none when it is the key's first; of two that replaced the same one, the one of the
 * higher client id comes last, with everything that replaced it.
 *
 * Yjs joins values of one client that replaced each other into one item, a run, and a peer can
 * claim one of any length in a few bytes. So a run is never walked: the work is linear in the
 * items held back and the items the key ever had (plus the sort of the first).
 */
export function heldBackValues(ydoc: Y.Doc): (entry: Y.Map<unknown>, key: string) => unknown {
  const firstOf = (map: Y.ID, key: string): string => `${map.client}:${map.clock}:${key}`;
  // Of the values that are a key's first, the last in Yjs's order, by map and key.
  const first = new Map<string, Y.Item>();
  // The others, by the client whose value they replaced, in the order of those values.
  const replacing = new Map<number, { readonly at: number; readonly by: Y.Item }[]>();
  const held = ydoc.store.pendingStructs;
  for (const struct of held === null ? [] : Y.decodeUpdateV2(held.update).structs) {
    if (!(struct instanceof Y.Item)) continue;
    const map: unknown = struct.parent;
    if (struct.origin !== null) {
      const list = replacing.get(struct.origin.client) ?? [];
      list.push({ at: struct.origin.clock, by: struct });
      replacing.set(struct.origin.client, list);
    } else if (map instanceof Y.ID && struct.parentSub !== null) {
      const name = firstOf(map, struct.parentSub);
      const other = first.get(name);
      if (other === undefined || other.id.client < struct.id.client) first.set(name, struct);
    }
  }
  for (const list of replacing.values()) list.sort((a, b) => a.at - b.at || b.by.id.client - a.by.id.client);

  /** What comes after the values `from` to `to` of a client, which replaced each other: one that beats a later of them, or one that replaced the last. */
  const after = (client: number, from: number, to: number): { readonly at: number; readonly by: Y.Item } | undefined => {
    const list = replacing.get(client) ?? [];
    let low = 0;
    for (let high = list.length; low < high; ) {
      const middle = (low + high) >> 1;
      if (list[middle]!.at < from) low = middle + 1;
      else high = middle;
    }
    for (; low < list.length && list[low]!.at <= to; low++) if (list[low]!.at === to || list[low]!.by.id.client > client) return list[low];
    return undefined;
  };

  return (entry, key) => {
    if ((first.size === 0 && replacing.size === 0) || entry._item === null) return undefined;
    // The runs the last stored value came from, up to the value the next of them replaced, latest first.
    const stored: { readonly client: number; readonly from: number; readonly to: number }[] = [];
    for (let id: Y.ID | null | undefined = entry._map.get(key)?.lastId; id; ) {
      const item: Y.Item | Y.GC = Y.getItem(ydoc.store, id);
      stored.push({ client: id.client, from: item.id.clock, to: id.clock });
      id = item instanceof Y.Item ? item.origin : null;
    }
    let next = first.get(firstOf(entry._item.id, key));
    for (const { client, from, to } of stored.reverse()) {
      if (next !== undefined && next.id.client > client) break;
      const found = after(client, from, to);
      next = found?.by;
      if (found !== undefined && found.at < to) break;
    }
    let value: unknown;
    // A broken peer can close the chain into a loop.
    const seen = new Set<Y.Item>();
    while (next !== undefined && !seen.has(next)) {
      seen.add(next);
      // One replaced within the same update has lost its content, and leads to the next.
      value = next.content instanceof Y.ContentAny ? next.content.getContent().at(-1) : undefined;
      next = after(next.id.client, next.id.clock, next.lastId.clock)?.by;
    }
    return value;
  };
}

/** Parent and order are always written together, so concurrent moves keep a matching pair. */
export function writePosition(entry: Y.Map<unknown>, parent: BlockId | null, order: string): void {
  entry.set(field.parent, parent);
  entry.set(field.order, order);
}

/** A new block entry (without its children, which are entries of their own, or its content, which is in the shared text). */
export function createEntry(block: Block, parent: BlockId | null, order: string, place: TextPlace | undefined, storesType = true): Y.Map<unknown> {
  const entry = new Y.Map<unknown>();
  if (storesType) writeTypeAndAttrs(entry, block.type, block.attrs);
  const extra = readPeerAttrs(block.extra);
  if (extra !== undefined) entry.set(field.extra, toStoredFields(extra));
  // Only set, never read: the entry is not in a document yet (Yjs warns on a read), and it has no key yet.
  const suggestion = readPeerSuggestion(block.suggestion);
  if (suggestion !== undefined) entry.set(field.suggestion, toStoredFields(suggestion as unknown as Attrs));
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

/**
 * Formatting keys the binding owns start with one "\u001e". `extraKey` is the key of a text run's
 * `extra` in its formatting attributes, and, inside a mark's value, of the mark's `extra`. A mark
 * type that could be mistaken for one of these, for the overlap separator or for a name every object
 * inherits (`__proto__`, `constructor`, `toString`, ...) is stored escaped: see `typeToKey`. Yjs looks
 * formatting keys up on a plain object, so an inherited name would read as already set and a mark
 * of that type would spread to the text typed after it.
 */
export const extraKey = "\u001eextra";

const escapedTypePrefix = "\u001e\u001e";
const needsEscaping = /[\u001d-\u001f]/;

/** The formatting key part for a mark type: the type itself, or an escaped form when it needs one. */
function typeToKey(type: string): string {
  if (!(type in Object.prototype) && !needsEscaping.test(type)) return type;
  return escapedTypePrefix + type.replace(/[\u001d-\u001f]/g, (char) => "\u001d" + String(char.charCodeAt(0) - 0x1c));
}

function keyToType(key: string): string {
  if (!key.startsWith(escapedTypePrefix)) return key;
  return key.slice(escapedTypePrefix.length).replace(/\u001d([123])/g, (_, digit: string) => String.fromCharCode(0x1c + Number(digit)));
}

/** Whether a formatting key stands for a mark (the other keys are the binding's own, see `extraKey`). */
export function isMarkKey(key: string): boolean {
  return !key.startsWith("\u001e") || key.startsWith(escapedTypePrefix);
}

/** A mark's attrs as stored: the reserved key is left out, so it can only mean the mark's extra. */
export function readMarkAttrs(attrs: unknown): Attrs | undefined {
  return readPeerAttrs(attrs, undefined, extraKey);
}

/**
 * How marks are stored under a schema. With none, the engine's default schema decides, as for an
 * editor created without one: its editor stacks suggestions and comments, so they must stack here too (#729).
 */
export function markEncodingFor(schema: SchemaSpec | undefined): MarkEncoding {
  const overlapping = new Set<string>();
  const conflicts = new Map<string, Set<string>>();
  const excludes = new Map<string, Set<string>>();
  const conflict = (a: string, b: string): void => {
    let set = conflicts.get(a);
    if (set === undefined) conflicts.set(a, (set = new Set()));
    set.add(b);
  };
  for (const [type, spec] of Object.entries((schema ?? defaultSchemaSpec).marks)) {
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
  return marks.overlapping.has(mark.type) ? typeToKey(mark.type) + overlapSeparator + canonicalJson(readMarkAttrs(mark.attrs) ?? {}) : typeToKey(mark.type);
}

/** A mark's attrs, or `true`; with `extra`, the attrs and the extra under `extraKey`. Each has its own value budget, as in the engine. */
function markValue(mark: Mark): JsonValue {
  const attrs = readPeerAttrs(mark.attrs, undefined, extraKey);
  const extra = readPeerAttrs(mark.extra);
  if (extra === undefined) return (attrs as JsonValue | undefined) ?? true;
  return { ...attrs, [extraKey]: extra } as JsonValue;
}

/** The mark type a formatting key stands for. */
export function markTypeOfKey(key: string): string {
  const at = key.indexOf(overlapSeparator);
  return keyToType(at === -1 ? key : key.slice(0, at));
}

export function markFromAttribute(key: string, value: unknown): Mark {
  const type = markTypeOfKey(key);
  const hasExtra = isPlainObject(value) && Object.hasOwn(value, extraKey);
  const attrs = readPeerAttrs(value, undefined, extraKey);
  const extra = hasExtra ? readPeerAttrs((value as Record<string, unknown>)[extraKey]) : undefined;
  return { type, ...(attrs === undefined ? {} : { attrs }), ...(extra === undefined ? {} : { extra }) };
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
  const marks: { readonly mark: Mark; readonly fields: string }[] = [];
  const types = new Set<string>();
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value === null || value === undefined || !isMarkKey(key)) continue;
    const mark = markFromAttribute(key, value);
    types.add(mark.type);
    marks.push({ mark, fields: fieldsOf(mark) });
  }
  // By type, not mark by mark: a peer can put thousands of marks on one text, but only the schema's types conflict.
  const hidden = new Set<string>();
  for (const type of types) {
    for (const other of encoding.conflicts.get(type) ?? []) if (types.has(other) && beats(other, type, encoding)) hidden.add(type);
  }
  const shown = marks.filter(({ mark }) => !hidden.has(mark.type)).sort((a, b) => compareText(a.mark.type, b.mark.type) || compareText(a.fields, b.fields));
  // One mark can be stored under two keys: with its attrs, and by its type alone from a client that had no rule for it.
  return shown.filter(({ mark, fields }, i) => i === 0 || shown[i - 1]!.mark.type !== mark.type || shown[i - 1]!.fields !== fields).map(({ mark }) => mark);
}

/** Whether a mark of type `a` hides a mark of type `b` on the same text. */
function beats(a: string, b: string, encoding: MarkEncoding): boolean {
  if (a === b || !encoding.conflicts.get(a)?.has(b)) return false;
  const aExcludesB = encoding.excludes.get(a)?.has(b) === true;
  const bExcludesA = encoding.excludes.get(b)?.has(a) === true;
  return aExcludesB === bExcludesA ? a < b : aExcludesB;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A mark's attrs and extra as one text, the same for equal ones. */
const fieldsOf = (mark: Mark): string => canonicalJson(mark.attrs ?? {}) + "\u0000" + canonicalJson(mark.extra ?? {});

export function compareMarks(a: Mark, b: Mark): number {
  return compareText(a.type, b.type) || compareText(fieldsOf(a), fieldsOf(b));
}

// ---- Inlines ---------------------------------------------------------------------------------

/** One entry of a Y.Text delta. */
export interface DeltaInsert {
  insert: string | object;
  attributes?: Record<string, unknown>;
}

/** An inline atom is stored as a Y.Text embed: `{ type, attrs? }`. */
export function atomToEmbed(atom: InlineAtom): Record<string, unknown> {
  const attrs = readPeerAttrs(atom.attrs);
  const extra = readPeerAttrs(atom.extra);
  return { type: atom.type, ...(attrs === undefined ? {} : { attrs }), ...(extra === undefined ? {} : { extra }) };
}

export function embedToAtom(embed: object, marks: Mark[]): InlineAtom {
  const { type, attrs, extra } = (embed ?? {}) as { type?: unknown; attrs?: unknown; extra?: unknown };
  const atom: { type: string; attrs?: Attrs; marks?: Mark[]; extra?: Attrs } = { type: typeof type === "string" ? type : "" };
  const accepted = readPeerAttrs(attrs);
  if (accepted !== undefined) atom.attrs = accepted;
  const acceptedExtra = readPeerAttrs(extra);
  if (acceptedExtra !== undefined) atom.extra = acceptedExtra;
  if (marks.length > 0) atom.marks = marks;
  return atom;
}

export function inlinesToDelta(inlines: readonly Inline[], encoding: MarkEncoding): DeltaInsert[] {
  const delta: DeltaInsert[] = [];
  for (const inline of inlines) {
    const attributes = marksToAttributes(inline.marks, encoding);
    if (isText(inline)) {
      const extra = readPeerAttrs(inline.extra);
      if (extra !== undefined) attributes[extraKey] = extra;
      if (inline.text.length > 0) delta.push({ insert: inline.text, attributes });
    } else {
      delta.push({ insert: atomToEmbed(inline), attributes });
    }
  }
  return delta;
}

/** The inlines a segment holds, with runs of equal marks joined. */
export function segmentInlines(segment: Segment | undefined, encoding: MarkEncoding = noMarkRules): Inline[] {
  return unitInlines(segment?.units ?? [], encoding);
}

/** The inlines of units that follow each other, also from more than one segment. */
export function unitInlines(units: Iterable<Unit>, encoding: MarkEncoding = noMarkRules): Inline[] {
  const inlines: Inline[] = [];
  for (const unit of units) {
    if (unit.kind === "end") continue;
    const marks = attributesToMarks(unit.attributes, encoding);
    if (unit.kind === "atom") {
      inlines.push(embedToAtom(unit.embed, marks));
      continue;
    }
    if (unit.text.length === 0) continue;
    const extra = runExtra(unit.attributes);
    const last = inlines[inlines.length - 1];
    if (last !== undefined && isText(last) && sameMarks(last.marks ?? [], marks) && sameExtra(last.extra, extra)) {
      inlines[inlines.length - 1] = { ...last, text: last.text + unit.text };
    } else {
      inlines.push(textRun(unit.text, marks, extra));
    }
  }
  return inlines;
}

/** A text run's `extra`, from the formatting attributes of its text. */
export function runExtra(attributes: Record<string, unknown> | undefined): Attrs | undefined {
  return attributes === undefined ? undefined : readPeerAttrs(attributes[extraKey]);
}

export function sameExtra(a: Attrs | undefined, b: Attrs | undefined): boolean {
  return a === b || canonicalJson(a ?? {}) === canonicalJson(b ?? {});
}

/** A text run with the fields it has. */
export function textRun(text: string, marks: readonly Mark[], extra: Attrs | undefined): TextRun {
  return { text, ...(marks.length > 0 ? { marks: [...marks] } : {}), ...(extra === undefined ? {} : { extra }) };
}

export function sameMarks(a: readonly Mark[], b: readonly Mark[]): boolean {
  return a.length === b.length && a.every((mark, i) => compareMarks(mark, b[i]!) === 0);
}

/** A block as stored, without children. `content` is its segment's inlines for a text block. */
export function readShallowBlock(id: BlockId, entry: Y.Map<unknown>, kind: BlockKind, content: readonly Inline[]): Block {
  const block: { id: BlockId; type: string; attrs?: Attrs; extra?: Attrs; suggestion?: BlockSuggestion; content?: Inline[]; children?: Block[] } = { id, type: readType(entry) };
  const attrs = readAttrs(entry);
  if (attrs !== undefined) block.attrs = attrs;
  const extra = readExtra(entry);
  if (extra !== undefined) block.extra = extra;
  const suggestion = readSuggestion(entry);
  if (suggestion !== undefined) block.suggestion = suggestion;
  if (kind === "text") block.content = [...content];
  if (kind === "container") block.children = [];
  return block;
}

function isText(inline: Inline): inline is TextRun {
  return typeof (inline as TextRun).text === "string";
}

