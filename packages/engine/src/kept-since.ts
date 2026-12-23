import type { Block, BlockId } from "./model.ts";
import type { Operation } from "./operation.ts";
import { contentLength } from "./inline.ts";
import { spendWork } from "./rebase.ts";
import type { ChainLink } from "./rebase.ts";
import { INSERTION_MARK } from "./review.ts";

// What isn't part of a suggested new block when undo makes it a suggestion again.
//
// Undoing an accept puts the suggestion back on the block, and rejecting it then removes what is new
// with it. What others wrote, put or accepted in the block meanwhile isn't. So each line the log touched is
// kept as runs of text that know when they came, and blocks that came later are known by their id.

/** When text or a block came: in the step that is undone, later, or before either. */
type Time = "step" | "since" | "before";

interface Run {
  readonly length: number;
  readonly time: Time;
}

export interface TextRange {
  readonly from: number;
  readonly to: number;
}

/** In how many pieces of a line kept text is told apart from the rest: each takes a mark of its own, in time that grows with the line. */
const MOST_PIECES = 1000;

export class KeptSince {
  private readonly lines = new Map<BlockId, Run[]>();
  private readonly blocks = new Map<BlockId, Time>();
  /** The blocks the step made. */
  private readonly made = new Set<BlockId>();
  private readonly suggestions: ReadonlySet<string>;
  /** What each logged op took out, for when its undo puts it back. */
  private readonly taken = new Map<number, ReadonlyMap<BlockId, readonly Run[]>>();

  /**
   * `suggestions` are those that undo put back: what lost one of them wasn't accepted on its own. What `wasNew`
   * with one of them right before the undo still is, whoever wrote in it.
   */
  constructor(own: readonly ChainLink[], later: readonly ChainLink[], undone: readonly ChainLink[], suggestions: ReadonlySet<string>, wasNew: (id: BlockId) => boolean) {
    this.suggestions = suggestions;
    for (const link of own) this.follow(link, "step");
    for (const [id, time] of this.blocks) if (time === "step") this.made.add(id);
    for (const link of later) this.follow(link, "since");
    for (const id of new Set([...this.lines.keys(), ...this.blocks.keys()])) {
      spendWork(1);
      if (!wasNew(id)) continue;
      this.blocks.set(id, "step");
      this.lines.set(id, [{ length: Infinity, time: "step" }]);
    }
    for (const link of undone) this.follow(link, "before");
  }

  /** Whether a block isn't new with the suggested block `container` around it. */
  isBlockKept(id: BlockId, container: BlockId): boolean {
    const time = this.blocks.get(id) ?? "before";
    return time === "since" || (time === "before" && this.made.has(container));
  }

  /** The text of a line that isn't new with the suggested block `container` that is or holds it: all of it when that is in very many pieces. */
  keptText(line: Block, container: BlockId): TextRange[] {
    const kept: TextRange[] = [];
    const isStepOnly = this.made.has(container);
    const length = contentLength(line.content ?? []);
    let from = 0;
    for (const run of this.lines.get(line.id) ?? [UNTOUCHED]) {
      const to = Math.min(length, from + run.length);
      if (from < to && (run.time === "since" || (run.time === "before" && isStepOnly))) {
        const last = kept[kept.length - 1];
        if (last?.to === from) kept[kept.length - 1] = { from: last.from, to };
        else kept.push({ from, to });
      }
      from = to;
    }
    return kept.length > MOST_PIECES ? [{ from: 0, to: length }] : kept;
  }

  private follow({ id, applied: { op }, mirror }: ChainLink, time: Time): void {
    spendWork(1);
    switch (op.type) {
      case "insert_inline": {
        const line = this.lineOf(op.blockId);
        putIn(line, cutAt(line, op.offset), this.arriving(op.blockId, contentLength(op.inlines), mirror, time));
        return;
      }
      case "remove_inline":
        this.taken.set(id, new Map([[op.blockId, cutOut(this.lineOf(op.blockId), op.offset, op.length)]]));
        return;
      case "insert_block":
        for (const block of withinBlock(op.block)) {
          this.blocks.set(block.id, time);
          if (block.content) this.lines.set(block.id, this.arriving(block.id, contentLength(block.content), mirror, time));
        }
        return;
      case "remove_block": {
        const taken = new Map<BlockId, readonly Run[]>();
        for (const block of op.removed ? withinBlock(op.removed.block) : []) if (block.content) taken.set(block.id, cutOut(this.lineOf(block.id), 0, contentLength(block.content)));
        this.taken.set(id, taken);
        return;
      }
      case "split_block": {
        const line = this.lineOf(op.blockId);
        this.lines.set(op.newBlockId, line.splice(cutAt(line, op.offset)));
        this.blocks.set(op.newBlockId, this.blocks.get(op.blockId) ?? "before");
        return;
      }
      case "merge_block": {
        const into = this.lineOf(op.intoBlockId);
        if (op.joinOffset !== undefined) into.splice(cutAt(into, op.joinOffset));
        // Where the joined line was can't be told any more, so its text counts as put there.
        const moved = this.lineOf(op.blockId).map((run) => (time === "since" ? { ...run, time } : run));
        spendWork(1 + (moved.length >> 4));
        putIn(into, into.length, moved);
        this.lines.delete(op.blockId);
        return;
      }
      case "move_block":
        // One the step moved isn't new where it went, nor is what others split off it there. Its undo moves it back.
        if (time === "before") this.blocks.delete(op.blockId);
        else if (this.blocks.get(op.blockId) !== "step") this.blocks.set(op.blockId, "since");
        return;
      case "set_block": {
        // A block someone else suggested here and that was accepted meanwhile.
        const was = op.suggestion === undefined ? undefined : op.previous?.suggestion;
        if (time !== "since" || !was || op.suggestion?.suggestion === was.suggestion) return;
        if (was.kind === "move" || was.kind === "split" || (was.kind === "insert" && !this.suggestions.has(was.suggestion))) this.blocks.set(op.blockId, time);
        return;
      }
      case "remove_mark": {
        if (time !== "since" || op.markType !== INSERTION_MARK || this.suggestions.has(op.attrs?.["suggestion"] as string)) return;
        const line = this.lineOf(op.blockId);
        const start = cutAt(line, op.from);
        line.splice(start, cutAt(line, op.to) - start, { length: op.to - op.from, time });
        return;
      }
    }
  }

  /** The runs of text an op puts in a line: as it was, when the op undoes what took it out. */
  private arriving(blockId: BlockId, length: number, mirror: number | undefined, time: Time): Run[] {
    if (length === 0) return [];
    const back = mirror === undefined ? undefined : this.taken.get(mirror)?.get(blockId);
    return back && back.reduce((sum, run) => sum + run.length, 0) === length ? [...back] : [{ length, time }];
  }

  private lineOf(id: BlockId): Run[] {
    let line = this.lines.get(id);
    if (!line) this.lines.set(id, (line = [UNTOUCHED]));
    return line;
  }
}

/** A line nothing touched yet, however long it is. */
const UNTOUCHED: Run = { length: Infinity, time: "before" };

/** Puts runs in a line. One that continues the run before it becomes part of that, so a line typed letter by letter stays short. */
function putIn(line: Run[], index: number, runs: readonly Run[]): void {
  const [first, ...rest] = runs;
  const last = line[index - 1];
  if (!first) return;
  if (last?.time === first.time) {
    line[index - 1] = { time: last.time, length: last.length + first.length };
    line.splice(index, 0, ...rest);
  } else line.splice(index, 0, ...runs);
}

/** The index of the run that starts at a text offset, after cutting the run around it in two. */
function cutAt(runs: Run[], offset: number): number {
  let index = 0;
  let left = offset;
  while (index < runs.length && left >= runs[index]!.length) left -= runs[index++]!.length;
  spendWork(1 + (index >> 6));
  const run = runs[index];
  if (left === 0 || !run) return index;
  runs.splice(index, 1, { ...run, length: left }, { ...run, length: run.length - left });
  return index + 1;
}

/** Takes text out of a line's runs. */
function cutOut(runs: Run[], offset: number, length: number): Run[] {
  const start = cutAt(runs, offset);
  return runs.splice(start, cutAt(runs, offset + length) - start);
}

/** A block and all in it. */
function* withinBlock(root: Block): Generator<Block> {
  const stack = [root];
  for (let next = stack.pop(); next; next = stack.pop()) {
    spendWork(1);
    yield next;
    for (const child of next.children ?? []) stack.push(child);
  }
}
