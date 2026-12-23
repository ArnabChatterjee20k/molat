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
/** What a map entry costs, as characters. */
const ENTRY_LENGTH = 16;
/** Before the end of the stream, text is read again up to this many times the length of the text received. */
const REREADS_PER_CHARACTER = 4;

/** A change to blocks a part gave before. It may be made only while they are as `before` says. */
export type BlockEdit =
  | { readonly type: "content"; readonly blockId: BlockId; readonly blockType: string; readonly before: readonly Inline[]; readonly after: readonly Inline[] }
  /** These neighbours become others: a paragraph with only an image is an image block once its address is known. */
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
}

interface KeptText {
  readonly text: string;
  /** The blocks it gave, with their ids: further items of a list, then blocks. */
  items: readonly Block[];
  blocks: readonly Block[];
  missing: ReadonlySet<string>;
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

  constructor(options: StreamReferencesOptions) {
    this.#options = options;
  }

  startReading(): PartReading {
    const known = this.#known;
    const reading: PartReading = {
      missing: new Set(),
      found: new Map(),
      definitionsOf: (own) => {
        reading.found = own;
        return {
          size: 1,
          get: (label) => {
            const definition = known.get(label) ?? own.get(label);
            if (!definition) reading.missing.add(label);
            return definition;
          },
        };
      },
    };
    return reading;
  }

  /** Notes a part that was read, and the blocks it gave. */
  note(text: string, items: readonly Block[], blocks: readonly Block[], { found, missing }: PartReading): void {
    this.#allowance += text.length * REREADS_PER_CHARACTER;
    for (const definition of found.values()) this.#define(definition);
    if (missing.size === 0) return;
    if (this.#options.canRevise && this.#keptLength + text.length <= MAX_KEPT_LENGTH) {
      this.#keptLength += text.length;
      // A list may get more items, which its own text doesn't have.
      const kept: KeptText = { text, items, blocks: blocks.map((block) => (block.children ? { ...block, children: [...block.children] } : block)), missing: new Set() };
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
    const reading = this.startReading();
    const read = this.#options.read(kept.text, reading);
    const missing = read.ok ? reading.missing : new Set<string>();
    this.#waitFor(kept, missing);
    if (missing.size === 0) this.#keptLength -= kept.text.length;
    if (!read.ok) return null;
    const { blocks } = read.value;
    const isFurther = kept.items.length > 0;
    const items = isFurther ? (blocks[0]?.children ?? []) : [];
    const starts = isFurther ? blocks.slice(1) : blocks;
    if (items.length !== kept.items.length) return null;
    const added = countBlocks(items) + countBlocks(starts) - countBlocks(kept.items) - countBlocks(kept.blocks);
    if (added > 0 && !this.#options.addBlocks(added)) return null;
    const edits: BlockEdit[] = [];
    kept.items = items.map((item, i) => this.#pair(kept.items[i]!, item, edits));
    kept.blocks = this.#align(kept.blocks, starts, null, edits);
    return edits;
  }

  /** Collects the edits that turn `before` into `after`, and returns `after` with the ids it then has. */
  #align(before: readonly Block[], after: readonly Block[], parentId: BlockId | null, edits: BlockEdit[]): readonly Block[] {
    // A link or image only changes the text blocks and images around it, so the lists, quotes and tables are the same ones.
    const holders = after.flatMap((block, i) => (block.children ? [i] : []));
    const held = before.flatMap((block, i) => (block.children ? [i] : []));
    if (held.length !== holders.length || !held.every((at, i) => isSameKind(before[at]!, after[holders[i]!]!))) return this.#alignBetween(before, after, parentId, edits);
    const aligned: Block[] = [];
    for (let i = 0; i <= held.length; i++) {
      const [from, start] = i === 0 ? [0, 0] : [held[i - 1]! + 1, holders[i - 1]! + 1];
      append(aligned, this.#alignBetween(before.slice(from, held[i]), after.slice(start, holders[i]), parentId, edits));
      if (i < held.length) aligned.push(this.#pair(before[held[i]!]!, after[holders[i]!]!, edits));
    }
    return aligned;
  }

  #alignBetween(before: readonly Block[], after: readonly Block[], parentId: BlockId | null, edits: BlockEdit[]): readonly Block[] {
    if (before.length === after.length && before.every((block, i) => isSameKind(block, after[i]!))) return before.map((block, i) => this.#pair(block, after[i]!, edits));
    const most = Math.min(before.length, after.length);
    let start = 0;
    while (start < most && isSameBlock(before[start]!, after[start]!)) start++;
    let end = 0;
    while (end < most - start && isSameBlock(before[before.length - 1 - end]!, after[after.length - 1 - end]!)) end++;
    const replaced = before.slice(start, before.length - end);
    const fresh = after.slice(start, after.length - end).map(this.#options.withFreshIds);
    edits.push({ type: "blocks", parentId, before: replaced, after: fresh });
    return [...before.slice(0, start), ...fresh, ...before.slice(before.length - end)];
  }

  #pair(before: Block, after: Block, edits: BlockEdit[]): Block {
    if (before.children && after.children) return { ...before, children: this.#align(before.children, after.children, before.id, edits) };
    if (!before.content || !after.content || isSameValue(before.content, after.content)) return before;
    edits.push({ type: "content", blockId: before.id, blockType: before.type, before: before.content, after: after.content });
    return { ...before, content: after.content };
  }

  /** The definitions whose links couldn't get their address, once each. */
  takeUnplaced(): Definition[] {
    const unplaced = this.#unplaced.filter(({ url }) => isSafeLinkUrl(url));
    this.#unplaced = [];
    return unplaced;
  }
}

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
