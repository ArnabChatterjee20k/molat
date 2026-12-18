import * as encoding from "lib0/encoding";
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

/** Bytes a piece of `splitUnderLimit` may spend on its framing: counts, client, clock and the empty delete set. */
const pieceFramingBytes = 32;
/** What one delete-set range, and one client's entry in a delete set, can take at most. */
const deleteRangeBytes = 18;
const deleteClientBytes = 14;

/**
 * Splits one update into updates of at most `maxUpdateBytes` that together say the same, so a whole document
 * can be stored as records a catch-up can send. Structs go in consecutive runs per client, in the order they
 * were in, then the delete set in pieces of its own. A piece can depend on structs in another piece (Yjs keeps
 * those pending until it arrives), so the state is complete only once every piece is applied, in any order;
 * applying them in the order returned just keeps the pending set small.
 * Work and memory are linear in the update. A piece is only over the limit when one struct is: a struct is
 * the smallest part of an update.
 */
export function splitUnderLimit(update: Uint8Array, maxUpdateBytes: number): Uint8Array[] {
  if (!Number.isSafeInteger(maxUpdateBytes) || maxUpdateBytes <= 0) throw new RangeError("maxUpdateBytes must be a positive integer");
  if (update.byteLength <= maxUpdateBytes) return [update];
  const budget = Math.max(1, maxUpdateBytes - pieceFramingBytes);
  const { structs, ds } = Y.decodeUpdate(update);
  const pieces: Uint8Array[] = [];

  let run: Uint8Array[] = [];
  let runBytes = 0;
  let runClient = 0;
  let runClock = 0;
  let nextClock = 0;
  const flushRun = (): void => {
    if (run.length === 0) return;
    const out = encoding.createEncoder();
    encoding.writeVarUint(out, 1);
    encoding.writeVarUint(out, run.length);
    encoding.writeVarUint(out, runClient);
    encoding.writeVarUint(out, runClock);
    for (const bytes of run) encoding.writeUint8Array(out, bytes);
    encoding.writeVarUint(out, 0);
    pieces.push(encoding.toUint8Array(out));
    run = [];
    runBytes = 0;
  };
  for (const struct of structs) {
    const encoder = new Y.UpdateEncoderV1();
    struct.write(encoder, 0);
    const bytes = encoder.toUint8Array();
    const isContinuation = runClient === struct.id.client && nextClock === struct.id.clock;
    if (run.length > 0 && (!isContinuation || runBytes + bytes.byteLength > budget)) flushRun();
    if (run.length === 0) {
      runClient = struct.id.client;
      runClock = struct.id.clock;
    }
    run.push(bytes);
    runBytes += bytes.byteLength;
    nextClock = struct.id.clock + struct.length;
  }
  flushRun();

  let chunk: { client: number; ranges: { clock: number; len: number }[] }[] = [];
  let chunkBytes = 0;
  const flushDeletes = (): void => {
    if (chunk.length === 0) return;
    const out = encoding.createEncoder();
    encoding.writeVarUint(out, 0);
    encoding.writeVarUint(out, chunk.length);
    for (const { client, ranges } of chunk) {
      encoding.writeVarUint(out, client);
      encoding.writeVarUint(out, ranges.length);
      for (const range of ranges) {
        encoding.writeVarUint(out, range.clock);
        encoding.writeVarUint(out, range.len);
      }
    }
    pieces.push(encoding.toUint8Array(out));
    chunk = [];
    chunkBytes = 0;
  };
  for (const [client, ranges] of ds.clients) {
    let entry: { client: number; ranges: { clock: number; len: number }[] } | null = null;
    for (const { clock, len } of ranges) {
      if (chunk.length > 0 && chunkBytes + deleteRangeBytes + (entry ? 0 : deleteClientBytes) > budget) {
        flushDeletes();
        entry = null;
      }
      if (!entry) {
        entry = { client, ranges: [] };
        chunk.push(entry);
        chunkBytes += deleteClientBytes;
      }
      entry.ranges.push({ clock, len });
      chunkBytes += deleteRangeBytes;
    }
  }
  flushDeletes();
  return pieces;
}
