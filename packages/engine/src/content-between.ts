// The document's content between two points, as blocks that can be put somewhere else.
import { contentLength, sliceContent } from "./inline.ts";
import type { Block, Point } from "./model.ts";
import type { Schema } from "./create-schema.ts";

/** A block of the content between two points. `isPart`: one of them is in it. `isWhole`: nothing in it is outside them. */
interface Taken {
  readonly block: Block;
  readonly isPart: boolean;
  readonly isWhole: boolean;
  readonly children?: readonly Taken[];
}

/**
 * The blocks from `from` to `to` (in document order): text blocks at the ends with only their covered text, and
 * containers around the ends with only their covered children. A container that holds all of it is left out, except
 * around list items, which only a list can hold. Null when an end is in a table and the other outside that cell:
 * part of a table can't stand on its own. The blocks keep their ids. `keepsItem`: whether one list item that is there
 * from start to end stays an item, in its list.
 */
export function contentBetween(blocks: readonly Block[], from: Point, to: Point, schema: Schema, keepsItem: (item: Block) => boolean = () => false): Block[] | null {
  const reader: Reader = { from, to, place: "before" };
  let taken: readonly Taken[] = take(blocks, reader);
  for (;;) {
    const only: Taken | undefined = taken.length === 1 ? taken[0] : undefined;
    if (!only?.isPart || !only.children) break;
    const isAroundItems = only.children.some(({ block }) => !schema.topLevel.has(block.type));
    const item = isAroundItems && only.children.length === 1 ? only.children[0]! : undefined;
    if (isAroundItems && (!item?.isPart || (item.isWhole && keepsItem(item.block)))) break;
    taken = only.children;
  }
  return taken.some(cutsTable) ? null : taken.map(({ block }) => block);
}

interface Reader {
  readonly from: Point;
  readonly to: Point;
  place: "before" | "between" | "after";
}

function take(blocks: readonly Block[], reader: Reader): Taken[] {
  const taken: Taken[] = [];
  for (const block of blocks) {
    if (reader.place === "after") break;
    const wasBetween = reader.place === "between";
    if (block.content) {
      const isFirst = block.id === reader.from.blockId;
      const isLast = block.id === reader.to.blockId;
      if (isFirst) reader.place = "between";
      if (reader.place === "between") {
        const content = isFirst || isLast ? sliceContent(block.content, isFirst ? reader.from.offset : 0, isLast ? reader.to.offset : contentLength(block.content)) : block.content;
        taken.push({ block: content === block.content ? block : { ...block, content }, isPart: isFirst || isLast, isWhole: contentLength(content) === contentLength(block.content) });
      }
      if (isLast) reader.place = "after";
      continue;
    }
    const children = take(block.children ?? [], reader);
    if (wasBetween && reader.place === "between") taken.push({ block, isPart: false, isWhole: true });
    else if (children.length > 0) {
      const isWhole = children.length === block.children!.length && children.every((child) => child.isWhole);
      taken.push({ block: { ...block, children: children.map((child) => child.block) }, isPart: true, isWhole, children });
    }
  }
  return taken;
}

function cutsTable({ block, isPart, children }: Taken): boolean {
  return isPart && children !== undefined && (block.type === "table" || children.some(cutsTable));
}

/** Whether any of the blocks, at any depth, passes `test`. */
export function someBlock(blocks: readonly Block[], test: (block: Block) => boolean): boolean {
  const pending = [...blocks];
  while (pending.length > 0) {
    const block = pending.pop()!;
    if (test(block)) return true;
    for (const child of block.children ?? []) pending.push(child);
  }
  return false;
}
