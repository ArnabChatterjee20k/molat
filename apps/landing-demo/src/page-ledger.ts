// Everything that happens to the documents on this page, from every live piece, in the order it happened.
import type { Editor } from "@molat/engine";
import { TransactionLog } from "./transaction-log.ts";

export const pageLedger = new TransactionLog();

/** Records an editor's transactions, its visitor's and everyone else's, for as long as the editor is used. */
export function recordInLedger(editor: Editor): void {
  editor.subscribe((change) => pageLedger.add(change));
}
