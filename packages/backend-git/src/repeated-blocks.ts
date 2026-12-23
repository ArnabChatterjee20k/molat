// Whether an edit can be told apart from one to another block with the same text, for blocks a file has no ids for.
import { blockHash, type Block, type BlockId, type Doc } from "@molat/engine";
import { blockNumbering } from "./merge-blocks.ts";

/** A document as read from a file, and what each block without an id there goes by (see `withStableIds`). */
export interface NamedDoc {
  readonly doc: Doc;
  readonly names: ReadonlyMap<BlockId, string>;
}

/**
 * Whether `ours`, an edit of `base`, touches a block that can't be told for sure in `theirs`. Blocks without an id that
 * go by the same name are known by their order only. When their number, order or surroundings differ between `base` and
 * `theirs`, the first one here may be the second one there, so none of them may be edited, deleted or moved, and nothing
 * may be added right after one: the edit could land on the wrong block. Linear in the size of the three documents.
 */
export function editsUnsureBlock(base: NamedDoc, ours: Doc, theirs: NamedDoc): boolean {
  const repeated = new Set([...repeatedNames(base.names), ...repeatedNames(theirs.names)]);
  if (repeated.size === 0) return false;
  const [before, after] = [placesOf(base, repeated), placesOf(theirs, repeated)];
  const isUnsure = (id: BlockId): boolean => {
    const name = base.names.get(id);
    return name !== undefined && repeated.has(name) && before.get(name) !== after.get(name);
  };

  const { number } = blockNumbering();
  const [inBase, inOurs] = [spotsOf(base.doc), spotsOf(ours)];
  for (const [id, was] of inBase) {
    if (!isUnsure(id)) continue;
    const now = inOurs.get(id);
    if (!now || now.parent !== was.parent || now.previous !== was.previous || now.next !== was.next || number(now.block) !== number(was.block)) return true;
  }
  // What was added goes after the block it follows that is still in the file.
  const inTheirs = new Set(spotsOf(theirs.doc).keys());
  const addsAfterUnsure = (blocks: readonly Block[]): boolean => {
    let isAfterUnsure = false;
    for (const { id, children } of blocks) {
      if (!inBase.has(id)) {
        if (isAfterUnsure) return true;
      } else if (isUnsure(id)) isAfterUnsure = true;
      else if (inTheirs.has(id)) isAfterUnsure = false;
      if (children && addsAfterUnsure(children)) return true;
    }
    return false;
  };
  return addsAfterUnsure(ours.blocks);
}

function repeatedNames(names: ReadonlyMap<BlockId, string>): Set<string> {
  const [seen, repeated] = [new Set<string>(), new Set<string>()];
  for (const name of names.values()) (seen.has(name) ? repeated : seen).add(name);
  return repeated;
}

/**
 * Where the blocks of each repeated name are, as text. A place is a stretch of the document from one block that is known
 * for sure to the next, with every repeated block in it: two equal places hold the same blocks.
 */
function placesOf({ doc, names }: NamedDoc, repeated: ReadonlySet<string>): Map<string, string> {
  const places = new Map<string, string[]>();
  let start = "";
  let stretch: string[] = [];
  const endStretch = (end: string): void => {
    if (stretch.length > 0) {
      // Many blocks can share a long stretch, so each keeps only its hash.
      const place = blockHash({ id: "", type: "place", attrs: { start, stretch, end } });
      for (const own of stretch) {
        const name = own.slice(own.indexOf(" ") + 1);
        const known = places.get(name);
        if (known) known.push(place);
        else places.set(name, [place]);
      }
    }
    start = end;
    stretch = [];
  };
  const walk = (blocks: readonly Block[], depth: number): void => {
    for (const { id, children } of blocks) {
      const name = names.get(id);
      if (name !== undefined && repeated.has(name)) stretch.push(`${depth} ${name}`);
      else endStretch(`${depth} ${name ?? `id ${id}`}`);
      if (children) walk(children, depth + 1);
    }
  };
  walk(doc.blocks, 0);
  endStretch("");
  return new Map([...places].map(([name, all]) => [name, all.join(" ")]));
}

interface Spot {
  readonly block: Block;
  readonly parent: BlockId | null;
  readonly previous: BlockId | undefined;
  readonly next: BlockId | undefined;
}

function spotsOf(doc: Doc): Map<BlockId, Spot> {
  const spots = new Map<BlockId, Spot>();
  const walk = (blocks: readonly Block[], parent: BlockId | null): void => {
    blocks.forEach((block, at) => {
      spots.set(block.id, { block, parent, previous: blocks[at - 1]?.id, next: blocks[at + 1]?.id });
      if (block.children) walk(block.children, block.id);
    });
  };
  walk(doc.blocks, null);
  return spots;
}
