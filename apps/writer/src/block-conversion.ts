// Turning blocks into a list or a table: the agent answers with one, and the document shows it as a suggestion
// beside the blocks it stands for, until someone accepts or rejects it. No DOM.
import { agentBlockOf, blockHash, createBlockId, fail, findBlock, ok, runAgentEdit, topLevelHash } from "@molat/engine";
import type { Actor, Block, BlockId, Doc, Editor, Inline, Result, SchemaSpec, Selection } from "@molat/engine";
import { fromMarkdown, toMarkdown } from "@molat/format";

export type ConvertedType = "list" | "table";

/** The most Markdown one conversion sends to a model, and the most it reads back. */
export const maxConversionChars = 20_000;

const blockTypes: Readonly<Record<ConvertedType, readonly string[]>> = {
  list: ["bullet_list", "ordered_list", "task_list"],
  table: ["table"],
};

/** The top-level blocks to turn into something else, as they were when the agent was asked. */
export interface BlocksToConvert {
  readonly blockIds: readonly BlockId[];
  /** What the model reads. */
  readonly markdown: string;
  /** The hash of each of those blocks and of every block inside them: a block changed since then is not replaced. */
  readonly shown: Readonly<Record<string, string>>;
}

/** The top-level blocks a selection is in, or the one with the caret. A selection that ends at the very start of a block leaves that block out. */
function selectedTopLevelBlocks(doc: Doc, selection: Selection): readonly Block[] {
  const topOf = new Map<BlockId, number>();
  for (const [index, top] of doc.blocks.entries()) for (const block of withDescendants(top)) topOf.set(block.id, index);
  const ends = selection.kind === "text" ? [selection.anchor, selection.head] : [];
  const places = (selection.kind === "text" ? ends.map((point) => point.blockId) : selection.blockIds).flatMap((id) => topOf.get(id) ?? []);
  if (places.length === 0) return [];
  const first = places.reduce((least, place) => Math.min(least, place));
  let last = places.reduce((most, place) => Math.max(most, place));
  const isWholeBlocksOnly = ends.some((point) => topOf.get(point.blockId) === last && point.offset === 0 && doc.blocks[last]!.id === point.blockId);
  if (last > first && isWholeBlocksOnly) last--;
  return doc.blocks.slice(first, last + 1);
}

function withDescendants(top: Block): Block[] {
  const found: Block[] = [];
  const stack = [top];
  while (stack.length > 0) {
    const block = stack.pop()!;
    found.push(block);
    for (const child of block.children ?? []) stack.push(child);
  }
  return found;
}

const isSuggested = (inline: Inline): boolean => inline.marks?.some((mark) => mark.type === "insertion" || mark.type === "deletion") ?? false;

/** Reads what to convert from the selection. Fails when it has no text, is that type already, holds something a list or table can't (an image, say), or has a pending suggestion. */
export function blocksToConvert(doc: Doc, selection: Selection, to: ConvertedType): Result<BlocksToConvert> {
  const tops = selectedTopLevelBlocks(doc, selection);
  const blocks = tops.flatMap(withDescendants);
  if (!blocks.some((block) => block.content?.some((inline) => "text" in inline && inline.text.trim() !== ""))) return fail("no_text", "Put the caret in a paragraph with text, or select some paragraphs.", "Select blocks with text.");
  if (tops.length === 1 && blockTypes[to].includes(tops[0]!.type)) return fail("same_type", `This is already a ${to}.`, "Select something else.");
  if (blocks.some((block) => block.suggestion || block.content?.some(isSuggested))) return fail("overlaps_suggestion", "This text already has a suggestion. Accept or reject it first.", "Accept or reject it first.");
  if (blocks.some((block) => !block.content && !block.children && block.type !== "table_column")) return fail("not_text", `Only text can become a ${to}. Leave out images, charts and lines.`, "Select blocks with text only.");
  const markdown = toMarkdown({ blocks: tops });
  if (markdown.length > maxConversionChars) return fail("too_long", "That is too much text to turn at once. Select fewer paragraphs.", "Select fewer paragraphs.");
  return ok({ blockIds: tops.map((block) => block.id), markdown, shown: Object.fromEntries(blocks.map((block) => [block.id, blockHash(block)])) });
}

/** Reads a model's answer, which must be one list or one table and nothing else. */
export function readConvertedBlock(answer: string, to: ConvertedType, schema: SchemaSpec): Result<Block> {
  const read = fromMarkdown(answer, schema, { maxLength: maxConversionChars });
  if (!read.ok) return read;
  const [block] = read.value.blocks;
  if (read.value.blocks.length !== 1 || !block || !blockTypes[to].includes(block.type)) return fail("wrong_answer", `The model did not answer with a ${to}. Run the command again.`, "Run the command again.");
  return ok(block);
}

/** Suggests `block` in place of the blocks it was made from, as one suggestion by `actor`. Returns the suggestion's id. */
export function suggestConversion(editor: Editor, target: BlocksToConvert, block: Block, actor: Actor): Result<string> {
  const last = agentBlockOf(editor.doc, target.blockIds.at(-1)!);
  if (!last || last.parentId !== null) return changedMeanwhile();
  const planned = runAgentEdit(editor.state, {
    kind: "patch",
    suggest: true,
    expectedBlocks: { ...target.shown, $root: topLevelHash(editor.doc) },
    ops: [...target.blockIds.map((blockId) => ({ type: "remove_block" as const, blockId })), { type: "insert_block", parentId: null, index: last.index + 1, block: withNewIds(block, editor.doc) }],
  }, actor);
  if (!planned.ok) return planned.error.code === "version_conflict" ? changedMeanwhile() : planned;
  const applied = editor.apply(planned.value.transaction);
  return applied.ok ? ok(planned.value.suggestions![0]!) : applied;
}

/** The block with ids nobody uses yet: the ids in a model's answer may be those of blocks in the document. A table's cells name their column by its id. */
function withNewIds(block: Block, doc: Doc): Block {
  const newIds = new Map(withDescendants(block).map(({ id }) => [id, createBlockId((candidate) => findBlock(doc, candidate) !== undefined)]));
  const renamed = (one: Block): Block => {
    const column = one.type === "table_cell" ? newIds.get(String(one.attrs?.column)) : undefined;
    return { ...one, id: newIds.get(one.id)!, ...(column !== undefined ? { attrs: { ...one.attrs, column } } : {}), ...(one.children ? { children: one.children.map(renamed) } : {}) };
  };
  return renamed(block);
}

function changedMeanwhile(): Result<never> {
  return fail("changed", "The text changed while the agent was working, so nothing was suggested. Run the command again.", "Run the command again.");
}
