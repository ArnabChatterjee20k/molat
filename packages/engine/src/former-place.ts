// The empty blocks that keep the former place of blocks suggested to move (`moved` on a "remove"
// suggestion). They are part of the stored document, so rejecting a move knows where to put the
// block back, but no content of it: exports, slides and agent reads leave them out.
import type { Block, Doc } from "./model.ts";
import { pendingSuggestion } from "./review.ts";

/**
 * Whether a block only keeps the former place of a block suggested to move: an empty line, or a container
 * around one where no line can stand. With anything else in it (text typed there, an image), it is content like any other.
 */
export function isFormerPlace(block: Block): boolean {
  const pending = pendingSuggestion(block);
  return pending?.kind === "remove" && pending.moved !== undefined && isEmptyLine(block);
}

function isEmptyLine(block: Block): boolean {
  const stack: Block[] = [block];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.children ? current.children.length === 0 : current.content?.length !== 0) return false;
    for (const child of current.children ?? []) stack.push(child);
  }
  return true;
}

/** Whether a block keeps a former place, or is a container left with nothing but such blocks, which goes once the moves are accepted. */
export function holdsOnlyFormerPlaces(block: Block): boolean {
  // Most blocks, told apart without a walk: callers ask this of every block in a long list.
  if (block.suggestion === undefined && (block.children === undefined || block.children.length === 0)) return false;
  const stack: Block[] = [block];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (isFormerPlace(current)) continue;
    if (!current.children || current.children.length === 0) return false;
    for (const child of current.children) stack.push(child);
  }
  return true;
}

/**
 * The document without the blocks that only keep former places, and without containers left with
 * nothing else: each moved block shows once, where it is now. Returns `doc` itself when it has none.
 * Linear in the document, at any depth.
 */
export function withoutFormerPlaces(doc: Doc): Doc {
  // Every container after the blocks around it, so the reverse order builds each from finished children.
  const containers: Block[] = [];
  const stack: Block[] = [...doc.blocks];
  let isAny = false;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (isFormerPlace(current)) isAny = true;
    else if (current.children && current.children.length > 0) {
      containers.push(current);
      for (const child of current.children) stack.push(child);
    }
  }
  if (!isAny) return doc;
  const kept = new Map<Block, Block | null>();
  const keptOf = (block: Block): Block | null => (isFormerPlace(block) ? null : kept.has(block) ? kept.get(block)! : block);
  const childrenOf = (blocks: readonly Block[]): Block[] => blocks.map(keptOf).filter((block): block is Block => block !== null);
  for (let i = containers.length - 1; i >= 0; i--) {
    const container = containers[i]!;
    const children = childrenOf(container.children!);
    if (children.length === 0) kept.set(container, null);
    else if (children.length < container.children!.length || children.some((child, at) => child !== container.children![at])) kept.set(container, { ...container, children });
  }
  const blocks = childrenOf(doc.blocks);
  // A document always has a block: one that only keeps former places reads as an empty line.
  return blocks.length > 0 ? { ...doc, blocks } : doc;
}
