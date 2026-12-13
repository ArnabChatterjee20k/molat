import { classifyPeerUpdate } from "@molat/sync";
import type * as Y from "yjs";

/** Most bytes of waiting updates a room keeps: four times the 512 KiB limit of one update in `@molat/sync`. */
export const maxWaitingBytes = 2 * 1024 * 1024;
/** Most waiting updates a room keeps. */
export const maxWaitingUpdates = 256;

/** An update that can't be applied yet, as the bytes the peer sent, and who sent it (absent for an update from the store). */
export interface WaitingUpdate<Sender> {
  readonly update: Uint8Array;
  readonly sender: Sender | undefined;
}

/**
 * Updates that build on state a room's document lacks, kept as raw bytes outside the Y.Doc, so Yjs never holds
 * pending structs for them. After every apply, `drain` classifies them again, in arrival order, and hands the
 * ones that can be applied now to the caller.
 */
export class WaitQueue<Sender> {
  private entries: WaitingUpdate<Sender>[] = [];
  private bytes = 0;

  get size(): number {
    return this.entries.length;
  }

  get byteLength(): number {
    return this.bytes;
  }

  /** The waiting updates' bytes, in arrival order. */
  updates(): Uint8Array[] {
    return this.entries.map((entry) => entry.update);
  }

  /** Whether one more update of `byteLength` bytes would pass the count or byte bound. */
  wouldOverflow(byteLength: number): boolean {
    return this.entries.length + 1 > maxWaitingUpdates || this.bytes + byteLength > maxWaitingBytes;
  }

  /** Adds an update at the end. The caller checks `wouldOverflow` first, except for stored updates, which are never dropped. */
  add(update: Uint8Array, sender: Sender | undefined): void {
    this.entries.push({ update, sender });
    this.bytes += update.byteLength;
  }

  /**
   * Classifies every waiting update against `doc`, in arrival order, and repeats until a pass applies nothing: an
   * update applied in a pass can be what a later one in the same pass, or an earlier one in the next pass, waited
   * for. `apply` takes an update that can be applied now and returns whether it was (false when the caller dropped it
   * instead, so it doesn't count as progress); `drop` takes one that can never be applied. A pass reads each waiting
   * update once.
   */
  drain(doc: Y.Doc, apply: (entry: WaitingUpdate<Sender>) => boolean, drop: (entry: WaitingUpdate<Sender>) => void): void {
    for (let isProgress = true; isProgress && this.entries.length > 0; ) {
      isProgress = false;
      const entries = this.entries;
      this.entries = [];
      this.bytes = 0;
      for (const entry of entries) {
        const verdict = classifyPeerUpdate(entry.update, { doc, maxBytes: Number.POSITIVE_INFINITY });
        if (verdict === "wait") this.add(entry.update, entry.sender);
        else if (verdict === "refuse") drop(entry);
        else if (apply(entry)) isProgress = true;
      }
    }
  }
}
