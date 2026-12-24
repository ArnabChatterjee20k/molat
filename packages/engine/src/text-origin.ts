import { findBlock } from "./doc-index.ts";
import type { Block, BlockId, Doc, Mark } from "./model.ts";
import type { Operation } from "./operation.ts";
import { contentLength, contentText, markEqual } from "./inline.ts";
import { spendWork } from "./rebase.ts";
import type { ChainLink } from "./rebase.ts";

// Whose text is in a line by now: what a step put in, what came in since, or what was there before.
//
// Undoing a step may take all of its own text and none of anyone else's. Words can't tell the two
// apart, as people use the same letters. So each line the log touched is kept as runs of text that
// know where they came from, and the runs go along when a line is split, joined, removed or put back.

type Origin = "step" | "since" | "before";

/** Text that comes from one place. When it was taken from somewhere and put back, `at` is where it starts in that. */
interface Run {
  readonly length: number;
  readonly origin: Origin | TakenText;
  readonly at: number;
  /** Set for text that came in with other edits or by an undo: it can have been moved here from anywhere. */
  readonly isMaybeMoved?: boolean;
  /** The line it was in before that was joined to the one it is in. */
  readonly joinedFrom?: BlockId;
  /** The part this is of what the step struck and copied: which `copies` entry, where in it, and which of the two. */
  readonly copied?: { readonly of: number; readonly at: number; readonly isCopy: boolean };
  /** The op of the step that put it in. */
  readonly by?: number;
  /** The last there is of text the step copied. */
  readonly isLastCopy?: boolean;
}

/** Text that a step struck in one place and put a copy of in another. Each place is in the line right after that op of the step: the copy's in what the op put in, the other's in what it struck. */
export interface StepCopy {
  readonly copy: { readonly op: number; readonly blockId: BlockId; readonly offset: number };
  readonly struck: { readonly op: number; readonly blockId: BlockId; readonly offset: number };
  readonly length: number;
  /** Set when `struck` is in the line as it is after that op, wherever the op was. */
  readonly isInLine?: boolean;
  /** Set when it was taken out for real, not struck. */
  readonly isTakenOut?: boolean;
}

/** Where in a line a part of a `StepCopy` is, or of the text it is a copy of. */
interface Copied {
  readonly of: number;
  readonly isCopy: boolean;
  readonly blockId: BlockId;
  readonly from: number;
  readonly length: number;
  readonly isInLine: boolean;
}

/** A `StepCopy` that an undo or redo makes again, or takes back: which one, with its ops by their index in that. */
export interface CopyAgain extends StepCopy {
  readonly of: number;
}

/** Text of a `StepCopy` in what an op of an undo or redo puts in or takes out, or in a line: from `offset` on there, and `at` in the copied text. */
interface CopiedPiece {
  readonly op: number;
  readonly blockId: BlockId;
  readonly offset: number;
  readonly at: number;
  readonly length: number;
}

/** Text that an op took out, for when it is put back. It has no runs until the op is reached. */
interface TakenText {
  readonly blockId: BlockId;
  readonly text: string;
  runs: readonly Run[];
}

/** How many of the texts one change takes out are looked for in what it puts in. */
const MOVED_TEXT_LIMIT = 8;
/** How many times text can have been taken out and put back, one inside the other, before it is anyone's. */
const RETURN_DEPTH_LIMIT = 32;
/** Shorter text in another line is as likely to be typed anew as put back. */
const RETURNED_LENGTH = 3;

export class TextOrigin {
  private readonly lines = new Map<BlockId, Run[]>();
  /** What each op took out, by the op's id and the line. */
  private readonly taken = new Map<number, ReadonlyMap<BlockId, TakenText>>();
  private readonly byText = new Map<string, TakenText>();
  /** The texts taken out of each line, also once it was joined to another. */
  private readonly byLine = new Map<BlockId, Map<string, TakenText>>();
  /** What each line held that was removed whole. */
  private readonly removedLines = new Map<BlockId, TakenText>();
  private followed = 0;
  /** Whether some text is only taken for what was there before because it reads the same. */
  isGuess = false;
  private readonly copies: readonly StepCopy[];

  /** Where text came from once `own`, the ops of the step, and those `later` were applied. `copies` is what the step copied of text it struck. */
  constructor(own: readonly ChainLink[], later: readonly ChainLink[], copies: readonly StepCopy[] = []) {
    this.copies = copies;
    const copiedBy = new Map<number, Copied[]>();
    copies.forEach(({ copy, struck, length, isInLine = false }, of) => {
      const { blockId } = struck;
      addTo(copiedBy, copy.op, { of, isCopy: true, blockId: copy.blockId, from: copy.offset, length, isInLine: false });
      addTo(copiedBy, struck.op, { of, isCopy: false, blockId, from: struck.offset, length, isInLine });
    });
    // Striking text in pieces moves none of it, so all the pieces can be told at once.
    let told: Copied[] = [];
    for (const { id, applied: { op } } of own) {
      if (op.type !== "add_mark" && op.type !== "remove_mark" && op.type !== "set_block") {
        this.tellCopied(told);
        told = [];
      }
      const start = op.type === "insert_inline" || op.type === "remove_inline" ? op.offset : op.type === "add_mark" ? op.from : 0;
      const copied = copiedBy.get(id) ?? [];
      const changed = copied.filter(({ isInLine }) => !isInLine).map((part) => ({ ...part, from: part.from + start }));
      // Text that goes takes along what is known of it, for when it is put back.
      if (op.type === "remove_inline" || op.type === "remove_block") this.tellCopied(changed);
      else told.push(...changed);
      told.push(...copied.filter(({ isInLine }) => isInLine));
      this.take(op, this.takenBy(op, id));
      this.put(op, (_, text) => [{ length: text.length, origin: "step", at: 0, by: id }]);
    }
    this.tellCopied(told);
    for (let start = 0, end = 0; start < later.length; start = end) {
      for (end = start + 1; end < later.length && later[end]!.change !== undefined && later[end]!.change === later[start]!.change; ) end++;
      this.addChange(later.slice(start, end));
    }
  }

  /** Follows the ops of the undo that `undone` gained since the last call. What they put back was there before. */
  follow(undone: readonly ChainLink[]): this {
    for (; this.followed < undone.length; this.followed++) this.add(undone[this.followed]!.applied.op);
    return this;
  }

  /** Follows one op of the undo. */
  add(op: Operation): void {
    this.take(op, this.takenBy(op, null));
    this.put(op, (_, text) => [{ length: text.length, origin: "before", at: 0 }]);
  }

  /** Notes which text in the lines is what the step copied, or a copy of it. Reads each line once. */
  private tellCopied(copied: readonly Copied[]): void {
    const byLine = new Map<BlockId, Copied[]>();
    for (const part of copied) {
      const parts = byLine.get(part.blockId);
      if (parts) parts.push(part);
      else byLine.set(part.blockId, [part]);
    }
    for (const [id, parts] of byLine) {
      parts.sort((a, b) => a.from - b.from);
      const runs = this.lineOf(id);
      const line: Run[] = [];
      let start = 0;
      let next = 0;
      for (const run of runs) {
        spendWork(1);
        const end = start + run.length;
        let from = start;
        while (from < end) {
          while (next < parts.length && parts[next]!.from + parts[next]!.length <= from) next++;
          const part = parts[next];
          const isIn = part !== undefined && part.from <= from;
          const to = Math.min(end, part === undefined ? end : isIn ? part.from + part.length : part.from);
          line.push({ ...run, length: to - from, at: run.at + from - start, ...(isIn ? { copied: { of: part.of, at: from - part.from, isCopy: part.isCopy } } : {}) });
          from = to;
        }
        start = end;
      }
      this.lines.set(id, line);
    }
  }

  /** Takes the copies whose struck text is gone by now for text that was there before the step. False when there are none. */
  leaveLastCopies(): boolean {
    const there = new Map<number, [from: number, to: number][]>();
    const withCopies: BlockId[] = [];
    for (const [id, runs] of this.lines) {
      let hasCopy = false;
      for (const run of runs) {
        for (const { copied, length } of this.copiedIn(run, 0)) {
          if (!copied) continue;
          if (copied.isCopy) hasCopy = true;
          else {
            const ranges = there.get(copied.of);
            if (ranges) ranges.push([copied.at, copied.at + length]);
            else there.set(copied.of, [[copied.at, copied.at + length]]);
          }
        }
      }
      if (hasCopy) withCopies.push(id);
    }
    for (const ranges of there.values()) ranges.sort((a, b) => a[0] - b[0]);
    let hasLast = false;
    for (const id of withCopies) {
      const line: Run[] = [];
      for (const run of this.lines.get(id)!) {
        let at = run.at;
        const keep = (length: number, isLastCopy: boolean) => {
          if (length === 0) return;
          line.push(isLastCopy ? { length, origin: "before", at: 0, isLastCopy } : { ...run, length, at, ...(run.copied ? { copied: { ...run.copied, at: run.copied.at + at - run.at } } : {}) });
          hasLast ||= isLastCopy;
          at += length;
        };
        for (const { copied, length } of this.copiedIn(run, 0)) {
          if (!copied?.isCopy) {
            keep(length, false);
            continue;
          }
          let from = copied.at;
          const to = from + length;
          const ranges = there.get(copied.of) ?? [];
          for (let i = firstPast(ranges, from); i < ranges.length && ranges[i]![0] < to; i++) {
            spendWork(1);
            const [start, end] = ranges[i]!;
            keep(Math.max(0, start - from), true);
            keep(Math.min(end, to) - Math.max(start, from), false);
            from = Math.min(end, to);
          }
          keep(to - from, true);
        }
      }
      this.lines.set(id, line);
    }
    return hasLast;
  }

  /** Follows the ops of an undo or redo, each of which takes back the op of the step in `mirrors`, and says which copied text they put in or take out, and where what it is a copy of is after the last one. */
  copiesAgain(ops: readonly Operation[], mirrors: readonly (number | undefined)[]): CopyAgain[] {
    const copies = new Map<number, CopiedPiece[]>();
    const originals = new Map<number, CopiedPiece[]>();
    ops.forEach((op, i) => {
      const note = (runs: Run[], blockId: BlockId): Run[] => {
        this.eachCopied(runs, ({ of, at, isCopy }, offset, length) => {
          // A copy can go with another line that it was joined to since.
          if (isCopy || this.copies[of]!.isTakenOut) addTo(isCopy ? copies : originals, of, { op: i, blockId, offset, at, length });
        });
        return runs;
      };
      const taken = this.takenBy(op, null);
      this.take(op, taken);
      for (const { blockId, runs } of taken.values()) note([...runs], blockId);
      this.put(op, (blockId, text) => note(this.arriving(blockId, text, mirrors[i], [], new Set()), blockId));
    });
    for (const [blockId, runs] of this.lines) {
      this.eachCopied(runs, ({ of, at, isCopy }, offset, length) => {
        if (!isCopy && !this.copies[of]!.isTakenOut) addTo(originals, of, { op: ops.length - 1, blockId, offset, at, length });
      });
    }
    const again: CopyAgain[] = [];
    for (const [of, pieces] of copies) {
      const { isTakenOut } = this.copies[of]!;
      const sources = (originals.get(of) ?? []).sort((a, b) => a.at - b.at);
      const ranges = sources.map(({ at, length }): [number, number] => [at, at + length]);
      for (const { op, blockId, offset, at, length } of pieces) {
        for (let k = firstPast(ranges, at); k < ranges.length && ranges[k]![0] < at + length; k++) {
          spendWork(1);
          const source = sources[k]!;
          const from = Math.max(at, source.at);
          again.push({
            of,
            copy: { op, blockId, offset: offset + from - at },
            struck: { op: source.op, blockId: source.blockId, offset: source.offset + from - source.at },
            length: Math.min(at + length, source.at + source.length) - from,
            ...(isTakenOut ? { isTakenOut } : { isInLine: true }),
          });
        }
      }
    }
    return again;
  }

  /** Calls `visit` for each part of these runs that is text the step copied, or a copy of it. */
  private eachCopied(runs: readonly Run[], visit: (copied: NonNullable<Run["copied"]>, offset: number, length: number) => void): void {
    let offset = 0;
    for (const run of runs) {
      for (const { copied, length } of this.copiedIn(run, 0)) {
        if (copied) visit(copied, offset, length);
        offset += length;
      }
    }
  }

  /** A removal without the last copies in its range, as removals from the end backwards. */
  withoutLastCopies(op: Extract<Operation, { type: "remove_inline" }>): Operation[] {
    const pieces: Operation[] = [];
    let offset = op.offset;
    let from = offset;
    const add = () => {
      if (offset > from) pieces.push({ type: "remove_inline", blockId: op.blockId, offset: from, length: offset - from });
    };
    let hasLast = false;
    for (const run of cutOut(this.lineOf(op.blockId).slice(), op.offset, op.length)) {
      if (run.isLastCopy) {
        add();
        hasLast = true;
        from = offset + run.length;
      }
      offset += run.length;
    }
    add();
    return hasLast ? pieces.reverse() : [op];
  }

  /** A run in the parts that are, or aren't, text the step copied, also when it was taken out and put back. */
  private copiedIn(run: Run, depth: number): Pick<Run, "length" | "copied">[] {
    spendWork(1);
    if (run.copied || typeof run.origin === "string" || depth === RETURN_DEPTH_LIMIT) return [{ length: run.length, ...(run.copied ? { copied: run.copied } : {}) }];
    const parts: Pick<Run, "length" | "copied">[] = [];
    let start = 0;
    let left = run.length;
    for (const part of run.origin.runs) {
      const from = Math.max(start, run.at);
      const to = Math.min(start + part.length, run.at + run.length);
      if (from < to) {
        const skipped = from - start;
        parts.push(...this.copiedIn({ ...part, length: to - from, at: part.at + skipped, ...(part.copied ? { copied: { ...part.copied, at: part.copied.at + skipped } } : {}) }, depth + 1));
        left -= to - from;
      }
      start += part.length;
    }
    if (left > 0) parts.push({ length: left });
    return parts;
  }

  /** Whether all the text of a line is the step's, once `removals` in it are done. */
  isStepText({ id, content }: Block, removals: readonly { readonly offset: number; readonly length: number }[] = []): boolean {
    const runs = this.lineOf(id).slice();
    let length = contentLength(content ?? []);
    for (const removal of removals) {
      cutOut(runs, removal.offset, removal.length);
      length -= removal.length;
    }
    return cutOut(runs, 0, length).every((run) => this.isOf(run, "step", 0));
  }

  /** Where the step's text is by now, in each line from its start on, with the op that put it in. */
  stepRanges(): { readonly blockId: BlockId; readonly offset: number; readonly length: number; readonly by: number }[] {
    const ranges: { blockId: BlockId; offset: number; length: number; by: number }[] = [];
    for (const [blockId, runs] of this.lines) {
      let offset = 0;
      for (const { length, by } of runs.flatMap((run) => this.stepParts(run, 0))) {
        const last = ranges[ranges.length - 1];
        if (by !== undefined && last?.by === by && last.blockId === blockId && last.offset + last.length === offset) last.length += length;
        else if (by !== undefined && length > 0) ranges.push({ blockId, offset, length, by });
        offset += length;
      }
    }
    return ranges;
  }

  /** A run in the parts that each op of the step put in, or that aren't the step's, also when it was taken out and put back. */
  private stepParts(run: Run, depth: number): Pick<Run, "length" | "by">[] {
    spendWork(1);
    if (typeof run.origin === "string" || depth === RETURN_DEPTH_LIMIT) return [run];
    const parts: Pick<Run, "length" | "by">[] = [];
    let start = 0;
    for (const part of run.origin.runs) {
      const from = Math.max(start, run.at);
      const to = Math.min(start + part.length, run.at + run.length);
      if (from < to) parts.push(...this.stepParts({ ...part, length: to - from, at: part.at + from - start }, depth + 1));
      start += part.length;
    }
    return parts;
  }

  /** The pieces of a line's text that are the step's, as long as they go. */
  stepTexts({ id, content }: Block): string[] {
    const runs = this.lines.get(id);
    if (!runs || !content?.length) return [];
    const text = contentText(content);
    const pieces: string[] = [];
    let piece = "";
    let at = 0;
    for (const run of cutOut(runs.slice(), 0, text.length)) {
      if (this.isOf(run, "step", 0)) piece += text.slice(at, at + run.length);
      else {
        if (piece) pieces.push(piece);
        piece = "";
      }
      at += run.length;
    }
    if (piece) pieces.push(piece);
    return pieces;
  }

  /**
   * Whether anything of the step is in the document, or can be: its text, a mark it added in a line that changed since,
   * or text others put in that shares two letters in a row with the step's. One will do when that text can have been
   * moved, or when the step had only one. `texts` is what the step typed, and spaces where it put `marks`.
   */
  isStepLeftIn(doc: Doc, texts: readonly string[], marks: readonly Mark[]): boolean {
    // Which text the marks were on shows only in what was taken out.
    const takenOut = [...this.taken.values()].flatMap((byLine) => [...byLine.values()].flatMap(({ text, runs }) => this.piecesOf(text, runs, "step").map(([piece]) => piece)));
    const known = new Set([...texts, ...takenOut].flatMap((text) => [...lettersIn(text, 1), ...lettersIn(text, 2)]));
    const isShort = texts.some((text) => text.length === 1);
    // Lines that nothing touched hold none of it.
    for (const [id, runs] of this.lines) {
      const content = findBlock(doc, id)?.content;
      if (!content) continue;
      if (content.some((inline) => inline.marks?.some((mark) => marks.some((added) => markEqual(added, mark))))) return true;
      const text = contentText(content);
      const there = cutOut(runs.slice(), 0, text.length);
      if (there.some((run) => this.isOf(run, "step", 0, true))) return true;
      if (this.piecesOf(text, there, "since").some(([piece, { isMaybeMoved }]) => lettersIn(piece, isShort || isMaybeMoved ? 1 : 2).some((letters) => known.has(letters)))) return true;
    }
    return false;
  }

  /** The stretches of a text that come from there, or can. */
  private piecesOf(text: string, runs: readonly Run[], origin: Origin): [text: string, run: Run][] {
    let at = 0;
    return runs.flatMap((run) => {
      const piece = text.slice(at, (at += run.length));
      return this.isOf(run, origin, 0, true) ? [[piece, run]] : [];
    });
  }

  /** The changes of others arrive whole: text one moves can be put in before it is taken out. */
  private addChange(links: readonly ChainLink[]): void {
    const takenBy = links.map(({ id, applied: { op } }) => this.takenBy(op, id));
    const moved: TakenText[] = [];
    for (const taken of takenBy) for (const text of taken.values()) if (text.text !== "" && moved.length < MOVED_TEXT_LIMIT) moved.push(text);
    const returned = new Set<BlockId>();
    links.forEach(({ applied: { op }, mirror }, i) => {
      if (op.type === "split_block" && this.removedLines.has(op.newBlockId)) returned.add(op.newBlockId);
      this.take(op, takenBy[i]!);
      const isMaybeMoved = links.length > 1 || mirror !== undefined;
      this.put(op, (blockId, text) => this.arriving(blockId, text, mirror, moved, returned).map((run) => ({ ...run, isMaybeMoved })));
    });
  }

  /** Where text comes from that a later op puts in a line. */
  private arriving(blockId: BlockId, text: string, mirror: number | undefined, moved: readonly TakenText[], returned: ReadonlySet<BlockId>): Run[] {
    if (text === "") return [];
    spendWork(1 + (text.length >> 6));
    // What is put back says what it was. A copy can go to the line that its own was joined to since.
    const taken = mirror === undefined ? undefined : this.taken.get(mirror);
    const back = taken?.get(blockId) ?? (taken?.size === 1 ? [...taken.values()][0] : undefined);
    if (back?.text === text) return [{ length: text.length, origin: back, at: 0 }];
    // Sync tells of a paste, a join and their undo by putting text in one line and taking it out of
    // another, with what was typed there before or after it.
    let best: { readonly from: TakenText; readonly length: number; readonly isEnd: boolean } | undefined;
    for (const from of moved) {
      if (from.blockId === blockId) continue;
      for (const isEnd of [true, false]) {
        const length = sharedLength(text, from.text, isEnd);
        if (length > (best?.length ?? 0)) best = { from, length, isEnd };
      }
    }
    // All of what was taken out of this very line says more than a letter or two in common with other text.
    const ofLine = this.byLine.get(blockId)?.get(text);
    if (best && (!ofLine || best.length === text.length)) {
      this.isGuess = true;
      const { from, length, isEnd } = best;
      const others = moved.filter((other) => other !== from);
      const run: Run = { length, origin: from, at: isEnd ? from.text.length - length : 0 };
      const rest = this.arriving(blockId, isEnd ? text.slice(0, -length) : text.slice(length), undefined, others, returned);
      return isEnd ? [...rest, run] : [run, ...rest];
    }
    // The rest of a removed line can still be where it was joined to: then only what else it held is put back.
    const line = returned.has(blockId) ? this.removedLines.get(blockId) : undefined;
    if (line || ofLine || this.byText.has(text)) this.isGuess = true;
    if (line?.text.startsWith(text)) return [{ length: text.length, origin: line, at: 0 }];
    if (line?.text.endsWith(text)) return [{ length: text.length, origin: line, at: line.text.length - text.length }];
    const known = ofLine ?? this.byText.get(text);
    if (known && !ofLine && text.length < RETURNED_LENGTH && known.blockId !== blockId) return [{ length: text.length, origin: "since", at: 0 }];
    return [{ length: text.length, origin: known ?? "since", at: 0 }];
  }

  /** What an op takes out, by line. Its runs are filled in when it does. */
  private takenBy(op: Operation, id: number | null): ReadonlyMap<BlockId, TakenText> {
    const taken = new Map<BlockId, TakenText>();
    if (op.type === "remove_inline" && op.removed) taken.set(op.blockId, { blockId: op.blockId, text: contentText(op.removed), runs: [] });
    else if (op.type === "remove_block" && op.removed) for (const { id: blockId, content } of linesIn(op.removed.block)) taken.set(blockId, { blockId, text: contentText(content), runs: [] });
    if (id !== null && taken.size > 0) this.taken.set(id, taken);
    return taken;
  }

  private take(op: Operation, taken: ReadonlyMap<BlockId, TakenText>): void {
    spendWork(1);
    if (op.type === "remove_inline") {
      const runs = cutOut(this.lineOf(op.blockId), op.offset, op.length);
      const text = taken.get(op.blockId);
      if (text) {
        text.runs = runs;
        const from = runs[0]?.joinedFrom ?? op.blockId;
        const line = runs.every(({ joinedFrom = op.blockId }) => joinedFrom === from) ? from : op.blockId;
        const ofLine = this.byLine.get(line) ?? new Map<string, TakenText>();
        this.byLine.set(line, ofLine.set(text.text, text));
      }
    } else if (op.type === "remove_block") {
      for (const text of taken.values()) {
        text.runs = cutOut(this.lineOf(text.blockId), 0, text.text.length);
        this.lines.delete(text.blockId);
        this.removedLines.set(text.blockId, text);
      }
    } else if (op.type === "split_block") {
      const line = this.lineOf(op.blockId);
      this.lines.set(op.newBlockId, line.splice(cutAt(line, op.offset)));
    } else if (op.type === "merge_block") {
      const into = this.lineOf(op.intoBlockId);
      const joined = this.lineOf(op.blockId);
      if (op.joinOffset !== undefined) into.splice(cutAt(into, op.joinOffset));
      spendWork(1 + (joined.length >> 4));
      for (const run of joined) into.push({ ...run, joinedFrom: run.joinedFrom ?? op.blockId });
      this.lines.delete(op.blockId);
    }
    for (const text of taken.values()) if (text.text !== "") this.byText.set(text.text, text);
  }

  private put(op: Operation, runsOf: (blockId: BlockId, text: string) => Run[]): void {
    if (op.type === "insert_inline") {
      const line = this.lineOf(op.blockId);
      line.splice(cutAt(line, op.offset), 0, ...runsOf(op.blockId, contentText(op.inlines)));
    } else if (op.type === "insert_block") for (const { id, content } of linesIn(op.block)) this.lines.set(id, runsOf(id, contentText(content)));
  }

  /** A line's runs. One that nothing touched yet has only text from before, however long it is. */
  private lineOf(id: BlockId): Run[] {
    let line = this.lines.get(id);
    if (!line) this.lines.set(id, (line = [{ length: Infinity, origin: "before", at: 0 }]));
    return line;
  }

  /** Whether all of a run comes from there, or with `isAny` whether some of it can. */
  private isOf(run: Run, origin: Origin, depth: number, isAny = false): boolean {
    spendWork(1);
    if (typeof run.origin === "string") return run.origin === origin;
    if (depth === RETURN_DEPTH_LIMIT) return isAny;
    let start = 0;
    let isFound = false;
    for (const part of run.origin.runs) {
      const from = Math.max(start, run.at);
      const to = Math.min(start + part.length, run.at + run.length);
      if (from < to) {
        const isIt = this.isOf({ length: to - from, origin: part.origin, at: part.at + from - start }, origin, depth + 1, isAny);
        if (isIt === isAny) return isAny;
        isFound = true;
      }
      start += part.length;
    }
    return isFound && !isAny;
  }
}

function addTo<T>(lists: Map<number, T[]>, key: number, item: T): void {
  const list = lists.get(key);
  if (list) list.push(item);
  else lists.set(key, [item]);
}

/** Every `count` letters in a row, apart from spaces. */
function lettersIn(text: string, count: number): string[] {
  spendWork(text.length);
  return Array.from({ length: Math.max(0, text.length + 1 - count) }, (_, i) => text.slice(i, i + count)).filter((letters) => letters.trim() !== "");
}

/** The first of these ranges, in order and apart from each other, that ends after `offset`. */
function firstPast(ranges: readonly (readonly [from: number, to: number])[], offset: number): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ranges[middle]![1] <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The index of the run that starts at a text offset, after cutting the run around it in two. */
function cutAt(runs: Run[], offset: number): number {
  let index = 0;
  let left = offset;
  while (index < runs.length && left >= runs[index]!.length) left -= runs[index++]!.length;
  spendWork(1 + ((index + runs.length) >> 4));
  const run = runs[index];
  if (left === 0 || !run) return index;
  runs.splice(index, 1, { ...run, length: left }, { ...run, length: run.length - left, at: run.at + left, ...(run.copied ? { copied: { ...run.copied, at: run.copied.at + left } } : {}) });
  return index + 1;
}

/** Takes the text from `offset` on out of a line's runs. */
function cutOut(runs: Run[], offset: number, length: number): Run[] {
  const start = cutAt(runs, offset);
  return runs.splice(start, cutAt(runs, offset + length) - start);
}

/** How much of two texts is the same at their end or start. Finding one anywhere in the other could take far longer than reading both. */
function sharedLength(a: string, b: string, isEnd: boolean): number {
  const most = Math.min(a.length, b.length);
  let length = 0;
  while (length < most && (isEnd ? a[a.length - 1 - length] === b[b.length - 1 - length] : a[length] === b[length])) length++;
  spendWork(1 + (length >> 6));
  return length;
}

/** The lines in a block, itself included. */
function linesIn(root: Block): { readonly id: BlockId; readonly content: NonNullable<Block["content"]> }[] {
  const lines: { id: BlockId; content: NonNullable<Block["content"]> }[] = [];
  const stack = [root];
  for (let next = stack.pop(); next; next = stack.pop()) {
    spendWork(1);
    if (next.content) lines.push({ id: next.id, content: next.content });
    for (const child of next.children ?? []) stack.push(child);
  }
  return lines;
}
