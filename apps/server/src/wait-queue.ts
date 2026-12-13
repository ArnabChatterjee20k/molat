import { assessPeerUpdate } from "@molat/sync";
import { getState, type Doc } from "yjs";

/** Most bytes of waiting updates a room keeps: four times the 512 KiB limit of one update in `@molat/sync`. */
export const maxWaitingBytes = 2 * 1024 * 1024;
/** Most waiting updates a room keeps. */
export const maxWaitingUpdates = 256;
/** Most bytes of waiting updates one connection may hold: a quarter of the room's, so four connections can fill it but one can't. */
export const maxWaitingBytesPerSender = maxWaitingBytes / 4;
/** Most waiting updates one connection may hold. */
export const maxWaitingUpdatesPerSender = maxWaitingUpdates / 4;

/**
 * An update that can't be applied yet, as the bytes the peer sent, and who sent it (absent for an update from the
 * store). It is also the record of where it is stored and how it ended.
 */
export class WaitingUpdate<Sender> {
  /** The update as the peer sent it. */
  readonly update: Uint8Array;
  /** Who sent it; absent for an update from the store. */
  readonly sender: Sender | undefined;
  /** The id of the row that holds this update in the store, once it is written. */
  rowId: string | undefined;
  /** Set when the update leaves the queue: applied to the document, or dropped without being applied. */
  outcome: "applied" | "dropped" | undefined;
  /** The order of arrival, which is the order waiting updates are classified in. */
  readonly arrival: number;
  /** How many of `needs` the document has not reached yet. */
  unmet = 0;
  needs: ReadonlyMap<number, number> = new Map();

  constructor(update: Uint8Array, sender: Sender | undefined, arrival: number, rowId?: string) {
    this.update = update;
    this.sender = sender;
    this.arrival = arrival;
    this.rowId = rowId;
  }
}

/** An update waiting for one client's state to reach `clock`. */
interface Waiter<Sender> {
  readonly clock: number;
  readonly entry: WaitingUpdate<Sender>;
}

/**
 * Updates that build on state a room's document lacks, kept as raw bytes outside the Y.Doc, so Yjs never holds
 * pending structs for them. Each one is indexed by what it is missing: the clients whose state must reach a clock
 * (`assessPeerUpdate` reports them). When an apply advances some clients, `drain` looks only at those clients'
 * waiters, and classifies an update again once it has nothing left to wait for. Every update is classified when it
 * arrives and once more when all its needs are met, so the work for one apply is in proportion to what the apply
 * changed, not to the size of the queue.
 */
export class WaitQueue<Sender> {
  private count = 0;
  private bytes = 0;
  private arrivals = 0;
  /** Waiters of each client, lowest clock first. */
  private readonly byClient = new Map<number, Waiter<Sender>[]>();
  /** What each sender holds, so one connection can't take the room's whole share. */
  private readonly bySender = new Map<Sender, { count: number; bytes: number }>();

  get size(): number {
    return this.count;
  }

  get byteLength(): number {
    return this.bytes;
  }

  /** Whether one more update of `byteLength` bytes would pass the room's count or byte bound. */
  wouldOverflow(byteLength: number): boolean {
    return this.count + 1 > maxWaitingUpdates || this.bytes + byteLength > maxWaitingBytes;
  }

  /** Whether one more update of `byteLength` bytes would pass `sender`'s share of the queue. */
  wouldOverflowFor(sender: Sender, byteLength: number): boolean {
    const held = this.bySender.get(sender);
    return (held?.count ?? 0) + 1 > maxWaitingUpdatesPerSender || (held?.bytes ?? 0) + byteLength > maxWaitingBytesPerSender;
  }

  /**
   * Adds an update that waits for `needs` (from `assessPeerUpdate`: every need is unmet now). The caller checks
   * `wouldOverflow` and `wouldOverflowFor` first, except for stored updates, which are never dropped.
   */
  add(update: Uint8Array, sender: Sender | undefined, needs: ReadonlyMap<number, number>, rowId?: string): WaitingUpdate<Sender> {
    const entry = new WaitingUpdate(update, sender, this.arrivals++, rowId);
    this.insert(entry, needs);
    return entry;
  }

  /**
   * Classifies again the updates that waited for a client in `advanced` and have nothing left to wait for, in arrival
   * order, and goes on with the clients that the ones it applied advanced. `apply` takes an update that can be applied
   * now and returns whether it was; `drop` takes one that can never be applied, or that `apply` could not apply.
   */
  drain(doc: Doc, advanced: Iterable<number>, apply: (entry: WaitingUpdate<Sender>) => boolean, drop: (entry: WaitingUpdate<Sender>) => void): void {
    const ready: WaitingUpdate<Sender>[] = [];
    this.release(doc, advanced, ready);
    while (ready.length > 0) {
      let first = 0;
      for (let i = 1; i < ready.length; i++) if (ready[i]!.arrival < ready[first]!.arrival) first = i;
      const entry = ready.splice(first, 1)[0]!;
      this.forget(entry);
      const assessment = assessPeerUpdate(entry.update, { doc, maxBytes: Number.POSITIVE_INFINITY });
      if (assessment.verdict === "wait" && assessment.needs.size > 0) {
        this.insert(entry, assessment.needs);
      } else if (assessment.verdict === "apply" && apply(entry)) {
        entry.outcome = "applied";
        this.release(doc, assessment.clients, ready);
      } else {
        // Refused, or applying it failed, or it waits for nothing the document could ever reach.
        entry.outcome = "dropped";
        drop(entry);
      }
    }
  }

  /** Takes every waiter of `clients` whose clock the document has reached, and puts the updates with no needs left in `ready`. */
  private release(doc: Doc, clients: Iterable<number>, ready: WaitingUpdate<Sender>[]): void {
    for (const client of clients) {
      const waiters = this.byClient.get(client);
      if (waiters === undefined) continue;
      const state = getState(doc.store, client);
      let released = 0;
      while (released < waiters.length && waiters[released]!.clock <= state) {
        const entry = waiters[released++]!.entry;
        if (--entry.unmet === 0) ready.push(entry);
      }
      if (released === waiters.length) this.byClient.delete(client);
      else if (released > 0) waiters.splice(0, released);
    }
  }

  private insert(entry: WaitingUpdate<Sender>, needs: ReadonlyMap<number, number>): void {
    entry.needs = needs;
    entry.unmet = needs.size;
    this.count += 1;
    this.bytes += entry.update.byteLength;
    if (entry.sender !== undefined) {
      const held = this.bySender.get(entry.sender) ?? { count: 0, bytes: 0 };
      held.count += 1;
      held.bytes += entry.update.byteLength;
      this.bySender.set(entry.sender, held);
    }
    for (const [client, clock] of needs) {
      const waiters = this.byClient.get(client) ?? [];
      let low = 0;
      let high = waiters.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (waiters[mid]!.clock <= clock) low = mid + 1;
        else high = mid;
      }
      waiters.splice(low, 0, { clock, entry });
      this.byClient.set(client, waiters);
    }
  }

  /** Takes an update that has nothing left to wait for out of the counts. Its waiters are already gone. */
  private forget(entry: WaitingUpdate<Sender>): void {
    this.count -= 1;
    this.bytes -= entry.update.byteLength;
    if (entry.sender === undefined) return;
    const held = this.bySender.get(entry.sender);
    if (held === undefined) return;
    held.count -= 1;
    held.bytes -= entry.update.byteLength;
    if (held.count === 0) this.bySender.delete(entry.sender);
  }
}
