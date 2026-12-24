// A three-way merge of documents at block granularity, by block id, inside containers too. Pure data in, data out: no file system, no git.
import { defaultSchemaSpec, MAX_BLOCK_DEPTH, MAX_TABLE_COLUMNS, tableGrid, withOwnColumns, type Block, type BlockId, type Doc, type SchemaSpec, type TableProblem } from "@molat/engine";

/** The most blocks, nested ones included, a document may have to be merged. */
export const maxMergeBlocks = 100_000;

/** The most table grid slots one merge reads to check the tables it merged inside; past it, a merged table is a conflict. */
export const maxMergeGridSlots = 3_000_000;

/** What went wrong with one block that both sides touched. */
export type BlockConflictKind =
  /** Both sides changed the block, differently. Theirs stays in place and our version follows it as a copy with a new id. */
  | "edited-on-both-sides"
  /** One side changed the block and the other deleted it, or something in it that the first side moved there. The changed block stays. */
  | "edited-and-deleted";

export interface BlockConflict {
  readonly blockId: BlockId;
  readonly kind: BlockConflictKind;
  /** For "edited-on-both-sides": the id of our copy of the block (the block `blockId` is theirs). */
  readonly ourCopyId?: BlockId;
  /** For "edited-and-deleted": whose changed block stays. */
  readonly keptSide?: "ours" | "theirs";
}

export interface BlockMerge {
  readonly doc: Doc;
  /** Empty when the two sides touched different blocks. A conflict never drops a side's text. */
  readonly conflicts: readonly BlockConflict[];
}

interface Side {
  /** Top-level block ids in order. */
  readonly order: readonly BlockId[];
  readonly blocks: ReadonlyMap<BlockId, Block>;
  /** Every id in the tree, nested blocks included. */
  readonly ids: ReadonlySet<BlockId>;
}

/** Every id in the tree, or null when one repeats, the tree is deeper than `MAX_BLOCK_DEPTH` or it has too many blocks. */
function idsInTree(blocks: readonly Block[], into: Set<BlockId> = new Set()): Set<BlockId> | null {
  const stack: { readonly block: Block; readonly depth: number }[] = blocks.map((block) => ({ block, depth: 1 }));
  while (stack.length > 0) {
    const { block, depth } = stack.pop()!;
    if (depth > MAX_BLOCK_DEPTH || typeof block.id !== "string" || into.has(block.id) || into.size >= maxMergeBlocks) return null;
    into.add(block.id);
    for (const child of block.children ?? []) stack.push({ block: child, depth: depth + 1 });
  }
  return into;
}

/** The value as text with its keys in sorted order, so two values with the same content have the same key. */
function keyOf(value: unknown): string {
  return JSON.stringify(value, (_name, part: unknown) => {
    if (typeof part !== "object" || part === null || Array.isArray(part)) return part;
    const names = Object.keys(part);
    // Most objects (text runs, marks) already list their keys in order: they are written as they are.
    if (isSorted(names)) return part;
    const sorted: Record<string, unknown> = Object.create(null);
    for (const name of names.sort()) sorted[name] = (part as Record<string, unknown>)[name];
    return sorted;
  });
}

function isSorted(names: readonly string[]): boolean {
  for (let i = 1; i < names.length; i++) if (names[i - 1]! > names[i]!) return false;
  return true;
}

/**
 * Content numbers for blocks: two blocks get the same number exactly when they are equal, key order aside, and two
 * blocks get the same shell number when they are equal apart from their children. A block's number is built from its
 * shell and its children's numbers, so numbering a tree is linear in its size however deep it is.
 */
export function blockNumbering() {
  const numbersByKey = new Map<string, number>();
  const numbers = new Map<Block, number>();
  const shellNumbers = new Map<Block, number>();
  const numberFor = (key: string): number => {
    let number = numbersByKey.get(key);
    if (number === undefined) {
      number = numbersByKey.size;
      numbersByKey.set(key, number);
    }
    return number;
  };
  // Recursion depth is capped: `idsInTree` checked every tree first, or the reader did.
  const number = (block: Block): number => {
    const known = numbers.get(block);
    if (known !== undefined) return known;
    const { children, ...shell } = block;
    const shellNumber = numberFor(`s${keyOf(shell)}`);
    const blockNumber = numberFor(children === undefined ? `b${shellNumber}` : `b${shellNumber}:${children.map(number).join(",")}`);
    shellNumbers.set(block, shellNumber);
    numbers.set(block, blockNumber);
    return blockNumber;
  };
  const shellNumber = (block: Block): number => {
    number(block);
    return shellNumbers.get(block)!;
  };
  return { number, shellNumber };
}

type BlockNumbering = ReturnType<typeof blockNumbering>;

function sideOf(doc: Doc): Side | null {
  const ids = idsInTree(doc.blocks);
  if (ids === null) return null;
  const blocks = new Map<BlockId, Block>();
  for (const block of doc.blocks) blocks.set(block.id, block);
  return { order: doc.blocks.map((block) => block.id), blocks, ids };
}

function sameSequence(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * The merge of a container block both sides changed differently, made inside it: its children are merged by id, and
 * so on down. Null when that can't be done cleanly, so the whole block is a conflict: a side isn't a container, both
 * sides changed the block's own fields (type, attrs) differently, both sides changed which children it has or their
 * order (in a list both may add and delete items; elsewhere only one side may, or a table could come out wrong), or a child
 * is changed differently on both sides or changed on one and deleted on the other. A table is also a conflict when one
 * side changed a cell's span and the other its rows or columns, or when the merged grid has a problem neither side had;
 * a list, when one side turned it into another kind and the other added an item of the old kind.
 */
function mergeInside(base: Block, ours: Block, theirs: Block, merge: InsideMerge): Block | null {
  if (base.children === undefined || ours.children === undefined || theirs.children === undefined) return null;
  const { shellNumber } = merge.numbering;
  let shell: Block;
  if (shellNumber(ours) === shellNumber(base)) shell = theirs;
  else if (shellNumber(theirs) === shellNumber(base) || shellNumber(theirs) === shellNumber(ours)) shell = ours;
  else return null;
  const isTable = base.type === "table";
  if (isTable) {
    // A changed span is a change to the whole table: it can't merge with rows or columns added, deleted or moved on the other side.
    const [baseShape, oursShape, theirsShape] = [tableShapeOf(base), tableShapeOf(ours), tableShapeOf(theirs)];
    const isOursSpanChanged = hasSpanChanged(baseShape, oursShape);
    const isTheirsSpanChanged = hasSpanChanged(baseShape, theirsShape);
    if ((isOursSpanChanged && hasRowsOrColumnsChanged(baseShape, theirsShape)) || (isTheirsSpanChanged && hasRowsOrColumnsChanged(baseShape, oursShape))) return null;
  }
  const isList = [base, ours, theirs].every(({ type }) => merge.listTypes.has(type));
  const children = mergeChildren(base.children, ours.children, theirs.children, isList, merge);
  if (children === null) return null;
  const merged: Block = { ...shell, children };
  // One side made it another kind of list, whose items are of another type: an item only the other side has would be out of place.
  if (isList && ours.type !== theirs.type) {
    const itemTypes = new Set((shell === ours ? ours : theirs).children!.map(({ type }) => type));
    if (children.some(({ type }) => !itemTypes.has(type))) return null;
  }
  return isTable && !hasOnlyKnownGridProblems(merged, [ours, theirs], merge) ? null : merged;
}

/** The schema's list blocks: their items are independent of each other, so both sides may add and delete some. */
export function listTypesOf(schema: SchemaSpec): Set<string> {
  return new Set(Object.entries(schema.blocks).flatMap(([type, spec]) => (spec.list === true ? [type] : [])));
}

/** What a merge inside containers carries along: the content numbers, the block types that are lists, and how many grid slots it may still read. */
interface InsideMerge {
  readonly numbering: BlockNumbering;
  readonly listTypes: ReadonlySet<string>;
  gridSlotsLeft: number;
}

/** A cell's span: a whole number of at least 1, as the table grid reads it. */
function spanOf(value: unknown): number {
  return Number.isInteger(value) && (value as number) >= 1 ? (value as number) : 1;
}

/** The attr's own value, never one a plain object inherits. */
function attrOf(block: Block, name: string): unknown {
  return block.attrs !== undefined && Object.hasOwn(block.attrs, name) ? (block.attrs as Record<string, unknown>)[name] : undefined;
}

/** What a table's rows, columns and spans are: the ids of its rows and columns in order, and each cell's spans by id. */
interface TableShape {
  readonly rows: string;
  readonly columns: string;
  readonly spans: Map<BlockId, string>;
}

function tableShapeOf(table: Block): TableShape {
  const rows: BlockId[] = [];
  const columns: BlockId[] = [];
  const spans = new Map<BlockId, string>();
  for (const child of table.children ?? []) {
    if (child.type === "table_column") columns.push(child.id);
    if (child.type !== "table_row") continue;
    rows.push(child.id);
    for (const cell of child.children ?? []) spans.set(cell.id, `${spanOf(attrOf(cell, "rowspan"))}x${spanOf(attrOf(cell, "colspan"))}`);
  }
  return { rows: JSON.stringify(rows), columns: JSON.stringify(columns), spans };
}

/** Whether a cell the side kept spans differently than in the base, or a cell it added spans more than one slot. */
function hasSpanChanged(base: TableShape, side: TableShape): boolean {
  for (const [id, span] of side.spans) if (span !== (base.spans.get(id) ?? "1x1")) return true;
  return false;
}

function hasRowsOrColumnsChanged(base: TableShape, side: TableShape): boolean {
  return side.rows !== base.rows || side.columns !== base.columns;
}

/** About how many slots reading this table's grid visits: its rows times its width, plus what its cells span. */
function gridSlotsOf(table: Block): number {
  const rows = (table.children ?? []).filter((child) => child.type === "table_row");
  const columns = (table.children ?? []).filter((child) => child.type === "table_column").length;
  let widest = 0;
  let spanned = 0;
  for (const row of rows) {
    let width = 0;
    for (const cell of row.children ?? []) {
      const colspan = Math.min(spanOf(attrOf(cell, "colspan")), MAX_TABLE_COLUMNS);
      width += colspan;
      spanned += colspan * Math.min(spanOf(attrOf(cell, "rowspan")), rows.length) + 1;
    }
    widest = Math.max(widest, width);
  }
  return rows.length * Math.min(Math.max(columns, widest), MAX_TABLE_COLUMNS) + spanned + 1;
}

/** The table's grid problems as text, or null when its grid can't be read within what the merge may still read. */
function gridProblemsOf(table: Block, merge: InsideMerge): Set<string> | null {
  merge.gridSlotsLeft -= gridSlotsOf(table);
  if (merge.gridSlotsLeft < 0) return null;
  const grid = tableGrid(table);
  if (!grid.ok) return null;
  const { rows } = grid.value;
  // A gap is named by its row's id, not its index, so a row added above it on one side doesn't make it look new.
  return new Set(
    grid.value.problems.map((problem: TableProblem) =>
      JSON.stringify(problem.kind === "gap" ? [problem.kind, rows[problem.row]?.id ?? null, problem.column] : [problem.kind, problem.cellId]),
    ),
  );
}

/**
 * Whether every grid problem of the merged table (a cell over another, a slot no cell covers) was already in one of
 * the sides. A merge must never make a table worse than either side made it; when that can't be checked, it is a conflict.
 */
function hasOnlyKnownGridProblems(merged: Block, sides: readonly Block[], merge: InsideMerge): boolean {
  const problems = gridProblemsOf(merged, merge);
  if (problems === null) return false;
  if (problems.size === 0) return true;
  const known = new Set<string>();
  for (const side of sides) {
    const sideProblems = gridProblemsOf(side, merge);
    if (sideProblems === null) return false;
    for (const problem of sideProblems) known.add(problem);
  }
  return [...problems].every((problem) => known.has(problem));
}

/**
 * The order of the blocks a merge keeps, or null when both sides moved the same blocks differently. A side that moved
 * blocks decides the order; the other side's new blocks go after the block they followed there.
 */
function mergedOrder(base: readonly BlockId[], ours: readonly BlockId[], theirs: readonly BlockId[], kept: { has(id: BlockId): boolean }): BlockId[] | null {
  const [inBase, inOurs, inTheirs] = [new Set(base), new Set(ours), new Set(theirs)];
  const inAll = (id: BlockId): boolean => inBase.has(id) && inOurs.has(id) && inTheirs.has(id);
  const [baseOrder, oursOrder, theirsOrder] = [base.filter(inAll), ours.filter(inAll), theirs.filter(inAll)];
  const oursMoved = !sameSequence(oursOrder, baseOrder);
  const theirsMoved = !sameSequence(theirsOrder, baseOrder);
  if (oursMoved && theirsMoved && !sameSequence(oursOrder, theirsOrder)) return null;
  const [spine, other] = theirsMoved && !oursMoved ? [theirs, ours] : [ours, theirs];

  const onSpine = new Set(spine.filter((id) => kept.has(id)));
  const gaps = new Map<BlockId | "", BlockId[]>();
  let anchor: BlockId | "" = "";
  for (const id of other) {
    if (onSpine.has(id)) anchor = id;
    else if (kept.has(id)) {
      const gap = gaps.get(anchor);
      if (gap) gap.push(id);
      else gaps.set(anchor, [id]);
    }
  }
  const order = [...(gaps.get("") ?? [])];
  for (const id of onSpine) {
    order.push(id);
    for (const added of gaps.get(id) ?? []) order.push(added);
  }
  return order;
}

/** The children of a container merged by id, with no conflict left; null when that can't be done (see `mergeInside`). */
function mergeChildren(base: readonly Block[], ours: readonly Block[], theirs: readonly Block[], isList: boolean, merge: InsideMerge): Block[] | null {
  const idsOf = (blocks: readonly Block[]): BlockId[] => blocks.map((block) => block.id);
  const [baseIds, oursIds, theirsIds] = [idsOf(base), idsOf(ours), idsOf(theirs)];
  if (!isList && !sameSequence(oursIds, baseIds) && !sameSequence(theirsIds, baseIds) && !sameSequence(oursIds, theirsIds)) return null;
  const byId = (blocks: readonly Block[]): Map<BlockId, Block> => new Map(blocks.map((block) => [block.id, block]));
  const [baseById, oursById, theirsById] = [byId(base), byId(ours), byId(theirs)];
  const { number } = merge.numbering;
  const kept = new Map<BlockId, Block>();
  for (const id of new Set([...baseIds, ...oursIds, ...theirsIds])) {
    const inBase = baseById.get(id);
    const our = oursById.get(id);
    const their = theirsById.get(id);
    if (our === undefined || their === undefined) {
      const remaining = our ?? their;
      if (inBase === undefined) kept.set(id, remaining!);
      // A child one side deleted must be unchanged on the other side, or its edit would be lost.
      else if (remaining !== undefined && number(remaining) !== number(inBase)) return null;
    } else if (number(our) === number(their)) kept.set(id, our);
    else if (inBase === undefined) return null;
    else if (number(our) === number(inBase)) kept.set(id, their);
    else if (number(their) === number(inBase)) kept.set(id, our);
    else {
      const inside = mergeInside(inBase, our, their, merge);
      if (inside === null) return null;
      kept.set(id, inside);
    }
  }
  // Each side deleted what the other kept: an empty list is what neither wanted.
  if (kept.size === 0 && ours.length > 0 && theirs.length > 0) return null;
  return mergedOrder(baseIds, oursIds, theirsIds, kept)?.map((id) => kept.get(id)!) ?? null;
}

/**
 * Merges `ours` and `theirs`, two edits of `base`, block by block, by id. A block changed on one side only, added or
 * deleted on one side only, takes that side. A block both sides changed the same way is that change. A block one side
 * deleted and the other has in another container is a conflict of the top-level block it is in now. A container
 * (list, table, quote) both sides changed is merged inside, child by child, when that is clean: different items or
 * cells changed on each side, or items added to the same list (see `mergeInside`). Otherwise a block both sides changed differently, or one changed and
 * one deleted, is a top-level block conflict, reported in `conflicts`, and both texts stay (see `BlockConflictKind`),
 * in an order that depends only on the three documents.
 * Returns null when the documents can't be merged safely: an id repeats, the tree is too deep or too big, the sides
 * moved the same blocks differently, or a block can't be compared.
 * `schema` says which blocks are lists. Work is linear in the size of the three documents.
 */
export function mergeByBlock(base: Doc, ours: Doc, theirs: Doc, schema: SchemaSpec = defaultSchemaSpec): BlockMerge | null {
  let sides: [Side | null, Side | null, Side | null];
  const numbering = blockNumbering();
  try {
    sides = [sideOf(base), sideOf(ours), sideOf(theirs)];
    for (const side of sides) for (const block of side?.blocks.values() ?? []) numbering.number(block);
  } catch {
    // A block that JSON can't write (a cycle, attrs nested too deep for the stack) or that isn't shaped as a block.
    return null;
  }
  const [baseSide, oursSide, theirsSide] = sides;
  if (baseSide === null || oursSide === null || theirsSide === null) return null;
  const { number } = numbering;
  const insideMerge: InsideMerge = { numbering, listTypes: listTypesOf(schema), gridSlotsLeft: maxMergeGridSlots };

  const taken = new Set<BlockId>([...baseSide.ids, ...oursSide.ids, ...theirsSide.ids]);
  const nextCopyNumber = new Map<string, number>();
  const unusedId = (id: BlockId): BlockId => {
    const stem = `${id.slice(0, 50)}-m`;
    for (let copyNumber = nextCopyNumber.get(stem) ?? 1; ; copyNumber++) {
      const candidate = `${stem}${copyNumber}`;
      if (!taken.has(candidate)) {
        taken.add(candidate);
        nextCopyNumber.set(stem, copyNumber + 1);
        return candidate;
      }
    }
  };
  // The tree's depth is capped by `idsInTree`, so this recursion is too.
  const withNewIds = (block: Block): Block => ({ ...block, id: unusedId(block.id), ...(block.children ? { children: withOwnColumns(block, block.children.map(withNewIds)) } : {}) });

  const kept = new Map<BlockId, Block>();
  const copies = new Map<BlockId, Block>();
  const conflicts: BlockConflict[] = [];
  const keepBoth = (id: BlockId, our: Block, their: Block): void => {
    kept.set(id, their);
    const copy = withNewIds(our);
    copies.set(id, copy);
    conflicts.push({ blockId: id, kind: "edited-on-both-sides", ourCopyId: copy.id });
  };
  const seen = new Set<BlockId>();
  for (const id of [...baseSide.order, ...oursSide.order, ...theirsSide.order]) {
    if (seen.has(id)) continue;
    seen.add(id);
    const inBase = baseSide.blocks.get(id);
    const our = oursSide.blocks.get(id);
    const their = theirsSide.blocks.get(id);
    if (inBase !== undefined && our !== undefined && their !== undefined) {
      if (number(our) === number(inBase)) kept.set(id, their);
      else if (number(their) === number(inBase) || number(their) === number(our)) kept.set(id, our);
      else {
        const inside = mergeInside(inBase, our, their, insideMerge);
        if (inside !== null) kept.set(id, inside);
        else keepBoth(id, our, their);
      }
    } else if (inBase !== undefined) {
      // Deleted on one side (or both): it goes unless the other side changed it.
      const remaining = our ?? their;
      if (remaining !== undefined && number(remaining) !== number(inBase)) {
        kept.set(id, remaining);
        conflicts.push({ blockId: id, kind: "edited-and-deleted", keptSide: our === undefined ? "theirs" : "ours" });
      }
    } else if (our !== undefined && their !== undefined) {
      if (number(our) === number(their)) kept.set(id, their);
      else keepBoth(id, our, their);
    } else {
      kept.set(id, (our ?? their)!);
    }
  }

  const order = mergedOrder(baseSide.order, oursSide.order, theirsSide.order, kept);
  if (order === null) return null;
  const blocks: Block[] = [];
  for (const id of order) {
    blocks.push(kept.get(id)!);
    const copy = copies.get(id);
    if (copy) blocks.push(copy);
  }

  const doc: Doc = { blocks };
  // A block that moved between levels on one side can leave the same id twice.
  if (idsInTree(blocks) === null) return null;
  // A block one side deleted can still be there when the other side has it in another container: that is never undone without saying so.
  const isReported = new Set(conflicts.map(({ blockId }) => blockId));
  for (const block of blocks) {
    if (isReported.has(block.id)) continue;
    const ids = [...idsInTree([block])!].filter((id) => baseSide.ids.has(id));
    const isDeletedByUs = ids.some((id) => !oursSide.ids.has(id));
    if (isDeletedByUs || ids.some((id) => !theirsSide.ids.has(id))) conflicts.push({ blockId: block.id, kind: "edited-and-deleted", keptSide: isDeletedByUs ? "theirs" : "ours" });
  }
  return { doc, conflicts };
}
