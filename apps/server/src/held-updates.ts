// Updates that build on content the server doesn't have yet (a gap, or a missing dependency).
//
// Yjs would keep them inside the document and try them again in the middle of whatever update arrives next. Then nothing
// tells whose update failed: a harmless edit would fail because of what someone else left waiting, now and at every later
// load. So they are taken out of the document and applied on their own, once what they wait for is there.
import * as Y from "yjs";

export interface HeldUpdate {
  /** What the document could not take yet. */
  readonly update: Uint8Array;
  /** The stored row that has it, whole; it must stay in the store as long as this waits. */
  readonly row: Uint8Array;
  /** It may be applied once one of these clients is past this clock. */
  readonly waitsFor: ReadonlyMap<number, number>;
}

export class HeldUpdates {
  private held: HeldUpdate[] = [];
  /** Size of everything held. */
  byteLength = 0;
  private readonly doc: Y.Doc;

  constructor(doc: Y.Doc) {
    this.doc = doc;
  }

  get size(): number {
    return this.held.length;
  }

  /** The stored rows with something that waits. */
  rows(): Uint8Array[] {
    return this.held.map((update) => update.row);
  }

  /**
   * Takes what the latest update left waiting out of the document. `row` is the stored row it came from; without one the
   * update is new, and is its own row. Undefined when nothing was left, or when the same is already held.
   */
  take(row?: Uint8Array): HeldUpdate | undefined {
    const waiting = takeWaiting(this.doc);
    if (waiting === undefined) return undefined;
    if (row === undefined && this.held.some(({ update }) => isSame(update, waiting.update))) return undefined;
    const held = { ...waiting, row: row ?? waiting.update };
    this.held.push(held);
    this.byteLength += held.update.byteLength;
    return held;
  }

  /** Stops holding every update that may be applied now, and returns them in the order in which they are likely to fit. */
  takeReady(): HeldUpdate[] {
    if (this.held.length === 0) return [];
    const ready: { held: HeldUpdate; clock: number }[] = [];
    this.held = this.held.filter((held) => {
      for (const [client, clock] of held.waitsFor) {
        if (Y.getState(this.doc.store, client) <= clock) continue;
        ready.push({ held, clock });
        this.byteLength -= held.update.byteLength;
        return false;
      }
      return true;
    });
    return ready.sort((a, b) => a.clock - b.clock).map(({ held }) => held);
  }
}

/** Takes the structs and deletions Yjs set aside out of `doc`, as one update; undefined when there are none. */
export function takeWaiting(doc: Y.Doc): { update: Uint8Array; waitsFor: Map<number, number> } | undefined {
  const { pendingStructs, pendingDs } = doc.store;
  if (pendingStructs === null && pendingDs === null) return undefined;
  doc.store.pendingStructs = null;
  doc.store.pendingDs = null;
  const waitsFor = new Map(pendingStructs?.missing);
  if (pendingDs !== null) {
    for (const [client, ranges] of Y.decodeUpdateV2(pendingDs).ds.clients) {
      // Once the last of a client's deleted content is there, not at each edit that brings some of it.
      let last = 0;
      for (const { clock, len } of ranges) last = Math.max(last, clock + len - 1);
      waitsFor.set(client, Math.min(last, waitsFor.get(client) ?? last));
    }
  }
  const parts = [pendingStructs?.update, pendingDs].filter((part) => part != null);
  return { update: Y.convertUpdateFormatV2ToV1(parts.length === 1 ? parts[0]! : Y.mergeUpdatesV2(parts)), waitsFor };
}

/** True when two buffers hold the same bytes. */
export function isSame(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}
