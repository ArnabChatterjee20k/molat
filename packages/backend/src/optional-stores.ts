import type { EmbedData } from "@molat/embeds";
import { isReviewId, type Actor, type BlockId } from "@molat/engine";
import type { Unsubscribe } from "./update-channel.ts";

/**
 * What a thread is anchored to, for showing it when its anchor is gone. The thread itself is found by its id, which
 * the `comment` mark in the document carries (`{ thread }`); the backend never sees editor positions.
 * @experimental The comment model is settled in the review and comments work (issue #31).
 */
export interface CommentAnchor {
  /** The words the thread was started on, as they were then. Plain text, at most `commentLimits.maxQuoteChars`. */
  readonly quote: string;
  /** The block the thread started in. At most `commentLimits.maxBlockIdChars`. */
  readonly blockId: BlockId;
}

/** @experimental See `CommentAnchor`. */
export interface Comment {
  readonly id: string;
  /** Set by the backend from its own check of the credentials where it has one. */
  readonly author: Actor;
  /** Plain text. The editor never renders it as HTML. */
  readonly body: string;
  /** Epoch milliseconds, from the backend's clock. */
  readonly createdAt: number;
}

/** @experimental See `CommentAnchor`. */
export interface CommentThread {
  /** Made by the backend. Matches `isAnchorId`, so the `comment` mark can carry it. */
  readonly id: string;
  readonly documentId: string;
  readonly anchor: CommentAnchor;
  /** Oldest first. */
  readonly comments: readonly Comment[];
  readonly isResolved: boolean;
}

/**
 * Comment threads on a document.
 *
 * Rules:
 * - `create` and `reply` resolve once stored; ids are made by the backend and match `isAnchorId`.
 * - `get` returns null for a thread that doesn't exist: an anchor in the document can outlive its thread, so a
 *   missing thread is "no thread", not an error. `reply` and `resolve` on a missing thread reject with `not-found`.
 * - A deleted thread is a missing thread everywhere, except that `delete` can bring it back.
 * - Strings are capped (`commentLimits`, in UTF-16 code units, as `String.length` counts). Over a cap: `too-large`,
 *   and nothing is stored. An empty body: `invalid`.
 * - Other errors are `BackendError`s (`forbidden` when this identity may not comment, `unauthorized` without valid
 *   credentials).
 * @experimental See `CommentAnchor`.
 */
export interface CommentStore {
  list(documentId: string): Promise<readonly CommentThread[]>;
  /** The thread, or null when there is none with this id (or the backend hides it from this identity). */
  get(threadId: string): Promise<CommentThread | null>;
  create(documentId: string, anchor: CommentAnchor, body: string): Promise<CommentThread>;
  reply(threadId: string, body: string): Promise<Comment>;
  resolve(threadId: string, isResolved: boolean): Promise<void>;
  /**
   * Optional: deletes a thread, or with `isDeleted` false brings a deleted one back as it was (the editor's Undo).
   * Doing it twice is no error; `not-found` when there never was such a thread, or it can't be brought back any more.
   * Without it, the editor offers no Delete.
   */
  delete?(threadId: string, isDeleted: boolean): Promise<void>;
  /** Optional: the document's full thread list whenever it changes. */
  subscribe?(documentId: string, listener: (threads: readonly CommentThread[]) => void): Unsubscribe;
}

/** The largest strings a comment store accepts. Agents write comments, so every string has a cap. @experimental */
export const commentLimits = {
  /** Largest `Comment.body`. */
  maxBodyChars: 10_000,
  /** Largest `CommentAnchor.quote`. The editor cuts a longer selection down to this before it creates a thread. */
  maxQuoteChars: 1_000,
  /** Largest `CommentAnchor.blockId`. The ids the editor makes are far shorter. */
  maxBlockIdChars: 128,
} as const;

/**
 * What a suggestion carries beyond the change itself. The suggested text and who suggested it are in the document
 * (the `insertion` and `deletion` marks, `{ suggestion, author }`); this is the rest, kept beside it.
 * @experimental See `CommentAnchor`.
 */
export interface SuggestionDetails {
  /** The suggestion id the marks in the document carry. */
  readonly suggestion: string;
  /** What sort of change it is (for example "Grammar"), to show as a label and to group by. Plain text that passes `isSuggestionKind`. */
  readonly kind?: string;
  /** Why the change was suggested. Plain text. */
  readonly reason?: string;
  /** Other wordings the suggester considered, best first. Plain text. */
  readonly alternatives: readonly string[];
  /** The agent skill that produced the suggestion, when one did (for example "tighten"). */
  readonly skill?: string;
  /** When these details were last written: `put` sets it each time. Epoch milliseconds, from the backend's clock. */
  readonly createdAt: number;
}

/** What a client sends: every field is optional. @experimental See `CommentAnchor`. */
export interface SuggestionDetailsInput {
  readonly kind?: string;
  readonly reason?: string;
  readonly alternatives?: readonly string[];
  readonly skill?: string;
}

/**
 * Details of suggestions in a document, by suggestion id. Optional: the document alone says what changes and who
 * suggested it.
 *
 * Rules:
 * - Details belong to one document: the same suggestion id in two documents is two records.
 * - `put` replaces any earlier details for the id (fields left out are cleared) and sets `createdAt` from the
 *   backend's clock. It needs the same access as editing comments.
 * - `get` returns null when there are no details for the id: a suggestion in the document may have none.
 * - `put` with a suggestion id that doesn't match `isAnchorId` is `invalid`. Strings and the list are capped
 *   (`suggestionDetailsLimits`, in UTF-16 code units); over a cap is `too-large`, and nothing is stored.
 * - `put` with a `kind` within its cap that `isSuggestionKind` refuses (blank, or not one line) is `invalid`.
 * - Other errors are `BackendError`s (`forbidden`, `unauthorized`).
 * @experimental See `CommentAnchor`.
 */
export interface SuggestionDetailsStore {
  put(documentId: string, suggestionId: string, details: SuggestionDetailsInput): Promise<SuggestionDetails>;
  get(documentId: string, suggestionId: string): Promise<SuggestionDetails | null>;
  list(documentId: string): Promise<readonly SuggestionDetails[]>;
}

/** The largest strings and lists a suggestion details store accepts. Agents write them. @experimental */
export const suggestionDetailsLimits = {
  maxKindChars: 64,
  maxReasonChars: 2_000,
  maxAlternatives: 8,
  maxAlternativeChars: 1_000,
  maxSkillChars: 128,
} as const;

/** True for an id a mark can carry (a comment thread or a suggestion): the engine's own rule, 1 to 64 of `A-Z a-z 0-9 _ -`. */
export const isAnchorId: (value: unknown) => value is string = isReviewId;

/** A character that shows: not a space, nor one that draws nothing, such as a zero-width space. */
const visible = /[^\s\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const controlOrLineBreak = /[\p{Cc}\u2028\u2029]/u;

/** True for a `SuggestionDetails.kind` a backend stores: not blank, one line without control characters, at most `suggestionDetailsLimits.maxKindChars`. @experimental */
export function isSuggestionKind(value: unknown): value is string {
  return typeof value === "string" && value.length <= suggestionDetailsLimits.maxKindChars && visible.test(value) && !controlOrLineBreak.test(value);
}

/**
 * Uploads images and files, and returns where they can be read.
 *
 * Rules:
 * - Resolves once the file is stored, with a URL that everyone who can read the document can load.
 * - The editor uses the URL only if it passes `isSafeImageUrl` (images) or `isSafeLinkUrl` (files) from
 *   `@molat/engine`; a backend returns http(s) URLs.
 * - `context.kind` says what the file is for; without it, an image. A backend that takes no such file rejects with
 *   `invalid`. It is the page's word, like the file's type: what is served to be shown or played is checked by its bytes,
 *   and a `file` is best served as a download (`Content-Disposition: attachment`).
 * - Over the backend's size limit: `too-large`. The file's bytes and its name are untrusted on the backend.
 * - `remove` is optional. The editor calls it only for a file it has just uploaded and never put in a document. It
 *   deletes the file, and resolves too when the file is already gone. It needs the access `upload` needs.
 * - `remove` never deletes a file a saved document may use. An address `upload` didn't return for this document is
 *   refused (`forbidden`, `invalid` or `not-found`), and so is a file the backend can tell is in use. A store that gives
 *   two uploads of the same bytes one address must leave `remove` out.
 */
export interface AssetStore {
  upload(file: Blob, context: { readonly documentId: string; readonly name: string; readonly kind?: AssetKind }): Promise<{ readonly url: string }>;
  /** Deletes a file that was uploaded but never put in a document. Without it, such a file stays in the store. */
  remove?(url: string, context: { readonly documentId: string }): Promise<void>;
}

/** What an upload is for, as the person chose it: a picture, something to play, or a file to download. */
export type AssetKind = "image" | "video" | "audio" | "file";

/**
 * Link previews.
 *
 * Rules: resolves with the preview, or null when the page has none. A server-side implementation fetches the URL
 * through one fetcher that allows only public addresses (see AGENTS.md, "Server-side fetches"; `fetchPublic` in
 * `@molat/embeds/server` does this). The result is untrusted; the editor reads it through `readEmbedData`.
 */
export interface UnfurlService {
  unfurl(url: string): Promise<EmbedData | null>;
}
