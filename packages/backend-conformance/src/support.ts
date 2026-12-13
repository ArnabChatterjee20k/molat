// What every rule uses: failures, waiting with a deadline, a seeded random source, and the kit's own clients.
import { isBackendError, type BackendErrorKind, type UpdateChannel, type UpdatesSince } from "@molat/backend";
import * as Y from "yjs";

/** A rule the adapter broke. The message names the rule's expectation and what happened instead. */
export class ConformanceFailure extends Error {
  override readonly name = "ConformanceFailure";
}

export function expectThat(condition: boolean, message: string): asserts condition {
  if (!condition) throw new ConformanceFailure(message);
}

/** Resolves with `promise`, or fails when it hasn't settled within `ms`: every promise a contract returns must settle. */
export async function settles<T>(promise: Promise<T> | T, what: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ConformanceFailure(`${what} did not settle within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([Promise.resolve(promise), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Like `settles`, but a rejection is a failure too: for calls the rule expects to succeed. */
export async function succeeds<T>(promise: Promise<T> | T, what: string, ms: number): Promise<T> {
  try {
    return await settles(promise, what, ms);
  } catch (error) {
    if (error instanceof ConformanceFailure) throw error;
    throw new ConformanceFailure(`${what} should succeed here, but rejected with ${describe(error)}`);
  }
}

/** Waits until `check` holds, polling, or fails with `what` after `ms`. */
export async function eventually(check: () => boolean, what: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new ConformanceFailure(`${what}, still not true after ${ms} ms`);
    await sleep(5);
  }
}

/** Passes when `check` holds for the whole of `ms`. */
export async function stays(check: () => boolean, what: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() <= deadline) {
    if (!check()) throw new ConformanceFailure(what);
    await sleep(5);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Fails unless `promise` rejects with a BackendError of `kind`, or of one of `kind` when it is a list. */
export async function expectBackendError(
  promise: Promise<unknown>,
  kind: BackendErrorKind | readonly BackendErrorKind[],
  what: string,
  ms: number,
): Promise<void> {
  const kinds: readonly BackendErrorKind[] = typeof kind === "string" ? [kind] : kind;
  const expected = kinds.map((one) => `"${one}"`).join(" or ");
  let outcome: unknown;
  try {
    await settles(promise, what, ms);
  } catch (error) {
    if (error instanceof ConformanceFailure) throw error;
    outcome = error;
    expectThat(isBackendError(outcome), `${what} should reject with a BackendError ${expected}, but rejected with ${describe(outcome)}`);
    expectThat(kinds.includes(outcome.kind), `${what} should reject with ${expected}, but rejected with "${outcome.kind}"`);
    return;
  }
  throw new ConformanceFailure(`${what} should reject with ${expected}, but resolved`);
}

/**
 * A load the client may not see: rejected with one of `kinds`, or null, which is how a backend that hides which documents
 * exist answers (its 404 becomes null: document-store.md rule 6). Returning the document fails.
 */
export async function expectHiddenOrRefused(load: Promise<unknown>, kinds: readonly BackendErrorKind[], what: string, ms: number): Promise<void> {
  const expected = `should reject with ${kinds.map((kind) => `"${kind}"`).join(" or ")}, or return null`;
  let loaded: unknown;
  try {
    loaded = await settles(load, what, ms);
  } catch (error) {
    if (error instanceof ConformanceFailure) throw error;
    expectThat(isBackendError(error), `${what} ${expected}, but rejected with ${describe(error)}`);
    expectThat(kinds.includes(error.kind), `${what} ${expected}, but rejected with "${error.kind}"`);
    return;
  }
  expectThat(loaded === null, `${what} ${expected}, but returned the document`);
}

/** Thrown by a rule whose optional part turns out to be missing once opened; the kit reports the rule as skipped. */
export class RuleSkipped extends Error {
  override readonly name = "RuleSkipped";
}

export function skipRule(reason: string): never {
  throw new RuleSkipped(reason);
}

export function describe(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  return JSON.stringify(value) ?? String(value);
}

/** A small seeded random source (mulberry32), so a failing run can be repeated. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fromBackend = Symbol("from backend");

/**
 * One of the kit's clients: a Y.Doc kept in step through an UpdateChannel the way the editor does it
 * (subscribe first, then load since the last cursor), plus the updates it made itself.
 */
export class Replica {
  readonly doc = new Y.Doc();
  readonly text = this.doc.getText("t");
  /** Every update this replica made, in order. */
  readonly made: Uint8Array[] = [];
  cursor: string | null = null;
  /** How many live batches arrived with more than the updates (a cursor, which the contract forbids). */
  extraLiveArguments = 0;
  private unsubscribe: (() => void) | undefined;

  readonly channel: UpdateChannel;

  constructor(channel: UpdateChannel) {
    this.channel = channel;
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== fromBackend) this.made.push(update);
    });
  }

  /** Subscribes and catches up, as the editor does on connect. */
  async connect(ms: number): Promise<void> {
    this.subscribe();
    await this.catchUp(ms);
  }

  subscribe(): void {
    this.unsubscribe ??= this.channel.subscribe((...args: unknown[]) => {
      if (args.length > 1 && args[1] !== undefined) this.extraLiveArguments += 1;
      this.apply(args[0] as readonly Uint8Array[]);
    });
  }

  /** Moves the cursor forward. On an `invalid` cursor, recovers the way the editor must (restore recovery). */
  async catchUp(ms: number): Promise<void> {
    let loaded: UpdatesSince;
    try {
      loaded = await settles(this.channel.loadSince(this.cursor), "loadSince", ms);
    } catch (error) {
      if (this.cursor === null || !isBackendError(error) || error.kind !== "invalid") {
        if (error instanceof ConformanceFailure) throw error;
        throw new ConformanceFailure(`loadSince should succeed here, but rejected with ${describe(error)}`);
      }
      return this.recover(ms);
    }
    expectThat(typeof loaded.cursor === "string", `loadSince must return a string cursor, got ${describe(loaded.cursor)}`);
    this.apply(loaded.updates);
    this.cursor = loaded.cursor;
  }

  /** Restore recovery: load everything, then send what this replica holds that the backend doesn't. */
  async recover(ms: number): Promise<void> {
    this.recoveries += 1;
    const { updates, cursor } = await succeeds(this.channel.loadSince(null), "loadSince(null) after an invalid cursor", ms);
    const stored = new Y.Doc();
    for (const update of updates) Y.applyUpdate(stored, update);
    this.apply(updates);
    this.cursor = cursor;
    const missing = Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(stored));
    await succeeds(this.channel.send(missing), "sending the replica's own state after a restore", ms);
  }

  /** How often this replica had to recover from an invalid cursor. */
  recoveries = 0;

  apply(updates: readonly Uint8Array[]): void {
    for (const update of updates) Y.applyUpdate(this.doc, update, fromBackend);
  }

  /** Makes one random edit and returns its update. */
  edit(random: () => number): Uint8Array {
    const before = this.made.length;
    const length = this.text.length;
    if (length > 3 && random() < 0.3) {
      const at = Math.floor(random() * (length - 1));
      this.text.delete(at, 1 + Math.floor(random() * Math.min(3, length - at - 1)));
    } else {
      const at = Math.floor(random() * (length + 1));
      this.text.insert(at, String.fromCharCode(97 + Math.floor(random() * 26)).repeat(1 + Math.floor(random() * 3)));
    }
    expectThat(this.made.length === before + 1, "an edit makes exactly one update");
    return this.made[before]!;
  }

  close(): void {
    this.unsubscribe?.();
    this.channel.close();
  }
}

/** True when `doc` holds exactly the content of `updates`: same state vector, same text, nothing waiting. */
export function holdsExactly(doc: Y.Doc, updates: readonly Uint8Array[]): boolean {
  const truth = new Y.Doc();
  for (const update of updates) Y.applyUpdate(truth, update);
  return (
    doc.store.pendingStructs === null &&
    doc.getText("t").toString() === truth.getText("t").toString() &&
    sameBytes(Y.encodeStateVector(doc), Y.encodeStateVector(truth))
  );
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}
