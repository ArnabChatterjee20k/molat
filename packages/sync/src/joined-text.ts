// Which block shows text that was joined into a block that is gone (#848).
//
// A join leaves the joined block's entry stored, marked `joined`, and an end marker naming it where its
// text starts. While the block it was joined into is there, that block shows the text. When it is gone,
// removed or joined elsewhere at the same time, the joined block shows it again.
import type { BlockId } from "@molat/engine";
import type { TextPlace } from "./layout.ts";
import type { Segment } from "./segments.ts";

/** What a text block's entry says about its text. */
export interface StoredText {
  /** Where its entry says its text is. */
  readonly place: TextPlace | undefined;
  /** Joined into another block: shown only while it has text of its own. */
  readonly isJoined: boolean;
}

/** Looks up a block's entry; undefined when it has none. */
export type StoredTextLookup = (id: BlockId) => StoredText | undefined;

/** A segment with text that no entry claims, the shared text it is in, and its ordinal there. */
export interface LooseText {
  readonly text: string;
  readonly segment: Segment;
  readonly ordinal: number;
}

/** The block whose entry claims a segment: the one its boundary names, or one joined into it that has taken it over. */
export function claimantOf(segment: Segment, storedText: StoredTextLookup): BlockId | undefined {
  if (segment.boundary === null) return undefined;
  const { block, token } = segment.boundary;
  const isClaimedBy = (id: BlockId): boolean => {
    const stored = storedText(id);
    return stored !== undefined && !stored.isJoined && stored.place?.token === token;
  };
  return isClaimedBy(block) ? block : segment.named.find(isClaimedBy);
}

/** Whether a segment has text that no entry claims. */
export function isLoose(segment: Segment, storedText: StoredTextLookup): boolean {
  return segment.length > 0 && segment.boundary !== null && claimantOf(segment, storedText) === undefined;
}

/**
 * The place of the loose text each block shows, given all loose texts. Every replica goes through them in
 * one order. A segment goes whole to one block: the one its boundary names if it was joined and has text
 * typed into it, else the first of the blocks joined into it that shows no other text, else the first again.
 * Of the blocks joined into it, those with text of their own there come before those with a name only: such a
 * block's text can be elsewhere, where a second join put it (#1067).
 * A block that isn't joined takes it only while it has no text of its own: its join was undone, but its text
 * had gone to a block someone else added in between, or two people undid it at once. Or its text was under another
 * block's boundary, and someone else joined that block at the same time, which deletes the boundary (#1223). If its
 * segment holds the text of another joined block by then, that block shows it.
 */
export function homesOf(loose: readonly LooseText[], storedText: StoredTextLookup, segmentAt: (place: TextPlace) => Segment | undefined): Map<BlockId, TextPlace> {
  const homes = new Map<BlockId, TextPlace>();
  /** Kept, as one long segment can be the own text of many blocks. */
  const claimants = new Map<Segment, BlockId | undefined>();
  const isFree = (id: BlockId): boolean => !homes.has(id) && storedText(id)?.isJoined === true;
  /** Gives a loose text to a block, if it can show it. */
  const take = (id: BlockId, home: TextPlace): boolean => {
    if (homes.has(id)) return false;
    const stored = storedText(id);
    if (stored === undefined) return false;
    if (!stored.isJoined) {
      if (stored.place === undefined) return false;
      const own = segmentAt(stored.place);
      if (own !== undefined && !claimants.has(own)) claimants.set(own, claimantOf(own, storedText));
      if (own !== undefined && own.length > 0 && claimants.get(own) === id) {
        const other = startsWithTextOf(own, id) ? undefined : own.joined.find((joined) => joined !== id && isFree(joined));
        if (other === undefined) return false;
        homes.set(other, stored.place);
      }
    }
    homes.set(id, home);
    return true;
  };
  const inOrder = [...loose].sort((a, b) => (a.text !== b.text ? (a.text < b.text ? -1 : 1) : a.ordinal - b.ordinal));
  const leftOver: LooseText[] = [];
  for (const one of inOrder) {
    const { boundary, startsWithText } = one.segment;
    const home = { text: one.text, token: boundary!.token };
    // Without a join nothing changes: text left at the boundary of a block that was put back elsewhere stays hidden.
    if (startsWithText && isFree(boundary!.block) && take(boundary!.block, home)) continue;
    if (!ownTextFirst(one.segment).some((id) => take(id, home))) leftOver.push(one);
  }
  // Text of others that are gone, once every block has its own.
  for (const { text, segment } of leftOver) if (isFree(segment.boundary!.block)) take(segment.boundary!.block, { text, token: segment.boundary!.token });
  return homes;
}

/** The blocks joined into a segment: first those with text right after a name of theirs, then the others. */
function ownTextFirst(segment: Segment): readonly BlockId[] {
  if (segment.joined.length < 2) return segment.joined;
  const withText = new Set<BlockId>();
  let last: BlockId | undefined;
  for (const unit of segment.units) {
    if (unit.kind !== "end") {
      if (last !== undefined) withText.add(last);
    } else if (unit.block !== undefined) last = unit.block;
  }
  return withText.size === 0 ? segment.joined : [...withText, ...segment.joined.filter((id) => !withText.has(id))];
}

/** Whether a segment has text before the first end marker that names a block other than `id`. */
function startsWithTextOf(segment: Segment, id: BlockId): boolean {
  const first = segment.units.find((unit) => unit.kind !== "end" || (unit.block !== undefined && unit.block !== id));
  return first !== undefined && first.kind !== "end";
}
