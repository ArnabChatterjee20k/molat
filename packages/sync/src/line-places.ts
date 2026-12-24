// Lines whose text is in more than one place (#1067).
//
// A join of two blocks whose texts aren't next to each other leaves both texts where they are. An end marker in
// the first one's text holds the second: its text is shown there. The second one's entry names that marker
// (`joinedAt`), so of several markers one counts. A block shows itself again when no shown text has its marker.
//
// Someone can remove the second block at the same time. Its entry is gone then, but what was typed in it meanwhile
// is still under its boundary. The marker says where that is, so the first line shows it: such a remnant is held like
// a block, under an id of its own.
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
  /** The remnant at the place a marker says, unless a block shows the text there. */
  readonly remnantAt: (hold: Hold) => BlockId | undefined;
}

/** The id of the remnant at a place. No stored block has it: half a surrogate pair doesn't survive being sent. */
export const remnantId = ({ text, token }: NonNullable<Hold["place"]>): BlockId => `\ud800${text.length} ${text}${token}`;

/** Which blocks show the text of others. */
export interface HeldTexts {
  /** For each block held by another: the block whose text has its marker. That one can be held too. */
  readonly holderOf: ReadonlyMap<BlockId, BlockId>;
  /** The block a marker shows, or undefined when it shows none. */
  heldBy(hold: Hold): BlockId | undefined;
  /** The block whose line a block's text is in: the one at the end of its holders, or the block itself. */
  lineOf(id: BlockId): BlockId;
  /** Whether a block's text has a marker that shows another. */
  isHolding(id: BlockId): boolean;
}

/** No block is held. */
export const nothingHeld: HeldTexts = { holderOf: new Map(), heldBy: () => undefined, lineOf: (id) => id, isHolding: () => false };

/** Some text of a line: the offsets [from, to) of one block's segment. */
export interface LinePart {
  readonly block: BlockId;
  readonly segment: Segment;
  readonly from: number;
  readonly to: number;
}

/**
 * Works out which blocks are held, given the blocks whose segments have markers, in the order of their texts. Of two
 * markers with the token an entry names, or for one remnant, the first counts. Blocks that hold each other in a ring would show
 * nowhere: the one with the smallest id shows itself, of those with a place if any has one. A block whose holder is
 * shown nowhere shows itself. Linear in the markers.
 */
export function heldTexts(holders: Iterable<BlockId>, { segmentOf, joinedAt, hasPlace, remnantAt }: TextBlocks): HeldTexts {
  const holderOf = new Map<BlockId, BlockId>();
  /** The held block each marker shows. */
  const shownBy = new Map<Hold, BlockId>();
  for (const holder of holders) {
    for (const hold of segmentOf(holder)?.holds ?? []) {
      const isNamed = joinedAt(hold.block) === hold.token && segmentOf(hold.block) !== undefined;
      const block = isNamed ? hold.block : remnantAt(hold);
      if (block === undefined || holderOf.has(block)) continue;
      holderOf.set(block, holder);
      shownBy.set(hold, block);
    }
  }
  const showItself = (id: BlockId): void => void holderOf.delete(id);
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
  const lines = new Map<BlockId, BlockId>();
  for (const start of holderOf.keys()) {
    const passed: BlockId[] = [];
    let at = start;
    for (let holder = holderOf.get(at); holder !== undefined && !lines.has(at); holder = holderOf.get(at)) {
      passed.push(at);
      at = holder;
    }
    const line = lines.get(at) ?? at;
    for (const id of passed) lines.set(id, line);
  }
  const holding = new Set(holderOf.values());
  return {
    holderOf,
    heldBy: (hold) => {
      const block = shownBy.get(hold);
      return block !== undefined && holderOf.has(block) ? block : undefined;
    },
    lineOf: (id) => lines.get(id) ?? id,
    isHolding: (id) => holding.has(id),
  };
}

/** A unit of a line, with where it is: `offset` counts in its block's segment. */
interface PlacedUnit {
  readonly block: BlockId;
  readonly segment: Segment;
  readonly unit: Unit;
  readonly offset: number;
}

/** Everything in a line in the order it is shown, the segments it is made of cut where another begins. */
function* unitsOfLine(id: BlockId, segment: Segment, held: HeldTexts, segmentOf: TextBlocks["segmentOf"]): Generator<PlacedUnit> {
  // Not by recursion: a line can hold one that holds one, and so on for as long as someone likes.
  const open = [{ block: id, segment, next: 0, offset: 0 }];
  while (open.length > 0) {
    const at = open[open.length - 1]!;
    const unit = at.segment.units[at.next++];
    if (unit === undefined) {
      open.pop();
      continue;
    }
    yield { block: at.block, segment: at.segment, unit, offset: at.offset };
    if (unit.kind !== "end") at.offset += unit.kind === "text" ? unit.text.length : 1;
    const block = unit.kind === "end" && unit.holds !== undefined ? held.heldBy(unit.holds) : undefined;
    if (block !== undefined) open.push({ block, segment: segmentOf(block)!, next: 0, offset: 0 });
  }
}

/** The parts of a line in the order they are shown. A block with no text has an empty one; what follows a block it holds only counts if it has text. */
export function lineParts(id: BlockId, segment: Segment, held: HeldTexts, segmentOf: TextBlocks["segmentOf"]): LinePart[] {
  if (segment.holds.length === 0) return [{ block: id, segment, from: 0, to: segment.length }];
  const parts: { block: BlockId; segment: Segment; from: number; to: number }[] = [{ block: id, segment, from: 0, to: 0 }];
  for (const { block, unit, offset } of unitsOfLine(id, segment, held, segmentOf)) {
    if (unit.kind === "end") {
      const next = unit.holds === undefined ? undefined : held.heldBy(unit.holds);
      if (next !== undefined) parts.push({ block: next, segment: segmentOf(next)!, from: 0, to: 0 });
      continue;
    }
    const size = unit.kind === "text" ? unit.text.length : 1;
    const last = parts[parts.length - 1]!;
    if (last.block === block) last.to += size;
    else parts.push({ block, segment: block === id ? segment : segmentOf(block)!, from: offset, to: offset + size });
  }
  return parts;
}

/** What a line has, its end markers included. */
export function* lineUnits(id: BlockId, segment: Segment, held: HeldTexts, segmentOf: TextBlocks["segmentOf"]): Generator<Unit> {
  if (segment.holds.length === 0) return yield* segment.units;
  for (const { unit } of unitsOfLine(id, segment, held, segmentOf)) yield unit;
}
