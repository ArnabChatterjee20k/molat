// What changed between two versions of a document, block by block. Pure: no DOM.
import { MAX_BLOCK_DEPTH, type Block, type Doc } from "@molat/engine";
import { blockTypeName, shownText } from "@molat/view";
import { ATOM_CHARACTER, blockText } from "./doc-reading.ts";
import { MAX_SHOWN_CHARACTERS } from "./suggestion-reading.ts";

/** The most changes listed for one version. */
export const MAX_LISTED_CHANGES = 50;

/** How much unchanged text is kept before and after the part of a block that changed. */
const MAX_CONTEXT_CHARACTERS = 40;

export type VersionChangeKind = "added" | "removed" | "changed" | "moved" | "formatted";

/** One block's change. The texts are for showing: cut to `MAX_SHOWN_CHARACTERS`, on one line. */
export interface VersionChange {
  readonly kind: VersionChangeKind;
  /** What the block is, such as "Heading 2". */
  readonly blockType: string;
  /** Unchanged text before the change; for a block that was moved or formatted, its text. */
  readonly before: string;
  readonly removed: string;
  readonly added: string;
  readonly after: string;
}

export interface VersionChanges {
  /** In the order of the document, at most `MAX_LISTED_CHANGES`. */
  readonly changes: readonly VersionChange[];
  readonly total: number;
}

/** A block of one version, with its place in the tree. */
interface Placed {
  readonly block: Block;
  readonly parent: Placed | null;
  /** One past the last block inside this one, in document order. */
  end: number;
  /** Equal for blocks that are the same apart from their ids. */
  content: number;
  /** The same block in the other version. */
  match: Placed | null;
  /** Its position in document order. */
  readonly at: number;
}

/** Every block in document order, or null when the tree is deeper than a document may be. */
function placedBlocks(doc: Doc): Placed[] | null {
  const placed: Placed[] = [];
  const stack: { readonly block: Block; readonly parent: Placed | null; readonly depth: number }[] = [];
  const push = (blocks: readonly Block[], parent: Placed | null, depth: number): void => {
    for (let i = blocks.length - 1; i >= 0; i--) stack.push({ block: blocks[i]!, parent, depth });
  };
  push(doc.blocks, null, 1);
  while (stack.length > 0) {
    const { block, parent, depth } = stack.pop()!;
    if (depth > MAX_BLOCK_DEPTH) return null;
    const own: Placed = { block, parent, end: placed.length + 1, content: 0, match: null, at: placed.length };
    placed.push(own);
    push(block.children ?? [], own, depth + 1);
  }
  for (let i = placed.length - 1; i >= 0; i--) {
    const { parent, end } = placed[i]!;
    if (parent && end > parent.end) parent.end = end;
  }
  return placed;
}

/** The block without its id and its children, as text. */
function ownContent({ id: _id, children: _children, ...own }: Block): string {
  return JSON.stringify(own);
}

/** Numbers the blocks so that two have the same `content` exactly when they are the same, ids aside. */
function numberContent(versions: readonly (readonly Placed[])[]): void {
  const numbers = new Map<string, number>();
  for (const placed of versions) {
    const childNumbers = new Map<Placed, number[]>();
    // Backwards, so a block's children come before it.
    for (let i = placed.length - 1; i >= 0; i--) {
      const own = placed[i]!;
      const key = `${ownContent(own.block)}${(childNumbers.get(own) ?? []).join(",")}`;
      own.content = numbers.get(key) ?? numbers.size;
      numbers.set(key, own.content);
      if (!own.parent) continue;
      const siblings = childNumbers.get(own.parent);
      if (siblings) siblings.push(own.content);
      else childNumbers.set(own.parent, [own.content]);
    }
  }
}

/** Pairs the blocks of the two versions: by id, then those left over (a file that had no ids yet) by equal content, in order. */
function pairBlocks(older: readonly Placed[], newer: readonly Placed[]): void {
  const byId = new Map(older.map((own) => [own.block.id, own]));
  const pair = (now: Placed, was: Placed): void => {
    now.match = was;
    was.match = now;
  };
  for (const now of newer) {
    const was = byId.get(now.block.id);
    if (was && !was.match) pair(now, was);
  }
  const byContent = new Map<number, Placed[]>();
  // Backwards, so `pop` gives the first one.
  for (let i = older.length - 1; i >= 0; i--) {
    const was = older[i]!;
    if (was.match) continue;
    const same = byContent.get(was.content);
    if (same) same.push(was);
    else byContent.set(was.content, [was]);
  }
  for (const now of newer) {
    const was = now.match ? undefined : byContent.get(now.content)?.pop();
    if (was) pair(now, was);
  }
}

/** The blocks of a list that are not in its longest run that kept its order. */
function outOfOrder(siblings: readonly Placed[]): Placed[] {
  // The longest increasing subsequence of the old positions.
  const tails: number[] = [];
  const previous: number[] = [];
  siblings.forEach((own, i) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (siblings[tails[middle]!]!.match!.at < own.match!.at) low = middle + 1;
      else high = middle;
    }
    previous[i] = low > 0 ? tails[low - 1]! : -1;
    tails[low] = i;
  });
  const inOrder = new Set<number>();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]!) inOrder.add(i);
  return siblings.filter((_, i) => !inOrder.has(i));
}

/** The paired blocks that changed place among the blocks they are with, or went into another block. */
function movedBlocks(newer: readonly Placed[]): Set<Placed> {
  const moved = new Set<Placed>();
  const siblings = new Map<Placed | null, Placed[]>();
  for (const own of newer) {
    const { parent, match } = own;
    // A list that is new itself is listed as added, so what went into it isn't listed as moved.
    if (!match || (parent && !parent.match)) continue;
    if ((parent?.match ?? null) === match.parent) {
      const known = siblings.get(parent);
      if (known) known.push(own);
      else siblings.set(parent, [own]);
    } else if (own.block.id === match.block.id) moved.add(own);
  }
  for (const together of siblings.values()) for (const own of outOfOrder(together)) moved.add(own);
  return moved;
}

/** `text` as it is listed. An atom, such as a mention, has no text of its own. */
const listed = (text: string, max = MAX_SHOWN_CHARACTERS): string => shownText(text, max).replaceAll(ATOM_CHARACTER, "[object]");

/** The text of a block and the blocks inside it that `counts` takes, as far as it is shown. */
function textWithin(placed: readonly Placed[], outer: Placed, counts: (inside: Placed) => boolean): string {
  let text = "";
  for (let i = outer.at; i < outer.end && text.length <= MAX_SHOWN_CHARACTERS; i++) {
    const inside = placed[i]!;
    // A long block is cut before it is joined on, so many of them don't add up.
    const own = counts(inside) ? blockText(inside.block).slice(0, MAX_SHOWN_CHARACTERS + 1) : "";
    if (own !== "") text += ` ${own}`;
  }
  return listed(text.trim());
}

const isSpace = (character: string | undefined): boolean => character === undefined || /\s/.test(character);

/** The parts of two texts around what changed, on word boundaries. */
function changedText(was: string, now: string): Pick<VersionChange, "before" | "removed" | "added" | "after"> {
  const shorter = Math.min(was.length, now.length);
  let start = 0;
  while (start < shorter && was[start] === now[start]) start++;
  let end = 0;
  while (end < shorter - start && was[was.length - 1 - end] === now[now.length - 1 - end]) end++;
  // Whole words, unless one side already ends at a word.
  while (start > 0 && !isSpace(was[start - 1]) && !(isSpace(was[start]) && isSpace(now[start]))) start--;
  while (end > 0 && !isSpace(was[was.length - end]) && !(isSpace(was[was.length - end - 1]) && isSpace(now[now.length - end - 1]))) end--;
  const lead = now.slice(0, start);
  const trail = now.slice(now.length - end);
  const leadCut = lead.length > MAX_CONTEXT_CHARACTERS ? lead.length - MAX_CONTEXT_CHARACTERS : 0;
  return {
    before: listed(leadCut > 0 ? `…${lead.slice(isLowSurrogate(lead, leadCut) ? leadCut + 1 : leadCut)}` : lead),
    removed: listed(was.slice(start, was.length - end)),
    added: listed(now.slice(start, now.length - end)),
    after: listed(trail, MAX_CONTEXT_CHARACTERS),
  };
}

const isLowSurrogate = (text: string, at: number): boolean => text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff;

/**
 * The blocks that `newer` added, removed, changed, moved or formatted since `older` (null: there was no document).
 * Blocks are the same when their ids are, or, in a version saved before the file had ids, when their content is. A
 * block that was added, removed or moved stands for the blocks inside it. Null when a version nests too deep.
 */
export function versionChanges(older: Doc | null, newer: Doc | null): VersionChanges | null {
  const was = placedBlocks(older ?? { blocks: [] });
  const now = placedBlocks(newer ?? { blocks: [] });
  if (!was || !now) return null;
  numberContent([was, now]);
  pairBlocks(was, now);
  const moved = movedBlocks(now);

  const changes: VersionChange[] = [];
  let total = 0;
  const list = (own: Placed, kind: VersionChangeKind, texts: () => Partial<VersionChange>): void => {
    if (++total > MAX_LISTED_CHANGES) return;
    changes.push({ kind, blockType: blockTypeName(own.block.type, own.block.attrs), before: "", removed: "", added: "", after: "", ...texts() });
  };
  const isNew = (own: Placed): boolean => !own.match;

  // Removed blocks are listed after the block they followed.
  const removedAfter = new Map<Placed | null, Placed[]>();
  let previous: Placed | null = null;
  for (const own of was) {
    if (own.match) previous = own.match;
    else if (!own.parent || own.parent.match) {
      const gap = removedAfter.get(previous);
      if (gap) gap.push(own);
      else removedAfter.set(previous, [own]);
    }
  }
  const listRemoved = (after: Placed | null): void => {
    for (const own of removedAfter.get(after) ?? []) list(own, "removed", () => ({ removed: textWithin(was, own, isNew) }));
  };

  listRemoved(null);
  for (const own of now) {
    if (!own.match) {
      if (!own.parent || own.parent.match) list(own, "added", () => ({ added: textWithin(now, own, isNew) }));
      continue;
    }
    if (own.content !== own.match.content && ownContent(own.block) !== ownContent(own.match.block)) {
      const [oldText, newText] = [blockText(own.match.block), blockText(own.block)];
      if (oldText === newText) list(own, "formatted", () => ({ before: textWithin(now, own, () => true) }));
      else list(own, "changed", () => changedText(oldText, newText));
    } else if (moved.has(own) && !(own.parent && moved.has(own.parent))) {
      list(own, "moved", () => ({ before: textWithin(now, own, () => true) }));
    }
    listRemoved(own);
  }
  return { changes, total };
}
