// Whether an update names content the document already has, and says it is something else, or somewhere else.
//
// Yjs trusts that a client never uses an id twice: it skips what it already knows without looking. Content under a used id
// would then be confirmed and never be in the document. It happens when a client id is used in two places at once.
import * as Y from "yjs";
import { isSameValue } from "./restore.ts";

type Structs = ReturnType<typeof Y.decodeUpdate>["structs"];

/**
 * True when an item is partly known and the known part was removed for good: Yjs throws when it tries to attach the rest.
 * No editor sends that, since it would have had to split the item first.
 */
export function continuesRemovedContent(doc: Y.Doc, structs: Structs): boolean {
  return structs.some((struct) => {
    if (!(struct instanceof Y.Item)) return false;
    const { client, clock } = struct.id;
    const end = Y.getState(doc.store, client);
    return clock < end && end < clock + struct.length && !(doc.store.clients.get(client)!.at(-1) instanceof Y.Item);
  });
}

/**
 * The update has passed `isStorable`, so its values are shallow enough to compare. Linear in the update, plus a log factor. Of content the document has deleted, only the place can be compared.
 */
export function isConflicting(doc: Y.Doc, structs: Structs): boolean {
  for (const struct of structs) {
    if (!(struct instanceof Y.Item)) continue;
    const known = doc.store.clients.get(struct.id.client);
    if (known === undefined) continue;
    const end = Math.min(struct.id.clock + struct.length, Y.getState(doc.store, struct.id.client));
    if (struct.id.clock >= end) continue;
    for (let index = Y.findIndexSS(known, struct.id.clock); index < known.length; index++) {
      const stored = known[index]!;
      if (stored.id.clock >= end) break;
      if (!(stored instanceof Y.Item)) continue;
      const from = Math.max(stored.id.clock, struct.id.clock);
      if (!isSamePlace(stored, struct, from)) return true;
      if (stored.deleted || struct.deleted) continue;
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
    for (let i = 0; i < length; i++) if (!isSameValue(a.arr[aFrom + i], b.arr[bFrom + i])) return false;
    return true;
  }
  if (a.constructor !== b.constructor) return false;
  if (a instanceof Y.ContentFormat && b instanceof Y.ContentFormat) return a.key === b.key && isSameValue(a.value, b.value);
  if (a instanceof Y.ContentEmbed && b instanceof Y.ContentEmbed) return isSameValue(a.embed, b.embed);
  if (a instanceof Y.ContentType && b instanceof Y.ContentType) return a.type.constructor === b.type.constructor;
  return true;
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
