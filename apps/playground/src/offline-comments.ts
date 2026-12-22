// One person's comments in the demo, usable while their connection is cut: threads stay readable, and
// replies and resolving wait here, in order, until the connection is back.
import { BackendError, commentLimits, type Comment, type CommentAnchor, type CommentStore, type CommentThread } from "@molat/backend";
import type { Actor } from "@molat/engine";

/** What the store needs to know about the connection: `CopyConnection` is one. */
interface Connection {
  readonly isOnline: boolean;
  onChange(listener: () => void): () => void;
}

/**
 * The comments of one document as `author` sees them over `connection`. A new thread still needs the
 * connection: its id comes from the server, and the mark in the document carries that id.
 */
export class OfflineComments implements CommentStore {
  readonly #server: CommentStore;
  readonly #documentId: string;
  readonly #author: Actor;
  readonly #connection: Connection;
  /** The threads as they were when the connection was cut, with what was written since; null while online. */
  #kept: Promise<CommentThread[]> | null = null;
  /** Sends still to do, oldest first. */
  readonly #waiting: (() => Promise<unknown>)[] = [];
  /** Settles once everything written offline has been sent. */
  #sent: Promise<void> = Promise.resolve();
  #replyCount = 0;
  readonly #countListeners = new Set<() => void>();
  readonly #threadListeners = new Set<(threads: readonly CommentThread[]) => void>();

  constructor(server: CommentStore, documentId: string, author: Actor, connection: Connection) {
    this.#server = server;
    this.#documentId = documentId;
    this.#author = author;
    this.#connection = connection;
    connection.onChange(() => {
      if (connection.isOnline === (this.#kept === null)) return;
      if (connection.isOnline) {
        this.#kept = null;
        // After an earlier return's sends, so nothing goes out twice.
        this.#sent = this.#sent.then(() => this.#send());
      } else {
        this.#kept = this.#sent.then(() => server.list(documentId)).then((threads) => [...threads]);
      }
    });
  }

  /** How many replies and resolves wait for the connection. */
  get waitingCount(): number {
    return this.#waiting.length;
  }

  /** Called when `waitingCount` changes. */
  onWaitingChange(listener: () => void): () => void {
    this.#countListeners.add(listener);
    return () => this.#countListeners.delete(listener);
  }

  async list(documentId: string): Promise<readonly CommentThread[]> {
    if (this.#kept) return (await this.#kept).filter((thread) => thread.documentId === documentId);
    await this.#sent;
    return this.#server.list(documentId);
  }

  async get(threadId: string): Promise<CommentThread | null> {
    if (this.#kept) return (await this.#kept).find((thread) => thread.id === threadId) ?? null;
    await this.#sent;
    return this.#server.get(threadId);
  }

  async create(documentId: string, anchor: CommentAnchor, body: string): Promise<CommentThread> {
    if (!this.#connection.isOnline) throw new BackendError("offline", "a new thread needs the connection");
    await this.#sent;
    return this.#server.create(documentId, anchor, body);
  }

  async reply(threadId: string, body: string): Promise<Comment> {
    if (!this.#kept) {
      await this.#sent;
      return this.#server.reply(threadId, body);
    }
    // Refused now rather than after the wait, when the box is long gone.
    if (body === "") throw new BackendError("invalid", "a comment needs a body");
    if (body.length > commentLimits.maxBodyChars) throw new BackendError("too-large", "the reply is too long");
    const comment: Comment = { id: `waiting-${++this.#replyCount}`, author: this.#author, body, createdAt: Date.now() };
    await this.#keep(this.#kept, threadId, (thread) => ({ ...thread, comments: [...thread.comments, comment] }), () => this.#server.reply(threadId, body));
    return comment;
  }

  async resolve(threadId: string, isResolved: boolean): Promise<void> {
    if (!this.#kept) {
      await this.#sent;
      return this.#server.resolve(threadId, isResolved);
    }
    await this.#keep(this.#kept, threadId, (thread) => ({ ...thread, isResolved }), () => this.#server.resolve(threadId, isResolved));
  }

  /** Pushes the document's threads when the connection returns: what was sent, and what others wrote meanwhile. */
  subscribe(_documentId: string, listener: (threads: readonly CommentThread[]) => void): () => void {
    this.#threadListeners.add(listener);
    return () => this.#threadListeners.delete(listener);
  }

  /** Puts a change into the kept threads and lines up its send. */
  async #keep(kept: Promise<CommentThread[]>, threadId: string, change: (thread: CommentThread) => CommentThread, send: () => Promise<unknown>): Promise<void> {
    const threads = await kept;
    const index = threads.findIndex((thread) => thread.id === threadId);
    if (index < 0) throw new BackendError("not-found", "no such thread");
    // The connection came back while the threads were being read: nothing to wait for.
    if (this.#kept !== kept) {
      await this.#sent;
      await send();
      return;
    }
    threads[index] = change(threads[index]!);
    this.#waiting.push(send);
    this.#notifyCount();
  }

  /** Sends what waits, in order. Nothing here is refused later: bodies were checked, and the demo never deletes a thread. */
  async #send(): Promise<void> {
    while (this.#waiting.length > 0 && this.#connection.isOnline) {
      await this.#waiting[0]!();
      this.#waiting.shift();
      this.#notifyCount();
    }
    const threads = await this.#server.list(this.#documentId);
    if (this.#connection.isOnline) for (const listener of [...this.#threadListeners]) listener(threads);
  }

  #notifyCount(): void {
    for (const listener of [...this.#countListeners]) listener();
  }
}
