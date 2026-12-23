import type { AppliedOperation } from "./apply-operation.ts";
import type { Schema } from "./create-schema.ts";
import { entryOf, peekBlock, shellOf } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import { ownValue } from "./json.ts";
import { isTextRun } from "./model.ts";
import type { Attrs, Block, BlockId, Doc, Inline, JsonValue, Mark } from "./model.ts";

type Extra = { readonly [key: string]: JsonValue };
import type { MolatError } from "./operation.ts";
import type { AttrSpec } from "./schema.ts";
import { isUnknownBlockSuggestion } from "./review.ts";
import { contentLength, markKey, sliceContent } from "./inline.ts";
import { quotedId } from "./quoted-id.ts";
import { wellFormed } from "./well-formed.ts";

// Content the schema doesn't know (a block type, mark, atom or attr from a newer client or a
// plugin this one lacks) is kept exactly as it is and never removed. The editor shows blocks of
// unknown type read-only: local edits inside them fail with "read_only_content", and local
// changes can't add new unknown names. Remote changes (ApplyOptions.origin "remote") carry it as it is.

/** One place where a document holds something the schema doesn't know. */
export interface UnknownContent {
  /** "block": a block of unknown type (its content and children are left alone). "extra": a field of `extra`. "suggestion": a kind of block suggestion. */
  readonly kind: "block" | "mark" | "atom" | "attr" | "extra" | "suggestion";
  /** The unknown type, attr name, extra field name or suggestion kind. */
  readonly name: string;
  /** The block it is in (for "block", the block itself). */
  readonly blockId: BlockId;
  /** For "attr" and "extra": the block, mark or atom type it is on ("text" for a text run). */
  readonly owner?: string;
}

function attrNames(specs: Readonly<Record<string, AttrSpec>> | undefined, attrs: Attrs | undefined): string[] {
  if (typeof attrs !== "object" || attrs === null) return [];
  return Object.keys(attrs).filter((name) => ownValue(specs, name) === undefined);
}

function extraNames(extra: Extra | undefined, owner: string, blockId: BlockId, out: UnknownContent[]): void {
  if (typeof extra !== "object" || extra === null) return;
  for (const name of Object.keys(extra)) out.push({ kind: "extra", name, blockId, owner });
}

function unknownSuggestion(suggestion: Block["suggestion"] | null, blockId: BlockId, out: UnknownContent[]): void {
  if (suggestion && isUnknownBlockSuggestion(suggestion)) out.push({ kind: "suggestion", name: suggestion.kind, blockId });
}

function unknownInMarks(schema: Schema, marks: readonly Mark[] | undefined, blockId: BlockId, out: UnknownContent[]): void {
  for (const mark of marks ?? []) {
    const spec = schema.marks.get(mark.type);
    if (!spec) out.push({ kind: "mark", name: mark.type, blockId });
    else for (const name of attrNames(spec.attrs, mark.attrs)) out.push({ kind: "attr", name, blockId, owner: mark.type });
    extraNames(mark.extra, mark.type, blockId, out);
  }
}

function unknownInInlines(schema: Schema, content: readonly Inline[], blockId: BlockId, out: UnknownContent[]): void {
  for (const inline of content) {
    if (!isTextRun(inline)) {
      const spec = schema.atoms.get(inline.type);
      if (!spec) out.push({ kind: "atom", name: inline.type, blockId });
      else for (const name of attrNames(spec.attrs, inline.attrs)) out.push({ kind: "attr", name, blockId, owner: inline.type });
    }
    extraNames(inline.extra, isTextRun(inline) ? "text" : inline.type, blockId, out);
    unknownInMarks(schema, inline.marks, blockId, out);
  }
}

/**
 * Unknown content in block trees, in document order. Blocks of unknown type are listed once,
 * without what is inside them, unless `inside` is set: then their attrs, extra and contents are listed too.
 */
function unknownInBlocks(schema: Schema, blocks: readonly Block[], out: UnknownContent[], inside = false): void {
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (typeof block !== "object" || block === null) continue;
    const spec = schema.blocks.get(block.type);
    if (!spec) {
      out.push({ kind: "block", name: block.type, blockId: block.id });
      if (!inside) continue;
    }
    for (const name of attrNames(spec?.attrs, block.attrs)) out.push({ kind: "attr", name, blockId: block.id, owner: block.type });
    extraNames(block.extra, block.type, block.id, out);
    unknownSuggestion(block.suggestion, block.id, out);
    if (Array.isArray(block.content)) unknownInInlines(schema, block.content, block.id, out);
    if (Array.isArray(block.children)) for (let i = block.children.length - 1; i >= 0; i--) stack.push(block.children[i]!);
  }
}

/**
 * Everything in a document the schema doesn't know, for the editor to warn about. Such content
 * is kept and saved unchanged; blocks of unknown type are read-only. Linear in the document.
 */
export function findUnknownContent(doc: Doc, schema: Schema): UnknownContent[] {
  const out: UnknownContent[] = [];
  if (doc && Array.isArray(doc.blocks)) unknownInBlocks(schema, doc.blocks, out);
  return out;
}

function unknownKey(item: UnknownContent): string {
  return `${item.kind}\u0000${item.owner ?? ""}\u0000${item.name}`;
}

const namesCache = new WeakMap<Schema, WeakMap<Doc, ReadonlySet<string>>>();

/** The unknown names a document holds (kind, owner and name), inside unknown blocks too, cached per document and schema. */
export function unknownNamesOf(doc: Doc, schema: Schema): ReadonlySet<string> {
  let byDoc = namesCache.get(schema);
  if (!byDoc) namesCache.set(schema, (byDoc = new WeakMap()));
  let names = byDoc.get(doc);
  if (!names) {
    const found: UnknownContent[] = [];
    if (doc && Array.isArray(doc.blocks)) unknownInBlocks(schema, doc.blocks, found, true);
    byDoc.set(doc, (names = new Set(found.map(unknownKey))));
  }
  return names;
}

/** Whether a block, or any block it sits in, is of a type the schema doesn't know. */
function isReadOnly(view: DocView, schema: Schema, id: BlockId | null): boolean {
  for (let current = id; current !== null; current = entryOf(view, current)?.parentId ?? null) {
    const block = peekBlock(view, current);
    if (!block) return false;
    if (!schema.blocks.has(block.type)) return true;
  }
  return false;
}

/** The outermost block of unknown type that holds `id` (or is it), or null when `id` is in content the schema knows. */
export function outermostUnknownBlock(view: DocView, schema: Schema, id: BlockId): BlockId | null {
  let found: BlockId | null = null;
  for (let current: BlockId | null = id; current !== null; current = entryOf(view, current)?.parentId ?? null) {
    const block = peekBlock(view, current);
    if (!block) break;
    if (!schema.blocks.has(block.type)) found = current;
  }
  return found;
}

/** The first id in a block tree that can't be stored as it is, because it holds half of a surrogate pair. */
function illFormedIdIn(root: Block): BlockId | undefined {
  const stack = [root];
  for (let block = stack.pop(); block; block = stack.pop()) {
    if (wellFormed(block.id) !== block.id) return block.id;
    for (const child of block.children ?? []) stack.push(child);
  }
  return undefined;
}

function readOnly(blockId: BlockId): MolatError {
  return {
    code: "read_only_content",
    message: `Block "${blockId}" is inside content this editor's schema doesn't know, which is read-only here.`,
    fix: "Edit outside it, or move or remove the whole unknown block.",
    details: { blockId },
  };
}

function unknownNames(found: readonly UnknownContent[]): MolatError {
  const first = found[0]!;
  const what = first.kind === "attr" ? `attr "${first.name}" on ${first.owner}` : first.kind === "suggestion" ? `block suggestion kind "${first.name}"` : `${first.kind} type "${first.name}"`;
  return {
    code: "schema_violation",
    message: `Unknown ${what}: only remote changes may carry content this schema doesn't know.`,
    fix: "Use names from the schema.",
    details: { blockId: first.blockId, unknown: found.slice(0, 20) },
  };
}

/**
 * Checks one local operation, applied to `view`, against the rules for unknown content: it may not
 * edit inside a block of unknown type, and (unless it restores earlier content, as undo and redo
 * do) it may not add names that neither the schema nor the document before the transaction has.
 * With `namesBefore` null, it may add any name.
 */
export function checkLocalOperation(view: DocView, schema: Schema, applied: AppliedOperation, restores: boolean, namesBefore: (() => ReadonlySet<string>) | null): MolatError | null {
  const op = applied.op;
  const targets: (BlockId | null)[] = [];
  switch (op.type) {
    case "insert_inline":
    case "remove_inline":
    case "add_mark":
    case "remove_mark":
    case "split_block":
      targets.push(op.blockId);
      break;
    case "set_block":
      if (op.previous && !schema.blocks.has(op.previous.blockType)) return readOnly(op.blockId);
      targets.push(op.blockId);
      break;
    case "merge_block":
      if (op.removed && !schema.blocks.has(op.removed.blockType)) return readOnly(op.blockId);
      targets.push(op.intoBlockId, op.removed?.parentId ?? null);
      break;
    case "insert_block":
      targets.push(op.parentId ?? null);
      break;
    case "remove_block":
      targets.push(op.removed?.parentId ?? null);
      break;
    case "move_block":
      targets.push(op.parentId ?? null, op.from?.parentId ?? null);
      break;
  }
  for (const id of targets) if (id !== null && isReadOnly(view, schema, id)) return readOnly(id);
  if (restores) return null;
  const illFormedId = op.type === "insert_block" ? illFormedIdIn(op.block) : op.type === "split_block" && wellFormed(op.newBlockId) !== op.newBlockId ? op.newBlockId : undefined;
  if (illFormedId !== undefined) {
    return { code: "invalid_operation", message: `Block id ${quotedId(illFormedId)} holds half of a character (a lone surrogate).`, fix: "Use whole characters in ids, or make one with createBlockId.", details: { blockId: illFormedId } };
  }

  if (!namesBefore) return null;
  const found: UnknownContent[] = [];
  switch (op.type) {
    case "insert_inline": {
      unknownInInlines(schema, op.inlines, op.blockId, found);
      if (found.length === 0) break;
      // Fast path for typing: marks the block already has outside the inserted text (an unknown
      // mark, or a known one with an unknown attr) carry on without looking at the whole document.
      const block = shellOf(view, op.blockId);
      const length = contentLength(op.inlines);
      const around = block?.content ? [...sliceContent(block.content, 0, op.offset), ...sliceContent(block.content, op.offset + length, contentLength(block.content))] : [];
      const present = new Set(around.flatMap((inline) => (inline.marks ?? []).map(markKey)));
      const fresh = op.inlines.map((inline) => (inline.marks ? { ...inline, marks: inline.marks.filter((mark) => !present.has(markKey(mark))) } : inline));
      found.length = 0;
      unknownInInlines(schema, fresh, op.blockId, found);
      break;
    }
    case "add_mark":
      unknownInMarks(schema, [op.mark], op.blockId, found);
      break;
    case "insert_block":
      unknownInBlocks(schema, [op.block], found, true);
      break;
    case "set_block": {
      // Attrs the block already had may be sent back as they were, even with a new type.
      const kept = new Set(Object.keys(op.previous?.attrs ?? {}));
      const type = op.blockType ?? op.previous?.blockType;
      const spec = type === undefined ? undefined : schema.blocks.get(type);
      if (type !== undefined && !spec) found.push({ kind: "block", name: type, blockId: op.blockId });
      else for (const name of attrNames(spec?.attrs, op.attrs)) if (!kept.has(name)) found.push({ kind: "attr", name, blockId: op.blockId, owner: type });
      unknownSuggestion(op.suggestion, op.blockId, found);
      break;
    }
    case "split_block": {
      const type = op.newBlockType ?? shellOf(view, op.blockId)?.type;
      const spec = type === undefined ? undefined : schema.blocks.get(type);
      if (type !== undefined && !spec) found.push({ kind: "block", name: type, blockId: op.newBlockId });
      else for (const name of attrNames(spec?.attrs, op.newBlockAttrs)) found.push({ kind: "attr", name, blockId: op.newBlockId, owner: type });
      if (type !== undefined) extraNames(op.newBlockExtra, type, op.newBlockId, found);
      break;
    }
  }
  // A name the document already had before this transaction (a block's own attrs sent back,
  // a block copied with its attrs, a mark used elsewhere) is not new.
  if (found.length > 0) {
    const before = namesBefore();
    const fresh = found.filter((item) => !before.has(unknownKey(item)));
    return fresh.length > 0 ? unknownNames(fresh) : null;
  }
  return null;
}
