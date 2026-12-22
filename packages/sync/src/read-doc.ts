import type { Block, BlockId, Doc, SchemaSpec } from "@molat/engine";
import * as Y from "yjs";
import { blocksOf, field, markEncodingFor, needsChild, readKind, readOrder, readParent, readShallowBlock, readSortsByText, readTextPlace, segmentInlines, textsOf } from "./layout.ts";
import { comesBefore, createPlacer, textSortKeys, type StoredPosition, type TextBlockPosition } from "./placement.ts";
import { placeholderOf } from "./placeholder.ts";
import { shownContent, shownFormsOf } from "./shown-form.ts";
import { SegmentedText, type Segment } from "./segments.ts";
import { ReviewIndex, readContent, reviewMarksOf } from "./review-records.ts";

/**
 * The Molat Doc a Y.Doc holds. Reads everything; use it to load, not on every update.
 * A document whose blocks were all removed reads as one empty paragraph, which is not stored until
 * someone edits it. One that never had a block reads as no blocks: write its starting content first.
 * A block the schema doesn't allow where concurrent edits left it reads in the form every editor
 * shows (see LAYOUT.md "Blocks the schema doesn't allow"), not as it is stored.
 * Pass the same schema as to `bindYDoc`: it decides how marks are stored and which one shows
 * when two marks that exclude each other were added concurrently, and which containers left with
 * no stored child are hidden (with none, the engine's default schema decides all three; see LAYOUT.md).
 */
export function readDoc(ydoc: Y.Doc, schema?: SchemaSpec): Doc {
  const entries = blocksOf(ydoc);
  const encoding = markEncodingFor(schema);
  const texts = new Map<string, SegmentedText>();
  const reviewIndex = ReviewIndex.build(reviewMarksOf(ydoc));
  for (const [key, text] of textsOf(ydoc)) {
    // A peer can put anything in the map; only Y.Texts hold content.
    if (text instanceof Y.Text) texts.set(key, SegmentedText.from(readContent(text, reviewIndex)));
  }
  const positions = new Map<BlockId, StoredPosition>();
  const segments = new Map<BlockId, { text: string; segment: Segment }>();
  for (const [id, entry] of entries) {
    // A peer can put anything in the map; only Y.Maps are blocks.
    if (!(entry instanceof Y.Map)) continue;
    // Every block is stored with its parent (null at the top). A missing one is a value still on its
    // way (an update that arrived early deleted the old one): the block is not placed until it lands.
    if (!entry.has(field.parent)) continue;
    positions.set(id, { parent: readParent(entry), order: readOrder(entry) });
    const place = readKind(entry) === "text" ? readTextPlace(entry) : undefined;
    const segment = place === undefined ? undefined : texts.get(place.text)?.segmentOf(place.token);
    if (place !== undefined && segment?.boundary?.block === id) segments.set(id, { text: place.text, segment });
  }
  const rankOf = (id: BlockId): { text: string; ordinal: number } | undefined => {
    const found = segments.get(id);
    return found === undefined ? undefined : { text: found.text, ordinal: texts.get(found.text)!.ordinal(found.segment) };
  };

  const storedChildren = new Map<BlockId | null, BlockId[]>();
  for (const [id, position] of positions) {
    const siblings = storedChildren.get(position.parent);
    if (siblings === undefined) storedChildren.set(position.parent, [id]);
    else siblings.push(id);
  }
  const placer = createPlacer(
    (other) => positions.get(other),
    (parent) => storedChildren.get(parent) ?? [],
    (id) => needsChild(entries.get(id), schema),
  );
  const sortKeys = new Map<BlockId, string>();
  for (const [key, text] of texts) {
    const shown: TextBlockPosition[] = [];
    for (const segment of text.all()) {
      const id = segment.boundary?.block;
      const placement = id === undefined ? undefined : placer.placementOf(id);
      if (id === undefined || placement?.isShown !== true || segments.get(id)?.segment !== segment || segments.get(id)?.text !== key) continue;
      shown.push({ id, parent: placement.parent, order: positions.get(id)!.order, sortsByText: readSortsByText(entries.get(id)!) });
    }
    for (const [id, sortKey] of textSortKeys(shown)) sortKeys.set(id, sortKey);
  }

  const childrenOf = new Map<BlockId | null, { id: BlockId; order: string }[]>();
  for (const [id, position] of positions) {
    const placement = placer.placementOf(id);
    if (!placement.isShown) continue;
    const siblings = childrenOf.get(placement.parent) ?? [];
    siblings.push({ id, order: sortKeys.get(id) ?? position.order });
    childrenOf.set(placement.parent, siblings);
  }

  const forms = shownFormsOf(schema);
  const build = (parent: BlockId | null, parentType: string | null): Block[] => {
    const siblings = childrenOf.get(parent) ?? [];
    siblings.sort((a, b) => (comesBefore(a, b, rankOf) ? -1 : comesBefore(b, a, rankOf) ? 1 : 0));
    return siblings.map(({ id }) => {
      const entry = entries.get(id)!;
      const { type: storedType, attrs: storedAttrs, content, ...rest } = readShallowBlock(id, entry, segmentInlines(segments.get(id)?.segment, encoding));
      const { type, attrs } = forms.typeUnder(parentType, { type: storedType, attrs: storedAttrs }, readKind(entry));
      const limits = content === undefined ? undefined : forms.limitsOf(type);
      const block: Block = {
        ...rest,
        type,
        ...(attrs === undefined ? {} : { attrs }),
        ...(content === undefined ? {} : { content: limits === undefined ? content : shownContent(content, limits) }),
      };
      return block.children !== undefined ? { ...block, children: build(id, type) } : block;
    });
  };
  const blocks = build(null, null);
  if (blocks.length > 0) return { blocks };
  const placeholder = placeholderOf(ydoc, schema);
  return { blocks: placeholder === undefined ? [] : [placeholder.block] };
}
