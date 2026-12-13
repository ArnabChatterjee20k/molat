import type { Block, BlockId, Doc, SchemaSpec } from "@molat/engine";
import * as Y from "yjs";
import { blocksOf, markEncodingFor, missingTypesFor, readTypeAndAttrs, readKind, readOrder, readParent, readShallowBlock, readTextPlace, segmentInlines, textsOf } from "./layout.ts";
import { comesBefore, placementOf, type StoredPosition } from "./placement.ts";
import { SegmentedText, type DeltaOp, type Segment } from "./segments.ts";

/**
 * The Molat Doc a Y.Doc holds. Reads everything; use it to load, not on every update.
 * Pass the same schema as to `bindYDoc`: it decides how marks are stored and which one shows
 * when two marks that exclude each other were added concurrently.
 */
export function readDoc(ydoc: Y.Doc, schema?: SchemaSpec): Doc {
  const entries = blocksOf(ydoc);
  const encoding = markEncodingFor(schema);
  const missingTypes = missingTypesFor(schema);
  const inferredTypes = new Map<BlockId, string>();
  const texts = new Map<string, SegmentedText>();
  for (const [key, text] of textsOf(ydoc)) {
    // A peer can put anything in the map; only Y.Texts hold content.
    if (text instanceof Y.Text) texts.set(key, SegmentedText.from(text.toDelta() as DeltaOp[]));
  }
  const positions = new Map<BlockId, StoredPosition>();
  const segments = new Map<BlockId, { text: string; segment: Segment }>();
  for (const [id, entry] of entries) {
    positions.set(id, { parent: readParent(entry), order: readOrder(entry) });
    const place = readKind(entry) === "text" ? readTextPlace(entry) : undefined;
    const segment = place === undefined ? undefined : texts.get(place.text)?.segmentOf(place.token);
    if (place !== undefined && segment?.boundary?.block === id) segments.set(id, { text: place.text, segment });
  }
  const rankOf = (id: BlockId): { text: string; ordinal: number } | undefined => {
    const found = segments.get(id);
    return found === undefined ? undefined : { text: found.text, ordinal: texts.get(found.text)!.ordinal(found.segment) };
  };

  const storedChildren = new Map<BlockId, BlockId[]>();
  for (const [id, position] of positions) {
    if (position.parent === null) continue;
    const list = storedChildren.get(position.parent);
    if (list === undefined) storedChildren.set(position.parent, [id]);
    else list.push(id);
  }
  const storedChildrenOf = (id: BlockId): BlockId[] => storedChildren.get(id) ?? [];

  const childrenOf = new Map<BlockId | null, { id: BlockId; order: string }[]>();
  for (const [id, position] of positions) {
    const placement = placementOf(id, (other) => positions.get(other));
    if (!placement.isShown) continue;
    const siblings = childrenOf.get(placement.parent) ?? [];
    siblings.push({ id, order: position.order });
    childrenOf.set(placement.parent, siblings);
  }

  const build = (parent: BlockId | null): Block[] => {
    const siblings = childrenOf.get(parent) ?? [];
    siblings.sort((a, b) => (comesBefore(a, b, rankOf) ? -1 : comesBefore(b, a, rankOf) ? 1 : 0));
    return siblings.map(({ id }) => {
      const block = readShallowBlock(id, entries.get(id)!, segmentInlines(segments.get(id)?.segment, encoding), readTypeAndAttrs(id, entries, missingTypes, inferredTypes, storedChildrenOf));
      return block.children !== undefined ? { ...block, children: build(id) } : block;
    });
  };
  return { blocks: build(null) };
}
