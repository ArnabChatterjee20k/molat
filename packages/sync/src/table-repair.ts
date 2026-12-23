// When a bound editor repairs its tables: at once, or once what is still on its way has arrived.
import type * as Y from "yjs";
import { isTableCellType, type Block, type Doc, type Editor } from "@molat/engine";
import { blocksOf } from "./layout.ts";

/**
 * How long a repair waits for updates that seem to be on their way. They normally follow within moments;
 * one that never comes must not keep a cell's text out of reach.
 */
export const longestRepairWaitMs = 5_000;

export interface TableRepair {
  /** Repairs, unless updates are held back: then once they are applied. */
  afterLoad(): void;
  /** The same after a change, which can also have brought a cell before its column. */
  afterChange(): void;
  setCanWrite(canWrite: boolean): void;
  destroy(): void;
}

/** Whether Yjs holds updates back, because one they depend on has not arrived. */
const isHoldingUpdates = ({ store }: Y.Doc): boolean => store.pendingStructs !== null || store.pendingDs !== null;

/**
 * Whether a cell names a column this Y.Doc has never had. One that was deleted leaves its key behind, so a
 * table whose columns were all seen stays that way: it goes in `seen`, and isn't searched again until it changes.
 */
function namesUnseenColumn(ydoc: Y.Doc, doc: Doc, seen: WeakSet<Block>): boolean {
  const { _map: stored } = blocksOf(ydoc);
  const tables: Block[] = [];
  const lists = [doc.blocks];
  for (let list = lists.pop(); list !== undefined; list = lists.pop()) {
    for (const block of list) {
      if (block.type === "table") {
        if (seen.has(block)) continue;
        tables.push(block);
      }
      const column = isTableCellType(block.type) ? block.attrs?.column : undefined;
      if (typeof column === "string" && !stored.has(column)) return true;
      if (block.children) lists.push(block.children);
    }
  }
  for (const table of tables) seen.add(table);
  return false;
}

/** Has `editor` repair the tables of `ydoc`, which it is bound to, while `canWrite` says this client may change them. */
export function tableRepair(ydoc: Y.Doc, editor: Partial<Pick<Editor, "doc" | "repairTables">>, canWriteAtFirst: boolean): TableRepair {
  let canWrite = canWriteAtFirst;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let wasHolding = false;
  const seen = new WeakSet<Block>();
  const stopWaiting = (): void => {
    if (waiting === undefined) return;
    clearTimeout(waiting);
    waiting = undefined;
    ydoc.off("afterTransaction", onTransaction);
  };
  const repair = (): void => {
    stopWaiting();
    if (canWrite) editor.repairTables?.();
  };
  const repairOrWait = (isIncomplete: boolean): void => {
    if (!isIncomplete) return repair();
    if (waiting !== undefined || !canWrite) return;
    waiting = setTimeout(repair, longestRepairWaitMs);
    wasHolding = isHoldingUpdates(ydoc);
    ydoc.on("afterTransaction", onTransaction);
  };
  const afterChange = (): void => repairOrWait(isHoldingUpdates(ydoc) || (editor.doc !== undefined && namesUnseenColumn(ydoc, editor.doc, seen)));
  // What was held back can be applied without a change for the editor, or with one of text alone.
  function onTransaction(): void {
    const isHolding = isHoldingUpdates(ydoc);
    if (wasHolding && !isHolding) afterChange();
    wasHolding = isHolding;
  }
  return {
    afterLoad: () => repairOrWait(isHoldingUpdates(ydoc)),
    afterChange,
    setCanWrite(value) {
      // Hosts say so again on every change of their connection, which must not end a wait.
      if (value === canWrite) return;
      canWrite = value;
      if (canWrite) repairOrWait(isHoldingUpdates(ydoc));
      else stopWaiting();
    },
    destroy: stopWaiting,
  };
}
