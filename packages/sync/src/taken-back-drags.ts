// A suggested drag that this user took back while someone else accepted it (#1317). LAYOUT.md describes what happens then.
import * as Y from "yjs";
import { followDrag, INSERTION_MARK, takenBackDrags, type Doc, type Editor, type Operation, type TakenBackDrag } from "@molat/engine";
import { markKey, markTypeOfKey, type MarkEncoding } from "./layout.ts";
import { readRecord, reviewMarksOf } from "./review-records.ts";

/** Drags followed at once; past that, the oldest are forgotten. */
const maxDrags = 50;

export function takenBackDragsOf(ydoc: Y.Doc, editor: Partial<Pick<Editor, "bringBack">>, encoding: MarkEncoding) {
  const records = reviewMarksOf(ydoc);
  let drags: TakenBackDrag[] = [];
  /** The keys of insertions that the change being heard accepts, though all their text is deleted here already. */
  let accepted = new Set<string>();

  const areDeleted = (runs: readonly number[]): boolean => {
    for (let i = 0; i < runs.length; i += 3) {
      const [client, clock, length] = [runs[i]!, runs[i + 1]!, runs[i + 2]!];
      if (clock + length > Y.getState(ydoc.store, client)) return false;
      for (let at = clock; at < clock + length; ) {
        const item = Y.getItem(ydoc.store, Y.createID(client, at));
        if (!item.deleted) return false;
        at = item.id.clock + item.length;
      }
    }
    return runs.length > 0;
  };
  const hearRecords = (event: Y.YArrayEvent<unknown>, { local }: Y.Transaction): void => {
    accepted = new Set();
    if (local || drags.length === 0) return;
    const notLost = new Set<string>();
    for (const item of event.changes.added) {
      for (const value of item.content.getContent()) {
        const record = readRecord(value);
        if (!record || markTypeOfKey(record.key) !== INSERTION_MARK) continue;
        // One with a value is of an accept that was undone again. Letters that are still there are not lost.
        if (record.value === null && areDeleted(record.runs)) accepted.add(record.key);
        else notLost.add(record.key);
      }
    }
    for (const key of notLost) accepted.delete(key);
  };
  records.observe(hearRecords);

  return {
    afterLocal(before: Doc, ops: readonly Operation[]): void {
      drags = [...drags.flatMap((drag) => followDrag(drag, ops)), ...takenBackDrags(before, ops)].slice(-maxDrags);
    },
    afterRemote(ops: readonly Operation[], canWrite: boolean): void {
      const back = drags.filter(({ insertions }) => insertions.every((mark) => accepted.has(markKey(mark, encoding))));
      accepted = new Set();
      drags = drags.filter((drag) => !back.includes(drag)).flatMap((drag) => followDrag(drag, ops));
      if (canWrite && back.length > 0) editor.bringBack?.(back, ops);
    },
    destroy: () => records.unobserve(hearRecords),
  };
}
