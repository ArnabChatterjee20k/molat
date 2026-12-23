// Whether a block suggested for removal has changed since it was marked. The suggestion holds a hash
// of what the block held then (`contentHash`), which is compared with what it holds now.
import { normalizeContent, withMarks } from "./inline.ts";
import { canonicalJson, hashString } from "./json.ts";
import type { Block, Inline } from "./model.ts";
import { isFormerPlace } from "./former-place.ts";
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK, pendingSuggestion } from "./review.ts";

const reviewMarks = new Set([COMMENT_MARK, DELETION_MARK, INSERTION_MARK]);

/** What every empty text block hashes to, whatever its type: it held nothing to lose. */
const EMPTY_LINE_HASH = hashString("empty line");

function withoutReviewMarks(content: readonly Inline[]): readonly Inline[] {
  return normalizeContent(content.map((inline) => (inline.marks?.some((mark) => reviewMarks.has(mark.type)) ? withMarks(inline, inline.marks.filter((mark) => !reviewMarks.has(mark.type))) : inline)));
}

/**
 * A hash of a block with all it holds: types, attrs, text and formatting, at any depth. Comments and
 * suggestions on it don't count, nor do ids. `known` keeps the hash of each block inside, for
 * a caller whose blocks no longer change in place.
 */
export function removalHash(block: Block, known: { get(block: Block): string | undefined; set(block: Block, hash: string): unknown } = new Map<Block, string>()): string {
  // Every container before the blocks in it, so the reverse order hashes those first.
  const order: Block[] = [];
  const stack: Block[] = [block];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (known.get(current) !== undefined) continue;
    order.push(current);
    for (const child of current.children ?? []) stack.push(child);
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const { type, attrs, extra, content, children } = order[i]!;
    const held = children?.filter((child) => !isFormerPlace(child)).map((child) => known.get(child)!);
    known.set(order[i]!, content?.length === 0 ? EMPTY_LINE_HASH : hashString(canonicalJson({ type, attrs: attrs ?? {}, extra, content: content && withoutReviewMarks(content), children: held })));
  }
  return known.get(block)!;
}

/** The hash a suggested removal was made with, or undefined when it has none this version can read. */
function hashWhenMarked(block: Block): string | undefined {
  const pending = pendingSuggestion(block);
  // From a peer or a file, so any JSON value.
  const hash: unknown = pending?.kind === "remove" && pending.moved === undefined ? pending.contentHash : undefined;
  return typeof hash === "string" && /^[0-9a-f]{14}$/.test(hash) ? hash : undefined;
}

const hashes = new WeakMap<Block, string>();

/**
 * Whether a block of a document that is suggested for removal holds something else than when it was marked. False when
 * that isn't known: the suggestion is from an older version, or its hash can't be read. After
 * an edit only the changed blocks are read again.
 */
export function hasChangedSinceMarked(block: Block): boolean {
  const marked = hashWhenMarked(block);
  return marked !== undefined && marked !== removalHash(block, hashes);
}

/** Whether a block suggested for removal was an empty line then and has something in it now: accepting keeps it, as nobody suggested removing that. */
export function wasEmptyWhenMarked(block: Block): boolean {
  return block.content !== undefined && block.content.length > 0 && hashWhenMarked(block) === EMPTY_LINE_HASH;
}
