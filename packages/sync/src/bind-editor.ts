import type * as Y from "yjs";
import type { Editor, MolatError, Transaction } from "@molat/engine";
import { bindYDoc, type BindingOptions, type YDocBinding } from "./binding.ts";

export interface EditorBindingOptions extends Omit<BindingOptions, "onRemoteTransaction"> {
  /**
   * Called when the editor refuses a remote transaction; its Doc no longer matches the Y.Doc and
   * should be read again with `readDoc`. When left out, the refusal is thrown.
   */
  readonly onRemoteRefused?: (error: MolatError, transaction: Transaction) => void;
}

/**
 * Binds a Y.Doc to an editor, whose Doc must equal `readDoc(ydoc)` at this moment, apart from the
 * table repair the editor made when it was created (`editor.loadRepair`), which this writes to the
 * Y.Doc first. The editor's changes are written to the Y.Doc in the order they are committed;
 * every other change to the Y.Doc goes to `editor.applyRemote`. The change a remote transaction
 * produces is not written back, but changes listeners make in reply to it are, whatever actor they
 * carry. This relies on the editor telling listeners about changes in commit order, as
 * `createEditor`'s editor does.
 */
export function bindEditor(ydoc: Y.Doc, editor: Pick<Editor, "applyRemote" | "subscribe"> & Partial<Pick<Editor, "loadRepair">>, options: EditorBindingOptions = {}): YDocBinding {
  const { onRemoteRefused, ...bindingOptions } = options;
  // True from the start of applyRemote until listeners hear its change, which is then the next one they hear.
  let isAwaitingRemoteChange = false;
  // Remote changes heard after applyRemote returned: when applyRemote runs inside a listener, its change is queued.
  const remoteTransactions = new WeakSet<Transaction>();
  const binding = bindYDoc(ydoc, {
    ...bindingOptions,
    onRemoteTransaction: (transaction) => {
      isAwaitingRemoteChange = true;
      let result;
      try {
        result = editor.applyRemote(transaction);
      } finally {
        isAwaitingRemoteChange = false;
      }
      if (result.ok) {
        remoteTransactions.add(result.value);
        return;
      }
      if (!onRemoteRefused) throw new Error(`The editor refused a remote transaction (${result.error.code}): ${result.error.message}`);
      onRemoteRefused(result.error, transaction);
    },
  });
  // Replicas loading the same doc write the same repair (its ids come from the table's), so they agree.
  const loadRepair = editor.loadRepair ?? null;
  if (loadRepair !== null) binding.applyOperations(loadRepair.ops);
  const unsubscribe = editor.subscribe((change) => {
    if (isAwaitingRemoteChange) {
      isAwaitingRemoteChange = false;
      return;
    }
    if (remoteTransactions.has(change.transaction)) return;
    if (change.docChanged) binding.applyOperations(change.transaction.ops);
  });
  return {
    ...binding,
    destroy() {
      unsubscribe();
      binding.destroy();
    },
  };
}
