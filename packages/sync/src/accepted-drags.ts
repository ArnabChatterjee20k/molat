// A suggested drag that this user accepted while someone else took it back: accepting deletes the text where it was, taking
// back deletes it where it went, and both together leave nothing (#1317). LAYOUT.md describes what happens then.
import * as Y from "yjs";
import { acceptedCopies, DELETION_MARK, followSpan, INSERTION_MARK, type AcceptedCopy, type Doc, type Editor, type Mark, type Operation } from "@molat/engine";
import { markKey, markTypeOfKey, type MarkEncoding } from "./layout.ts";
import { readRecord, reviewMarksOf } from "./review-records.ts";

/** Accepted drags followed at once; past that, the oldest are forgotten. */
const maxDrags = 50;

export interface AcceptedDrags {
  afterLocal(before: Doc, ops: readonly Operation[]): void;
  afterRemote(before: Doc, ops: readonly Operation[], canWrite: boolean): void;
  destroy(): void;
}

export function acceptedDrags(ydoc: Y.Doc, editor: Partial<Pick<Editor, "putDragBack" | "takeDragOut">>, encoding: MarkEncoding): AcceptedDrags {
  const records = reviewMarksOf(ydoc);
  /** By suggestion: where the text is that this user's accepts kept, oldest first. */
  const kept = new Map<string, AcceptedCopy>();
  /** By suggestion: the Yjs client that put it back and how much it wrote, for what this user put back. */
  const back = new Map<string, { readonly client: number; readonly length: number }>();
  /** The suggestion a record's key is about. A drag that struck text with several marks goes by the first. */
  const suggestions = new Map<string, string>();
  // What the change being heard says of those, which is about what that change itself takes away or brings.
  let unstruck = new Set<string>();
  /** Whether the drag was made again, or else put back by someone else too. */
  let thereTwice = new Map<string, boolean>();

  const suggestionOf = ({ struck }: AcceptedCopy): string => String(struck[0]!.attrs?.suggestion);
  const keyOf = (mark: Mark): string => markKey(mark, encoding);
  /** The key of insertions with a drag's suggestion. A record under it that clears nothing names the letters someone put back. */
  const backKeyOf = ({ struck }: AcceptedCopy): string => keyOf({ type: INSERTION_MARK, attrs: struck[0]!.attrs ?? {} });
  const isDeleted = ([client, clock]: readonly number[]): boolean => clock! < Y.getState(ydoc.store, client!) && Y.getItem(ydoc.store, Y.createID(client!, clock!)).deleted;
  const remember = <T>(map: Map<string, T>, key: string, value: T, limit = maxDrags): void => {
    map.delete(key);
    map.set(key, value);
    if (map.size > limit) map.delete(map.keys().next().value!);
  };

  const hearRecords = (event: Y.YArrayEvent<unknown>, { local }: Y.Transaction): void => {
    if (kept.size === 0 && back.size === 0) return;
    for (const item of event.changes.added) {
      for (const value of item.content.getContent()) {
        const record = readRecord(value);
        const suggestion = record && suggestions.get(record.key);
        if (record === undefined || suggestion === undefined || record.runs.length === 0) continue;
        const isStrike = markTypeOfKey(record.key) === DELETION_MARK;
        // Only someone who hadn't heard of the accept writes about the text it deleted.
        const isUnaware = !local && isStrike && isDeleted(record.runs);
        if (record.value === null && isUnaware) unstruck.add(record.key);
        else if (record.value !== null && isStrike) {
          // Struck again, by whoever undid the accept or made the drag again: the text is there without this.
          kept.delete(suggestion);
          if (isUnaware) thereTwice.set(suggestion, true);
        } else if (record.value === null && !isStrike && !local) {
          kept.delete(suggestion);
          // Two put it back: the text of the lowest client stays, whoever hears of it first. Yjs puts theirs first, so the
          // lines the other's text split off go back into the ones before them.
          const mine = back.get(suggestion);
          if (mine && record.runs[0]! < mine.client && record.runs[2] === mine.length) thereTwice.set(suggestion, false);
        }
      }
    }
  };
  const forgetClaims = (): void => {
    unstruck = new Set();
    thereTwice = new Map();
  };
  records.observe(hearRecords);
  ydoc.on("afterTransaction", forgetClaims);

  const follow = (ops: readonly Operation[]): void => {
    for (const [suggestion, copy] of kept) {
      const span = followSpan(copy, ops);
      if (span) kept.set(suggestion, { ...copy, ...span });
      else kept.delete(suggestion);
    }
  };

  return {
    afterLocal(before, ops) {
      follow(ops);
      for (const copy of acceptedCopies(before, ops)) {
        const suggestion = suggestionOf(copy);
        remember(kept, suggestion, copy);
        for (const key of [...copy.struck.map(keyOf), backKeyOf(copy)]) remember(suggestions, key, suggestion, 4 * maxDrags);
      }
    },
    afterRemote(before, ops, canWrite) {
      const twice = [...thereTwice].filter(([suggestion]) => back.delete(suggestion));
      // Last first, so that what goes back before another in the same place is put before it.
      const undone = [...kept.values()].reverse().filter(({ struck }) => struck.every((mark) => unstruck.has(keyOf(mark))));
      forgetClaims();
      follow(ops);
      for (const [suggestion, isMadeAgain] of twice) if (canWrite) editor.takeDragOut?.(suggestion, isMadeAgain);
      for (const was of undone) {
        const suggestion = suggestionOf(was);
        const now = kept.get(suggestion);
        kept.delete(suggestion);
        if (!now || !canWrite) continue;
        // One Yjs transaction, so nobody hears of the text without who put it back.
        ydoc.transact(() => {
          const client = ydoc.clientID;
          const clock = Y.getState(ydoc.store, client);
          editor.putDragBack?.(suggestion, now, { doc: before, from: was.from, to: was.to });
          const length = Y.getState(ydoc.store, client) - clock;
          if (length === 0) return;
          records.push([{ key: backKeyOf(was), value: null, runs: [client, clock, length] }]);
          remember(back, suggestion, { client, length });
        });
      }
    },
    destroy() {
      records.unobserve(hearRecords);
      ydoc.off("afterTransaction", forgetClaims);
    },
  };
}
