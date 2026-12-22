// Whether a peer's update can be written out again once it is part of a room's document.
//
// Yjs changes the document first and encodes the change afterwards. When that encoding throws, the change stays in memory,
// no `update` event is sent for it or for any later change, and nothing is stored or sent to peers from then on. So a value
// Yjs could read but not write must be refused before it is applied, even one that Yjs would set aside for now. So must an
// update that can never be applied, whatever arrives later. This looks at the update alone, so the answer never changes. How
// it fits in a document is not checked here: a room that fails to apply one starts again from its store.
import * as decoding from "lib0/decoding";
import * as Y from "yjs";

/**
 * Deepest nesting of objects and lists in one value. Yjs writes marks, embeds and attributes with recursion, which runs out
 * of stack somewhere past 4,000 levels, sooner when the stack is already in use. Molat's own values reach 67.
 */
export const maxValueDepth = 100;

/** Whether a stored row can be read, applied and written again. */
export function isReadableRow(row: Uint8Array): boolean {
  try {
    return isStorable(row, Y.decodeUpdate(row));
  } catch {
    return false;
  }
}

/** Whether `update` can be applied, and everything in it encoded and read again. `decoded` is what it decodes to. Linear in the update. */
export function isStorable(update: Uint8Array, { structs, ds }: ReturnType<typeof Y.decodeUpdate>): boolean {
  // Yjs applies only the last of a client's lists, and says nothing of the others.
  if (decoding.readVarUint(decoding.createDecoder(update)) !== new Set(structs.map(({ id }) => id.client)).size) return false;
  for (const struct of structs) {
    // Yjs adds up lengths past what it can read back.
    if (!Number.isSafeInteger(struct.id.clock + struct.length)) return false;
    if (struct instanceof Y.Skip) continue;
    // Yjs never writes an empty struct, and stops partway when it applies some kinds of one.
    if (struct.length <= 0) return false;
    if (!(struct instanceof Y.Item)) continue;
    // Between one neighbour and itself there is no place: where Yjs puts it depends on what else it loads.
    if (struct.origin !== null && Y.compareIDs(struct.origin, struct.rightOrigin)) return false;
    // Yjs looks up what an item builds on without checking that it comes before the item.
    for (const id of [struct.origin, struct.rightOrigin, struct.parent]) {
      if (id instanceof Y.ID && id.client === struct.id.client && id.clock >= struct.id.clock) return false;
    }
    const content: unknown = struct.content;
    if (content instanceof Y.ContentFormat) {
      if (!isNestedWithin(content.value)) return false;
    } else if (content instanceof Y.ContentEmbed) {
      if (!isNestedWithin(content.embed)) return false;
    } else if (content instanceof Y.ContentAny || content instanceof Y.ContentJSON) {
      if (!isNestedWithin(content.arr, maxValueDepth + 1)) return false;
    } else if (content instanceof Y.ContentDoc) {
      // The sender's options can replace the guid with a value that isn't text.
      if (typeof content.doc.guid !== "string" || !isNestedWithin(content.doc.meta)) return false;
    }
  }
  for (const ranges of ds.clients.values()) {
    let from = 0;
    for (const { clock, len } of ranges) {
      // Yjs writes them in order. Out of order, they come out as other ranges when it writes them again.
      if (clock < from || !Number.isSafeInteger(clock + len)) return false;
      from = clock + len;
    }
  }
  return true;
}

/** Walks with a stack of its own, so a value of any depth can be checked. */
function isNestedWithin(root: unknown, max = maxValueDepth): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 1 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (typeof value !== "object" || value === null || value instanceof Uint8Array) continue;
    if (depth > max) return false;
    for (const child of Object.values(value)) if (typeof child === "object" && child !== null) stack.push({ value: child, depth: depth + 1 });
  }
  return true;
}
