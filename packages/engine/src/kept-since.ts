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
// kept as runs of text that know when they came, and blocks that came later are known by their id. One that was
// moved, joined or taken out and put back is as new as the place it came from.

/** When text or a block came: in the step that is undone, later, or before either. */
type Time = "step" | "since" | "before";

interface Run {
  readonly length: number;
  readonly time: Time;
  /** The line it was in when that was first joined to another. */
  readonly line?: BlockId;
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
  /** Where blocks that were moved, joined or taken out since were before that. */
  private readonly cameFrom = new Map<BlockId, BlockId | null>();
  /** Which blocks are new, by the suggested block they are new with. */
  private readonly found = new Map<BlockId, Map<BlockId, boolean>>();
  private readonly parentOf: (id: BlockId) => BlockId | null;
  /** The blocks the step made. */
  private readonly made = new Set<BlockId>();
  private readonly suggestions: ReadonlySet<string>;
  /** What each logged op took out, for when its undo puts it back. */
  private readonly taken = new Map<number, ReadonlyMap<BlockId, readonly Run[]>>();

  /**
   * `suggestions` are those that undo put back: what lost one of them wasn't accepted on its own. What `wasNew`
   * with one of them right before the undo still is, whoever wrote in it. `parentOf` says where a block is after the undo.
   */
  constructor(own: readonly ChainLink[], later: readonly ChainLink[], undone: readonly ChainLink[], suggestions: ReadonlySet<string>, wasNew: (id: BlockId) => boolean, parentOf: (id: BlockId) => BlockId | null) {
    this.suggestions = suggestions;
    this.parentOf = parentOf;
    for (const link of own) this.follow(link, "step");
    for (const [id, time] of this.blocks) if (time === "step") this.made.add(id);
    for (const link of later) this.follow(link, "since");
    for (const id of new Set([...this.lines.keys(), ...this.blocks.keys(), ...this.cameFrom.keys()])) {
      spendWork(1);
      if (!wasNew(id)) continue;
      this.blocks.set(id, "step");
      this.lines.set(id, [{ length: Infinity, time: "step" }]);
    }
    for (const link of undone) this.follow(link, "before");
  }

  /** Whether a block is new with the suggested block `container`: it was in there, or in something that is new with it. */
  isNewWith(id: BlockId, container: BlockId): boolean {
    let found = this.found.get(container);
    if (!found) this.found.set(container, (found = new Map([[container, true]])));
    // Marked as not new while looking, for blocks that were put into each other.
    const passed: BlockId[] = [];
    let isNew: boolean | undefined;
    for (let at: BlockId | null = id; isNew === undefined; ) {
      spendWork(1);
      if (at === null) isNew = false;
      else if (found.has(at)) isNew = found.get(at)!;
      else {
        found.set(at, false);
        passed.push(at);
        const time = this.blocks.get(at);
        if (time === "since" || (time !== "step" && this.made.has(container))) isNew = false;
        else if (time === "step") isNew = true;
        else {
          const from: BlockId | null | undefined = this.cameFrom.get(at);
          at = from === undefined ? this.parentOf(at) : from;
        }
      }
    }
    for (const at of passed) found.set(at, isNew);
    return isNew;
  }

  /** The text of a line that isn't new with the suggested block `container` that is or holds it: all of it when that is in very many pieces. */
  keptText(line: Block, container: BlockId): TextRange[] {
    const kept: TextRange[] = [];
    const isStepOnly = this.made.has(container);
    const length = contentLength(line.content ?? []);
    let from = 0;
    for (const run of this.lines.get(line.id) ?? [UNTOUCHED]) {
      const to = Math.min(length, from + run.length);
      const isKept = run.time === "since" || (run.time === "before" && (isStepOnly || (run.line !== undefined && !this.isNewWith(run.line, container))));
      if (from < to && isKept) {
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
        for (const { block } of withinBlock(op.block, null)) {
          // One that was taken out since and is put back is no newer than it was.
          if (time !== "since" || !this.cameFrom.has(block.id)) this.blocks.set(block.id, time);
          if (time === "before") this.cameFrom.delete(block.id);
          if (block.content) this.lines.set(block.id, this.arriving(block.id, contentLength(block.content), mirror, time));
        }
        return;
      case "remove_block": {
        const taken = new Map<BlockId, readonly Run[]>();
        for (const { block, parentId } of op.removed ? withinBlock(op.removed.block, op.removed.parentId) : []) {
          if (time === "since") this.leaves(block.id, parentId);
          if (block.content) taken.set(block.id, cutOut(this.lineOf(block.id), 0, contentLength(block.content)));
        }
        this.taken.set(id, taken);
        return;
      }
      case "split_block": {
        const line = this.lineOf(op.blockId);
        this.lines.set(op.newBlockId, line.splice(cutAt(line, op.offset)));
        // One that was joined since and is split off again is no newer than it was.
        if (time === "since" && this.cameFrom.has(op.newBlockId)) return;
        this.blocks.set(op.newBlockId, this.blocks.get(op.blockId) ?? "before");
        const from = this.cameFrom.get(op.blockId);
        if (from !== undefined) this.cameFrom.set(op.newBlockId, from);
        return;
      }
      case "merge_block": {
        const into = this.lineOf(op.intoBlockId);
        if (op.joinOffset !== undefined) into.splice(cutAt(into, op.joinOffset));
        if (time === "since") this.leaves(op.blockId, op.removed?.parentId ?? null);
        const moved = this.lineOf(op.blockId).map((run): Run => {
          if (time !== "since" || run.time === "since" || run.line !== undefined) return run;
          return run.time === "step" ? { ...run, time } : { ...run, line: op.blockId };
        });
        spendWork(1 + (moved.length >> 4));
        putIn(into, into.length, moved);
        this.lines.delete(op.blockId);
        return;
      }
      case "move_block":
        // One the step moved isn't new where it went, nor is what others split off it there. Its undo moves it back.
        if (time === "before") {
          this.blocks.delete(op.blockId);
          this.cameFrom.delete(op.blockId);
        } else if (time === "since") this.leaves(op.blockId, op.from?.parentId ?? null);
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

  /** Remembers where a block was before it first went elsewhere, unless when it came is known. */
  private leaves(id: BlockId, parentId: BlockId | null): void {
    const time = this.blocks.get(id);
    if (time !== "since" && time !== "step" && !this.cameFrom.has(id)) this.cameFrom.set(id, parentId);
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
  if (last?.time === first.time && last.line === first.line) {
    line[index - 1] = { ...last, length: last.length + first.length };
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

/** A block and all in it, each with what it is in; `parentId` is what the block itself is in. */
function* withinBlock(root: Block, parentId: BlockId | null): Generator<{ readonly block: Block; readonly parentId: BlockId | null }> {
  const stack = [{ block: root, parentId }];
  for (let next = stack.pop(); next; next = stack.pop()) {
    spendWork(1);
    yield next;
    for (const child of next.block.children ?? []) stack.push({ block: child, parentId: next.block.id });
  }
}
