// One document in two copies, each with its own editor and author, and a connection that can be cut.
import { createEditor } from "@molat/engine";
import type { Actor, Doc, Editor, Point, Selection } from "@molat/engine";
import { bindEditor, bindYDoc, createPresence, readDoc, type Presence } from "@molat/sync";
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as Y from "yjs";
import { CopyConnection, fromPeer } from "./copy-connection.ts";

/** One participant's copy: a Y.Doc, the editor on it, and who is where. */
class Copy {
  readonly ydoc: Y.Doc;
  readonly editor: Editor;
  readonly awareness: Awareness;
  readonly #presence: Presence;

  /** `peer` is the only other participant, so every change that arrives is theirs. */
  constructor(ydoc: Y.Doc, actor: Actor, peer: Actor) {
    this.ydoc = ydoc;
    this.editor = createEditor({ doc: readDoc(ydoc), actor });
    const binding = bindEditor(ydoc, this.editor, { remoteActor: peer, canWrite: true });
    this.awareness = new Awareness(ydoc);
    this.#presence = createPresence(this.awareness, { actor, binding });
  }

  /** Shows this participant's caret in the other copy, or with null hides it. */
  share(selection: Selection | null): void {
    this.#presence.setSelection(selection);
  }

  /** Shares the same caret again, so that a copy that lost it takes it as news. */
  shareAgain(): void {
    // The caret is tied to the text, so it has moved with any edits since.
    this.awareness.setLocalState(this.awareness.getLocalState());
  }

  /** Where the other participant's caret is in this copy, or null when they aren't writing or can't be reached. */
  get peerCaret(): Point | null {
    const selection = this.#presence.peers()[0]?.selection;
    return selection?.kind === "text" ? selection.head : null;
  }
}

function seed(ydoc: Y.Doc, doc: Doc): void {
  const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  binding.applyOperations(doc.blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
  binding.destroy();
}

export class TwoCopies {
  readonly first: Copy;
  readonly second: Copy;
  readonly #connection: CopyConnection;
  readonly #listeners = new Set<() => void>();

  constructor(doc: Doc, firstActor: Actor, secondActor: Actor) {
    const firstDoc = new Y.Doc();
    const secondDoc = new Y.Doc();
    seed(firstDoc, doc);
    this.#connection = new CopyConnection(firstDoc, secondDoc);
    this.first = new Copy(firstDoc, firstActor, secondActor);
    this.second = new Copy(secondDoc, secondActor, firstActor);
    for (const [from, to] of [[this.first, this.second], [this.second, this.first]] as const) {
      from.awareness.on("update", (_change: unknown, origin: unknown) => {
        if (origin === fromPeer) return;
        if (this.isOnline) applyAwarenessUpdate(to.awareness, encodeAwarenessUpdate(from.awareness, [from.ydoc.clientID]), fromPeer);
        this.#notify();
      });
      from.editor.subscribe(() => this.#notify());
    }
  }

  get isOnline(): boolean {
    return this.#connection.isOnline;
  }

  /** How many changes made in this copy are held back until the connection returns. */
  waitingIn(copy: Copy): number {
    return this.#connection.waitingIn(copy.ydoc);
  }

  goOffline(): void {
    if (!this.isOnline) return;
    this.#connection.goOffline();
    removeAwarenessStates(this.first.awareness, [this.second.ydoc.clientID], fromPeer);
    removeAwarenessStates(this.second.awareness, [this.first.ydoc.clientID], fromPeer);
    this.#notify();
  }

  /** Brings the two copies together: each gets exactly what it is missing. */
  goOnline(): void {
    if (this.isOnline) return;
    this.#connection.goOnline();
    this.first.shareAgain();
    this.second.shareAgain();
    this.#notify();
  }

  /** Called after a change in either copy, a moved caret, and when the connection is cut or returns. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  destroy(): void {
    this.#listeners.clear();
    this.first.ydoc.destroy();
    this.second.ydoc.destroy();
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}

export type { Copy };
