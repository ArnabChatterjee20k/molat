import type { EmbedData } from "@molat/embeds";
import type { Actor, BlockId } from "@molat/engine";
import type { Unsubscribe } from "./update-channel.ts";

/**
 * Where a comment thread is attached. `from` and `to` are made by the editor (positions that follow edits); the
 * backend stores them as given and never interprets them.
 * @experimental The comment model is settled in the review and comments work (issue #31).
 */
export interface CommentAnchor {
  readonly blockId: BlockId;
  readonly from: string;
  readonly to: string;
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
 * Rules: `create` and `reply` resolve once stored; ids are made by the backend; errors are `BackendError`s
 * (`forbidden` when this identity may not comment, `not-found` for an unknown thread).
 * @experimental See `CommentAnchor`.
 */
export interface CommentStore {
  list(documentId: string): Promise<readonly CommentThread[]>;
  create(documentId: string, anchor: CommentAnchor, body: string): Promise<CommentThread>;
  reply(threadId: string, body: string): Promise<Comment>;
  resolve(threadId: string, isResolved: boolean): Promise<void>;
  /** Optional: the document's full thread list whenever it changes. */
  subscribe?(documentId: string, listener: (threads: readonly CommentThread[]) => void): Unsubscribe;
}

/**
 * Uploads images and files, and returns where they can be read.
 *
 * Rules:
 * - Resolves once the file is stored, with a URL that everyone who can read the document can load.
 * - The editor uses the URL only if it passes `isSafeImageUrl` (images) or `isSafeLinkUrl` (files) from
 *   `@molat/engine`; a backend returns http(s) URLs.
 * - Over the backend's size limit: `too-large`. The file's bytes and its name are untrusted on the backend.
 */
export interface AssetStore {
  upload(file: Blob, context: { readonly documentId: string; readonly name: string }): Promise<{ readonly url: string }>;
}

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
