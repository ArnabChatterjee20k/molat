// UpdateChannel over a molat-server connection. Cursors are state vectors; loadSince and send are sync step 1 requests.
import { BackendError, type ChannelLimits, type ChannelStatus, type UpdateChannel, type UpdatesSince } from "@molat/backend";
import * as Y from "yjs";
import type { Connection } from "./connection.ts";
import { decodeCursor, encodeCursor, mergeStateVectors, type StateVector } from "./cursor.ts";
import { syncMessage, syncStep } from "./wire.ts";

export class MolatUpdateChannel implements UpdateChannel {
  readonly limits: ChannelLimits;
  private isClosed = false;
  private readonly stops: (() => void)[] = [];
  private readonly closeListeners = new Set<(status: ChannelStatus) => void>();
  /** Rejects every call still waiting when this channel closes, even if the shared connection stays open. */
  private readonly closing: Promise<never>;
  private rejectClosing!: (error: BackendError) => void;

  private readonly connection: Connection;
  private readonly documentId: string;

  constructor(connection: Connection, documentId: string, maxUpdateBytes: number) {
    this.connection = connection;
    this.documentId = documentId;
    this.limits = { maxUpdateBytes };
    connection.holders += 1;
    this.closing = new Promise<never>((_, reject) => (this.rejectClosing = reject));
    this.closing.catch(() => {});
  }

  get status(): ChannelStatus {
    return this.isClosed ? { state: "closed" } : this.connection.status;
  }

  onStatus(listener: (status: ChannelStatus) => void): () => void {
    const stop = this.connection.onStatus((status) => {
      if (!this.isClosed) listener(status);
    });
    let isStopped = false;
    const unsubscribe = () => {
      if (isStopped) return;
      isStopped = true;
      stop();
    };
    this.stops.push(unsubscribe);
    // The channel's own "closed" comes from close(), so a listener hears it even while the connection stays open.
    const onClose = (status: ChannelStatus) => listener(status);
    this.closeListeners.add(onClose);
    return () => {
      unsubscribe();
      this.closeListeners.delete(onClose);
    };
  }

  async send(update: Uint8Array): Promise<void> {
    if (this.isClosed) throw new BackendError("offline", "the channel is closed");
    const { maxUpdateBytes } = this.limits;
    if (maxUpdateBytes !== undefined && update.byteLength > maxUpdateBytes) {
      // molat-server would close the connection with 1009; refusing here keeps the connection up.
      throw new BackendError("too-large", `the update is ${update.byteLength} bytes; molat-server takes at most ${maxUpdateBytes}`);
    }
    await this.untilClosed(this.connection.whenOpen());
    if (this.connection.isReadOnly) throw new BackendError("forbidden", "this identity may only read the document");
    // The server applies messages in order, so its answer to the step 1 that follows means it has the update.
    // Asking from what it already has plus this update keeps the answer small.
    const asked = mergeStateVectors(this.connection.known, Y.parseUpdateMeta(update).to);
    this.connection.send(syncMessage(syncStep.update, update));
    const reply = await this.untilClosed(this.connection.request(asked));
    // Anything else in the answer already reached this connection live, so it is only used to learn the server's state.
    this.connection.learn(reply, asked);
  }

  subscribe(listener: (updates: readonly Uint8Array[]) => void): () => void {
    const stop = this.connection.onUpdate((update) => {
      if (!this.isClosed) listener([update]);
    });
    this.stops.push(stop);
    return stop;
  }

  async loadSince(cursor: string | null): Promise<UpdatesSince> {
    if (this.isClosed) throw new BackendError("offline", "the channel is closed");
    const from: StateVector | null = cursor === null ? new Map() : decodeCursor(cursor, this.documentId);
    if (from === null) throw new BackendError("invalid", "not a cursor this channel issued for this document");
    await this.untilClosed(this.connection.whenOpen());
    const reply = await this.untilClosed(this.connection.request(from));
    const reached = this.connection.learn(reply, from);
    // The server sent its state vector when this connection joined, and has only grown since. A cursor ahead of it
    // names clocks the server no longer has: it was restored, or lost updates it had acknowledged.
    for (const [client, clock] of from) {
      if (clock > (this.connection.known.get(client) ?? 0)) {
        throw new BackendError("invalid", "the cursor covers updates molat-server no longer has (a restore, or lost updates)");
      }
    }
    return { updates: isEmptyUpdate(reply) ? [] : [reply], cursor: encodeCursor(this.documentId, mergeStateVectors(from, reached)) };
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    for (const stop of this.stops) stop();
    this.rejectClosing(new BackendError("offline", "the channel is closed"));
    this.connection.release();
    for (const listener of [...this.closeListeners]) listener({ state: "closed" });
    this.closeListeners.clear();
  }

  private untilClosed<T>(promise: Promise<T>): Promise<T> {
    return Promise.race([promise, this.closing]);
  }
}

/** An update with no structs and no deletions: two zero varUints. */
function isEmptyUpdate(update: Uint8Array): boolean {
  return update.byteLength === 2 && update[0] === 0 && update[1] === 0;
}
