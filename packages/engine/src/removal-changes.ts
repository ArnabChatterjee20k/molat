// Whether a block suggested for removal has changed since it was marked. The suggestion holds a hash
// of what the block held then (`contentHash`), which is compared with what it holds now.
import type { Schema } from "./create-schema.ts";
import { normalizeContent, withMarks } from "./inline.ts";
import { canonicalJson, hashString, jsonEqual, ownValue } from "./json.ts";
import { isTextRun, type Attrs, type Block, type Inline } from "./model.ts";
import { isFormerPlace } from "./former-place.ts";
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK, pendingSuggestion } from "./review.ts";
import type { AttrSpec } from "./schema.ts";

const reviewMarks = new Set([COMMENT_MARK, DELETION_MARK, INSERTION_MARK]);

/** What every empty text block hashes to, whatever its type: it held nothing to lose. */
export const EMPTY_LINE_HASH = hashString("empty line");

/** The hashes of blocks that no longer change in place. */
interface KnownHashes {
  get(block: Block): string | undefined;
  set(block: Block, hash: string): unknown;
}

/** The attrs that say something: one with its default value means the same as none, and readers leave it out. */
function withoutDefaults(attrs: Attrs | undefined, specs: Readonly<Record<string, AttrSpec>> | undefined): Attrs | undefined {
  if (attrs === undefined || specs === undefined) return attrs;
  return Object.fromEntries(Object.entries(attrs).filter(([name, value]) => !jsonEqual(value, ownValue(specs, name)?.default)));
}

/** Content as it counts for a hash: without comments and suggestions, and without default attrs when there is a schema. */
function countedContent(content: readonly Inline[], schema: Schema | null): readonly Inline[] {
  const counted = content.map((inline) => {
    const marks = inline.marks?.filter((mark) => !reviewMarks.has(mark.type)).map((mark) => ({ ...mark, attrs: withoutDefaults(mark.attrs, schema?.marks.get(mark.type)?.attrs) }));
    return withMarks(isTextRun(inline) ? inline : { ...inline, attrs: withoutDefaults(inline.attrs, schema?.atoms.get(inline.type)?.attrs) }, marks);
  });
  return normalizeContent(counted);
}

/**
 * A hash of a block with all it holds: types, attrs, text and formatting, at any depth. Comments and
 * suggestions on it don't count, nor do ids, nor attrs with their default value in `schema`. Without
 * a schema every attr counts, as in hashes made before #857. `known` keeps the hash of each block
 * inside; it holds for one schema.
 */
export function removalHash(block: Block, schema: Schema | null, known: KnownHashes = new Map<Block, string>()): string {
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
    known.set(order[i]!, content?.length === 0 ? EMPTY_LINE_HASH : hashString(canonicalJson({ type, attrs: withoutDefaults(attrs, schema?.blocks.get(type)?.attrs) ?? {}, extra, content: content && countedContent(content, schema), children: held })));
  }
  return known.get(block)!;
}

/** Whether a block holds what it did when `hash` was made by `removalHash`, by this version or one from before #857. */
export function matchesRemovalHash(block: Block, hash: string, schema: Schema, known?: KnownHashes, knownWithoutSchema?: KnownHashes): boolean {
  return hash === removalHash(block, schema, known) || hash === removalHash(block, null, knownWithoutSchema);
}

/** The hash a suggested removal was made with, or undefined when it has none this version can read. */
function hashWhenMarked(block: Block): string | undefined {
  const pending = pendingSuggestion(block);
  // From a peer or a file, so any JSON value.
  const hash: unknown = pending?.kind === "remove" && pending.moved === undefined ? pending.contentHash : undefined;
  return typeof hash === "string" && /^[0-9a-f]{14}$/.test(hash) ? hash : undefined;
}

const hashes = new WeakMap<Schema, WeakMap<Block, string>>();
const hashesWithoutSchema = new WeakMap<Block, string>();

/**
 * Whether a block of a document that is suggested for removal holds something else than when it was marked. False when
 * that isn't known: the suggestion is from an older version, or its hash can't be read. After
 * an edit only the changed blocks are read again. An attr with its default value in `schema` is the same as none.
 */
export function hasChangedSinceMarked(block: Block, schema: Schema): boolean {
  const marked = hashWhenMarked(block);
  if (marked === undefined) return false;
  // Text that was struck before the line was marked counted as gone.
  if (marked === EMPTY_LINE_HASH && block.content?.every((inline) => inline.marks?.some((mark) => mark.type === DELETION_MARK))) return false;
  let known = hashes.get(schema);
  if (!known) hashes.set(schema, (known = new WeakMap()));
  return !matchesRemovalHash(block, marked, schema, known, hashesWithoutSchema);
}

/** Whether a block suggested for removal was an empty line then and has something in it now: accepting keeps it, as nobody suggested removing that. */
export function wasEmptyWhenMarked(block: Block): boolean {
  return block.content !== undefined && block.content.length > 0 && hashWhenMarked(block) === EMPTY_LINE_HASH;
}
