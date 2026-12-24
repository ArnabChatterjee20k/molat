// Whether the blocks an edit touches can be told for sure in a file that changed since: some have no id there, or share one.
import { blockHash, type Block, type BlockId, type Doc } from "@molat/engine";
import { blockNumbering } from "./merge-blocks.ts";
import { blockNames, stableIdsOf } from "./stable-ids.ts";

/** A document as read from a file, and which of its ids the file can't vouch for. */
export interface FileDoc {
  readonly doc: Doc;
  /** The ids that aren't written in the file (see `withStableIds`). */
  readonly unwritten: ReadonlySet<BlockId>;
  /** The ids the file has more than once, on copied lines: the first block has it here, which may be the copy. */
  readonly writtenTwice: ReadonlySet<BlockId>;
}

/**
 * Whether `ours`, an edit of `base`, touches a block that can't be told for sure in `theirs`: the edit could land on
 * another block with the same text, or get lost. Such a block may not be edited, deleted or moved, and nothing may be
 * added right after it. See `unsureBlocks` for which ones are. Linear in the size of the three documents.
 */
export function editsUnsureBlock(base: FileDoc, ours: Doc, theirs: FileDoc): boolean {
  const [inBase, inTheirs, inOurs] = [spotsOf(base.doc), spotsOf(theirs.doc), spotsOf(ours)];
  const unsure = unsureBlocks(base, inBase, theirs, inTheirs);
  if (unsure.size === 0) return false;

  const { number } = blockNumbering();
  const parents = new Set<Block | null>();
  for (const id of unsure) {
    const was = inBase.get(id)!;
    const now = inOurs.get(id);
    if (!now || now.parent?.id !== was.parent?.id || number(now.block) !== number(was.block)) return true;
    parents.add(was.parent);
  }
  // Moved: the blocks around it that are still there are in another order.
  for (const parent of parents) {
    const own = parent === null ? ours : { blocks: inOurs.get(parent.id)!.block.children ?? [] };
    const stillThere = new Set(own.blocks.map(({ id }) => id));
    const was = (parent === null ? base.doc.blocks : parent.children!).filter(({ id }) => stillThere.has(id));
    const wasThere = new Set(was.map(({ id }) => id));
    if (own.blocks.filter(({ id }) => wasThere.has(id)).some(({ id }, at) => id !== was[at]!.id)) return true;
  }
  // What was added goes after the block it follows that is still in the file.
  const addsAfterUnsure = (blocks: readonly Block[]): boolean => {
    let isAfterUnsure = false;
    for (const { id, children } of blocks) {
      if (!inBase.has(id)) {
        if (isAfterUnsure) return true;
      } else if (unsure.has(id)) isAfterUnsure = true;
      else if (inTheirs.has(id)) isAfterUnsure = false;
      if (children && addsAfterUnsure(children)) return true;
    }
    return false;
  };
  return addsAfterUnsure(ours.blocks);
}

/**
 * The blocks of `base` that can't be told for sure in `theirs`. An id written once in both files is trusted, unless a
 * save may have written it on another block. That can only happen to an id that follows from the block's text and order
 * (see `withStableIds`): when its line lost it, an equal line without one gets the same. So a block is unsure when:
 * - its id is written twice in a file, or was written in `base` and is on a block without one in `theirs`;
 * - its id is gone from `theirs`, where a block that is or may be new there has the same text: only the id may be gone;
 * - it had no id in `base`, and where the blocks with its text are differs between the two files, or it is in another
 *   block now, which gives it another id;
 * - its id is written in both files but follows from its text there, and nothing around the block is the same as before.
 *   When no other block has its text, lines that were typed around it don't count (see `keptAround`);
 * - its id is written like that, a block with its text had no id in `base`, and where those are differs;
 * - it is a list or item whose id isn't its own, and some of what it had is elsewhere, all of it is gone, or
 *   what it starts with is unsure.
 */
function unsureBlocks(base: FileDoc, inBase: ReadonlyMap<BlockId, Spot>, theirs: FileDoc, inTheirs: ReadonlyMap<BlockId, Spot>): Set<BlockId> {
  const [baseNames, theirNames] = [blockNames(base.doc.blocks), blockNames(theirs.doc.blocks)];
  const repeated = new Set([...repeatedIn(baseNames), ...repeatedIn(theirNames)]);
  const [before, after] = [placesOf(base.doc, baseNames, repeated), placesOf(theirs.doc, theirNames, repeated)];
  const isMoved = (name: string): boolean => repeated.has(name) && before.get(name) !== after.get(name);
  const unwrittenNames = new Set([...base.unwritten].map((id) => baseNames.get(inBase.get(id)!.block)!));
  const stableInTheirs = stableIdsOf(theirs.doc, theirNames);
  const [keptInBase, keptInTheirs] = [keptAround(base.doc, inTheirs, true), keptAround(theirs.doc, inBase, false)];
  /** Whether an id written in both files may be on another block now. */
  const mayBeAnother = (id: BlockId): boolean => {
    if (!stableInTheirs.has(id)) return false;
    const [was, now] = [inBase.get(id)!, inTheirs.get(id)!];
    const name = baseNames.get(was.block)!;
    if (unwrittenNames.has(name) && isMoved(name)) return true;
    if (was.previous === now.previous || was.next === now.next) return false;
    const [keptBefore, keptNow] = [keptInBase.get(id)!, keptInTheirs.get(id)!];
    const isSameSpot = (["previous", "next"] as const).some((side) => keptBefore[side] !== null && keptBefore[side] === keptNow[side]);
    return repeated.has(name) || !isSameSpot;
  };
  const newNames = new Set<string>();
  for (const [{ id }, name] of theirNames) if (theirs.unwritten.has(id) || !inBase.has(id) || base.unwritten.has(id) || mayBeAnother(id)) newNames.add(name);

  const unsure = new Set<BlockId>();
  // Children first: whether a list is unsure can follow from what is in it.
  for (const [id, { block }] of [...inBase].reverse()) {
    const name = baseNames.get(block)!;
    const isWritten = !base.unwritten.has(id);
    const isInTheirs = inTheirs.has(id);
    let isUnsure = base.writtenTwice.has(id) || theirs.writtenTwice.has(id);
    if (!isWritten) isUnsure ||= isMoved(name) || (!isInTheirs && newNames.has(name));
    else if (!isInTheirs) isUnsure ||= newNames.has(name);
    else isUnsure ||= theirs.unwritten.has(id) || mayBeAnother(id);
    if (!isUnsure && block.children?.length && (!isWritten || stableInTheirs.has(id))) {
      const isStillHere = (child: Block): boolean => inTheirs.get(child.id)?.parent?.id === id;
      isUnsure = unsure.has(block.children[0]!.id) || !block.children.some(isStillHere) || block.children.some((child) => inTheirs.has(child.id) && !isStillHere(child));
    }
    if (isUnsure) unsure.add(id);
  }
  return unsure;
}

/** The ids that stand in more than one block comment of a file's text. */
export function idsWrittenTwice(text: string): Set<BlockId> {
  const [seen, twice] = [new Set<BlockId>(), new Set<BlockId>()];
  // One comment can have several: a list's, its item's and the text's.
  for (const [, ids] of text.matchAll(/<!-- b:([^\s<>]+) -->/g)) for (const id of ids!.split("/")) (seen.has(id) ? twice : seen).add(id);
  return twice;
}

function repeatedIn(names: ReadonlyMap<Block, string>): Set<string> {
  const [seen, repeated] = [new Set<string>(), new Set<string>()];
  for (const name of names.values()) (seen.has(name) ? repeated : seen).add(name);
  return repeated;
}

/**
 * Where the blocks of each repeated name are, as text. A place is a stretch of the document from one block with a name
 * of its own to the next, with the ids of all repeated blocks in it: two equal places hold the same blocks.
 */
function placesOf(doc: Doc, names: ReadonlyMap<Block, string>, repeated: ReadonlySet<string>): Map<string, string> {
  const places = new Map<string, string[]>();
  let start = "";
  let stretch: string[] = [];
  let stretchNames: string[] = [];
  const endStretch = (end: string): void => {
    if (stretch.length > 0) {
      // Many blocks can share a long stretch, so each keeps only its hash.
      const place = blockHash({ id: "", type: "place", attrs: { start, stretch, end } });
      for (const name of stretchNames) {
        const known = places.get(name);
        if (known) known.push(place);
        else places.set(name, [place]);
      }
    }
    start = end;
    stretch = [];
    stretchNames = [];
  };
  const walk = (blocks: readonly Block[], depth: number): void => {
    for (const block of blocks) {
      const name = names.get(block)!;
      if (repeated.has(name)) {
        stretch.push(`${depth} ${block.id}`);
        stretchNames.push(name);
      } else endStretch(`${depth} ${block.id}`);
      if (block.children) walk(block.children, depth + 1);
    }
  };
  walk(doc.blocks, 0);
  endStretch("");
  return new Map([...places].map(([name, all]) => [name, all.join(" ")]));
}

/**
 * The nearest block before and after each block of `doc` that `other` has in the same parent: what stays around it when
 * lines are typed. Where there is none, the parent it is in. With `isPast`, null when a block between them is gone.
 */
function keptAround(doc: Doc, other: ReadonlyMap<BlockId, Spot>, isPast: boolean): Map<BlockId, Kept> {
  const kept = new Map<BlockId, Kept>();
  const walk = (blocks: readonly Block[], parent: BlockId | undefined): void => {
    const end = `in ${parent ?? ""}`;
    const nearest = (ids: readonly BlockId[]): (string | null)[] => {
      let last: string | null = end;
      return ids.map((id) => {
        const before = last;
        const now = other.get(id);
        if (now && now.parent?.id === parent) last = id;
        else if (isPast) last = null;
        return before;
      });
    };
    const ids = blocks.map(({ id }) => id);
    const [previous, next] = [nearest(ids), nearest([...ids].reverse()).reverse()];
    blocks.forEach(({ id, children }, at) => {
      kept.set(id, { previous: previous[at]!, next: next[at]! });
      if (children) walk(children, id);
    });
  };
  walk(doc.blocks, undefined);
  return kept;
}

interface Kept {
  readonly previous: string | null;
  readonly next: string | null;
}

/** Where a block is: what it is in, and the block before and after it there (at an end, what it is in). */
interface Spot {
  readonly block: Block;
  readonly parent: Block | null;
  readonly previous: string;
  readonly next: string;
}

function spotsOf(doc: Doc): Map<BlockId, Spot> {
  const spots = new Map<BlockId, Spot>();
  const walk = (blocks: readonly Block[], parent: Block | null): void => {
    const end = `in ${parent?.id ?? ""}`;
    blocks.forEach((block, at) => {
      spots.set(block.id, { block, parent, previous: blocks[at - 1]?.id ?? end, next: blocks[at + 1]?.id ?? end });
      if (block.children) walk(block.children, block);
    });
  };
  walk(doc.blocks, null);
  return spots;
}
