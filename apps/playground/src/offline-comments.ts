// One person's comments in the demo, usable while their connection is cut: threads stay readable, and
// replies and resolving wait here, in order, until the connection is back.
import { BackendError, commentLimits, isBackendError, type Comment, type CommentAnchor, type CommentStore, type CommentThread } from "@molat/backend";
import type { Actor } from "@molat/engine";

/** What the store needs to know about the connection: `CopyConnection` is one. */
interface Connection {
  readonly isOnline: boolean;
  onChange(listener: () => void): () => void;
}

/** A reply or a resolve that waits for the connection. */
interface WaitingChange {
  readonly threadId: string;
  /** The thread with the change made, for showing it until it is sent. */
  readonly change: (thread: CommentThread) => CommentThread;
  readonly send: () => Promise<unknown>;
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
  /** The threads as they were when the connection was cut, with every change still waiting; null while online. */
  #kept: Promise<CommentThread[]> | null = null;
  /** Changes still to send, oldest first. */
  readonly #waiting: WaitingChange[] = [];
  /** Settles once the writes under way have ended: what waited, or one made while online. The next write goes after it. */
  #sent: Promise<unknown> = Promise.resolve();
  #replyCount = 0;
  readonly #countListeners = new Set<() => void>();
  /** Stops following the server's threads; set while anyone is subscribed. */
  #stopFollowing: (() => void) | undefined;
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
        this.#kept = this.#keep(this.#sent);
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

  list(documentId: string): Promise<readonly CommentThread[]> {
    return this.#reach<readonly CommentThread[]>(
      (kept) => kept.filter((thread) => thread.documentId === documentId),
      () => this.#server.list(documentId),
    );
  }

  get(threadId: string): Promise<CommentThread | null> {
    return this.#reach<CommentThread | null>(
      (kept) => kept.find((thread) => thread.id === threadId) ?? null,
      () => this.#server.get(threadId),
    );
  }

  async create(documentId: string, anchor: CommentAnchor, body: string): Promise<CommentThread> {
    // Refused as asked: a thread asked for offline isn't started when the connection returns.
    if (!this.#connection.isOnline) throw needsConnection("a new thread");
    return this.#reach<CommentThread>(
      () => {
        throw needsConnection("a new thread");
      },
      () => this.#write(() => this.#server.create(documentId, anchor, body)),
    );
  }

  reply(threadId: string, body: string): Promise<Comment> {
    const send = () => this.#server.reply(threadId, body);
    return this.#reach<Comment>(
      (kept) => {
        // Refused now rather than after the wait, when the box is long gone.
        if (body === "") throw new BackendError("invalid", "a comment needs a body");
        if (body.length > commentLimits.maxBodyChars) throw new BackendError("too-large", "the reply is too long");
        const comment: Comment = { id: `waiting-${++this.#replyCount}`, author: this.#author, body, createdAt: Date.now() };
        this.#wait(kept, { threadId, change: (thread) => ({ ...thread, comments: [...thread.comments, comment] }), send });
        return comment;
      },
      () => this.#write(send),
    );
  }

  resolve(threadId: string, isResolved: boolean): Promise<void> {
    const send = () => this.#server.resolve(threadId, isResolved);
    return this.#reach<void>(
      (kept) => this.#wait(kept, { threadId, change: (thread) => ({ ...thread, isResolved }), send }),
      () => this.#write(send),
    );
  }

  /** Deleting needs the connection, so nobody is told a thread is gone while others still answer it. */
  async delete(threadId: string, isDeleted: boolean): Promise<void> {
    const needed = () => needsConnection("deleting a thread");
    if (!this.#connection.isOnline) throw needed();
    return this.#reach<void>(
      () => {
        throw needed();
      },
      () => this.#write(async () => this.#server.delete?.(threadId, isDeleted)),
    );
  }

  /**
   * Pushes the document's threads whenever anyone changes them while online, when the connection returns
   * (what was sent, and what others wrote meanwhile) and when it is cut.
   */
  subscribe(_documentId: string, listener: (threads: readonly CommentThread[]) => void): () => void {
    this.#threadListeners.add(listener);
    this.#stopFollowing ??= this.#server.subscribe?.(this.#documentId, (threads) => {
      // Offline nothing arrives. While changes still wait, the list lacks them: `#send` pushes it once they are out.
      if (this.#connection.isOnline && this.#waiting.length === 0) this.#push(threads);
    });
    return () => {
      this.#threadListeners.delete(listener);
      if (this.#threadListeners.size > 0) return;
      this.#stopFollowing?.();
      this.#stopFollowing = undefined;
    };
  }

  /** Runs `offline` on the kept threads while the connection is cut; else `online`, once every earlier write has ended. */
  async #reach<Result>(offline: (kept: CommentThread[]) => Result, online: () => Promise<Result>): Promise<Result> {
    for (;;) {
      const kept = this.#kept;
      const sent = this.#sent;
      const threads = await (kept ?? sent);
      // The connection was cut or came back, or another write started, meanwhile: look again.
      if (this.#kept !== kept) continue;
      if (kept) return offline(threads as CommentThread[]);
      if (this.#sent === sent) return online();
    }
  }

  /** Starts a write to the server; the next one, and the threads kept when the connection is cut, wait for it. */
  #write<Result>(send: () => Promise<Result>): Promise<Result> {
    const written = send();
    // A refusal is for the one who asked, not for the writes after it.
    this.#sent = written.catch(() => undefined);
    return written;
  }

  /** Puts a change into the kept threads and lines up its send. */
  #wait(kept: CommentThread[], waiting: WaitingChange): void {
    if (!applyChange(kept, waiting)) throw new BackendError("not-found", "no such thread");
    this.#waiting.push(waiting);
    this.#notifyCount();
  }

  /** The server's threads once `sent` settles, with the changes that didn't get out in time. */
  async #keep(sent: Promise<unknown>): Promise<CommentThread[]> {
    await sent;
    const threads = [...(await this.#server.list(this.#documentId))];
    for (const waiting of this.#waiting) applyChange(threads, waiting);
    if (!this.#connection.isOnline) this.#push([...threads]);
    return threads;
  }

  /** Sends what waits, in order. Bodies were checked, so only a thread deleted meanwhile refuses: what was for it is dropped. */
  async #send(): Promise<void> {
    while (this.#waiting.length > 0 && this.#connection.isOnline) {
      try {
        await this.#waiting[0]!.send();
      } catch (error) {
        if (!isBackendError(error) || error.kind !== "not-found") throw error;
      }
      this.#waiting.shift();
      this.#notifyCount();
    }
    const threads = await this.#server.list(this.#documentId);
    if (this.#connection.isOnline && this.#waiting.length === 0) this.#push(threads);
  }

  #push(threads: readonly CommentThread[]): void {
    for (const listener of [...this.#threadListeners]) listener(threads);
  }

  #notifyCount(): void {
    for (const listener of [...this.#countListeners]) listener();
  }
}

function needsConnection(what: string): BackendError {
  return new BackendError("offline", `${what} needs the connection`);
}

/** Makes a waiting change in its thread. Returns false when the thread isn't among `threads`. */
function applyChange(threads: CommentThread[], { threadId, change }: WaitingChange): boolean {
  const index = threads.findIndex((thread) => thread.id === threadId);
  if (index < 0) return false;
  threads[index] = change(threads[index]!);
  return true;
}
