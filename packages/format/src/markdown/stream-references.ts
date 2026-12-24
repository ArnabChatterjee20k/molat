// Reference links of a streamed answer (`[the docs][1]`, with `[1]: https://…` further on). The text arrives in parts that
// are read one by one, so a link and its definition are seldom read together. The definitions read so far are remembered
// for the parts after them. A part with a label nobody has defined yet is kept as it was written, and read again when the
// definition is there. What is remembered is capped; past that, a definition is shown as text rather than lost.
import { isSafeLinkUrl } from "@molat/engine";
import type { Block, BlockId, Doc, Inline, Result } from "@molat/engine";
import { append } from "../append.ts";
import { isSameValue } from "../same-value.ts";
import type { Definition, LinkDefinitions } from "./block-parser.ts";

/** The most characters of definitions remembered. */
const MAX_KNOWN_LENGTH = 256 * 1024;
/** The most text kept to be read again. */
const MAX_KEPT_LENGTH = 512 * 1024;
/** The most characters of labels remembered from text that isn't kept. Past it, every later definition is shown. */
const MAX_WANTED_LENGTH = 64 * 1024;
/** The most characters of addresses given to links and images, as one long address can be used many times. Past it they stay text, and the address is shown once. */
const MAX_GIVEN_LENGTH = 4 * 1024 * 1024;
/** What a map entry costs, as characters. */
const ENTRY_LENGTH = 16;
/** Before the end of the stream, text is read again up to this many times the length of the text received. */
const REREADS_PER_CHARACTER = 4;

/** A change to blocks a part gave before. It may be made only while they are as `before` says. */
export type BlockEdit =
  | { readonly type: "content"; readonly blockId: BlockId; readonly blockType: string; readonly before: readonly Inline[]; readonly after: readonly Inline[] }
  /**
   * These neighbours become others, as an image in a line is a block of its own once its address is known. The ones with
   * the same id stay, with other content.
   */
  | { readonly type: "blocks"; readonly parentId: BlockId | null; readonly before: readonly Block[]; readonly after: readonly Block[] };

export interface Revision {
  readonly edits: readonly BlockEdit[];
  /** The definitions behind the edits, to show for an edit that can't be made. */
  readonly definitions: readonly Definition[];
}

/** One read of a part: how it looks labels up, and what it learned. */
export interface PartReading {
  readonly definitionsOf: (own: ReadonlyMap<string, Definition>) => LinkDefinitions;
  /** Labels without a definition. */
  readonly missing: Set<string>;
  /** The definitions in the part. */
  found: ReadonlyMap<string, Definition>;
  /** The blocks read that are from the same line of text as the block before them. */
  readonly continued: Set<BlockId>;
  /** How many characters of addresses its links and images got. */
  givenLength: number;
  /** Definitions that some link or image didn't get, as too much was given out. */
  readonly withheld: Set<Definition>;
}

interface KeptText {
  readonly text: string;
  /** The blocks it gave, with their ids: further items of a list, then blocks. */
  items: readonly Block[];
  blocks: readonly Block[];
  /** Those of them that are from the same line of text as the block before them. */
  readonly continued: Set<BlockId>;
  missing: ReadonlySet<string>;
  /** How many characters of addresses it got when it was last read. */
  givenLength: number;
}

export interface StreamReferencesOptions {
  /** Whether blocks given before can still be changed. Without it, no text is kept. */
  readonly canRevise: boolean;
  readonly read: (text: string, reading: PartReading) => Result<Doc>;
  readonly withFreshIds: (block: Block) => Block;
  /** Counts blocks that a revision adds. False when there may not be that many more. */
  readonly addBlocks: (count: number) => boolean;
}

export class StreamReferences {
  readonly #options: StreamReferencesOptions;
  readonly #known = new Map<string, Definition>();
  #knownLength = 0;
  /** Kept text by each label it waits for. */
  readonly #waiting = new Map<string, Set<KeptText>>();
  #keptLength = 0;
  /** Kept text that has a definition now, the one that waits longest first. */
  readonly #due = new Set<KeptText>();
  #allowance = MAX_KEPT_LENGTH / 8;
  /** Labels in text that isn't kept. */
  readonly #wanted = new Set<string>();
  #wantedLength = 0;
  #unplaced: Definition[] = [];
  #givenLength = 0;
  /** Definitions shown because some link or image didn't get them. */
  readonly #withheld = new Set<Definition>();

  constructor(options: StreamReferencesOptions) {
    this.#options = options;
  }

  /** Starts to read a part, which got `givenBefore` characters of addresses when it was read before. */
  startReading(givenBefore = 0): PartReading {
    const known = this.#known;
    const most = MAX_GIVEN_LENGTH - this.#givenLength + givenBefore;
    const reading: PartReading = {
      missing: new Set(),
      found: new Map(),
      continued: new Set(),
      givenLength: 0,
      withheld: new Set(),
      definitionsOf: (own) => {
        reading.found = own;
        return {
          size: 1,
          get: (label) => {
            const definition = known.get(label) ?? own.get(label);
            if (!definition) {
              reading.missing.add(label);
              return undefined;
            }
            if (reading.givenLength + definition.url.length > most) {
              reading.withheld.add(definition);
              return undefined;
            }
            reading.givenLength += definition.url.length;
            return definition;
          },
        };
      },
    };
    return reading;
  }

  /** Notes a part that was read, and the blocks it gave: `items` and `blocks`, which are those `read` with ids of their own. */
  note(text: string, items: readonly Block[], blocks: readonly Block[], read: readonly Block[], reading: PartReading): void {
    const { found, missing, continued } = reading;
    this.#countGiven(reading, 0);
    this.#allowance += text.length * REREADS_PER_CHARACTER;
    for (const definition of found.values()) this.#define(definition);
    if (missing.size === 0) return;
    if (this.#options.canRevise && this.#keptLength + text.length <= MAX_KEPT_LENGTH) {
      this.#keptLength += text.length;
      // A list may get more items, which its own text doesn't have.
      const kept: KeptText = { text, items, blocks: blocks.map((block) => (block.children ? { ...block, children: [...block.children] } : block)), continued: idsAt(continued, read, [...items, ...blocks]), missing: new Set(), givenLength: reading.givenLength };
      this.#waitFor(kept, missing);
      return;
    }
    for (const label of missing) {
      if (this.#wantedLength > MAX_WANTED_LENGTH) return;
      if (this.#wanted.has(label)) continue;
      this.#wanted.add(label);
      this.#wantedLength += label.length + ENTRY_LENGTH;
    }
  }

  #countGiven({ givenLength, withheld }: PartReading, before: number): void {
    this.#givenLength += givenLength - before;
    for (const definition of withheld) {
      if (this.#withheld.has(definition)) continue;
      this.#withheld.add(definition);
      this.#unplaced.push(definition);
    }
  }

  #define(definition: Definition): void {
    const { label, url, title } = definition;
    // The first definition of a label is the one that counts.
    if (this.#known.has(label)) return;
    const length = label.length + url.length + (title?.length ?? 0) + ENTRY_LENGTH;
    if (this.#knownLength + length > MAX_KNOWN_LENGTH) {
      this.#unplaced.push(definition);
      return;
    }
    this.#knownLength += length;
    this.#known.set(label, definition);
    for (const kept of this.#waiting.get(label) ?? []) this.#due.add(kept);
    if (this.#wanted.has(label) || this.#wantedLength > MAX_WANTED_LENGTH) this.#unplaced.push(definition);
  }

  /** Makes the kept text wait for these labels and no others. */
  #waitFor(kept: KeptText, missing: ReadonlySet<string>): void {
    for (const label of kept.missing) {
      const waiting = this.#waiting.get(label);
      if (missing.has(label) || !waiting) continue;
      waiting.delete(kept);
      if (waiting.size === 0) this.#waiting.delete(label);
    }
    for (const label of missing) {
      const waiting = this.#waiting.get(label);
      if (waiting) waiting.add(kept);
      else this.#waiting.set(label, new Set([kept]));
    }
    kept.missing = missing;
  }

  /** What earlier parts become with the definitions that came since. Some may wait for more text, to keep the work linear in it; none do at the end. */
  revise(isEnd: boolean): Revision[] {
    const revisions: Revision[] = [];
    for (const kept of this.#due) {
      if (!isEnd && kept.text.length > this.#allowance) break;
      this.#allowance -= kept.text.length;
      this.#due.delete(kept);
      const definitions = [...kept.missing].flatMap((label) => this.#known.get(label) ?? []);
      const edits = this.#readAgain(kept);
      if (!edits) this.#unplaced.push(...definitions);
      else if (edits.length > 0) revisions.push({ edits, definitions });
    }
    return revisions;
  }

  /** The edits that give the blocks of the kept text their links, or null when it can't be read that way. */
  #readAgain(kept: KeptText): BlockEdit[] | null {
    const reading = this.startReading(kept.givenLength);
    const read = this.#options.read(kept.text, reading);
    const missing = read.ok ? reading.missing : new Set<string>();
    this.#waitFor(kept, missing);
    if (missing.size === 0) this.#keptLength -= kept.text.length;
    if (!read.ok) return null;
    this.#countGiven(reading, kept.givenLength);
    kept.givenLength = reading.givenLength;
    const { blocks } = read.value;
    const isFurther = kept.items.length > 0;
    const items = isFurther ? (blocks[0]?.children ?? []) : [];
    const starts = isFurther ? blocks.slice(1) : blocks;
    if (items.length !== kept.items.length) return null;
    const added = countBlocks(items) + countBlocks(starts) - countBlocks(kept.items) - countBlocks(kept.blocks);
    if (added > 0 && !this.#options.addBlocks(added)) return null;
    const revising: Revising = { edits: [], before: kept.continued, after: reading.continued };
    kept.items = items.map((item, i) => this.#pair(kept.items[i]!, item, revising));
    kept.blocks = this.#align(kept.blocks, starts, null, revising);
    return revising.edits;
  }

  /** Collects the edits that turn `before` into `after`, and returns `after` with the ids it then has. */
  #align(before: readonly Block[], after: readonly Block[], parentId: BlockId | null, revising: Revising): readonly Block[] {
    if (isAllSameKind(before, after)) return before.map((block, i) => this.#pair(block, after[i]!, revising));
    // A link or image only changes the line it is in, so the lines are the same ones.
    const lines = linesOf(before, revising.before);
    const read = linesOf(after, revising.after);
    if (lines.length !== read.length) return this.#alignLine(before, after, parentId, revising);
    const aligned: Block[] = [];
    lines.forEach((line, i) => append(aligned, this.#alignLine(line, read[i]!, parentId, revising)));
    return aligned;
  }

  #alignLine(before: readonly Block[], after: readonly Block[], parentId: BlockId | null, revising: Revising): readonly Block[] {
    if (isAllSameKind(before, after)) return before.map((block, i) => this.#pair(block, after[i]!, revising));
    // Someone may be in the line's text, so its block stays, with the text up to the first image that parts it. What comes
    // after is split off, and the images go in beside it.
    const kept = pairLine(before, after);
    const aligned = after.map((block, i): Block => {
      const held = kept.get(i);
      if (!held) return this.#options.withFreshIds(block);
      return block.content ? { ...held, content: block.content } : held;
    });
    aligned.forEach(({ id }, i) => (i === 0 ? revising.before.delete(id) : revising.before.add(id)));
    revising.edits.push({ type: "blocks", parentId, before, after: aligned });
    return aligned;
  }

  #pair(before: Block, after: Block, revising: Revising): Block {
    if (before.children && after.children) return { ...before, children: this.#align(before.children, after.children, before.id, revising) };
    if (!before.content || !after.content || isSameValue(before.content, after.content)) return before;
    revising.edits.push({ type: "content", blockId: before.id, blockType: before.type, before: before.content, after: after.content });
    return { ...before, content: after.content };
  }

  /** The definitions whose links couldn't get their address, once each. */
  takeUnplaced(): Definition[] {
    const unplaced = this.#unplaced.filter(({ url }) => isSafeLinkUrl(url));
    this.#unplaced = [];
    return unplaced;
  }
}

/** Kept text being read again: the edits so far, and which blocks are from the same line of text as the one before, then and now. */
interface Revising {
  readonly edits: BlockEdit[];
  readonly before: Set<BlockId>;
  readonly after: ReadonlySet<BlockId>;
}

/** The blocks, those from one line of text together. */
function linesOf(blocks: readonly Block[], continued: ReadonlySet<BlockId>): Block[][] {
  const lines: Block[][] = [];
  for (const block of blocks) {
    if (lines.length > 0 && continued.has(block.id)) lines.at(-1)!.push(block);
    else lines.push([block]);
  }
  return lines;
}

/**
 * The blocks of a line that stay, by the index of what they become. The images that are there already say which text
 * became what: each text is now the texts and images up to the next of them. None stay when that can't be told, as with
 * the same image many times.
 */
function pairLine(before: readonly Block[], after: readonly Block[]): ReadonlyMap<number, Block> {
  return pairFrom(before, after, false) ?? pairFrom(before, after, true) ?? new Map();
}

function pairFrom(before: readonly Block[], after: readonly Block[], isFromEnd: boolean): ReadonlyMap<number, Block> | null {
  const kept = new Map<number, Block>();
  const indexes = after.map((_, i) => i);
  const [old, rest] = isFromEnd ? [[...before].reverse(), indexes.reverse()] : [before, indexes];
  let next = 0;
  /** The text whose parts come now, and the first of them. */
  let text: Block | null = null;
  let first: number | undefined;
  const endText = (): void => {
    if (text && first !== undefined) kept.set(first, text);
    text = null;
    first = undefined;
  };
  const isPart = (i: number): boolean => {
    if (!text || (after[i]!.content && !isSameKind(text, after[i]!))) return false;
    if (after[i]!.content && (isFromEnd || first === undefined)) first = i;
    return true;
  };
  for (const block of old) {
    if (block.children || (block.content && text)) return null;
    if (block.content) {
      text = block;
      continue;
    }
    while (next < rest.length && !isSameKind(block, after[rest[next]!]!)) if (!isPart(rest[next++]!)) return null;
    if (next === rest.length) return null;
    endText();
    kept.set(rest[next++]!, block);
  }
  while (next < rest.length) if (!isPart(rest[next++]!)) return null;
  endText();
  return kept;
}

/** The ids that blocks `ids` names have in `given`, which are the blocks `read` under other ids. */
function idsAt(ids: ReadonlySet<BlockId>, read: readonly Block[], given: readonly Block[]): Set<BlockId> {
  const found = new Set<BlockId>();
  const stack: [readonly Block[], readonly Block[]][] = ids.size > 0 ? [[read, given]] : [];
  while (stack.length > 0) {
    const [from, to] = stack.pop()!;
    from.forEach((block, i) => {
      if (ids.has(block.id)) found.add(to[i]!.id);
      if (block.children) stack.push([block.children, to[i]!.children!]);
    });
  }
  return found;
}

const isAllSameKind = (before: readonly Block[], after: readonly Block[]): boolean => before.length === after.length && before.every((block, i) => isSameKind(block, after[i]!));

/** Attrs without the column of a table cell, which is an id and so differs between two reads. */
function attrsOf(block: Block): unknown {
  if (block.type !== "table_cell" || !block.attrs) return block.attrs;
  const { column: _column, ...attrs } = block.attrs;
  return attrs;
}

function isSameKind(a: Block, b: Block): boolean {
  return a.type === b.type && (a.content === undefined) === (b.content === undefined) && (a.children === undefined) === (b.children === undefined) && isSameValue(attrsOf(a), attrsOf(b));
}

/** Whether two blocks are the same but for their ids and suggestions. */
export function isSameBlock(first: Block, second: Block): boolean {
  const stack: [Block, Block][] = [[first, second]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    if (!isSameKind(a, b) || !isSameValue(a.content, b.content) || a.children?.length !== b.children?.length) return false;
    a.children?.forEach((child, i) => stack.push([child, b.children![i]!]));
  }
  return true;
}

export function countBlocks(blocks: readonly Block[]): number {
  let count = 0;
  const stack: (readonly Block[])[] = [blocks];
  while (stack.length > 0) {
    for (const { children } of stack.pop()!) {
      count++;
      if (children) stack.push(children);
    }
  }
  return count;
}
