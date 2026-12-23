// Suggestions on blocks as Word's tracked changes, for export: which paragraphs, paragraph marks and table rows are
// written as inserted, deleted or moved. A paragraph mark (the end of a paragraph) carries the change to the break: an
// inserted mark goes when the change is rejected, a deleted one when it is accepted, and the paragraph joins the next.
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK, findBlockSuggestions, isBlockSuggestion, isFormerPlace, withSuggestionsResolved } from "@molat/engine";
import type { Block, BlockId, BlockSuggestion, Doc, Inline } from "@molat/engine";
import { calloutLabelType } from "../callouts.ts";

/** Who suggested a change, and in which suggestion. */
export type Change = Pick<BlockSuggestion, "suggestion" | "author">;

/** A block written at both its places. Every paragraph of one place shares the same object. */
export interface TrackedMove {
  readonly element: "w:moveFrom" | "w:moveTo";
  /** Ties the two places together. */
  readonly name: string;
  readonly change: Change;
}

/** The changes to a block as a whole; what it holds has them too. */
export interface TrackedBlock {
  readonly insertion?: Change;
  readonly deletion?: Change;
  readonly move?: TrackedMove;
}

/** The document as it is written with tracked changes. */
export interface TrackedDoc {
  /** The blocks, with a copy of each moved block where it was. */
  readonly blocks: readonly Block[];
  /** The blocks that are new, removed or moved, with everything in them. */
  readonly changes: Map<Block, TrackedBlock>;
  /** The blocks with text where they are now, by id. */
  readonly textBlocks: ReadonlyMap<BlockId, Block>;
}

const nothing: TrackedBlock = {};

function withoutInsertion(change: TrackedBlock): TrackedBlock {
  // What is written as new because it was moved goes back with all that was split in it since.
  if (!change.insertion || (change.insertion as Partial<BlockSuggestion>).kind === "move") return change;
  const { insertion: _none, ...rest } = change;
  return rest;
}

/** `original` is the same document with every suggestion rejected: a moved block's former place is written with what was there. */
export function trackedDoc(blocks: readonly Block[], original: (doc: Doc) => readonly Block[]): TrackedDoc {
  const changes = new Map<Block, TrackedBlock>();
  const textBlocks = new Map<BlockId, Block>();
  if (findBlockSuggestions({ blocks }).length === 0) return { blocks, changes, textBlocks };
  const { moves, isWrittenBefore } = plannedMoves(blocks, original);

  const noted = (block: Block, change: TrackedBlock): Block => {
    if (change === nothing) return block;
    changes.set(block, change);
    return block;
  };
  /** A copy for a former place: comments stay on the block where it is now. */
  const copyOf = (block: Block, change: TrackedBlock): Block => {
    const { suggestion: _none, ...rest } = block;
    if (block.children) return noted({ ...rest, children: block.children.map((child) => copyOf(child, change)) }, change);
    const content = block.content?.map((inline) => (inline.marks?.some(({ type }) => type === COMMENT_MARK) ? { ...inline, marks: inline.marks.filter(({ type }) => type !== COMMENT_MARK) } : inline));
    return noted({ ...rest, ...(content ? { content } : {}) }, change);
  };
  /** `arrival` is the suggestion of the new container that keeps its blocks from elsewhere: the items in it are new too. */
  const write = (block: Block, around: TrackedBlock, arrival?: Change): Block[] => {
    const own = isBlockSuggestion(block.suggestion) ? block.suggestion : undefined;
    if (own && isFormerPlace(block)) {
      const move = moves.get(own.moved!);
      if (!move || move.placeId !== block.id || move.former === "nothing") return [];
      return [copyOf(move.block, move.former === "deletion" ? { deletion: own } : { move: { element: "w:moveFrom", name: move.name, change: own } })];
    }
    let change = around;
    if (own?.kind === "insert" && own.holdsKept !== true) change = { ...around, insertion: own };
    else if (own?.kind === "remove" && own.moved === undefined) change = { ...around, deletion: own };
    // What was moved into a new block, or split off into it, was there before and stays when that is rejected.
    else if (own?.kind === "split") change = isWrittenBefore(block) ? { ...around, insertion: own } : withoutInsertion(around);
    else if (own?.kind === "move") {
      const move = moves.get(block.id);
      if (move && move.placeId === own.from) change = move.former === "move" ? { ...withoutInsertion(around), move: { element: "w:moveTo", name: move.name, change: own } } : { ...around, insertion: own };
    }
    if (block.content) textBlocks.set(block.id, block);
    if (!block.children || block.children.length === 0) return [noted(block, change)];
    const arrives = own?.kind === "insert" && own.holdsKept === true ? own : own ? undefined : arrival;
    const whole = arrives && isItem(block) ? { ...change, insertion: arrives } : change;
    const children = block.children.flatMap((child) => write(child, change, arrives));
    // A container that only kept former places nothing is written for goes with them.
    if (children.length === 0) return [];
    const isSame = children.length === block.children.length && children.every((child, index) => child === block.children![index]);
    return [noted(isSame ? block : { ...block, children }, whole)];
  };
  return { blocks: blocks.flatMap((block) => write(block, nothing)), changes, textBlocks };
}

interface PlannedMove {
  /** The block as it was before every suggestion. */
  readonly block: Block;
  readonly placeId: BlockId;
  readonly name: string;
  /** What is written at the former place. A move Word can't track is a deletion there and an insertion here. */
  readonly former: "move" | "deletion" | "nothing";
}

/**
 * The moves that have both their places, by the id of the moved block. What was split off a moved block, or off a block
 * in one, goes back with it, so the former place holds that text too. `isWrittenBefore` says so of a block split off
 * that isn't in the moved block now.
 */
function plannedMoves(blocks: readonly Block[], original: (doc: Doc) => readonly Block[]): { readonly moves: ReadonlyMap<BlockId, PlannedMove>; readonly isWrittenBefore: (split: Block) => boolean } {
  const roots = new Map<BlockId, BlockId>();
  const splitFrom = new Map<BlockId, BlockId>();
  const rootOf = (from: BlockId): BlockId => {
    const passed: BlockId[] = [];
    let at = from;
    // Splits that name each other in a ring end where the ring closes.
    for (const seen = new Set<BlockId>(); !seen.has(at) && !roots.has(at) && splitFrom.has(at); at = splitFrom.get(at)!) {
      seen.add(at);
      passed.push(at);
    }
    const root = roots.get(at) ?? at;
    for (const id of passed) roots.set(id, root);
    return root;
  };
  const planned = new Map<BlockId, PlannedMove>();
  const places = new Map<BlockId, { readonly moved: BlockId; readonly isInMove: boolean }>();
  const moved: { readonly block: Block; readonly from: BlockId; readonly isInMove: boolean }[] = [];
  /** For each block split off: the outermost moved block it is in now. */
  const moveAround = new Map<BlockId, BlockId | undefined>();
  /** Moved blocks that something was moved out of since, or split off in and left behind. */
  const left = new Set<BlockId>();
  eachBlock<BlockId | undefined>(blocks, undefined, (block, around) => {
    if (!isBlockSuggestion(block.suggestion)) return around;
    const { kind, from, moved: id } = block.suggestion;
    if (kind === "split") {
      splitFrom.set(block.id, from!);
      moveAround.set(block.id, around);
    }
    if (id !== undefined && isFormerPlace(block)) {
      places.set(block.id, { moved: id, isInMove: around !== undefined });
      if (around !== undefined) left.add(around);
    }
    if (kind !== "move") return around;
    moved.push({ block, from: from!, isInMove: around !== undefined });
    return around ?? block.id;
  });
  if (moved.length === 0) return { moves: planned, isWrittenBefore: () => false };
  const divided = new Set([...splitFrom.values()].map(rootOf));
  const wanted = new Set(moved.map(({ block }) => block.id));
  const before = new Map<BlockId, Block>();
  eachBlock(original({ blocks }), undefined, (block) => {
    if (wanted.has(block.id)) before.set(block.id, block);
    return undefined;
  });
  /** For each block written at a former place: the moved block it is written with. */
  const writtenWith = new Map<BlockId, BlockId>();
  for (const { block, from } of moved) {
    const place = places.get(from);
    const was = before.get(block.id);
    if (!was || place?.moved !== block.id || place.isInMove || writtenWith.has(block.id)) continue;
    eachBlock([was], undefined, ({ id }) => void writtenWith.set(id, block.id));
  }
  const leftBehind = new Set<BlockId>();
  for (const [id, around] of moveAround) {
    const move = writtenWith.get(rootOf(id));
    if (move === undefined || move === around) continue;
    leftBehind.add(id);
    left.add(move);
  }
  for (const { block, from, isInMove } of moved) {
    const place = places.get(from);
    if (place?.moved !== block.id || planned.has(block.id)) continue;
    const was = before.get(block.id);
    // Word has no moves inside moves, and tracks table rows as inserted and deleted only.
    const former = !was || place.isInMove ? "nothing" : isInMove || divided.has(block.id) || left.has(block.id) || holdsTable(was) || holdsTable(block) ? "deletion" : "move";
    planned.set(block.id, { block: was ?? block, placeId: from, name: `move${planned.size + 1}`, former });
  }
  return { moves: planned, isWrittenBefore: ({ id }) => leftBehind.has(id) || planned.has(rootOf(id)) };
}

/**
 * What takes everything in a block away: `insertion` when that is rejected, `deletion` when it is accepted. What is to
 * join the text before it goes there. Remembers the
 * blocks it was asked about, so asking for blocks inside each other stays linear.
 */
export function goneWithContent(changes: ReadonlyMap<Block, TrackedBlock>): (block: Block) => TrackedBlock {
  const known = new Map<Block, TrackedBlock>();
  const goneWith = (block: Block): TrackedBlock => {
    const found = known.get(block);
    if (found) return found;
    const own = changes.get(block);
    const { suggestion } = block;
    const suggested = isBlockSuggestion(suggestion) ? suggestion : undefined;
    let insertion = own?.insertion ?? (own?.move?.element === "w:moveTo" ? own.move.change : undefined) ?? (suggested?.kind === "insert" ? suggested : undefined);
    let deletion = own?.deletion ?? (own?.move?.element === "w:moveFrom" ? own.move.change : undefined) ?? (suggested?.kind === "join" ? suggested : undefined);
    // A table stays when all in its cells goes.
    if (block.children?.length && block.type !== "table") {
      const inside = block.children.map(goneWith);
      if (inside.every((child) => child.insertion)) insertion ??= inside[0]!.insertion;
      if (inside.every((child) => child.deletion)) deletion ??= inside[0]!.deletion;
    }
    const gone: TrackedBlock = { ...(insertion ? { insertion } : {}), ...(deletion ? { deletion } : {}) };
    known.set(block, gone);
    return gone;
  };
  return goneWith;
}

/** Visits every block in document order; what `visit` returns is passed on to the block's children. */
function eachBlock<T>(blocks: readonly Block[], start: T, visit: (block: Block, passed: T) => T): void {
  const stack: [Block, T][] = blocks.map((block): [Block, T] => [block, start]).reverse();
  while (stack.length > 0) {
    const [block, passed] = stack.pop()!;
    const passing = visit(block, passed);
    for (let index = (block.children?.length ?? 0) - 1; index >= 0; index--) stack.push([block.children![index]!, passing]);
  }
}

/** Whether a table is written for a block or in it; a chart is written with one. */
function holdsTable(root: Block): boolean {
  let isFound = false;
  eachBlock([root], false, (block) => (isFound ||= block.type === "table" || block.type === "chart"));
  return isFound;
}

/** The changes to paragraph marks and moves, once it is known which paragraphs are written. */
export interface TrackedBreaks {
  /** Paragraphs whose end is a suggested split. */
  readonly inserted: Map<Block, Change>;
  /** Paragraphs whose end a suggested join takes out. */
  readonly deleted: Map<Block, Change>;
  /** For a block split off or to be joined: the paragraph before it, whose look the joined paragraph keeps, unless nothing is left of it. */
  readonly partnerOf: Map<Block, { readonly block: Block; readonly kind: "split" | "join"; readonly change: Change }>;
  /** For a block to be joined to a paragraph that nothing is left of: that paragraph. The joined one looks as the block does, where that one stands. */
  readonly emptiedBefore: Map<Block, { readonly block: Block; readonly change: Change }>;
  /**
   * Text that a split took away to where no paragraph mark can bring it back, by the block it was in: what was split off
   * is written as new, and this as removed.
   */
  readonly takenFrom: Map<Block, { readonly content: readonly Inline[]; readonly change: Change }[]>;
  /** The first and the last paragraph of each place of a move. */
  readonly moveStarts: Map<Block, TrackedMove>;
  readonly moveEnds: Map<Block, TrackedMove>;
}

/**
 * Finds the paragraph marks that carry splits and joins. Each story (the body, or a cell) lists its paragraphs in the
 * order they are written, each as the block it is written for, with null where a table stands. Linear in the paragraphs.
 */
export function trackedBreaks(stories: readonly (readonly (Block | null)[])[], { changes, textBlocks }: TrackedDoc): TrackedBreaks {
  const breaks: TrackedBreaks = { inserted: new Map(), deleted: new Map(), partnerOf: new Map(), emptiedBefore: new Map(), takenFrom: new Map(), moveStarts: new Map(), moveEnds: new Map() };
  writeLonePlacesWithoutMove(stories, changes);
  /** Blocks split off one that isn't before them. No search goes past them, so many of them take no longer. */
  const apart = new Set<Block>();
  for (const story of stories) {
    story.forEach((block, index) => {
      if (block === null) return;
      const move = changes.get(block)?.move;
      if (move && before(story, index, changes)?.move !== move) breaks.moveStarts.set(block, move);
      if (move && after(story, index, changes)?.move !== move) breaks.moveEnds.set(block, move);
      const own = isBlockSuggestion(block.suggestion) ? block.suggestion : undefined;
      if ((own?.kind !== "split" && own?.kind !== "join") || changes.get(block)?.insertion === own) return;
      // A block that goes as a whole has nothing left to join.
      if (own.kind === "join" && changes.get(block)?.deletion) return;
      const isSplit = own.kind === "split";
      // Paragraphs in between that go when this is rejected (or, for a join, accepted) have such a mark of their own.
      let at = index - 1;
      const numbers: Block[] = [];
      for (; at >= 0 && story[at]; at--) {
        // The empty line that shows an item's number, before a quote or a picture, comes and goes with the break.
        if (isItem(story[at]!)) {
          numbers.push(story[at]!);
          continue;
        }
        const change = changes.get(story[at]!);
        if (apart.has(story[at]!)) break;
        const isGoing = isSplit ? change?.insertion !== undefined || change?.move?.element === "w:moveTo" : change?.deletion !== undefined || change?.move?.element === "w:moveFrom";
        if (!isGoing || story[at]!.id === own.from) break;
      }
      const partner = at >= 0 ? story[at] : null;
      if (!block.content) return;
      if (isSplit && partner?.id !== own.from) {
        const origin = textBlocks.get(own.from!);
        if (!origin || origin === block) return;
        apart.add(block);
        changes.set(block, { ...changes.get(block), insertion: own });
        const taken = breaks.takenFrom.get(origin) ?? [];
        taken.push({ content: withoutTextSuggestions(block.content), change: own });
        breaks.takenFrom.set(origin, taken);
        return;
      }
      // The line that names a callout's tone is no text of the document, so nothing joins it.
      if (!partner?.content || partner.type === calloutLabelType) return;
      for (const paragraph of [partner, ...numbers]) (isSplit ? breaks.inserted : breaks.deleted).set(paragraph, own);
      if (isSplit || !partner.content.every((inline) => inline.marks?.some(({ type }) => type === DELETION_MARK))) breaks.partnerOf.set(block, { block: partner, kind: own.kind, change: own });
      else breaks.emptiedBefore.set(block, { block: partner, change: own });
    });
  }
  return breaks;
}

/** A move with paragraphs at one of its places only isn't one to Word: they are new there, or removed. */
function writeLonePlacesWithoutMove(stories: readonly (readonly (Block | null)[])[], changes: Map<Block, TrackedBlock>): void {
  const written = { "w:moveFrom": new Set<string>(), "w:moveTo": new Set<string>() };
  for (const story of stories) {
    for (const block of story) {
      const move = block && changes.get(block)?.move;
      if (move) written[move.element].add(move.name);
    }
  }
  for (const [block, { move, ...others }] of changes) {
    if (!move || (written["w:moveFrom"].has(move.name) && written["w:moveTo"].has(move.name))) continue;
    changes.set(block, move.element === "w:moveTo" ? { ...others, insertion: move.change } : { ...others, deletion: move.change });
  }
}

/** The text as it was before what is suggested for it, without comments, which stay where the text is now. */
const withoutTextSuggestions = (content: readonly Inline[]): Inline[] =>
  content
    .filter((inline) => !inline.marks?.some(({ type }) => type === INSERTION_MARK))
    .map((inline) => (inline.marks ? { ...inline, marks: inline.marks.filter(({ type }) => type !== DELETION_MARK && type !== COMMENT_MARK) } : inline));

const before = (story: readonly (Block | null)[], index: number, changes: ReadonlyMap<Block, TrackedBlock>) => (story[index - 1] ? changes.get(story[index - 1]!) : undefined);
const after = (story: readonly (Block | null)[], index: number, changes: ReadonlyMap<Block, TrackedBlock>) => (story[index + 1] ? changes.get(story[index + 1]!) : undefined);

const isItem = (block: Block) => block.type === "list_item" || block.type === "task_item";

/** Every suggestion rejected, as the export without tracked changes writes it. */
export const withoutSuggestions = (doc: Doc): Doc => withSuggestionsResolved(doc, "original");
