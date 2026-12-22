import { invertOperation } from "./apply-operation.ts";
import { contentLength, sliceContent } from "./inline.ts";
import type { BlockId, Inline, Point } from "./model.ts";
import type { Operation } from "./operation.ts";
import { spendWork, touchedBy } from "./rebase.ts";
import type { ChainLink } from "./rebase.ts";

// Undo and redo of text by where it is in its block, not by offsets moved through later edits.
//
// Offsets forget which side of a point removed text was on: once two pieces of removed text meet
// at one offset, nothing says which came first or what was typed between them. Here the block's
// text is kept as a list of pieces, and removed text that comes back later stays in the list,
// hidden. Showing it again puts it exactly where it was. Text typed where hidden pieces sit goes
// after them, so removed text comes back before what was typed there since.
//
// Only edits inside blocks are followed. A step or a later change that splits, joins, moves, adds
// or removes one of the blocks is left to mapping (rebase.ts).

/** A run of text in a block. Runs nothing asks about later are not told apart, so they join up. */
interface Piece {
  length: number;
  /** The step's op that typed it or put it back. */
  shownBy: number | null;
  /** The removal that took it out, for text that is out now; `at` is where in the removed text it starts. */
  hiddenBy: number | null;
  at: number;
  /** The step's mark changes that covered it, latest first. */
  marks: MarkedBy | null;
}

interface MarkedBy {
  /** The op that takes the change back, as `invertOperation` gives it. */
  readonly inverse: Operation;
  readonly earlier: MarkedBy | null;
}

/** What hides a place in the text (a caret), which has no length and is never shown. */
const PLACE = -1;
/** What hides text this replay took out. */
const TAKEN_BACK = -2;

const isPlain = (piece: Piece): boolean => piece.hiddenBy === null && piece.shownBy === null && piece.marks === null;

/** One block's text, from what is known at the first edit followed: one piece with no end. */
class BlockText {
  readonly pieces: Piece[] = [{ length: Infinity, shownBy: null, hiddenBy: null, at: 0, marks: null }];

  /** The index of the first piece at a text offset, hidden ones there included. Cuts the piece the offset is inside. */
  private indexAt(offset: number): number {
    let index = 0;
    for (let left = offset; left > 0; index++) {
      const piece = this.pieces[index]!;
      if (piece.hiddenBy !== null) continue;
      if (piece.length > left) {
        this.cut(index, left);
        left = 0;
      } else left -= piece.length;
    }
    spendWork(index + 1);
    return index;
  }

  private cut(index: number, length: number): void {
    const piece = this.pieces[index]!;
    this.splice(index + 1, 0, { ...piece, length: piece.length - length, at: piece.at + length });
    piece.length = length;
  }

  private splice(index: number, removed: number, ...added: Piece[]): void {
    // Moving the rest of the list is cheap, but not free when it is long.
    spendWork(1 + ((this.pieces.length - index) >> 4));
    this.pieces.splice(index, removed, ...added);
  }

  /** Joins the piece before `index` and the one at it when nothing tells them apart. */
  private join(index: number): void {
    const [before, after] = [this.pieces[index - 1], this.pieces[index]];
    if (!before || !after || !isPlain(before) || !isPlain(after)) return;
    before.length += after.length;
    this.splice(index, 1);
  }

  insert(offset: number, length: number, shownBy: number | null): void {
    let index = this.indexAt(offset);
    while (this.pieces[index]!.hiddenBy !== null) index++;
    this.splice(index, 0, { length, shownBy, hiddenBy: null, at: 0, marks: null });
    this.join(index + 1);
    this.join(index);
  }

  /** Keeps a place in the text: after text that was removed there before, and before what is typed there later. */
  keepPlace(offset: number): Piece {
    let index = this.indexAt(offset);
    while (this.pieces[index]!.hiddenBy !== null) index++;
    const place: Piece = { length: 0, shownBy: null, hiddenBy: PLACE, at: 0, marks: null };
    this.splice(index, 0, place);
    return place;
  }

  offsetOf(place: Piece): number {
    let offset = 0;
    spendWork(this.pieces.length);
    for (const piece of this.pieces) {
      if (piece === place) break;
      if (piece.hiddenBy === null) offset += piece.length;
    }
    return offset;
  }

  /** Takes text out: hidden under the removal's id when it is asked for later, else for good. */
  remove(offset: number, length: number, hiddenBy: number | null): void {
    let index = this.indexAt(offset);
    for (let done = 0; done < length; ) {
      const piece = this.pieces[index]!;
      spendWork(1);
      if (piece.hiddenBy !== null) {
        index++;
        continue;
      }
      if (piece.length > length - done) this.cut(index, length - done);
      if (hiddenBy === null) this.splice(index, 1);
      else {
        piece.hiddenBy = hiddenBy;
        piece.at = done;
        index++;
      }
      done += piece.length;
    }
    if (hiddenBy === null) this.join(index);
  }

  /** Shows text a removal took out again, where it was. */
  restore(removal: number, offset: number, length: number, shownBy: number | null): void {
    let index = this.indexAt(offset);
    let left = length;
    for (; left > 0 && this.pieces[index]!.hiddenBy !== null; index++) {
      const piece = this.pieces[index]!;
      spendWork(1);
      if (piece.hiddenBy !== removal) continue;
      if (piece.length > left) this.cut(index, left);
      this.show(piece, shownBy);
      left -= piece.length;
    }
    // The removal is older than what is followed here, or mapping put its text back elsewhere.
    if (left > 0) this.insert(offset + length - left, left, shownBy);
  }

  private show(piece: Piece, shownBy: number | null): void {
    piece.hiddenBy = null;
    piece.at = 0;
    if (shownBy !== null) piece.shownBy = shownBy;
  }

  mark(from: number, to: number, inverse: Operation): void {
    let index = this.indexAt(from);
    for (let left = to - from; left > 0; index++) {
      const piece = this.pieces[index]!;
      spendWork(1);
      if (piece.hiddenBy !== null) continue;
      if (piece.length > left) this.cut(index, left);
      piece.marks = { inverse, earlier: piece.marks };
      left -= piece.length;
    }
  }

  /**
   * The runs of text whose pieces match, from the block's end backwards so that changing one
   * never moves the next. A run goes on over hidden pieces, and ends at shown text that doesn't match.
   */
  private runs(matches: (piece: Piece) => boolean): { offset: number; pieces: Piece[] }[] {
    const runs: { offset: number; pieces: Piece[] }[] = [];
    let offset = 0;
    let isOpen = false;
    spendWork(this.pieces.length);
    for (const piece of this.pieces) {
      if (matches(piece)) {
        if (isOpen) runs[runs.length - 1]!.pieces.push(piece);
        else runs.push({ offset, pieces: [piece] });
        isOpen = true;
      } else if (piece.hiddenBy === null) isOpen = false;
      if (piece.hiddenBy === null) offset += piece.length;
    }
    return runs.reverse();
  }

  /** The ops that take out what one of the step's ops typed or put back, as far as it is there. */
  hideShownBy(id: number, blockId: BlockId): Operation[] {
    return this.runs((piece) => piece.shownBy === id && piece.hiddenBy === null).map(({ offset, pieces }) => {
      let length = 0;
      for (const piece of pieces) {
        length += piece.length;
        piece.hiddenBy = TAKEN_BACK;
      }
      return { type: "remove_inline", blockId, offset, length };
    });
  }

  /** The ops that put back what one of the step's ops took out, in as many places as it now belongs. */
  showHiddenBy(id: number, removed: readonly Inline[], blockId: BlockId): Operation[] {
    return this.runs((piece) => piece.hiddenBy === id).map(({ offset, pieces }) => {
      const inlines = pieces.flatMap((piece) => sliceContent(removed, piece.at, piece.at + piece.length));
      for (const piece of pieces) this.show(piece, null);
      return { type: "insert_inline", blockId, offset, inlines };
    });
  }

  /** A mark change taken back on the text it covered, as far as that is there. */
  unmark(inverse: Extract<Operation, { type: "add_mark" | "remove_mark" }>): Operation[] {
    const isCovered = (piece: Piece) => {
      for (let mark = piece.marks; mark; mark = mark.earlier) {
        spendWork(1);
        if (mark.inverse === inverse) return true;
      }
      return false;
    };
    return this.runs((piece) => piece.hiddenBy === null && isCovered(piece)).map(({ offset, pieces }) => ({ ...inverse, from: offset, to: offset + pieces.reduce((sum, piece) => sum + piece.length, 0) }));
  }
}

const textOps = new Set<Operation["type"]>(["insert_inline", "remove_inline", "add_mark", "remove_mark", "set_block"]);

/** A step whose ops only change text, marks and block settings, ready to be taken back op by op. */
export class TextStep {
  private readonly blocks = new Map<BlockId, BlockText>();
  private readonly inverses = new Map<number, readonly Operation[]>();

  /** The points asked for that are in the step's blocks, by their index. */
  private readonly places = new Map<number, { readonly blockId: BlockId; readonly place: Piece }>();

  private constructor() {}

  /**
   * Follows the step's blocks through the log, from the oldest removal whose text came back since.
   * `links` holds the log from `base` on, and the step is [start, end). `points` are places in the
   * document before the step to follow too. Null when an op in that part of the log changes the
   * blocks themselves.
   */
  static of(links: readonly ChainLink[], base: number, start: number, end: number, points: readonly Point[]): TextStep | null {
    const step = new TextStep();
    const last = base + links.length;
    for (let id = start; id < end; id++) {
      const op = links[id - base]!.applied.op;
      if (!textOps.has(op.type)) return null;
      const inverse = invertOperation(op);
      if (!inverse.ok) return null;
      step.inverses.set(id, inverse.value);
      if ("blockId" in op) step.blocks.set(op.blockId, new BlockText());
    }
    const isFollowed = (link: ChainLink): boolean => {
      for (const id of touchedBy(link.applied)) if (step.blocks.has(id)) return true;
      for (const id of link.applied.removedIds ?? []) if (step.blocks.has(id)) return true;
      return false;
    };
    // Text that came back must have been followed since it was removed, and so must what came back
    // next to it before that.
    const returns = new Set<number>();
    let first = start;
    const followed: ChainLink[] = [];
    for (let id = last - 1; id >= first; id--) {
      const link = links[id - base]!;
      spendWork(1 + (link.applied.removedIds?.size ?? 0));
      if (!isFollowed(link)) continue;
      const type = link.applied.op.type;
      if (!textOps.has(type)) return null;
      followed.push(link);
      if (type !== "insert_inline" || link.mirror === undefined) continue;
      returns.add(link.mirror);
      first = Math.max(base, Math.min(first, link.mirror));
    }
    let isBefore = true;
    for (const link of followed.reverse()) {
      if (isBefore && link.id >= start) {
        isBefore = false;
        for (const [i, { blockId, offset }] of points.entries()) {
          const text = step.blocks.get(blockId);
          if (text) step.places.set(i, { blockId, place: text.keepPlace(offset) });
        }
      }
      step.follow(link, link.id >= start && link.id < end, returns);
    }
    return step;
  }

  /** Where one of the points asked for is now; null when it is not in one of the step's blocks. */
  pointNow(index: number): Point | null {
    const kept = this.places.get(index);
    return kept ? { blockId: kept.blockId, offset: this.blocks.get(kept.blockId)!.offsetOf(kept.place) } : null;
  }

  private follow({ id, mirror, applied: { op } }: ChainLink, isOwn: boolean, returns: ReadonlySet<number>): void {
    switch (op.type) {
      case "insert_inline": {
        const text = this.blocks.get(op.blockId)!;
        const length = contentLength(op.inlines);
        if (mirror === undefined) text.insert(op.offset, length, isOwn ? id : null);
        else text.restore(mirror, op.offset, length, isOwn ? id : null);
        return;
      }
      case "remove_inline":
        this.blocks.get(op.blockId)!.remove(op.offset, op.length, isOwn || returns.has(id) ? id : null);
        return;
      case "add_mark":
      case "remove_mark":
        if (isOwn) for (const inverse of this.inverses.get(id)!) if (inverse.type === "add_mark" || inverse.type === "remove_mark") this.blocks.get(op.blockId)!.mark(inverse.from, inverse.to, inverse);
        return;
    }
  }

  /** The ops that take back one of the step's ops now. Ask for the latest op first, and apply each op before the next. */
  takeBack(id: number): Operation[] {
    return this.inverses.get(id)!.flatMap((inverse): Operation[] => {
      switch (inverse.type) {
        case "remove_inline":
          return this.blocks.get(inverse.blockId)!.hideShownBy(id, inverse.blockId);
        case "insert_inline":
          return this.blocks.get(inverse.blockId)!.showHiddenBy(id, inverse.inlines, inverse.blockId);
        case "add_mark":
        case "remove_mark":
          return this.blocks.get(inverse.blockId)!.unmark(inverse);
        default:
          return [inverse];
      }
    });
  }
}
