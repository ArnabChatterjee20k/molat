// Which words of the document the agent wrote, so a check can look at those alone. The document doesn't say who wrote
// what, so this follows each edit. No DOM.
import { contentText, INSERTION_MARK } from "@molat/engine";
import type { Block, BlockId, EditorChange, Inline, Operation } from "@molat/engine";

/** The words [from, to) of one text block. */
export interface WordRange {
  readonly from: number;
  readonly to: number;
}

/** The most ranges kept for one block. Past it, the later ones are the person's. */
const maxRangesInBlock = 1_000;
/** How many texts that were taken out are remembered, to know them when undo, or a paste, puts them back. */
const maxTakenTexts = 500;
/** The most text joined from letters deleted one after the other. */
const maxCutChars = 10_000;
/** Shorter text is as likely to be typed anew as put back. */
const minReturnedChars = 3;

export interface AgentText {
  /** The agent's words in a block, in order. */
  in(blockId: BlockId): readonly WordRange[];
  /** Whether all of [from, to) is the agent's. */
  covers(blockId: BlockId, from: number, to: number): boolean;
  /** Follows an edit. Returns the blocks whose ranges changed. */
  follow(change: Pick<EditorChange, "transaction" | "actor">): readonly BlockId[];
  /** Puts `ranges` in place of what is known of a block. */
  set(blockId: BlockId, ranges: readonly WordRange[]): void;
}

/** Text deleted from one place, by one deletion or by several next to each other (Backspace held down). */
interface Cut {
  readonly blockId: BlockId;
  readonly offset: number;
  readonly text: string;
  readonly ranges: readonly WordRange[];
  /** The part of `text` that is back in its place: undo can bring it back in steps. */
  readonly returned: WordRange | null;
}

export function createAgentText(): AgentText {
  const written = new Map<BlockId, readonly WordRange[]>();
  const taken = new Map<string, readonly WordRange[]>();

  let lastCut: Cut | null = null;
  /** Whether nothing was edited since the last cut, so a deletion beside it belongs to it. */
  let isCutOpen = false;

  const rangesIn = (blockId: BlockId): readonly WordRange[] => written.get(blockId) ?? [];
  function put(blockId: BlockId, ranges: readonly WordRange[]): void {
    if (ranges.length === 0) written.delete(blockId);
    else written.set(blockId, ranges.slice(0, maxRangesInBlock));
  }

  /** Notes text that goes, with the agent's words in it. */
  function remember(text: string, ranges: readonly WordRange[]): void {
    if (text.length < minReturnedChars) return;
    // Last in line again. And the same words may have been the agent's before, but the person's now.
    taken.delete(text);
    if (ranges.length > 0) taken.set(text, ranges);
    if (taken.size > maxTakenTexts) taken.delete(taken.keys().next().value!);
  }

  function rememberCut(blockId: BlockId, offset: number, text: string, ranges: readonly WordRange[]): void {
    const earlier = isCutOpen && lastCut?.blockId === blockId && lastCut.text.length + text.length <= maxCutChars ? lastCut : null;
    const isBefore = earlier?.offset === offset + text.length;
    if (earlier && (isBefore || earlier.offset === offset)) {
      const [first, second] = isBefore ? [{ text, ranges }, earlier] : [earlier, { text, ranges }];
      taken.delete(earlier.text);
      lastCut = { blockId, offset, text: first.text + second.text, ranges: joined([...first.ranges, ...moved(second.ranges, first.text.length)]), returned: null };
    } else lastCut = { blockId, offset, text, ranges, returned: null };
    isCutOpen = true;
    remember(lastCut.text, lastCut.ranges);
  }

  /**
   * What was the agent's in text that comes back: the whole of something taken out, or a part of the last cut that comes
   * back to its place, beside the parts that are back already.
   */
  function rangesOfReturned(text: string, blockId: BlockId, offset: number): readonly WordRange[] | undefined {
    const whole = taken.get(text);
    if (whole || lastCut?.blockId !== blockId || text.length < minReturnedChars) return whole;
    const { text: cut, returned, offset: start, ranges } = lastCut;
    // The last letters deleted are at one end of the cut, and they are the first to come back.
    const places = returned
      ? [...(offset === start ? [returned.from - text.length] : []), ...(offset === start + returned.to - returned.from ? [returned.to] : [])]
      : offset === start ? [0, cut.length - text.length] : [];
    const at = places.find((place) => place >= 0 && cut.startsWith(text, place));
    if (at === undefined) return undefined;
    lastCut = { ...lastCut, returned: { from: Math.min(at, returned?.from ?? at), to: Math.max(at + text.length, returned?.to ?? 0) } };
    const [part] = cutAt(cutAt(ranges, at)[1], text.length);
    return part.length > 0 ? part : undefined;
  }

  /** The agent's words in text that comes in. */
  function rangesOfNew(content: readonly Inline[], isByAgent: boolean, blockId: BlockId, offset: number): readonly WordRange[] {
    const text = contentText(content);
    if (text === "") return [];
    if (isByAgent) return [{ from: 0, to: text.length }];
    return rangesOfReturned(text, blockId, offset) ?? suggestedByAgent(content);
  }

  /** What was known of each block the edit being followed touches. */
  let earlier = new Map<BlockId, readonly WordRange[]>();
  function touch(...ids: BlockId[]): void {
    for (const id of ids) if (!earlier.has(id)) earlier.set(id, rangesIn(id));
  }

  function followOperation(op: Operation, isByAgent: boolean): void {
    if (op.type !== "remove_inline") isCutOpen = false;
    switch (op.type) {
      case "insert_inline": {
        touch(op.blockId);
        const inserted = rangesOfNew(op.inlines, isByAgent, op.blockId, op.offset);
        const [before, after] = cutAt(rangesIn(op.blockId), op.offset);
        put(op.blockId, joined([...before, ...moved(inserted, op.offset), ...moved(after, op.offset + contentText(op.inlines).length)]));
        return;
      }
      case "remove_inline": {
        touch(op.blockId);
        const [before, rest] = cutAt(rangesIn(op.blockId), op.offset);
        const [removed, after] = cutAt(rest, op.length);
        if (op.removed) rememberCut(op.blockId, op.offset, contentText(op.removed), removed);
        put(op.blockId, joined([...before, ...moved(after, op.offset)]));
        return;
      }
      case "split_block": {
        touch(op.blockId, op.newBlockId);
        const [before, after] = cutAt(rangesIn(op.blockId), op.offset);
        put(op.blockId, before);
        put(op.newBlockId, after);
        return;
      }
      case "merge_block":
        touch(op.blockId, op.intoBlockId);
        put(op.intoBlockId, joined([...rangesIn(op.intoBlockId), ...moved(rangesIn(op.blockId), op.joinOffset ?? 0)]));
        put(op.blockId, []);
        return;
      case "insert_block":
        for (const block of textBlocksIn(op.block)) {
          touch(block.id);
          put(block.id, rangesOfNew(block.content!, isByAgent, block.id, 0));
        }
        return;
      case "remove_block":
        for (const block of op.removed ? textBlocksIn(op.removed.block) : []) {
          touch(block.id);
          remember(contentText(block.content!), rangesIn(block.id));
          put(block.id, []);
        }
        return;
      default:
    }
  }

  return {
    in: rangesIn,
    covers: (blockId, from, to) => rangesIn(blockId).some((range) => range.from <= from && to <= range.to),
    follow({ transaction, actor }) {
      earlier = new Map();
      for (const op of withInsertsJoined(transaction.ops)) followOperation(op, actor.kind === "agent");
      return [...earlier].filter(([id, ranges]) => !isSame(ranges, rangesIn(id))).map(([id]) => id);
    },
    set: put,
  };
}

const wordPattern = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

/**
 * Whose the words are in blocks an agent made from others, such as a list from a paragraph: a word that was there before
 * is whose it was, each as often as it was there, and only new ones are the agent's.
 */
export function agentWordsAfterConversion(from: readonly Block[], to: readonly Block[], agentWordsIn: AgentText["in"]): Map<BlockId, readonly WordRange[]> {
  /** For each word, whether the agent wrote it, one entry for each time it is there, the last one first. */
  const earlier = new Map<string, boolean[]>();
  for (const block of from.flatMap(textBlocksIn)) {
    const ranges = agentWordsIn(block.id);
    let next = 0;
    for (const { 0: word, index } of contentText(block.content!).matchAll(wordPattern)) {
      while (next < ranges.length && ranges[next]!.to <= index) next++;
      const isAgents = next < ranges.length && ranges[next]!.from <= index && index + word.length <= ranges[next]!.to;
      const key = word.toLowerCase();
      const times = earlier.get(key);
      if (times) times.push(isAgents);
      else earlier.set(key, [isAgents]);
    }
  }
  for (const times of earlier.values()) times.reverse();
  const credited = new Map<BlockId, readonly WordRange[]>();
  for (const block of to.flatMap(textBlocksIn)) {
    const ranges: WordRange[] = [];
    let isAfterAgents = false;
    for (const { 0: word, index } of contentText(block.content!).matchAll(wordPattern)) {
      const isAgents = earlier.get(word.toLowerCase())?.pop() ?? true;
      // What is between two of the agent's words is the agent's too.
      if (isAgents && isAfterAgents) ranges.push({ from: ranges.pop()!.from, to: index + word.length });
      else if (isAgents) ranges.push({ from: index, to: index + word.length });
      isAfterAgents = isAgents;
    }
    credited.set(block.id, ranges);
  }
  return credited;
}

/** Reads kept ranges back: pairs of offsets in order, inside a text of `length`. Anything else ends the list. */
export function readWordRanges(value: unknown, length: number): WordRange[] {
  const ranges: WordRange[] = [];
  if (!Array.isArray(value)) return ranges;
  let end = 0;
  for (let i = 0; i + 1 < value.length && ranges.length < maxRangesInBlock; i += 2) {
    const [from, to] = [value[i], value[i + 1]] as unknown[];
    if (!Number.isInteger(from) || !Number.isInteger(to) || (from as number) < end || (to as number) <= (from as number) || (to as number) > length) break;
    ranges.push({ from: from as number, to: to as number });
    end = to as number;
  }
  return ranges;
}

/** The ops with each run of inserts beside each other as one: undo puts letters back one by one. */
function withInsertsJoined(ops: readonly Operation[]): Operation[] {
  const out: Operation[] = [];
  let run: { blockId: BlockId; offset: number; end: number; before: (readonly Inline[])[]; after: (readonly Inline[])[] } | null = null;
  const endRun = (): void => {
    if (run) out.push({ type: "insert_inline", blockId: run.blockId, offset: run.offset, inlines: [...run.before.reverse(), ...run.after].flat() });
    run = null;
  };
  for (const op of ops) {
    if (op.type !== "insert_inline") {
      endRun();
      out.push(op);
      continue;
    }
    const isBeside: boolean = run !== null && run.blockId === op.blockId && (op.offset === run.offset || op.offset === run.end);
    if (!isBeside) endRun();
    run ??= { blockId: op.blockId, offset: op.offset, end: op.offset, before: [], after: [] };
    (op.offset === run.end ? run.after : run.before).push(op.inlines);
    run.end += contentText(op.inlines).length;
  }
  endRun();
  return out;
}

/** Another wording the person picks on a suggestion's card is still the agent's: it goes in marked as suggested by it. */
function suggestedByAgent(content: readonly Inline[]): WordRange[] {
  const ranges: WordRange[] = [];
  let from = 0;
  for (const inline of content) {
    const to = from + contentText([inline]).length;
    const isAgents = inline.marks?.some((mark) => mark.type === INSERTION_MARK && (mark.attrs?.author as { kind?: unknown } | undefined)?.kind === "agent");
    if (isAgents) ranges.push({ from, to });
    from = to;
  }
  return joined(ranges);
}

/** The text blocks in a block, in reading order. */
function textBlocksIn(top: Block): Block[] {
  const found: Block[] = [];
  const stack = [top];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.content) found.push(block);
    const children = block.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return found;
}

/** The ranges before `offset`, and those after it, counted from it. */
function cutAt(ranges: readonly WordRange[], offset: number): [WordRange[], WordRange[]] {
  return [
    ranges.filter((range) => range.from < offset).map(({ from, to }) => ({ from, to: Math.min(to, offset) })),
    ranges.filter((range) => range.to > offset).map(({ from, to }) => ({ from: Math.max(from, offset) - offset, to: to - offset })),
  ];
}

const moved = (ranges: readonly WordRange[], by: number): WordRange[] => ranges.map(({ from, to }) => ({ from: from + by, to: to + by }));

/** Ranges in order, with those that touch made one. */
function joined(ranges: readonly WordRange[]): WordRange[] {
  const out: WordRange[] = [];
  for (const range of ranges) {
    const last = out.at(-1);
    if (last && last.to === range.from) out[out.length - 1] = { from: last.from, to: range.to };
    else out.push(range);
  }
  return out;
}

const isSame = (a: readonly WordRange[], b: readonly WordRange[]): boolean => a.length === b.length && a.every((range, index) => range.from === b[index]!.from && range.to === b[index]!.to);
