import { defaultSchemaSpec, type Block, type BlockId, type Doc, type SchemaSpec } from "@molat/engine";
import * as Y from "yjs";
import { blocksOf, field, isBlockId, isContainerType, hasOwnContent, isChildAllowed, isJoined, isKindInDoubt, isRemovedContainer, kindByContent, leftOutBlocks, markEncodingFor, readJoinedAt, readKind, readOrder, readParent, readShallowBlock, readSortsByText, readStoredText, readTextPlace, readType, textsOf, unitInlines, type BlockKind, type TextPlace } from "./layout.ts";
import { claimantOf, homesOf, type LooseText, type StoredText } from "./joined-text.ts";
import { heldTexts, lineUnits, remnantId } from "./line-places.ts";
import { comesBefore, createPlacer, textSortKeys, type SharedKey, type SortKey, type StoredPosition, type TextBlockPosition } from "./placement.ts";
import { placeholderOf } from "./placeholder.ts";
import { shownContent, shownFormsOf } from "./shown-form.ts";
import { SegmentedText, type Hold, type Segment, type Unit } from "./segments.ts";
import { ReviewIndex, readContent, reviewMarksOf } from "./review-records.ts";

export interface ReadDocOptions {
  /**
   * Called when blocks were left out because the engine refuses their id (empty, or starting with "$"),
   * with those ids and the ids of all blocks stored under them. They stay stored. Molat never writes such ids.
   */
  readonly onLeftOut?: (ids: readonly BlockId[]) => void;
  /**
   * Shows the text of joined blocks where a marker holds it (see line-places.ts). Off until editors do so too (#1067):
   * until then nothing writes such markers, and reading them here only would show another document than the editors.
   * @internal
   */
  readonly showsHeldText?: boolean;
}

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
export function readDoc(ydoc: Y.Doc, schema?: SchemaSpec, { onLeftOut, showsHeldText = false }: ReadDocOptions = {}): Doc {
  const entries = blocksOf(ydoc);
  const encoding = markEncodingFor(schema);
  const texts = new Map<string, SegmentedText>();
  const reviewIndex = ReviewIndex.build(reviewMarksOf(ydoc));
  for (const [key, text] of textsOf(ydoc)) {
    // A peer can put anything in the map; only Y.Texts hold content.
    if (text instanceof Y.Text) texts.set(key, SegmentedText.from(readContent(text, reviewIndex)));
  }
  const positions = new Map<BlockId, StoredPosition>();
  /** Where the removed containers were, and the lines held by others. */
  const removedPlaces = new Map<BlockId, StoredPosition>();
  const segments = new Map<BlockId, { text: string; segment: Segment }>();
  const refused: BlockId[] = [];
  /** Blocks whose stored kind is missing or not their type's. */
  const inDoubt = new Set<BlockId>();
  const storedText = (id: BlockId): StoredText | undefined => readStoredText(entries.get(id));
  const segmentAt = (place: TextPlace): Segment | undefined => texts.get(place.text)?.segmentOf(place.token);
  const loose: LooseText[] = [];
  /** The block that shows each segment. */
  const shownBy = new Map<Segment, BlockId>();
  for (const [text, shared] of texts) {
    shared.all().forEach((segment, ordinal) => {
      const claimant = claimantOf(segment, storedText);
      if (claimant !== undefined) shownBy.set(segment, claimant);
      else if (segment.boundary !== null && segment.length > 0) loose.push({ text, segment, ordinal });
    });
  }
  const homes = homesOf(loose, storedText, segmentAt);
  for (const [id, { text, token }] of homes) shownBy.set(texts.get(text)!.segmentOf(token)!, id);
  for (const [id, entry] of entries) {
    // A peer can put anything in the map; only Y.Maps are blocks.
    if (!(entry instanceof Y.Map)) continue;
    // Every block is stored with its parent (null at the top). A missing one is a value still on its
    // way (an update that arrived early deleted the old one): the block is not placed until it lands.
    if (!entry.has(field.parent)) continue;
    const home = homes.get(id);
    if (home === undefined && isJoined(entry)) continue;
    if (isRemovedContainer(entry)) {
      if (isBlockId(id)) removedPlaces.set(id, { parent: readParent(entry), order: readOrder(entry) });
      continue;
    }
    if (!isBlockId(id)) {
      refused.push(id);
      continue;
    }
    positions.set(id, { parent: readParent(entry), order: readOrder(entry) });
    if (isKindInDoubt(entry, schema)) inDoubt.add(id);
    const place = readKind(entry) === "text" || inDoubt.has(id) ? (home ?? readTextPlace(entry)) : undefined;
    const segment = place === undefined ? undefined : segmentAt(place);
    if (place !== undefined && segment !== undefined && shownBy.get(segment) === id) segments.set(id, { text: place.text, segment });
  }
  const shownSegmentOf = (id: BlockId): Segment | undefined => segments.get(id)?.segment;
  const holders: BlockId[] = [];
  const remnantAt = ({ place }: Hold): BlockId | undefined => (place !== undefined && segments.has(remnantId(place)) ? remnantId(place) : undefined);
  if (showsHeldText) {
    for (const shared of texts.values()) {
      for (const { place } of shared.all().flatMap(({ holds }) => holds)) {
        const segment = place === undefined ? undefined : segmentAt(place);
        if (place === undefined || segment === undefined || shownBy.has(segment)) continue;
        shownBy.set(segment, remnantId(place));
        segments.set(remnantId(place), { text: place.text, segment });
      }
    }
    // By key: the map's own order depends on how the updates arrived.
    for (const key of [...texts.keys()].sort()) {
      for (const segment of texts.get(key)!.all()) {
        const id = segment.holds.length > 0 ? shownBy.get(segment) : undefined;
        if (id !== undefined && shownSegmentOf(id) === segment) holders.push(id);
      }
    }
  }
  const positionOf = (id: BlockId): StoredPosition | undefined => positions.get(id) ?? removedPlaces.get(id);
  // Which text blocks have a place depends only on what they are stored under, so before anything is held.
  const unheld = createPlacer(positionOf);
  const held = heldTexts(holders, { segmentOf: shownSegmentOf, joinedAt: (id) => readJoinedAt(entries.get(id)), hasPlace: (id) => unheld.placementOf(id).isShown, remnantAt });
  // A held block is part of another's line and has no place of its own. What is stored under it goes where it was.
  for (const id of [...held.holderOf.keys()]) {
    const position = positions.get(id);
    if (position !== undefined) removedPlaces.set(id, position);
    positions.delete(id);
  }
  const unitsOf = (id: BlockId): Iterable<Unit> => {
    const segment = shownSegmentOf(id);
    return segment === undefined ? [] : segment.holds.length === 0 ? segment.units : lineUnits(id, segment, held, shownSegmentOf);
  };
  /** Whether a line has text, its own or held. */
  const hasText = (id: BlockId): boolean => {
    for (const unit of unitsOf(id)) if (unit.kind !== "end") return true;
    return false;
  };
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
  if (refused.length > 0) onLeftOut?.(leftOutBlocks(refused, (id) => storedChildren.get(id) ?? []));
  const kindOf = (id: BlockId): BlockKind => {
    const entry = entries.get(id)!;
    return inDoubt.has(id) ? kindByContent(entry, schema, segments.has(id), storedChildren.has(id)) : readKind(entry);
  };
  const typeOf = (id: BlockId): string => readType(entries.get(id)!);
  const placer = createPlacer(
    positionOf,
    (parent) => storedChildren.get(parent) ?? [],
    (id) => kindOf(id) === "container" && isContainerType(readType(entries.get(id)!), schema),
    (id) => kindOf(id) === "container",
    {
      has: (id) => removedPlaces.has(id),
      strays: () => [...removedPlaces.keys()].flatMap((id) => storedChildren.get(id) ?? []),
      hasContent: (id) => hasOwnContent(kindOf(id), typeOf(id), hasText(id) ? 1 : 0, schema),
      takes: (holder, id) => isChildAllowed(schema ?? defaultSchemaSpec, typeOf(holder), typeOf(id)),
    },
  );
  const sortKeys = new Map<BlockId, string>();
  for (const [key, text] of texts) {
    const shown: TextBlockPosition[] = [];
    for (const segment of text.all()) {
      const id = shownBy.get(segment);
      const placement = id === undefined || held.holderOf.has(id) ? undefined : placer.placementOf(id);
      if (id === undefined || placement?.isShown !== true || placement.after !== undefined || segments.get(id)?.segment !== segment || segments.get(id)?.text !== key) continue;
      shown.push({ id, parent: placement.parent, order: positions.get(id)!.order, sortsByText: readSortsByText(entries.get(id)!) });
    }
    for (const [id, sortKey] of textSortKeys(shown)) sortKeys.set(id, sortKey);
  }

  const followed = (id: BlockId): BlockId | undefined => placer.placementOf(id).after;
  const ownKeyOf = (id: BlockId): string => sortKeys.get(id) ?? positionOf(id)!.order;
  /** Kept, so all blocks shown after one share its key. */
  const sharedKeys = new Map<BlockId, SharedKey>();
  const sharedKeyOf = (id: BlockId): SharedKey => {
    const known = sharedKeys.get(id);
    if (known !== undefined) return known;
    const other = followed(id);
    const key: SharedKey = other === undefined ? { order: ownKeyOf(id), after: undefined } : { order: positionOf(id)!.order, after: sharedKeyOf(other) };
    sharedKeys.set(id, key);
    return key;
  };
  const sortKeyOf = (id: BlockId): SortKey => (followed(id) === undefined ? ownKeyOf(id) : sharedKeyOf(id));
  const childrenOf = new Map<BlockId | null, { id: BlockId; order: SortKey }[]>();
  for (const id of positions.keys()) {
    const placement = placer.placementOf(id);
    if (!placement.isShown) continue;
    const siblings = childrenOf.get(placement.parent) ?? [];
    siblings.push({ id, order: sortKeyOf(id) });
    childrenOf.set(placement.parent, siblings);
  }

  const forms = shownFormsOf(schema);
  const build = (parent: BlockId | null, parentType: string | null): Block[] => {
    const siblings = childrenOf.get(parent) ?? [];
    siblings.sort((a, b) => (comesBefore(a, b, rankOf) ? -1 : comesBefore(b, a, rankOf) ? 1 : 0));
    return siblings.map(({ id }) => {
      const entry = entries.get(id)!;
      const { type: storedType, attrs: storedAttrs, content, ...rest } = readShallowBlock(id, entry, kindOf(id), unitInlines(unitsOf(id), encoding));
      const { type, attrs } = forms.typeUnder(parentType, { type: storedType, attrs: storedAttrs }, kindOf(id));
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
