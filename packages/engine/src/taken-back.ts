// A suggested drag that this user took back while someone else accepted it: the one deletes the text where it went, the other
// where it was, and both together leave nothing (#1317). These find what of the accept to take back, so the text stays.
import { replay } from "./commands.ts";
import { actorKey } from "./history.ts";
import { inlineLength } from "./inline.ts";
import type { Actor, BlockId, Doc, Mark } from "./model.ts";
import type { Operation, Result } from "./operation.ts";
import { ok } from "./result.ts";
import { DELETION_MARK, INSERTION_MARK, type TextRange } from "./review.ts";
import { mapPoint } from "./selection.ts";
import type { AppliedTransaction, EditorState } from "./state.ts";

/** A drag that isn't suggested anymore, because this user kept its text where it was. */
export interface TakenBackDrag {
  /** The marks its text had where it went. */
  readonly insertions: readonly Mark[];
  /** Where its text is, that was struck. */
  readonly ranges: readonly TextRange[];
  /** The lines that were to be joined or removed with it. */
  readonly lines: readonly BlockId[];
}

const repairActor: Actor = { kind: "system", id: "suggestion-repair" };

/**
 * The drags in `before` whose text `ops` keep where it was. A suggested deletion is a drag when each of its lines reads the
 * same as text suggested as new: the two places have different suggestion ids, so only the letters tell that they belong together.
 */
export function takenBackDrags(before: Doc, ops: readonly Operation[]): TakenBackDrag[] {
  const cleared = new Set<unknown>();
  for (const op of ops) if (op.type === "remove_mark" && op.markType === DELETION_MARK) for (const { mark } of op.removed ?? []) cleared.add(mark.attrs?.suggestion);
  if (cleared.size === 0) return [];
  const drags = new Map<unknown, { readonly pieces: (TextRange & { letters: string })[]; readonly lines: BlockId[] }>();
  /** The marks of the suggested new texts, by what they read. A new line's own text has none. */
  const inserted = new Map<string, (Mark | null)[]>();
  const dragOf = (id: unknown) => drags.get(id) ?? drags.set(id, { pieces: [], lines: [] }).get(id)!;
  const pending = before.blocks.map((block) => ({ block, isNew: false, removedBy: undefined as unknown })).reverse();
  while (pending.length > 0) {
    const { block, ...around } = pending.pop()!;
    const { kind, suggestion } = block.suggestion ?? {};
    const isNew = around.isNew || kind === "insert";
    const removedBy = kind === "remove" ? suggestion : around.removedBy;
    if ((kind === "remove" || kind === "join") && cleared.has(suggestion)) dragOf(suggestion).lines.push(block.id);
    for (const child of [...(block.children ?? [])].reverse()) pending.push({ block: child, isNew, removedBy });
    let offset = 0;
    let last: { readonly struck: unknown; readonly added: Mark | null; from: number; letters: string } | undefined;
    const close = (): void => {
      if (last?.struck !== undefined && cleared.has(last.struck)) dragOf(last.struck).pieces.push({ blockId: block.id, from: last.from, to: offset, letters: last.letters });
      else if (last && (isNew || last.added)) inserted.set(last.letters, [...(inserted.get(last.letters) ?? []), last.added]);
    };
    for (const inline of block.content ?? []) {
      const markOf = (type: string): Mark | undefined => inline.marks?.find((mark) => mark.type === type);
      const [struck, added] = [markOf(DELETION_MARK)?.attrs?.suggestion ?? removedBy, markOf(INSERTION_MARK) ?? null];
      if (!last || last.struck !== struck || last.added?.attrs?.suggestion !== added?.attrs?.suggestion) {
        close();
        last = { struck, added, from: offset, letters: "" };
      }
      last.letters += "text" in inline ? inline.text : "\ufffc";
      offset += inlineLength(inline);
    }
    close();
  }
  return [...drags.values()].flatMap(({ pieces, lines }) => {
    const copies = pieces.map(({ letters }) => inserted.get(letters)?.shift());
    const insertions = copies.filter((mark) => !!mark);
    if (insertions.length === 0 || copies.includes(undefined)) return [];
    return followDrag({ insertions, ranges: pieces.map(({ blockId, from, to }) => ({ blockId, from, to })), lines }, ops);
  });
}

/** A drag's places after `ops`: none when all its text is gone. */
export function followDrag(drag: TakenBackDrag, ops: readonly Operation[]): [TakenBackDrag] | [] {
  let ranges = drag.ranges;
  for (const op of ops) ranges = ranges.flatMap((range) => followRange(range, op));
  return ranges.length > 0 ? [{ ...drag, ranges }] : [];
}

function followRange({ blockId, from, to }: TextRange, op: Operation): TextRange[] {
  const start = mapPoint({ blockId, offset: from }, { op }, 1);
  const end = mapPoint({ blockId, offset: to }, { op }, -1);
  return start && end && start.blockId === end.blockId && start.offset < end.offset ? [{ blockId: start.blockId, from: start.offset, to: end.offset }] : [];
}

/**
 * Brings back what `ops`, the change just applied, took out of the text and lines of drags. Nothing else in it is taken back, and
 * no text goes: it undoes removals only, each of them all within a drag. One transaction for each run of them.
 */
export function bringBack(state: EditorState, drags: readonly TakenBackDrag[], ops: readonly Operation[]): Result<AppliedTransaction[]> {
  const start = state.history.length - ops.length;
  const steps: { start: number; end: number }[] = [];
  let ranges = drags.flatMap((drag) => drag.ranges);
  const lines = new Set(drags.flatMap((drag) => drag.lines));
  for (const [i, op] of ops.entries()) {
    const isOfDrag =
      op.type === "remove_inline" ? ranges.some(({ blockId, from, to }) => blockId === op.blockId && from <= op.offset && op.offset + op.length <= to)
      : (op.type === "merge_block" || op.type === "remove_block") && lines.has(op.blockId);
    if (isOfDrag && steps.at(-1)?.end === start + i) steps.at(-1)!.end++;
    else if (isOfDrag) steps.push({ start: start + i, end: start + i + 1 });
    ranges = ranges.flatMap((range) => followRange(range, op));
  }
  const results: AppliedTransaction[] = [];
  for (const step of steps.reverse()) {
    const { history } = state;
    const actors = new Map(history.actors).set(actorKey(repairActor), { undo: [{ ...step, selection: state.selection, time: 0 }], redo: [] });
    const undone = replay({ ...state, history: { ...history, actors } }, repairActor, "undo", {});
    if (!undone.ok) return undone;
    const after = new Map(undone.value.state.history.actors);
    after.delete(actorKey(repairActor));
    state = { ...undone.value.state, history: { ...undone.value.state.history, actors: after } };
    results.push({ ...undone.value, state });
  }
  return ok(results);
}
