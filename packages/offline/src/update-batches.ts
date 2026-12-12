import * as Y from "yjs";
import { LocalStoreError } from "./local-store.ts";

/** What `batchUnderLimit` produced: the updates to send, in order, and why it stopped early, if it did. */
export interface UpdateBatches {
  /** Each is at most the limit, and merges a run of consecutive stored updates. Send them in this order. */
  readonly batches: Uint8Array[];
  /**
   * The first stored update over the limit on its own, or null. Batching stops there: later updates from the same
   * client depend on it, so they can't be applied anywhere without it. The caller keeps the local copy and tells the
   * user (the backend contract's `too-large` rule); `batches` holds what comes before it.
   */
  readonly tooLarge: Uint8Array | null;
  /**
   * Set when a stored update can't be read (truncated or corrupt): batching stops before it, and `batches` holds
   * what comes before it.
   */
  readonly unreadable: LocalStoreError | null;
  /** How many of the input updates `batches` covers (the index of the update it stopped at, if any). */
  readonly coveredCount: number;
}

/** Updates merged per `Y.mergeUpdates` call at the bottom of the merge tree; its cost grows faster than its input. */
const mergeTreeLeaf = 32;

/**
 * Groups stored updates, in order, into as few updates as fit, each at most `maxUpdateBytes`, so a catch-up after
 * being offline never sends one merged diff over the backend's limit (backend contract, UpdateChannel rule 6).
 *
 * A run is collected while the sum of its input sizes fits, then merged once. A merge is never larger than its
 * inputs in practice; if one is, the run is split in two and each half tried again. Merging applies the run to a
 * scratch document, which is fast while every update's dependencies came before it in the run; once one doesn't
 * (an unsent tail of history, or updates out of order), Yjs would re-merge its pending updates on every later
 * apply, so the run is merged as a tree of `Y.mergeUpdates` instead. Either way nothing is dropped: updates whose
 * dependencies aren't in the run stay in the result.
 */
export function batchUnderLimit(updates: readonly Uint8Array[], maxUpdateBytes: number): UpdateBatches {
  if (!Number.isSafeInteger(maxUpdateBytes) || maxUpdateBytes <= 0) throw new RangeError("maxUpdateBytes must be a positive integer");
  const batches: Uint8Array[] = [];
  let run: Uint8Array[] = [];
  let runStart = 0;
  let runBytes = 0;
  /** Merges the run into `batches`; null when that worked, else the error, with `batches` as it was. */
  const flush = (): LocalStoreError | null => {
    if (run.length > 0) {
      try {
        batches.push(...mergeUnderLimit(run, maxUpdateBytes));
      } catch (error) {
        return new LocalStoreError("unreadable", "a stored update could not be merged", { cause: error });
      }
    }
    run = [];
    runBytes = 0;
    return null;
  };
  const stop = (index: number, result: { tooLarge?: Uint8Array; unreadable?: LocalStoreError }): UpdateBatches => {
    // A run that fails to merge is left out whole: the stop moves back to where it started.
    const unreadable = flush();
    if (unreadable) return { batches, tooLarge: null, unreadable, coveredCount: runStart };
    return { batches, tooLarge: result.tooLarge ?? null, unreadable: result.unreadable ?? null, coveredCount: index };
  };
  for (const [index, update] of updates.entries()) {
    if (update.byteLength > maxUpdateBytes) return stop(index, { tooLarge: update });
    try {
      // Read once here (linear in its size), so a corrupt update stops batching instead of throwing from Yjs.
      Y.decodeUpdate(update);
    } catch (error) {
      return stop(index, { unreadable: new LocalStoreError("unreadable", "a stored update could not be read", { cause: error }) });
    }
    if (runBytes + update.byteLength > maxUpdateBytes) {
      const unreadable = flush();
      if (unreadable) return { batches, tooLarge: null, unreadable, coveredCount: runStart };
    }
    if (run.length === 0) runStart = index;
    run.push(update);
    runBytes += update.byteLength;
  }
  return stop(updates.length, {});
}

/** One update holding everything in `run`, including updates still waiting for dependencies the run lacks. */
function mergeRun(run: readonly Uint8Array[]): Uint8Array {
  const doc = new Y.Doc({ gc: false });
  let isInOrder = true;
  Y.transact(doc, () => {
    for (const update of run) {
      Y.applyUpdate(doc, update);
      if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) {
        isInOrder = false;
        break;
      }
    }
  });
  const merged = isInOrder ? Y.encodeStateAsUpdate(doc) : mergeAsTree(run);
  doc.destroy();
  return merged;
}

/** `Y.mergeUpdates` over small groups, then over pairs of results until one is left: fast whatever the order. */
function mergeAsTree(run: readonly Uint8Array[]): Uint8Array {
  let level: Uint8Array[] = [];
  for (let i = 0; i < run.length; i += mergeTreeLeaf) level.push(Y.mergeUpdates(run.slice(i, i + mergeTreeLeaf)));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? Y.mergeUpdates([level[i]!, level[i + 1]!]) : level[i]!);
    level = next;
  }
  return level[0]!;
}

/** Merges a run whose inputs sum to at most the limit; splits it if the merge itself comes out over. */
function mergeUnderLimit(run: Uint8Array[], maxUpdateBytes: number): Uint8Array[] {
  if (run.length === 1) return [run[0]!];
  const merged = mergeRun(run);
  if (merged.byteLength <= maxUpdateBytes) return [merged];
  const middle = Math.ceil(run.length / 2);
  return [...mergeUnderLimit(run.slice(0, middle), maxUpdateBytes), ...mergeUnderLimit(run.slice(middle), maxUpdateBytes)];
}
