import * as Y from "yjs";

/** What `batchUnderLimit` produced: the updates to send, in order, and the first one that can never be sent. */
export interface UpdateBatches {
  /** Each is at most the limit, and merges a run of consecutive stored updates. Send them in this order. */
  readonly batches: Uint8Array[];
  /**
   * The first stored update over the limit on its own, or null. Batching stops there: later updates from the same
   * client depend on it, so they can't be applied anywhere without it. The caller keeps the local copy and tells the
   * user (the backend contract's `too-large` rule); `batches` holds what comes before it.
   */
  readonly tooLarge: Uint8Array | null;
  /** How many of the input updates `batches` covers (the index of `tooLarge` when there is one). */
  readonly coveredCount: number;
}

/**
 * Groups stored updates, in order, into as few updates as fit, each at most `maxUpdateBytes`, so a catch-up after
 * being offline never sends one merged diff over the backend's limit (backend contract, UpdateChannel rule 6).
 *
 * Runs in time linear in the total bytes: a run is collected while the sum of its input sizes fits, then merged once.
 * A merge is never larger than its inputs in practice; if one is, the run is split in two and each half tried again.
 * Merging applies the run to a scratch document and encodes it (`Y.mergeUpdates` takes seconds for thousands of
 * tiny updates); updates whose dependencies aren't in the run stay in the result, so nothing is dropped.
 */
export function batchUnderLimit(updates: readonly Uint8Array[], maxUpdateBytes: number): UpdateBatches {
  if (!Number.isSafeInteger(maxUpdateBytes) || maxUpdateBytes <= 0) throw new RangeError("maxUpdateBytes must be a positive integer");
  const batches: Uint8Array[] = [];
  let run: Uint8Array[] = [];
  let runBytes = 0;
  const flush = () => {
    if (run.length > 0) batches.push(...mergeUnderLimit(run, maxUpdateBytes));
    run = [];
    runBytes = 0;
  };
  for (const [index, update] of updates.entries()) {
    if (update.byteLength > maxUpdateBytes) {
      flush();
      return { batches, tooLarge: update, coveredCount: index };
    }
    if (runBytes + update.byteLength > maxUpdateBytes) flush();
    run.push(update);
    runBytes += update.byteLength;
  }
  flush();
  return { batches, tooLarge: null, coveredCount: updates.length };
}

/** One update holding everything in `run`, including updates still waiting for dependencies the run lacks. */
function mergeRun(run: readonly Uint8Array[]): Uint8Array {
  const doc = new Y.Doc({ gc: false });
  Y.transact(doc, () => {
    for (const update of run) Y.applyUpdate(doc, update);
  });
  const merged = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return merged;
}

/** Merges a run whose inputs sum to at most the limit; splits it if the merge itself comes out over. */
function mergeUnderLimit(run: Uint8Array[], maxUpdateBytes: number): Uint8Array[] {
  if (run.length === 1) return [run[0]!];
  const merged = mergeRun(run);
  if (merged.byteLength <= maxUpdateBytes) return [merged];
  const middle = Math.ceil(run.length / 2);
  return [...mergeUnderLimit(run.slice(0, middle), maxUpdateBytes), ...mergeUnderLimit(run.slice(middle), maxUpdateBytes)];
}

