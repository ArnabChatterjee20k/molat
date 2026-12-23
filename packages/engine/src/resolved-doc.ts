// The document as it would be with every pending suggestion rejected or accepted, for writers. The structure
// is worked out by the same code that accepts and rejects in the editor, on a copy, so the two can't disagree.
import { Abort, step } from "./command-draft.ts";
import { resolveBlockSuggestions } from "./commands.ts";
import { createSchema } from "./create-schema.ts";
import type { Schema } from "./create-schema.ts";
import { schemaWithBlocks } from "./custom-block.ts";
import type { BlockDefinition } from "./custom-block.ts";
import { defaultSchemaSpec } from "./default-schema.ts";
import { normalizeContent } from "./inline.ts";
import type { Block, Doc, Inline } from "./model.ts";
import { errorOf } from "./result.ts";
import { DELETION_MARK, findBlockSuggestions, INSERTION_MARK, isBlockSuggestion, isSuggestionMark, isUnknownBlockSuggestion } from "./review.ts";
import type { BlockSpec } from "./schema.ts";
import { createHistory } from "./history.ts";
import { normalizeDoc, startDraft } from "./state.ts";

/**
 * How a writer treats pending suggestions: `original` writes the document as if every one were rejected, `accepted` as
 * if every one were accepted, `markup` keeps the old and the new text with their marks, where the format can carry them.
 */
export type SuggestionsMode = "original" | "accepted" | "markup";

/**
 * The document with all its pending suggestions settled: "original" as if every one were rejected,
 * "accepted" as if every one were accepted. Suggestions of a kind this version doesn't know stay as they are,
 * and so do comment anchors. Returns `doc` itself when nothing is suggested in it; never changes it.
 *
 * It needs no schema: a block type the default schema doesn't have is taken as the document shows it (text, a
 * container or an atom). A suggestion that can't be resolved (a document put together by hand can hold one) is left
 * out: its block stays where it is. Throws `too_deep` for a document with block suggestions that nests deeper than an editor holds.
 */
export function withSuggestionsResolved(doc: Doc, as: Exclude<SuggestionsMode, "markup">): Doc {
  const settled = withTextSettled(doc, as === "accepted" ? DELETION_MARK : INSERTION_MARK);
  const found = findBlockSuggestions(settled);
  if (found.length === 0) return settled;
  const start = normalizeDoc(settled);
  const state = { schema: schemaAsUsedIn(start), doc: start, selection: { kind: "blocks", blockIds: [] }, version: 0, storedMarks: null, history: createHistory() } as const;
  const draft = startDraft(state, { kind: "system", id: "export" });
  // Content the schema can't judge is carried as it is.
  draft.origin = "remote";
  draft.isResolving = true;
  try {
    resolveBlockSuggestions(draft, found, as === "accepted", true);
    // What a document put together by hand still suggests then has nothing left to resolve.
    for (const { blockId } of findBlockSuggestions(draft.run.view.doc)) step(draft, { type: "set_block", blockId, suggestion: null });
  } catch (error) {
    if (error instanceof Abort) throw errorOf(error.error);
    throw error;
  }
  return draft.run.view.doc;
}

/** The document without the text that carries `dropped` marks and without suggestion marks on the rest, or block suggestions that aren't valid. Iterative, one pass. */
function withTextSettled(doc: Doc, dropped: string): Doc {
  // Every container after the blocks around it, so the reverse order builds each from finished children.
  const blocks: Block[] = [];
  const stack: Block[] = [...doc.blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    blocks.push(block);
    for (const child of block.children ?? []) stack.push(child);
  }
  const changed = new Map<Block, Block>();
  const settledOf = (block: Block): Block => changed.get(block) ?? block;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    let next = block;
    if (block.children?.some((child) => changed.has(child))) next = { ...next, children: block.children.map(settledOf) };
    if (block.content?.some(isSuggested)) next = { ...next, content: normalizeContent(block.content.flatMap((inline) => settledInline(inline, dropped))) };
    if (block.suggestion !== undefined && !isBlockSuggestion(block.suggestion) && !isUnknownBlockSuggestion(block.suggestion)) {
      const { suggestion: _invalid, ...rest } = next;
      next = rest;
    }
    if (next !== block) changed.set(block, next);
  }
  return changed.size === 0 ? doc : { ...doc, blocks: doc.blocks.map(settledOf) };
}

function isSuggested(inline: Inline): boolean {
  return inline.marks?.some((mark) => isSuggestionMark(mark.type)) === true;
}

function settledInline(inline: Inline, dropped: string): Inline[] {
  if (!isSuggested(inline)) return [inline];
  if (inline.marks!.some((mark) => mark.type === dropped)) return [];
  const { marks, ...rest } = inline;
  const kept = marks!.filter((mark) => !isSuggestionMark(mark.type));
  return [kept.length > 0 ? ({ ...rest, marks: kept } as Inline) : (rest as Inline)];
}

/** The default schema, and every other block type the document uses with the shape it has there. */
function schemaAsUsedIn(doc: Doc): Schema {
  const kinds = new Map<string, BlockSpec["kind"]>();
  const stack: Block[] = [...doc.blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    const kind = block.content ? "text" : block.children ? "container" : "atom";
    // A suggested type change keeps what the block holds, so the type before had the same shape.
    for (const type of [block.type, block.suggestion?.previous?.blockType]) {
      if (type !== undefined && !kinds.has(type) && isNewType(type)) kinds.set(type, kind);
    }
    for (const child of block.children ?? []) stack.push(child);
  }
  if (kinds.size === 0) return createSchema(defaultSchemaSpec);
  const children = [...defaultSchemaSpec.topLevel, ...kinds.keys()];
  const definitions = [...kinds].map(([type, kind]) => ({ type, spec: kind === "container" ? { kind, children } : { kind } }) as BlockDefinition);
  return createSchema(schemaWithBlocks(defaultSchemaSpec, definitions));
}

function isNewType(type: string): boolean {
  return type !== "__proto__" && !Object.hasOwn(defaultSchemaSpec.blocks, type) && !Object.hasOwn(defaultSchemaSpec.atoms, type);
}
