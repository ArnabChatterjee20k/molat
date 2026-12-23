// What several Yjs transactions changed together. A change made while Yjs tells its listeners about another (a listener's answer)
// is in the Y.Doc at once, but listeners hear of it later. So when they hear of a change, those made since are already there (#781).
import * as Y from "yjs";

/** Stretches of ids of one client, `from` up to `to`, in order and apart. */
type Ranges = { from: number; to: number }[];

/** A stretch of one item, in its own offsets, that was added or not, and deleted or not, as a whole. */
export interface ItemPart {
  readonly from: number;
  readonly to: number;
  readonly isNew: boolean;
  /** Deleted by one of these transactions. */
  readonly isRemoved: boolean;
}

export interface UnheardChanges {
  /** The transactions, in order: the one listeners hear of now, unless it was heard, and those made since that they haven't been told of. */
  readonly transactions: readonly Y.Transaction[];
  /** An item in the parts these transactions treat alike: Yjs can have joined what one added to what another did. */
  partsOf(item: Y.Item): ItemPart[];
}

/**
 * The changes since `transaction` that aren't `heard`, itself included. Those before `from` in Yjs's list are known to be. Undefined when there are none, or when Yjs is telling
 * listeners of this one only: then its events say what changed. Otherwise they can also leave out something, which Yjs joined to what was there before.
 */
export function changesSince(transaction: Y.Transaction, from: number, heard: { has(transaction: Y.Transaction): boolean }): UnheardChanges | undefined {
  const { doc } = transaction;
  const all = doc._transactionCleanups;
  if (from < 0 || all.length === 1) return undefined;
  const added = new Map<number, Ranges>();
  const removed = new Map<number, Ranges>();
  const transactions: Y.Transaction[] = [];
  for (let i = from; i < all.length; i++) {
    const each = all[i]!;
    if (heard.has(each)) continue;
    transactions.push(each);
    // It added what came between its start and that of the next.
    const next = all[i + 1]?.beforeState;
    for (const client of doc.store.clients.keys()) {
      const from = each.beforeState.get(client) ?? 0;
      const to = next === undefined ? Y.getState(doc.store, client) : (next.get(client) ?? 0);
      if (to > from) addRange(added, client, from, to);
    }
    for (const [client, items] of each.deleteSet.clients) for (const { clock, len } of items) addRange(removed, client, clock, clock + len);
  }
  if (transactions.length === 0) return undefined;
  for (const [client, ranges] of removed) removed.set(client, inOrder(ranges));
  return {
    transactions,
    partsOf({ id: { client, clock }, length }) {
      const parts: ItemPart[] = [];
      const [adding, removing] = [cursorAt(added.get(client), clock), cursorAt(removed.get(client), clock)];
      for (let from = 0; from < length; ) {
        const [isNew, newUntil] = adding(clock + from);
        const [isRemoved, removedUntil] = removing(clock + from);
        const to = Math.min(length, newUntil - clock, removedUntil - clock);
        parts.push({ from, to, isNew, isRemoved });
        from = to;
      }
      return parts;
    },
  };
}

function addRange(ranges: Map<number, Ranges>, client: number, from: number, to: number): void {
  const own = ranges.get(client);
  const last = own?.at(-1);
  if (last?.to === from) last.to = to;
  else if (own) own.push({ from, to });
  else ranges.set(client, [{ from, to }]);
}

function inOrder(ranges: Ranges): Ranges {
  const merged: Ranges = [];
  for (const range of ranges.sort((a, b) => a.from - b.from)) {
    const last = merged.at(-1);
    if (last !== undefined && range.from <= last.to) last.to = Math.max(last.to, range.to);
    else merged.push({ ...range });
  }
  return merged;
}

/** Tells, for clocks from `start` on that only grow, whether each is in one of the ranges, and up to where that holds. */
function cursorAt(ranges: Ranges = [], start: number): (clock: number) => [boolean, number] {
  // The first range that ends after the start.
  let low = 0;
  for (let high = ranges.length; low < high; ) {
    const middle = (low + high) >> 1;
    if (ranges[middle]!.to <= start) low = middle + 1;
    else high = middle;
  }
  return (clock) => {
    while (low < ranges.length && ranges[low]!.to <= clock) low++;
    const range = ranges[low];
    if (range === undefined) return [false, Infinity];
    return range.from <= clock ? [true, range.to] : [false, range.from];
  };
}
