// Lines whose text is in more than one place (#1067).
//
// A join of two blocks whose texts aren't next to each other leaves both texts where they are. An end marker in
// the first one's text holds the second: its text is shown there. The second one's entry names that marker
// (`joinedAt`), so of several markers one counts. A block shows itself again when no shown text has its marker.
import type { BlockId } from "@molat/engine";
import type { Hold, Segment, Unit } from "./segments.ts";

/** What is known of the blocks with text, before any is held by another. */
export interface TextBlocks {
  /** The segment a block shows; undefined for one that isn't stored or shows no text. */
  readonly segmentOf: (id: BlockId) => Segment | undefined;
  /** The marker that a block's entry names. */
  readonly joinedAt: (id: BlockId) => string | undefined;
  /** Whether a block would be shown if no other held it: not one stored under a missing block, or too deep. */
  readonly hasPlace: (id: BlockId) => boolean;
}

/** Which blocks show the text of others. */
export interface HeldTexts {
  /** For each block held by another: the block whose text has its marker. That one can be held too. */
  readonly holderOf: ReadonlyMap<BlockId, BlockId>;
  /** The block a marker shows, or undefined when it shows none. */
  heldBy(hold: Hold): BlockId | undefined;
}

/**
 * Works out which blocks are held, given the blocks whose segments have markers, in the order of their texts. Of two
 * markers with the token an entry names, the first counts. Blocks that hold each other in a ring would show
 * nowhere: the one with the smallest id shows itself, of those with a place if any has one. A block whose holder is
 * shown nowhere shows itself. Linear in the markers.
 */
export function heldTexts(holders: Iterable<BlockId>, { segmentOf, joinedAt, hasPlace }: TextBlocks): HeldTexts {
  const holderOf = new Map<BlockId, BlockId>();
  /** The marker that shows each held block. */
  const shownAt = new Map<BlockId, Hold>();
  for (const holder of holders) {
    for (const hold of segmentOf(holder)?.holds ?? []) {
      const { block } = hold;
      if (holderOf.has(block) || joinedAt(block) !== hold.token || segmentOf(block) === undefined) continue;
      holderOf.set(block, holder);
      shownAt.set(block, hold);
    }
  }
  const showItself = (id: BlockId): void => {
    holderOf.delete(id);
    shownAt.delete(id);
  };
  /** Whether each block passed shows, by itself or held. */
  const isShown = new Map<BlockId, boolean>();
  for (const start of [...holderOf.keys()]) {
    const passed = new Set<BlockId>();
    let at: BlockId | undefined = start;
    while (at !== undefined && !isShown.has(at) && !passed.has(at)) {
      passed.add(at);
      at = holderOf.get(at);
    }
    if (at !== undefined && passed.has(at)) {
      const ring = [at];
      for (let next = holderOf.get(at)!; next !== at; next = holderOf.get(next)!) ring.push(next);
      const placed = ring.filter(hasPlace);
      const top = (placed.length > 0 ? placed : ring).reduce((least, id) => (id < least ? id : least));
      showItself(top);
      isShown.set(top, placed.length > 0);
    }
    // From the holder at the end back to where this started. A ring is passed from its first block on, so going
    // twice reaches its top and then everything the top holds.
    const back = [...passed].reverse();
    for (const id of at !== undefined && passed.has(at) ? [...back, ...back] : back) {
      if (isShown.has(id)) continue;
      const holder = holderOf.get(id);
      const isHeld = holder === undefined ? false : isShown.get(holder);
      if (isHeld === undefined) continue;
      if (!isHeld) showItself(id);
      isShown.set(id, isHeld || hasPlace(id));
    }
  }
  return { holderOf, heldBy: (hold) => (shownAt.get(hold.block) === hold ? hold.block : undefined) };
}

/** The segments of a line in the order they are shown, each cut where another begins. */
export function* lineUnits(segment: Segment, held: HeldTexts, segmentOf: TextBlocks["segmentOf"]): Generator<Unit> {
  if (segment.holds.length === 0) return yield* segment.units;
  // Not by recursion: a line can hold one that holds one, and so on for as long as someone likes.
  const open: Iterator<Unit>[] = [segment.units[Symbol.iterator]()];
  while (open.length > 0) {
    const next = open[open.length - 1]!.next();
    if (next.done === true) {
      open.pop();
      continue;
    }
    yield next.value;
    const block = next.value.kind === "end" && next.value.holds !== undefined ? held.heldBy(next.value.holds) : undefined;
    if (block !== undefined) open.push(segmentOf(block)!.units[Symbol.iterator]());
  }
}
