// Updates that build on content the server doesn't have yet (a gap, or a missing dependency).
//
// Yjs would keep them inside the document and try them again in the middle of whatever update arrives next. Then nothing
// tells whose update failed: a harmless edit would fail because of what someone else left waiting, now and at every later
// load. So they are taken out of the document and applied on their own, once what they wait for is there.
import * as Y from "yjs";
import { isConflicting, isConflictingWith } from "./conflicting-update.ts";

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

  /** What waits, as updates. */
  updates(): Uint8Array[] {
    return this.held.map(({ update }) => update);
  }

  /** Takes what a snapshot left waiting out of the document. Undefined when nothing was left, or when all of it is already held. */
  takeFromSnapshot(row?: Uint8Array): HeldUpdate | undefined {
    const waiting = takeWaiting(this.doc);
    return waiting === undefined || this.isHolding(waiting.update) ? undefined : this.hold(waiting, row ?? waiting.update);
  }

  /**
   * Takes what the latest update left waiting out of the document. `row` is the stored row it came from; without one the
   * update is new, and is its own row. Undefined when nothing was left, or when the same is already held.
   */
  take(row?: Uint8Array): HeldUpdate | undefined {
    const waiting = takeWaiting(this.doc);
    if (waiting === undefined) return undefined;
    if (row === undefined && this.held.some(({ update }) => isSame(update, waiting.update))) return undefined;
    return this.hold(waiting, row ?? waiting.update);
  }

  private hold(waiting: Pick<HeldUpdate, "update" | "waitsFor">, row: Uint8Array): HeldUpdate {
    const held = { ...waiting, row };
    this.held.push(held);
    this.byteLength += held.update.byteLength;
    return held;
  }

  /** Stops holding every update whose ids the document has come to use for something else, and returns their rows. */
  takeConflicting(): Uint8Array[] {
    const rows: Uint8Array[] = [];
    this.held = this.held.filter((held) => {
      if (!isConflicting(this.doc, Y.decodeUpdate(held.update).structs)) return true;
      rows.push(held.row);
      this.byteLength -= held.update.byteLength;
      return false;
    });
    return rows;
  }

  /** Whether two held updates have content under the same id. Merged, only one of them would be left. */
  isOverlapping(): boolean {
    const all = new Map<string, [number, number][]>();
    for (const { update } of this.held) {
      for (const [key, ranges] of rangesOf(update)) if (key.startsWith("content")) all.set(key, [...(all.get(key) ?? []), ...ranges]);
    }
    return [...all.values()].some((ranges) => ranges.sort((a, b) => a[0] - b[0]).some(([from], index) => index > 0 && from < ranges[index - 1]![1]));
  }

  /** Whether everything in `update` is in what is held. */
  private isHolding(update: Uint8Array): boolean {
    if (this.held.length === 0) return false;
    const held = this.held.length === 1 ? this.held[0]!.update : Y.mergeUpdates(this.updates());
    const all = rangesOf(held);
    const isCovered = [...rangesOf(update)].every(([key, ranges]) => {
      const within = all.get(key) ?? [];
      let index = 0;
      return ranges.every(([from, to]) => {
        while (index < within.length && within[index]![1] < to) index++;
        return index < within.length && within[index]![0] <= from;
      });
    });
    if (!isCovered) return false;
    // Under the same ids there may be something else.
    const known = new Map<number, ReturnType<typeof Y.decodeUpdate>["structs"]>();
    for (const struct of Y.decodeUpdate(held).structs) {
      const structs = known.get(struct.id.client);
      if (structs === undefined) known.set(struct.id.client, [struct]);
      else structs.push(struct);
    }
    return !isConflictingWith(known, Y.decodeUpdate(update).structs);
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

/** The clocks an update has content for, and those it deletes, per client: in order, with neighbours joined. */
function rangesOf(update: Uint8Array): Map<string, [from: number, to: number][]> {
  const { structs, ds } = Y.decodeUpdate(update);
  const ranges = new Map<string, [number, number][]>();
  const add = (key: string, from: number, to: number): void => {
    const list = ranges.get(key) ?? [];
    const last = list.at(-1);
    if (last !== undefined && last[1] === from) last[1] = to;
    else list.push([from, to]);
    ranges.set(key, list);
  };
  for (const struct of structs) if (!(struct instanceof Y.Skip)) add(`content ${struct.id.client}`, struct.id.clock, struct.id.clock + struct.length);
  for (const [client, deletions] of ds.clients) for (const { clock, len } of deletions) add(`deletions ${client}`, clock, clock + len);
  return ranges;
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
