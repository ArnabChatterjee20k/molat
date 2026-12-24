// The connection between two copies of one document, which can be cut and brought back. Stands in for a server.
import * as Y from "yjs";

/** Origin of changes that came over a connection, so they aren't sent back. */
export const fromPeer = Symbol("peer");

/** Passes every change of each Y.Doc to the other while online; the playground's two editors use it too. */
export class CopyConnection {
  readonly #docs: readonly [Y.Doc, Y.Doc];
  readonly #waiting = new Map<Y.Doc, number>();
  readonly #listeners = new Set<() => void>();
  #isOnline = true;
  /** Changes on their way to a copy, and what cancels their delivery. */
  readonly #onTheWay = new Map<Y.Doc, Uint8Array[]>();

  /**
   * Connects the two, bringing each up to date with the other. With `isAfterPaint`, a change reaches the other copy
   * once the page has shown it in its own, so that drawing it twice doesn't hold up typing.
   */
  constructor(a: Y.Doc, b: Y.Doc, { isAfterPaint = false } = {}) {
    this.#docs = [a, b];
    this.#exchange();
    for (const [from, to] of [[a, b], [b, a]] as const) {
      from.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin === fromPeer) return;
        if (this.#isOnline && isAfterPaint) this.#sendAfterPaint(to, update);
        else if (this.#isOnline) Y.applyUpdate(to, update, fromPeer);
        else this.#waiting.set(from, this.waitingIn(from) + 1);
        this.#notify();
      });
    }
  }

  get isOnline(): boolean {
    return this.#isOnline;
  }

  /** How many changes made in this copy are held back until the connection returns. */
  waitingIn(copy: Y.Doc): number {
    return this.#waiting.get(copy) ?? 0;
  }

  /** From here on each copy keeps its changes to itself. */
  goOffline(): void {
    if (!this.#isOnline) return;
    this.#deliver();
    this.#isOnline = false;
    this.#notify();
  }

  /** Brings the two copies together: each gets exactly what it is missing. */
  goOnline(): void {
    if (this.#isOnline) return;
    this.#isOnline = true;
    this.#waiting.clear();
    this.#exchange();
    this.#notify();
  }

  /** Called after a change was passed on or held back, and when the connection is cut or returns. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #sendAfterPaint(to: Y.Doc, update: Uint8Array): void {
    const updates = this.#onTheWay.get(to);
    if (updates) return void updates.push(update);
    this.#onTheWay.set(to, [update]);
    if (this.#onTheWay.size > 1) return;
    // A page in the background draws no frames.
    if (document.hidden) setTimeout(() => this.#deliver());
    else requestAnimationFrame(() => setTimeout(() => this.#deliver()));
  }

  #deliver(): void {
    const onTheWay = [...this.#onTheWay];
    this.#onTheWay.clear();
    for (const [to, updates] of onTheWay) Y.applyUpdate(to, Y.mergeUpdates(updates), fromPeer);
    if (onTheWay.length > 0) this.#notify();
  }

  #exchange(): void {
    const [a, b] = this.#docs;
    const toB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
    const toA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
    Y.applyUpdate(b, toB, fromPeer);
    Y.applyUpdate(a, toA, fromPeer);
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}
