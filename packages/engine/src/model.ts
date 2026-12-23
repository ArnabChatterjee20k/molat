// The Molat document model. Plain JSON data: safe to store, send to an agent, or diff.

/** Stable, unique id of a block. Never reused, never changes when the block moves or is edited. Never starts with "$". */
export type BlockId = string;

/** Free-form attributes. Values must be JSON. */
export type Attrs = Readonly<Record<string, JsonValue>>;
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Formatting on a span of text, e.g. bold, or link with `{ href }`. */
export interface Mark {
  readonly type: string;
  readonly attrs?: Attrs;
  /** Fields from a newer client or a plugin this one doesn't have. Kept and passed on unchanged; never interpreted. */
  readonly extra?: { readonly [key: string]: JsonValue };
}

/** A run of text that shares one set of marks. */
export interface TextRun {
  readonly text: string;
  readonly marks?: readonly Mark[];
  /** Fields from a newer client or a plugin this one doesn't have. Kept and passed on unchanged; never interpreted. */
  readonly extra?: { readonly [key: string]: JsonValue };
}

/** A non-text item inside a line, e.g. mention, emoji, hard break, inline math. Counts as length 1. */
export interface InlineAtom {
  readonly type: string;
  readonly attrs?: Attrs;
  readonly marks?: readonly Mark[];
  /** Fields from a newer client or a plugin this one doesn't have. Kept and passed on unchanged; never interpreted. */
  readonly extra?: { readonly [key: string]: JsonValue };
}

export type Inline = TextRun | InlineAtom;

/**
 * One block in the document tree.
 * - A text block (paragraph, heading, code block) has `content` and no `children`.
 * - A container block (list, list item, blockquote, table, table cell) has `children`.
 * - An atom block (image, horizontal rule, embed) has neither.
 * The schema says which kind each type is. A block, mark, atom or attr name the schema doesn't
 * know (from a newer client or a missing plugin) is kept as it is, never removed: the editor shows
 * such blocks read-only.
 */
export interface Block {
  readonly id: BlockId;
  readonly type: string;
  readonly attrs?: Attrs;
  readonly content?: readonly Inline[];
  readonly children?: readonly Block[];
  /** Fields from a newer client or a plugin this one doesn't have. Kept and passed on unchanged; never interpreted. */
  readonly extra?: { readonly [key: string]: JsonValue };
  /** A pending suggested change to this block's structure (suggestion mode). `split_block` never copies it to the new block. */
  readonly suggestion?: BlockSuggestion;
}

/**
 * A suggested change to a block's structure, waiting to be accepted or rejected (see the engine's review.ts).
 * - "insert": the block, with all it holds, is suggested new. Reject removes it.
 *   With `holdsKept`, it holds blocks that are not new with it: only those in it with an "insert" too are. Reject keeps the others.
 * - "split": suggested Enter: the block was split off the text block `from`. Reject joins it back into `from`.
 * - "join": suggested join of this text block into the text block before it. Accept joins them.
 * - "remove": the block, with all it holds, is suggested for removal. Accept removes it.
 *   With `moved`, it is an empty block that keeps the former place of the block `moved`; both accept and reject remove it.
 * - "move": the block, with all it holds, was moved here; the block `from` keeps its former place. Reject moves it back there.
 * - "set": its type and attrs are a suggested change from `previous`. Reject sets `previous` back.
 *
 * A document can hold a kind from a newer client. It stays on the block as it is, but counts as no
 * suggestion: `findBlockSuggestions` leaves it out, accepting and rejecting never touch it, and
 * suggestion mode refuses an edit that would put another suggestion in its place. A field from a newer
 * client on a kind this one knows is kept too, and never interpreted.
 */
export interface BlockSuggestion {
  readonly kind: "insert" | "split" | "join" | "remove" | "move" | "set";
  /** The suggestion id, shared with the `insertion` and `deletion` marks of the same suggestion. */
  readonly suggestion: string;
  readonly author: Actor;
  /** For "split": the block it was split from. For "move": the block that keeps its former place. */
  readonly from?: BlockId;
  /** For "remove", on a block that only keeps a former place: the block that was moved away from it. */
  readonly moved?: BlockId;
  /**
   * For "remove": a hash of what the block held when it was marked, so a reader can tell that it changed since
   * (`hasChangedSinceMarked`). Missing or unreadable means that isn't known.
   */
  readonly contentHash?: string;
  /** For "insert": it holds blocks that were there before or were put in it directly, which carry no "insert". */
  readonly holdsKept?: true;
  /** For "set", and for a "move" of a block whose type changed too: the type and attrs before the change. */
  readonly previous?: { readonly blockType: string; readonly attrs?: Attrs };
}

export interface Doc {
  readonly blocks: readonly Block[];
}

/**
 * A place in the document: inside a text block, `offset` inline units from its start.
 * Text counts in UTF-16 code units; each InlineAtom counts as 1.
 */
export interface Point {
  readonly blockId: BlockId;
  readonly offset: number;
}

/** What is selected: a text range (anchor is where it started, head where it ends) or whole blocks. */
export type Selection =
  | { readonly kind: "text"; readonly anchor: Point; readonly head: Point }
  | { readonly kind: "blocks"; readonly blockIds: readonly BlockId[] };

/** Who made a change. Used for per-actor undo, presence and provenance. */
export interface Actor {
  readonly kind: "user" | "agent" | "system";
  readonly id: string;
  /** For agents: the model and the run that made the change. */
  readonly model?: string;
  readonly runId?: string;
}

export function isTextRun(inline: Inline): inline is TextRun {
  return typeof (inline as TextRun).text === "string";
}
