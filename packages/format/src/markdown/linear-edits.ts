// micromark applies batched edits to its event list with EditMap.consume, which copies the whole
// list on every call. Containers that close mid-document (setext headings, a list item that opens a
// list) call it once per line, so parsing was quadratic: 32 KB of `a\n=\n` took 20 s.
//
// withLinearEdits(parse) swaps in a consume that splices each edit in place, last edit first, runs
// the parse, and puts micromark's own consume back in `finally`. Parsing is synchronous, so no other
// micromark user in the process ever sees the swap. Edits sit near the end of the list, so each call
// costs the size of its edits and the short tail after them. The result equals micromark's for every
// edit list, overlapping ones included (test/linear-edits.test.ts).
//
// It reaches into EditMap's private `map` and `index`. The versions are pinned exactly in
// package.json; if a release changes their shape, the swap is skipped (micromark's consume runs,
// correct but slow) and `linearEditsUnavailable` says so.
import { EditMap } from "micromark-util-edit-map";
import { splice } from "micromark-util-chunked";

type Edit = [at: number, remove: number, add: unknown[]];

interface EditMapState {
  map: Edit[];
  index: Map<number, Edit>;
}

/** micromark's own consume. */
export const micromarkConsume: (this: EditMap, events: unknown[]) => void = EditMap.prototype.consume as never;

/**
 * Applies the edits to `events` in place, last edit first. Like micromark's consume, an edit never
 * removes past the index of the next edit, so overlapping edits give the same result.
 */
export function consumeInPlace(this: EditMap, events: unknown[]): void {
  const state = this as unknown as EditMapState;
  if (!Array.isArray(state.map) || !(state.index instanceof Map)) {
    micromarkConsume.call(this, events);
    return;
  }
  state.map.sort((a, b) => a[0] - b[0]);
  if (tailsCostMoreThanRebuild(state.map, events.length)) {
    rebuildInPlace(state.map, events);
    state.map.length = 0;
    state.index.clear();
    return;
  }
  let next = Number.POSITIVE_INFINITY;
  for (let i = state.map.length - 1; i >= 0; i--) {
    const [at, remove, add] = state.map[i]!;
    splice(events, at, Math.max(0, Math.min(remove, next - at, events.length - at)), add);
    next = at;
  }
  state.map.length = 0;
  state.index.clear();
}

/**
 * Whether splicing the edits one by one would move more events (each splice shifts the events
 * after it) than copying the whole list once. Edits spread through a long list, such as one hard
 * break per line of a paragraph, would otherwise cost the list length times the edit count.
 */
function tailsCostMoreThanRebuild(map: readonly Edit[], length: number): boolean {
  let moved = 0;
  for (const [at] of map) {
    moved += Math.max(0, length - at);
    if (moved > length) return true;
  }
  return false;
}

/** Applies sorted edits in one pass over `events`, with the same clamping as the splice loop. */
function rebuildInPlace(map: readonly Edit[], events: unknown[]): void {
  const out: unknown[] = [];
  let from = 0;
  for (let i = 0; i < map.length; i++) {
    const [at, remove, add] = map[i]!;
    const next = i + 1 < map.length ? map[i + 1]![0] : Number.POSITIVE_INFINITY;
    for (; from < at && from < events.length; from++) out.push(events[from]);
    for (const event of add) out.push(event);
    from = Math.max(from, Math.min(at + Math.max(0, Math.min(remove, next - at, events.length - at)), events.length));
  }
  for (; from < events.length; from++) out.push(events[from]);
  events.length = 0;
  for (const event of out) events.push(event);
}

/** Whether EditMap still has the private fields consumeInPlace relies on. */
function hasExpectedShape(): boolean {
  const probe = new EditMap() as unknown as Partial<EditMapState>;
  return Array.isArray(probe.map) && probe.index instanceof Map && typeof EditMap.prototype.consume === "function";
}

/** Set when EditMap's shape changed: parsing still works, at micromark's own (quadratic) speed. */
export const linearEditsUnavailable: string | undefined = hasExpectedShape()
  ? undefined
  : "micromark-util-edit-map no longer has the fields @molat/format expects; Markdown parsing falls back to micromark's slower consume.";

if (linearEditsUnavailable) console.warn(`@molat/format: ${linearEditsUnavailable}`);

/** Runs `parse` with consumeInPlace installed on micromark's EditMap, and restores the original after. */
export function withLinearEdits<T>(parse: () => T): T {
  if (linearEditsUnavailable || EditMap.prototype.consume === (consumeInPlace as never)) return parse();
  const original = EditMap.prototype.consume;
  EditMap.prototype.consume = consumeInPlace as never;
  try {
    return parse();
  } finally {
    EditMap.prototype.consume = original;
  }
}
