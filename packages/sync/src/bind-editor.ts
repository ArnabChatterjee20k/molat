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
 * Binds a Y.Doc to an editor, whose Doc must equal `readDoc(ydoc)` at this moment. The editor's
 * changes are written to the Y.Doc; every other change to the Y.Doc goes to `editor.applyRemote`.
 */
export function bindEditor(ydoc: Y.Doc, editor: Pick<Editor, "applyRemote" | "subscribe">, options: EditorBindingOptions = {}): YDocBinding {
  const { onRemoteRefused, ...bindingOptions } = options;
  // The remote transaction being applied; its change is skipped, but changes listeners make in reply are written.
  let applyingRemote: Transaction | null = null;
  const binding = bindYDoc(ydoc, {
    ...bindingOptions,
    onRemoteTransaction: (transaction) => {
      applyingRemote = transaction;
      let result;
      try {
        result = editor.applyRemote(transaction);
      } finally {
        applyingRemote = null;
      }
      if (result.ok) return;
      if (!onRemoteRefused) throw new Error(`The editor refused a remote transaction (${result.error.code}): ${result.error.message}`);
      onRemoteRefused(result.error, transaction);
    },
  });
  const unsubscribe = editor.subscribe((change) => {
    if (change.docChanged && change.actor !== applyingRemote?.actor) binding.applyOperations(change.transaction.ops);
  });
  return {
    ...binding,
    destroy() {
      unsubscribe();
      binding.destroy();
    },
  };
}
