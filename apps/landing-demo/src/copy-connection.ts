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

  /** Connects the two, bringing each up to date with the other. */
  constructor(a: Y.Doc, b: Y.Doc) {
    this.#docs = [a, b];
    this.#exchange();
    for (const [from, to] of [[a, b], [b, a]] as const) {
      from.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin === fromPeer) return;
        if (this.#isOnline) Y.applyUpdate(to, update, fromPeer);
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
