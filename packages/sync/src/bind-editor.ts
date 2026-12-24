import type * as Y from "yjs";
import type { Actor, Editor, MolatError, Operation, Transaction } from "@molat/engine";
import { acceptedDrags } from "./accepted-drags.ts";
import { bindYDoc, type BindingOptions, type YDocBinding } from "./binding.ts";
import { markEncodingFor } from "./layout.ts";
import { tableRepair } from "./table-repair.ts";

export interface EditorBindingOptions extends Omit<BindingOptions, "onRemoteTransaction"> {
  /**
   * Called when the editor refuses a remote transaction; its Doc no longer matches the Y.Doc and
   * should be read again with `readDoc`. When left out, the refusal is thrown.
   */
  readonly onRemoteRefused?: (error: MolatError, transaction: Transaction) => void;
  /**
   * Whether the shared document accepts changes from this client. Only then does the binding repair
   * tables that concurrent edits left with hidden cells (when it is made, and after a change by a peer
   * or this user), since a repair is a change to the document. It waits a few seconds at most for a
   * column or an earlier update still on its way. A client that can't write shows the document exactly as
   * it is shared, and gets the repair from the next client that can. Default false: a server may
   * disconnect a reader that sends a change. Change it later with `setCanWrite`.
   */
  readonly canWrite?: boolean;
  /**
   * Who writes under a Yjs client id, or undefined when that isn't known. A remote transaction gets this actor when
   * everything it inserted is by one actor; otherwise, and when it only deletes, it gets `remoteActor`: a Yjs update
   * doesn't say who deleted something. So an update that inserts one person's text and also deletes, as after being
   * offline, has the actor of the text, whoever deleted.
   */
  readonly actorOf?: (clientId: number) => Actor | undefined;
}

export interface EditorBinding extends YDocBinding {
  /**
   * Call when this user's role changes. From false on, no table repair is written to the Y.Doc; after
   * true, what needs it is repaired as described at `canWrite`. It doesn't stop the user's own edits: the host makes the editor read-only.
   */
  setCanWrite(canWrite: boolean): void;
}

/** Ops that only change text or marks inside a block: they never break a table's grid. */
const textOnlyOps: ReadonlySet<Operation["type"]> = new Set(["insert_inline", "remove_inline", "add_mark", "remove_mark"]);

/**
 * Binds a Y.Doc to an editor, whose Doc must equal `readDoc(ydoc)` at this moment. The editor's
 * changes are written to the Y.Doc in the order they are committed; every other change to the
 * Y.Doc goes to `editor.applyRemote`. The change a remote transaction produces is not written
 * back, but changes listeners make in reply to it are, whatever actor they carry. This relies on
 * the editor telling listeners about changes in commit order, as `createEditor`'s editor does.
 *
 * With `canWrite`, it also has the editor repair tables, gives back text that two changes at
 * once left in a block that is gone, keeps text they left in a block suggested as new, and puts back the text of a
 * suggested drag that this user accepted while someone else took it back. Repair ids
 * come from the table's, so replicas repairing the same doc at once write the same blocks and agree.
 */
export function bindEditor(ydoc: Y.Doc, editor: Pick<Editor, "applyRemote" | "subscribe"> & Partial<Pick<Editor, "doc" | "repairTables" | "keepMovedText" | "putDragBack" | "takeDragOut">>, options: EditorBindingOptions = {}): EditorBinding {
  const { onRemoteRefused, canWrite: canWriteAtFirst = false, actorOf, ...bindingOptions } = options;
  let canWrite = canWriteAtFirst;
  let isDestroyed = false;
  // The listener below writes the repair to the Y.Doc. A table that can't be repaired stays as it is.
  const repair = tableRepair(ydoc, editor, canWriteAtFirst);
  const repairAfter = ({ ops }: Transaction): void => {
    if (!isDestroyed && !ops.every((op) => textOnlyOps.has(op.type))) repair.afterChange();
  };
  // True from the start of applyRemote until listeners hear its change, which is then the next one they hear.
  let isAwaitingRemoteChange = false;
  // Remote changes heard after applyRemote returned: when applyRemote runs inside a listener, its change is queued.
  const remoteTransactions = new WeakSet<Transaction>();
  let yTransaction: Y.Transaction | undefined;
  const noteTransaction = (transaction: Y.Transaction): void => void (yTransaction = transaction);
  // Before the binding's own listener, which reports the remote transaction.
  if (actorOf) ydoc.on("afterTransaction", noteTransaction);
  const binding = bindYDoc(ydoc, {
    ...bindingOptions,
    onRemoteTransaction: (reported) => {
      const author = actorOf && yTransaction && authorOf(yTransaction, actorOf);
      const transaction = author ? { ...reported, actor: author } : reported;
      const before = editor.doc;
      isAwaitingRemoteChange = true;
      let result;
      try {
        result = editor.applyRemote(transaction);
      } finally {
        isAwaitingRemoteChange = false;
      }
      if (result.ok) {
        remoteTransactions.add(result.value);
        if (canWrite && !isDestroyed) {
          const moved = binding.takeMovedText();
          if (before && moved.length > 0) editor.keepMovedText?.(before, moved);
        }
        if (before && !isDestroyed) drags.afterRemote(before, result.value.ops, canWrite);
        repairAfter(result.value);
        // Last: the editor hears of this one only later, and must not edit in between.
        if (canWrite && !isDestroyed) binding.returnStrayText();
        return;
      }
      if (!onRemoteRefused) throw new Error(`The editor refused a remote transaction (${result.error.code}): ${result.error.message}`);
      onRemoteRefused(result.error, transaction);
    },
  });
  const drags = acceptedDrags(ydoc, editor, markEncodingFor(options.schema));
  let shown = editor.doc;
  const unsubscribe = editor.subscribe((change) => {
    const before = shown;
    shown = editor.doc;
    if (isAwaitingRemoteChange) {
      isAwaitingRemoteChange = false;
      return;
    }
    if (remoteTransactions.has(change.transaction)) return;
    if (!change.docChanged) return;
    binding.applyOperations(change.transaction.ops, undefined, change.transaction.keepsLateText);
    if (before) drags.afterLocal(before, change.transaction.ops);
    // An undo can bring back a cell whose column someone deleted in the meantime. A repair needs no other.
    if (change.actor.kind !== "system" || change.actor.id !== "table-repair") repairAfter(change.transaction);
  });
  function destroy(): void {
    isDestroyed = true;
    repair.destroy();
    drags.destroy();
    unsubscribe();
    ydoc.off("afterTransaction", noteTransaction);
    binding.destroy();
  }
  try {
    repair.afterLoad();
  } catch (error) {
    // The caller gets no binding to destroy, so nothing may be left listening.
    destroy();
    throw error;
  }
  return {
    ...binding,
    setCanWrite(value) {
      canWrite = value;
      if (!isDestroyed) repair.setCanWrite(value);
    },
    destroy,
  };
}

/** The one actor who wrote everything a Yjs transaction inserted, or undefined. */
function authorOf(transaction: Y.Transaction, actorOf: (clientId: number) => Actor | undefined): Actor | undefined {
  let author: Actor | undefined;
  for (const [clientId, clock] of transaction.afterState) {
    if ((transaction.beforeState.get(clientId) ?? 0) >= clock) continue;
    const actor = actorOf(clientId);
    if (!actor || (author && !isSameAuthor(author, actor))) return undefined;
    author = actor;
  }
  return author;
}

function isSameAuthor(a: Actor, b: Actor): boolean {
  return a.kind === b.kind && a.id === b.id && a.model === b.model && a.runId === b.runId;
}
