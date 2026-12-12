// micromark applies batched edits to its event list with EditMap.consume, which copies the whole
// list on every call. Containers that close mid-document (setext headings, a list item that opens a
// list) call it once per line, so parsing became quadratic: 32 KB of `a\n=\n` took 20 s.
//
// This replaces consume with one that splices each edit in place, from the last edit back. Edits
// sit near the end of the list, so each call costs the size of its edits and the short tail after
// them, not the whole list. The result is the same list (checked against the original in
// test/linear-edits.test.ts). The readers call useLinearEdits() before each parse rather than
// patching on import, so a bundler that drops side-effect imports (sideEffects: false) can't skip it.
import { EditMap } from "micromark-util-edit-map";
import { splice } from "micromark-util-chunked";

type Edit = [at: number, remove: number, add: unknown[]];

interface EditMapState {
  map: Edit[];
  index: Map<number, Edit>;
}

/** micromark's own consume, kept so the tests can compare the two. */
export const micromarkConsume: (this: EditMap, events: unknown[]) => void = EditMap.prototype.consume as never;

/** Applies the edits to `events` in place, last edit first. */
export function consumeInPlace(this: EditMap, events: unknown[]): void {
  const state = this as unknown as EditMapState;
  state.map.sort((a, b) => a[0] - b[0]);
  for (let i = state.map.length - 1; i >= 0; i--) {
    const [at, remove, add] = state.map[i]!;
    splice(events, at, remove, add);
  }
  state.map.length = 0;
  state.index.clear();
}

/** Installs consumeInPlace on micromark's EditMap (a single module shared by all of micromark). */
export function useLinearEdits(): void {
  if (EditMap.prototype.consume !== (consumeInPlace as never)) EditMap.prototype.consume = consumeInPlace as never;
}
