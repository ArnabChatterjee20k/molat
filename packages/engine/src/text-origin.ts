import type { Block, BlockId } from "./model.ts";
import type { Operation } from "./operation.ts";
import { contentLength, contentText } from "./inline.ts";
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
  /** The line it was in before that was joined to the one it is in. */
  readonly joinedFrom?: BlockId;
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

  /** Where text came from once `own`, the ops of the step, and those `later` were applied. */
  constructor(own: readonly ChainLink[], later: readonly ChainLink[]) {
    for (const { id, applied: { op } } of own) {
      this.take(op, this.takenBy(op, id));
      this.put(op, (_, text) => [{ length: text.length, origin: "step", at: 0 }]);
    }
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

  /** The changes of others arrive whole: text one moves can be put in before it is taken out. */
  private addChange(links: readonly ChainLink[]): void {
    const takenBy = links.map(({ id, applied: { op } }) => this.takenBy(op, id));
    const moved: TakenText[] = [];
    for (const taken of takenBy) for (const text of taken.values()) if (text.text !== "" && moved.length < MOVED_TEXT_LIMIT) moved.push(text);
    const returned = new Set<BlockId>();
    links.forEach(({ applied: { op }, mirror }, i) => {
      if (op.type === "split_block" && this.removedLines.has(op.newBlockId)) returned.add(op.newBlockId);
      this.take(op, takenBy[i]!);
      this.put(op, (blockId, text) => this.arriving(blockId, text, mirror, moved, returned));
    });
  }

  /** Where text comes from that a later op puts in a line. */
  private arriving(blockId: BlockId, text: string, mirror: number | undefined, moved: readonly TakenText[], returned: ReadonlySet<BlockId>): Run[] {
    if (text === "") return [];
    spendWork(1 + (text.length >> 6));
    const back = mirror === undefined ? undefined : this.taken.get(mirror)?.get(blockId);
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
      const { from, length, isEnd } = best;
      const others = moved.filter((other) => other !== from);
      const run: Run = { length, origin: from, at: isEnd ? from.text.length - length : 0 };
      const rest = this.arriving(blockId, isEnd ? text.slice(0, -length) : text.slice(length), undefined, others, returned);
      return isEnd ? [...rest, run] : [run, ...rest];
    }
    // The rest of a removed line can still be where it was joined to: then only what else it held is put back.
    const line = returned.has(blockId) ? this.removedLines.get(blockId) : undefined;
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

  private isOf(run: Run, origin: Origin, depth: number): boolean {
    spendWork(1);
    if (typeof run.origin === "string") return run.origin === origin;
    if (depth === RETURN_DEPTH_LIMIT) return false;
    let start = 0;
    let isFound = false;
    for (const part of run.origin.runs) {
      const from = Math.max(start, run.at);
      const to = Math.min(start + part.length, run.at + run.length);
      if (from < to) {
        if (!this.isOf({ length: to - from, origin: part.origin, at: part.at + from - start }, origin, depth + 1)) return false;
        isFound = true;
      }
      start += part.length;
    }
    return isFound;
  }
}

/** The index of the run that starts at a text offset, after cutting the run around it in two. */
function cutAt(runs: Run[], offset: number): number {
  let index = 0;
  let left = offset;
  while (index < runs.length && left >= runs[index]!.length) left -= runs[index++]!.length;
  spendWork(1 + ((index + runs.length) >> 4));
  const run = runs[index];
  if (left === 0 || !run) return index;
  runs.splice(index, 1, { ...run, length: left }, { ...run, length: run.length - left, at: run.at + left });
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
