// Several edits of one block's text, worked out together and written as one delta. Written one by one,
// each would walk the shared text and take the block's segment apart again (#776).
import { isHighSurrogate, isLowSurrogate, isSameJson } from "./peer-json.ts";
import { isReviewKey } from "./review-records.ts";
import { isPlainRetain, sameAttributes, withAttributes, type Attributes, type DeltaOp, type Segment } from "./segments.ts";

/** Text or an atom, as the edits so far leave it. */
interface Content {
  /** Whether an edit inserted it. Otherwise it is stored already. */
  readonly isNew: boolean;
  readonly insert: string | object;
  readonly size: number;
  readonly attributes: Attributes;
  /** What stored content has in the shared text now, before the edits. */
  readonly stored: Attributes;
  /** The formatting the edits changed on stored content (null: removed). */
  readonly changes: Attributes;
}

/** A stretch of the text. Only content counts in offsets. */
type Part = Content | EndMarker | Deleted;

interface EndMarker {
  readonly kind: "end";
  /** The block whose text starts here (see joined-text.ts). */
  readonly block?: string;
  /** Set when another block's text is shown here (see line-places.ts). */
  readonly holds?: object;
}

/** Stored text to delete, with the formatting it has. */
interface Deleted {
  readonly kind: "deleted";
  readonly size: number;
  readonly stored: Attributes;
}

const noChanges: Attributes = {};
const isContent = (part: Part): part is Content => !("kind" in part);
const sizeOf = (part: Part): number => (isContent(part) ? part.size : 0);
const lengthOf = (insert: string | object): number => (typeof insert === "string" ? insert.length : 1);

/**
 * A block's text with edits made to it that are not written yet. Every edit returns false, and changes
 * nothing, when it has to be written on its own: its offsets are outside the text, or it cuts a surrogate
 * pair, which has effects of its own (see `splitItem` in segments.ts).
 */
export class ComposedEdit {
  // The parts before the place of the last edit, and those after it, nearest last: an edit near the
  // last one moves few parts, however long the text is.
  readonly #before: Part[] = [];
  readonly #after: Part[];
  /** The offset of that place. */
  #place = 0;
  /** Length of the text. */
  #length: number;

  constructor(segment: Segment) {
    this.#after = segment.units
      .map((unit): Part => {
        if (unit.kind === "end") return unit;
        const insert = unit.kind === "text" ? unit.text : unit.embed;
        return { isNew: false, insert, size: lengthOf(insert), attributes: unit.attributes, stored: unit.attributes, changes: noChanges };
      })
      .reverse();
    this.#length = segment.length;
  }

  insert(offset: number, content: readonly { readonly insert: string | object; readonly attributes?: Attributes }[]): boolean {
    // Half a pair can still join its other half (see `settleSurrogates` in binding.ts).
    if (content.some(({ insert }) => typeof insert === "string" && (isLowSurrogate(insert.charCodeAt(0)) || isHighSurrogate(insert.charCodeAt(insert.length - 1))))) return false;
    if (!this.#canCut(offset)) return false;
    this.#cut(offset);
    this.#passDeleted(content[0]?.attributes ?? noChanges);
    for (const { insert, attributes } of content) {
      const size = lengthOf(insert);
      this.#before.push({ isNew: true, insert, size, attributes: withAttributes({}, attributes), stored: noChanges, changes: noChanges });
      this.#place += size;
      this.#length += size;
    }
    return true;
  }

  remove(offset: number, length: number): boolean {
    if (length < 0 || !this.#canCut(offset + length) || !this.#canCut(offset)) return false;
    this.#cut(offset + length);
    this.#cut(offset);
    const deleted: (Deleted | EndMarker)[] = [];
    for (let left = length; left > 0; ) {
      const part = this.#after.pop()!;
      left -= sizeOf(part);
      if (isContent(part) && part.isNew) continue;
      if ("kind" in part && part.kind === "end" && (part.block !== undefined || part.holds !== undefined)) {
        // It says whose text follows, and can outlive that text (see `removeText` in binding.ts).
        deleted.push(part);
        continue;
      }
      const previous = deleted.at(-1);
      const last = previous?.kind === "deleted" ? previous : undefined;
      // An end marker's formatting is never read, so it goes with the text before it.
      const stored = "kind" in part && part.kind === "end" ? (last?.stored ?? noChanges) : part.stored;
      const size = "kind" in part && part.kind === "end" ? 1 : part.size;
      if (last !== undefined && sameAttributes(last.stored, stored)) deleted[deleted.length - 1] = { ...last, size: last.size + size };
      else deleted.push({ kind: "deleted", size, stored });
    }
    // One by one: a paragraph can have more runs than a call takes arguments.
    for (const part of deleted.reverse()) this.#after.push(part);
    this.#length -= length;
    return true;
  }

  /** Changes the attributes of the content from `from` to `to` as `changesOf` says for the ones it has (null removes a key). */
  format(from: number, to: number, changesOf: (attributes: Attributes) => Attributes): boolean {
    if (from > to || !this.#canCut(to) || !this.#canCut(from)) return false;
    this.#cut(to);
    this.#cut(from);
    while (this.#place < to) {
      const part = this.#after.at(-1)!;
      if (isContent(part)) {
        const changes = changesOf(part.attributes);
        if (Object.keys(changes).length > 0) {
          this.#after[this.#after.length - 1] = { ...part, attributes: withAttributes(part.attributes, changes), changes: { ...part.changes, ...changes } };
        }
      }
      this.#pass();
    }
    return true;
  }

  /** The delta that writes the edits, from right after the block's boundary. */
  delta(): DeltaOp[] {
    while (this.#after.length > 0) this.#pass();
    const delta: DeltaOp[] = [];
    let previous: Part | undefined;
    for (const part of this.#before) {
      const op = deltaOf(part);
      const last = delta.at(-1);
      if (last !== undefined && "delete" in last && "delete" in op) delta[delta.length - 1] = { delete: last.delete + op.delete };
      else if (last !== undefined && isPlainRetain(last) && isPlainRetain(op)) delta[delta.length - 1] = { retain: last.retain + op.retain };
      else if (last !== undefined && "retain" in last && "retain" in op && isOneRun(previous, part)) delta[delta.length - 1] = { ...last, retain: last.retain + op.retain };
      else delta.push(op);
      previous = part;
    }
    while (delta.length > 0 && isPlainRetain(delta.at(-1)!)) delta.pop();
    return delta;
  }

  /** Whether an offset is in the text, and not between the halves of a surrogate pair. */
  #canCut(offset: number): boolean {
    if (!Number.isInteger(offset) || offset < 0 || offset > this.#length) return false;
    this.#moveTo(offset);
    const inside = offset - this.#place;
    const next = this.#after.at(-1);
    if (inside === 0 || next === undefined || !isContent(next) || typeof next.insert !== "string") return true;
    return !(isHighSurrogate(next.insert.charCodeAt(inside - 1)) && isLowSurrogate(next.insert.charCodeAt(inside)));
  }

  /** Makes `offset` the place: right after the content that ends there. Cuts the text it is inside. */
  #cut(offset: number): void {
    this.#moveTo(offset);
    const size = offset - this.#place;
    if (size === 0) return;
    const part = this.#after.pop() as Content;
    const text = part.insert as string;
    this.#before.push({ ...part, insert: text.slice(0, size), size });
    this.#after.push({ ...part, insert: text.slice(size), size: part.size - size });
    this.#place = offset;
  }

  /** Moves to right after the content that ends at `offset`, or else before the text it is inside. */
  #moveTo(offset: number): void {
    while (this.#before.length > 0 && this.#place >= offset) {
      const part = this.#before.pop()!;
      this.#place -= sizeOf(part);
      this.#after.push(part);
    }
    while (this.#place < offset && this.#place + sizeOf(this.#after.at(-1)!) <= offset) this.#pass();
  }

  /**
   * Moves past the text deleted at the place, up to where its formatting changes to something that text
   * with `attributes` doesn't have. Yjs puts an insert there too. Past the change, the insert would have
   * to state the formatting after it again, over what someone else makes of it at the same time.
   */
  #passDeleted(attributes: Attributes): void {
    let left = noChanges;
    for (let i = this.#before.length - 1; i >= 0; i--) {
      const part = this.#before[i]!;
      if ("kind" in part && part.kind === "end") continue;
      left = isContent(part) ? part.attributes : part.stored;
      break;
    }
    for (let next = this.#after.at(-1); next !== undefined && !isContent(next) && next.kind === "deleted"; next = this.#after.at(-1)) {
      const { stored } = next;
      const isPassable = (key: string): boolean => isReviewKey(key) || isSameJson(stored[key] ?? null, left[key] ?? null) || isSameJson(stored[key] ?? null, attributes[key] ?? null);
      if (![...Object.keys(stored), ...Object.keys(left)].every(isPassable)) return;
      this.#pass();
      left = stored;
    }
  }

  /** Moves past the next part. */
  #pass(): void {
    const part = this.#after.pop()!;
    this.#place += sizeOf(part);
    this.#before.push(part);
  }
}

/**
 * Whether two neighbouring parts are one stored run that an edit cut, with the same formatting to write.
 * Other runs are formatted one by one, as an edit on its own does: each then has markers of its own,
 * which hold when someone else's edit crosses one of them.
 */
function isOneRun(a: Part | undefined, b: Part): boolean {
  return a !== undefined && isContent(a) && isContent(b) && typeof a.insert === "string" && typeof b.insert === "string" && a.changes !== noChanges && b.changes !== noChanges && sameAttributes(a.changes, b.changes) && sameAttributes(a.attributes, b.attributes);
}

function deltaOf(part: Part): DeltaOp {
  if (!isContent(part)) return part.kind === "end" ? { retain: 1 } : { delete: part.size };
  if (part.isNew) return { insert: part.insert, attributes: part.attributes };
  return part.changes === noChanges ? { retain: part.size } : { retain: part.size, attributes: part.changes };
}
