// Whether an update names content the document already has, and says it is something else, or somewhere else.
//
// Yjs trusts that a client never uses an id twice: it skips what it already knows without looking. Content under a used id
// would then be confirmed and never be in the document. It happens when a client id is used in two places at once.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { isSameValue } from "./restore.ts";

type Structs = ReturnType<typeof Y.decodeUpdate>["structs"];

/**
 * `update` as Yjs can apply it. An item may be partly known, with the known part removed for good: an editor that typed on
 * in a block someone else removed, and sends all of it again, sends one. Yjs takes it when the block is gone, and throws
 * when what the item belongs to is still there. So then only what is new to the document is left in the update.
 */
export function applicableTo(doc: Y.Doc, update: Uint8Array, structs: Structs): Uint8Array {
  const continuesRemoved = structs.some((struct) => {
    if (!(struct instanceof Y.Item)) return false;
    const { client, clock } = struct.id;
    const end = Y.getState(doc.store, client);
    return clock < end && end < clock + struct.length && !(doc.store.clients.get(client)!.at(-1) instanceof Y.Item);
  });
  return continuesRemoved ? Y.diffUpdate(update, Y.encodeStateVector(doc)) : update;
}

/**
 * True only when it is certain: whatever can't be compared passes. Of content deleted on either side, that is all but its
 * place. The update has passed `isStorable`, so its values are shallow enough to compare. Linear in the update, plus a
 * log factor.
 */
export function isConflicting(doc: Y.Doc, structs: Structs): boolean {
  return isConflictingWith(doc.store.clients, structs);
}

/** The same, against structs per client, in order and without gaps (a `Skip` is one). */
export function isConflictingWith(knownStructs: ReadonlyMap<number, Structs>, structs: Structs): boolean {
  for (const struct of structs) {
    if (!(struct instanceof Y.Item)) continue;
    const known = knownStructs.get(struct.id.client);
    if (known === undefined) continue;
    const last = known[known.length - 1]!;
    const end = Math.min(struct.id.clock + struct.length, last.id.clock + last.length);
    if (struct.id.clock >= end) continue;
    for (let index = Y.findIndexSS(known as (Y.Item | Y.GC)[], struct.id.clock); index < known.length; index++) {
      const stored = known[index]!;
      if (stored.id.clock >= end) break;
      if (!(stored instanceof Y.Item)) continue;
      const from = Math.max(stored.id.clock, struct.id.clock);
      if (!isSamePlace(stored, struct, from)) return true;
      // Content its own client deleted arrives as `ContentDeleted`; only applying it marks the item as deleted.
      if (stored.deleted || struct.deleted || struct.content instanceof Y.ContentDeleted) continue;
      const to = Math.min(stored.id.clock + stored.length, end);
      if (!isSameContent(stored.content, from - stored.id.clock, struct.content, from - struct.id.clock, to - from)) return true;
    }
  }
  return false;
}

/** Whether two items put what they have at `clock` between the same neighbours: these never change, also when Yjs splits an item. */
function isSamePlace(a: Y.Item, b: Y.Item, clock: number): boolean {
  if (!Y.compareIDs(a.rightOrigin, b.rightOrigin)) return false;
  // Inside an item, what comes before is the item itself.
  const [left, right] = [a, b].map((item) => (item.id.clock === clock ? item.origin : Y.createID(item.id.client, clock - 1)));
  return Y.compareIDs(left!, right!);
}

/** Whether `length` units of `a` from `aFrom` are those of `b` from `bFrom`. */
function isSameContent(a: Y.Item["content"], aFrom: number, b: Y.Item["content"], bFrom: number, length: number): boolean {
  if (a instanceof Y.ContentString && b instanceof Y.ContentString) return isSameText(a.str, aFrom, b.str, bFrom, length);
  if (isValues(a) && isValues(b)) {
    for (let i = 0; i < length; i++) if (!isSameOnceWritten(a.arr[aFrom + i], b.arr[bFrom + i], throughAny)) return false;
    return true;
  }
  if (a.constructor !== b.constructor) return false;
  if (a instanceof Y.ContentFormat && b instanceof Y.ContentFormat) return a.key.length === b.key.length && isSameText(a.key, 0, b.key, 0, a.key.length) && isSameOnceWritten(a.value, b.value, throughJson);
  if (a instanceof Y.ContentEmbed && b instanceof Y.ContentEmbed) return isSameOnceWritten(a.embed, b.embed, throughJson);
  if (a instanceof Y.ContentType && b instanceof Y.ContentType) return a.type.constructor === b.type.constructor;
  return true;
}

const throughJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value) ?? "null");
const throughAny = (value: unknown): unknown => decoding.readAny(decoding.createDecoder(encoding.encode((encoder) => encoding.writeAny(encoder, value as encoding.AnyEncodable))));

/** The room keeps values of its own edits as they were made, with what is lost when they are written, such as `undefined` fields. */
function isSameOnceWritten(a: unknown, b: unknown, writtenAndRead: (value: unknown) => unknown): boolean {
  return isSameValue(a, b) || isSameValue(writtenAndRead(a), writtenAndRead(b));
}

const isValues = (content: Y.Item["content"]): content is Y.ContentAny | Y.ContentJSON => content instanceof Y.ContentAny || content instanceof Y.ContentJSON;

function isSameText(a: string, aFrom: number, b: string, bFrom: number, length: number): boolean {
  if (a === b && aFrom === bFrom) return true;
  for (let i = 0; i < length; i++) {
    const [left, right] = [a.charCodeAt(aFrom + i), b.charCodeAt(bFrom + i)];
    if (left !== right && !isHalfOrReplaced(left) && !isHalfOrReplaced(right)) return false;
  }
  return true;
}

/** Yjs replaces both halves of a pair with U+FFFD where it splits one, on each side at its own time. */
const isHalfOrReplaced = (code: number): boolean => code === 0xfffd || (code >= 0xd800 && code <= 0xdfff);
