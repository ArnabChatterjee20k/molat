// Where formatting ends in a shared text. Yjs stores it as markers between characters: a value holds
// until the next marker for its key. An edit often leaves the end of its range to a marker that was
// there already, or puts an old value back just before one. If someone else's edit deletes that
// marker at the same time, the value runs on over text neither of them touched, into the next
// paragraph (#788). So every edit writes the markers its result depends on itself. See LAYOUT.md.
import * as Y from "yjs";
import { isSameJson } from "./peer-json.ts";
import type { DeltaOp } from "./segments.ts";

/** A place an edit touched, counted in the text after it, and the keys it formatted up to there. */
interface Edge {
  readonly at: number;
  readonly isCut: boolean;
  readonly keys: ReadonlySet<string>;
}

const noKeys: ReadonlySet<string> = new Set();

function edgesOf(delta: readonly DeltaOp[]): Edge[] {
  const edges: Edge[] = [];
  let at = 0;
  for (const op of delta) {
    if ("delete" in op) {
      edges.push({ at, isCut: true, keys: noKeys });
      continue;
    }
    const isInsert = "insert" in op;
    const length = !isInsert ? op.retain : typeof op.insert === "string" ? op.insert.length : 1;
    const isFormat = !isInsert && op.attributes !== undefined;
    if (isInsert || isFormat) edges.push({ at, isCut: false, keys: noKeys }, { at: at + length, isCut: false, keys: isFormat ? new Set(Object.keys(op.attributes!)) : noKeys });
    at += length;
  }
  return edges;
}

/**
 * Whether an edit that wrote `written` Yjs clocks can have changed where formatting ends. False for
 * plain typing, and for deletes in a text without formatting, which then need no walk of the text.
 */
export function mayMoveFormatEnds(text: Y.Text, delta: readonly DeltaOp[], written: number): boolean {
  let inserted = 0;
  let isOnlyInserts = true;
  for (const op of delta) {
    if ("insert" in op) inserted += typeof op.insert === "string" ? op.insert.length : 1;
    else if ("delete" in op || op.attributes !== undefined) isOnlyInserts = false;
  }
  return isOnlyInserts ? written > inserted : text._hasFormatting;
}

const isContent = (item: Y.Item): boolean => item.countable && !item.deleted;
const valueOf = (marker: Y.Item): unknown => (marker.content as Y.ContentFormat).value;

/**
 * Ends the formatting an edit wrote or cut with markers of its own. `delta` is the edit as applied to
 * `text` in this transaction, and `clockBefore` this client's clock before it. Nothing changes in
 * how the text reads. One walk of the text.
 */
export function ownFormatEnds(transaction: Y.Transaction, text: Y.Text, delta: readonly DeltaOp[], clockBefore: number): void {
  const { store, clientID } = transaction.doc;
  const edges = edgesOf(delta);
  if (edges.length === 0) return;
  const isOwn = ({ id }: Y.Item): boolean => id.client === clientID && id.clock >= clockBefore;
  const write = (left: Y.Item | null, key: string, value: unknown): void => {
    const right = left === null ? text._start : left.right;
    new Y.Item(Y.createID(clientID, Y.getState(store, clientID)), left, left?.lastId ?? null, right, right?.id ?? null, text, null, new Y.ContentFormat(key, value as object)).integrate(transaction, 0);
  };

  /** The value each key has at the walk's place. */
  const values = new Map<string, unknown>();
  /** Keys whose value here was written by this edit: it also has to end with a marker of this edit's. */
  const open = new Set<string>();
  let next = 0;
  let at = 0;
  let last: Y.Item | null = null;
  let item = text._start;
  for (;;) {
    // The gap after `last`: everything up to the next character.
    const isEdge = edges[next]?.at === at;
    // Someone else can be deleting text up to the same marker, so where text went every marker counts.
    let isCut = false;
    const keys = new Set<string>();
    for (; edges[next]?.at === at; next++) {
      isCut ||= edges[next]!.isCut;
      for (const key of edges[next]!.keys) keys.add(key);
    }
    const markers = new Map<string, Y.Item[]>();
    /** Keys with a deleted marker behind their last one here. Only this edit's deletions still say their key. */
    const deletedLast = new Set<string>();
    let end = last;
    for (; item !== null && !isContent(item); item = item.right) {
      end = item;
      if (!(item.content instanceof Y.ContentFormat)) continue;
      const { key } = item.content;
      if (isCut || (isEdge && !item.deleted && isOwn(item))) keys.add(key);
      if (item.deleted) {
        deletedLast.add(key);
        continue;
      }
      deletedLast.delete(key);
      const found = markers.get(key);
      if (found === undefined) markers.set(key, [item]);
      else found.push(item);
    }
    if (item === null) for (const key of open) keys.add(key);
    else if (open.size > 0) {
      for (const [key, found] of markers) if (open.has(key) && found.some((marker) => !isSameJson(valueOf(marker), values.get(key)))) keys.add(key);
    }

    for (const key of keys) {
      open.delete(key);
      const found = markers.get(key) ?? [];
      const final = found.at(-1);
      const value = item === null ? null : final === undefined ? (values.get(key) ?? null) : valueOf(final);
      const own = found.findLast((marker) => isOwn(marker) && isSameJson(valueOf(marker), value));
      if (value === null) {
        // One marker is enough: the last, or an older value kept between two of them would hold. An
        // older one goes: Yjs would keep the last of them, whoever wrote it.
        if (own === undefined) write(last, key, null);
        for (const marker of found) if (marker !== own && (!isCut || isOwn(marker))) marker.delete(transaction);
      } else if (final === undefined || isOwn(final)) {
        // The value goes on from here because this edit says so. It says so behind a marker it deleted: someone else
        // can have ended an earlier value just before that one, counting on it (#931).
        const isLast = final !== undefined && !deletedLast.has(key);
        if (!isLast) write(end, key, value);
        for (const marker of found) if (isOwn(marker) && !(isLast && marker === final)) marker.delete(transaction);
        open.add(key);
      } else {
        // Another value starts here, which this edit leaves alone. What comes before it ends first.
        for (const marker of found) if (marker !== final && (!isCut || isOwn(marker))) marker.delete(transaction);
        write(last, key, null);
      }
    }
    for (const [key, found] of markers) values.set(key, valueOf(found.at(-1)!));
    if (item === null || (next >= edges.length && open.size === 0)) return;
    // On to the next place that matters: the end of this item, or an edge inside it.
    const edge = edges[next];
    if (edge !== undefined && edge.at < at + item.length) Y.getItemCleanStart(transaction, Y.createID(item.id.client, item.id.clock + edge.at - at));
    at += item.length;
    last = item;
    item = item.right;
  }
}
