// Laying out blocks as a column of fragments (lines, images, rules) and building the document's structure tree.
import type { Block, Inline } from "@molat/engine";
import type { FontSet } from "../fonts/faces.ts";
import { layoutLines, plainText, type TextBlockStyle, type TextLine } from "./lines.ts";
import { colors, type LinkTarget, type Paint, type Rgb } from "./paint.ts";

/** A node of the tagged-PDF structure tree: a heading, paragraph, list, figure… */
export interface StructNode {
  readonly role: string;
  readonly alt?: string;
  readonly children: StructNode[];
}

/** Paints that belong to one structure node (or to none: decoration). */
export interface Layer {
  readonly node: StructNode | null;
  readonly paints: Paint[];
}

/**
 * The smallest piece of the column that pagination moves as a whole: one line of text, an image, a rule.
 * Positions inside are relative to the fragment's top.
 */
export interface Fragment {
  readonly height: number;
  /** Space above the fragment; dropped when the fragment starts a page. */
  readonly spaceBefore: number;
  /** A page may not break between this fragment and the one before (widows, orphans, a heading and what follows). */
  readonly keepWithPrevious: boolean;
  readonly layers: Layer[];
  readonly links: readonly { x: number; y: number; width: number; height: number; target: LinkTarget }[];
  /** Ids of the blocks that start at this fragment, so links to `#id` can land here. */
  readonly anchors: readonly string[];
  /** Set on a heading's first line: becomes an outline entry. */
  readonly heading?: { readonly level: number; readonly title: string };
  /** Quote bars beside this fragment; a bar that `joinsAbove` also fills the space above it. */
  readonly quoteBars: readonly { readonly x: number; readonly quote: number; readonly joinsAbove: boolean }[];
  /** Baseline of the first line, for placing a list marker beside it. */
  readonly baseline?: number;
}

/** Why an image block is drawn as a placeholder instead of the image. */
export type ImageSkipReason =
  /** No `src`, or one the shared image URL check refuses. */
  | "unsafe_url"
  /** `loadImage` returned nothing or threw. */
  | "not_loaded"
  /** Not a PNG or JPEG. */
  | "unsupported"
  /** A PNG over `maxPixels` or `maxPngExpansion`, or a JPEG over `maxJpegPixels`. */
  | "too_large"
  /** The export already spends `maxImageWork` on images, or embeds `maxImages`, before this one. */
  | "over_budget"
  /** The header read fine but the image data didn't; found while writing, so the box keeps the image's size. */
  | "unreadable";

/**
 * What layout knows about an image `src`: an embedded image's index in the export's image list and its size in
 * pixels, or why it is skipped, with its size when the header gave one.
 */
export type PlacedImageSource =
  | { readonly kind: "embedded"; readonly index: number; readonly width: number; readonly height: number }
  | { readonly kind: "skipped"; readonly reason: ImageSkipReason; readonly width?: number; readonly height?: number };

export interface BlockLayoutInput {
  readonly fonts: FontSet;
  readonly images: ReadonlyMap<string, PlacedImageSource>;
  /** Left edge and width of the text column, in points. */
  readonly x: number;
  readonly width: number;
  /** Height of the text column; taller images are scaled down to fit. */
  readonly height: number;
  /** Body text size in points. */
  readonly fontSize: number;
}

/** Where blocks go: their left edge, width, the quote bars beside them, and how they are set. */
interface Place {
  readonly x: number;
  readonly width: number;
  readonly quoteBars: readonly QuoteBar[];
  readonly color: Rgb;
  /** Space after a paragraph: less inside lists. */
  readonly paragraphAfter: number;
  readonly listDepth: number;
  /** Quotes and lists this place is inside; past `maxVisibleNesting` they stop moving content right. */
  readonly nesting: number;
}

/** Nesting levels that indent and draw quote bars; deeper content sits at the last level, so work stays linear. */
export const maxVisibleNesting = 8;

interface QuoteBar {
  readonly x: number;
  /** Which blockquote the bar belongs to, so it joins the bar above only within the same quote. */
  readonly quote: number;
}

interface Flow {
  readonly input: BlockLayoutInput;
  readonly fragments: Fragment[];
  /** Space owed below the last block. */
  gap: number;
  /** The last block was a heading: keep the next fragment on its page. */
  keepNext: boolean;
  /** Block ids waiting for the next fragment. */
  anchors: string[];
  quoteCount: number;
}

/** Space around blocks, in multiples of the body size. */
const spacing = {
  paragraphAfter: 0.65,
  listParagraphAfter: 0.25,
  headingBefore: [1.5, 1.3, 1.1, 1, 0.9, 0.9],
  headingAfter: 0.45,
  quoteBefore: 0.35,
  quoteAfter: 0.75,
  codeBefore: 0.35,
  codeAfter: 0.9,
  codePadding: 0.7,
  ruleAround: 0.9,
  imageBefore: 0.4,
  imageAfter: 0.75,
  listAfter: 0.65,
  listIndent: 1.7,
  quoteIndent: 1.3,
} as const;

/** Heading sizes as multiples of the body size, h1 to h6. */
const headingScale = [2, 1.6, 1.35, 1.15, 1.05, 1] as const;

/** Points per CSS pixel. */
const pointsPerPixel = 0.75;

export function layoutBlocks(blocks: readonly Block[], input: BlockLayoutInput): { fragments: Fragment[]; root: StructNode } {
  const root: StructNode = { role: "Document", children: [] };
  const flow: Flow = { input, fragments: [], gap: 0, keepNext: false, anchors: [], quoteCount: 0 };
  const place: Place = {
    x: input.x,
    width: input.width,
    quoteBars: [],
    color: colors.text,
    paragraphAfter: spacing.paragraphAfter * input.fontSize,
    listDepth: 0,
    nesting: 0,
  };
  for (const block of blocks) layoutBlock(block, place, flow, root);
  return { fragments: flow.fragments, root };
}

function layoutBlock(block: Block, place: Place, flow: Flow, parent: StructNode): void {
  const size = flow.input.fontSize;
  flow.anchors.push(block.id);
  switch (block.type) {
    case "paragraph": {
      const node = child(parent, "P");
      pushLines(flow, place, lines(block.content ?? [], bodyStyle(place, size), place, flow), node, { before: 0, after: place.paragraphAfter });
      return;
    }
    case "heading": {
      const level = headingLevel(block);
      const node = child(parent, `H${level}`);
      const style: TextBlockStyle = { ...bodyStyle(place, size * headingScale[level - 1]!), bold: true, lineHeight: 1.25 };
      const headingLines = lines(block.content ?? [], style, place, flow);
      const title = plainText(block.content ?? []);
      pushLines(flow, place, headingLines, node, {
        before: spacing.headingBefore[level - 1]! * size,
        after: spacing.headingAfter * size,
        heading: { level, title },
      });
      flow.keepNext = true;
      return;
    }
    case "code_block":
      layoutCode(block, place, flow, child(parent, "Code"));
      return;
    case "horizontal_rule": {
      const width = 0.75;
      pushFragment(flow, place, {
        height: width,
        before: spacing.ruleAround * size,
        layers: [{ node: null, paints: [{ kind: "line", x1: place.x, y1: width / 2, x2: place.x + place.width, y2: width / 2, width, color: colors.rule, isArtifact: true }] }],
      });
      flow.gap = spacing.ruleAround * size;
      return;
    }
    case "image":
      layoutImage(block, place, flow, parent);
      return;
    case "blockquote": {
      const node = child(parent, "BlockQuote");
      const indent = indentWithin(place, spacing.quoteIndent * size, size);
      const inner: Place = {
        ...place,
        x: place.x + indent,
        width: place.width - indent,
        nesting: place.nesting + 1,
        quoteBars: indent > 0 ? [...place.quoteBars, { x: place.x + 1.5, quote: ++flow.quoteCount }] : place.quoteBars,
        color: colors.muted,
      };
      flow.gap = Math.max(flow.gap, spacing.quoteBefore * size);
      const children = block.children ?? [];
      if (children.length === 0) layoutBlock({ id: `${block.id}/empty`, type: "paragraph" }, inner, flow, node);
      for (const childBlock of children) layoutBlock(childBlock, inner, flow, node);
      flow.gap = Math.max(flow.gap, spacing.quoteAfter * size);
      return;
    }
    case "bullet_list":
    case "ordered_list":
    case "task_list":
      layoutList(block, place, flow, parent);
      return;
    default:
      // Unknown types: keep their text, or their children's.
      if (block.content) layoutBlock({ ...block, type: "paragraph" }, place, flow, parent);
      else if (block.children) for (const childBlock of block.children) layoutBlock(childBlock, place, flow, parent);
      return;
  }
}

/** How far nested content moves right: a full step for the first `maxVisibleNesting` levels while the column stays at least 8 ems wide, then nothing. */
function indentWithin(place: Place, step: number, size: number): number {
  return place.nesting < maxVisibleNesting && place.width - step >= size * 8 ? step : 0;
}

function child(parent: StructNode, role: string, alt?: string): StructNode {
  const node: StructNode = alt ? { role, alt, children: [] } : { role, children: [] };
  parent.children.push(node);
  return node;
}

function headingLevel(block: Block): number {
  const level = block.attrs?.level;
  return typeof level === "number" && level >= 1 && level <= 6 ? Math.floor(level) : 1;
}

function bodyStyle(place: Place, size: number): TextBlockStyle {
  return { size, lineHeight: 1.45, bold: false, italic: false, mono: false, color: place.color, wrap: "words" };
}

function lines(content: readonly Inline[], style: TextBlockStyle, place: Place, flow: Flow): TextLine[] {
  return layoutLines(content, style, place.x, place.width, flow.input.fonts);
}

interface FragmentInput {
  readonly height: number;
  readonly before: number;
  readonly layers: Layer[];
  readonly links?: Fragment["links"];
  readonly keepWithPrevious?: boolean;
  readonly heading?: Fragment["heading"];
  readonly baseline?: number;
  /** Not the block's first fragment: no block spacing, no anchors. */
  readonly isContinuation?: boolean;
}

function pushFragment(flow: Flow, place: Place, input: FragmentInput): void {
  const previous = flow.fragments[flow.fragments.length - 1];
  const spaceBefore = input.isContinuation ? 0 : Math.max(flow.gap, input.before);
  const keepWithPrevious = (input.keepWithPrevious ?? false) || (!input.isContinuation && flow.keepNext);
  const fragment: Fragment = {
    height: input.height,
    spaceBefore,
    keepWithPrevious,
    layers: input.layers,
    links: input.links ?? [],
    anchors: input.isContinuation ? [] : flow.anchors,
    quoteBars: place.quoteBars.map((bar) => ({ ...bar, joinsAbove: previous?.quoteBars.some((other) => other.quote === bar.quote) ?? false })),
    ...(input.heading ? { heading: input.heading } : {}),
    ...(input.baseline !== undefined ? { baseline: input.baseline } : {}),
  };
  flow.fragments.push(fragment);
  if (!input.isContinuation) {
    flow.anchors = [];
    flow.keepNext = false;
    flow.gap = 0;
  }
}

interface TextBlockShape {
  readonly before: number;
  readonly after: number;
  readonly heading?: Fragment["heading"];
}

/** One fragment per line. A paragraph of n lines keeps at least two on each side of a page break (orphans and widows). */
function pushLines(flow: Flow, place: Place, textLines: readonly TextLine[], node: StructNode, shape: TextBlockShape): void {
  const count = textLines.length;
  textLines.forEach((line, index) => {
    pushFragment(flow, place, {
      height: line.height,
      before: shape.before,
      layers: [{ node, paints: line.paints }],
      links: line.links,
      keepWithPrevious: index > 0 && (index < 2 || count - index < 2 || shape.heading !== undefined),
      ...(index === 0 && shape.heading ? { heading: shape.heading } : {}),
      baseline: line.baseline,
      isContinuation: index > 0,
    });
  });
  flow.gap = shape.after;
}

function layoutCode(block: Block, place: Place, flow: Flow, node: StructNode): void {
  const size = flow.input.fontSize;
  const padding = spacing.codePadding * size;
  const style: TextBlockStyle = { size: size * 0.88, lineHeight: 1.4, bold: false, italic: false, mono: true, color: colors.text, wrap: "anywhere" };
  const inner: Place = { ...place, x: place.x + padding, width: Math.max(place.width - padding * 2, size * 4) };
  const content = (block.content ?? []).map((inline) => ("text" in inline ? { text: inline.text } : inline));
  const codeLines = lines(content, style, inner, flow);
  const count = codeLines.length;
  codeLines.forEach((line, index) => {
    const top = index === 0 ? padding : 0;
    const bottom = index === count - 1 ? padding : 0;
    const height = top + line.height + bottom;
    const background: Paint = { kind: "rect", x: place.x, y: 0, width: place.width, height, color: colors.codeBackground, isArtifact: true };
    pushFragment(flow, place, {
      height,
      before: spacing.codeBefore * size,
      layers: [
        { node: null, paints: [background] },
        { node, paints: line.paints.map((paint) => shifted(paint, top)) },
      ],
      keepWithPrevious: index > 0 && (index < 2 || count - index < 2),
      baseline: top + line.baseline,
      isContinuation: index > 0,
    });
  });
  flow.gap = spacing.codeAfter * size;
}

/** The same paint moved down by `dy`. */
function shifted(paint: Paint, dy: number): Paint {
  switch (paint.kind) {
    case "text":
      return { ...paint, baseline: paint.baseline + dy };
    case "line":
      return { ...paint, y1: paint.y1 + dy, y2: paint.y2 + dy };
    case "path":
      return { ...paint, points: paint.points.map(([x, y]) => [x, y + dy] as const) };
    default:
      return { ...paint, y: paint.y + dy };
  }
}

function layoutImage(block: Block, place: Place, flow: Flow, parent: StructNode): void {
  const attrs = block.attrs ?? {};
  const src = typeof attrs.src === "string" ? attrs.src : "";
  const source: PlacedImageSource = (src ? flow.input.images.get(src) : undefined) ?? { kind: "skipped", reason: "unsafe_url" };
  const alt = typeof attrs.alt === "string" && attrs.alt.trim() ? attrs.alt.trim() : undefined;
  const givenWidth = typeof attrs.width === "number" && attrs.width > 0 ? attrs.width : undefined;
  const givenHeight = typeof attrs.height === "number" && attrs.height > 0 ? attrs.height : undefined;
  // The image's own size, from its header; a placeholder with no header still keeps a size the block gives in full.
  const natural =
    source.width !== undefined && source.height !== undefined
      ? { width: source.width, height: source.height }
      : givenWidth !== undefined && givenHeight !== undefined
        ? { width: givenWidth, height: givenHeight }
        : undefined;
  if (!natural) {
    layoutPlaceholder(source.kind === "skipped" ? source.reason : "unreadable", alt, undefined, place, flow, parent);
    return;
  }
  let width: number;
  let height: number;
  if (givenWidth !== undefined && givenHeight !== undefined) [width, height] = [givenWidth, givenHeight];
  else if (givenWidth !== undefined) [width, height] = [givenWidth, (givenWidth * natural.height) / natural.width];
  else if (givenHeight !== undefined) [width, height] = [(givenHeight * natural.width) / natural.height, givenHeight];
  else [width, height] = [natural.width, natural.height];
  width *= pointsPerPixel;
  height *= pointsPerPixel;
  // Scale down to fit the column, keeping the aspect ratio.
  const fit = Math.min(1, place.width / width, flow.input.height / height);
  width *= fit;
  height *= fit;
  if (source.kind === "skipped") {
    layoutPlaceholder(source.reason, alt, { width, height }, place, flow, parent);
    return;
  }
  const node = child(parent, "Figure", alt);
  const size = flow.input.fontSize;
  pushFragment(flow, place, {
    height,
    before: spacing.imageBefore * size,
    layers: [{ node, paints: [{ kind: "image", x: place.x, y: 0, width, height, image: source.index, isArtifact: false }] }],
  });
  flow.gap = spacing.imageAfter * size;
}

/** What a placeholder says when the image has no alt text. */
const placeholderLabels: Readonly<Record<ImageSkipReason, string>> = {
  unsafe_url: "Image not available",
  not_loaded: "Image not available",
  unsupported: "Image format not supported",
  too_large: "Image too large to embed",
  over_budget: "Image not embedded: the document's images are too large in total",
  unreadable: "Image could not be read",
};

/**
 * A box where an image would be, with its alt text (or why it's missing) inside, tagged as the Figure.
 * It takes the image's size when known, growing to fit its text, and a text-sized box otherwise.
 */
function layoutPlaceholder(reason: ImageSkipReason, alt: string | undefined, box: { width: number; height: number } | undefined, place: Place, flow: Flow, parent: StructNode): void {
  const size = flow.input.fontSize;
  const label = alt ?? placeholderLabels[reason];
  const node = child(parent, "Figure", label);
  const padding = size * 0.75;
  const width = Math.min(place.width, Math.max(box?.width ?? place.width, size * 12));
  const style: TextBlockStyle = { size: size * 0.9, lineHeight: 1.3, bold: false, italic: true, mono: false, color: colors.muted, wrap: "words" };
  const textLines = layoutLines([{ text: label }], style, place.x + padding, Math.max(width - padding * 2, size * 4), flow.input.fonts);
  // A long alt text is cut to what fits on one page.
  const room = Math.max(1, Math.floor((flow.input.height - padding * 2) / (style.size * style.lineHeight)));
  const shown = textLines.slice(0, room);
  const textHeight = shown.reduce((sum, line) => sum + line.height, 0);
  const height = Math.min(flow.input.height, Math.max(box?.height ?? 0, textHeight + padding * 2));
  const paints: Paint[] = [];
  let top = (height - textHeight) / 2;
  for (const line of shown) {
    paints.push(...line.paints.map((paint) => shifted(paint, top)));
    top += line.height;
  }
  pushFragment(flow, place, {
    height,
    before: spacing.imageBefore * size,
    layers: [
      {
        node: null,
        paints: [
          { kind: "rect", x: place.x, y: 0, width, height, color: colors.codeBackground, isArtifact: true },
          { kind: "box", x: place.x, y: 0, width, height, lineWidth: 0.75, color: colors.rule, isArtifact: true },
        ],
      },
      { node, paints },
    ],
  });
  flow.gap = spacing.imageAfter * size;
}

function layoutList(list: Block, place: Place, flow: Flow, parent: StructNode): void {
  const size = flow.input.fontSize;
  const node = child(parent, "L");
  const indent = indentWithin(place, spacing.listIndent * size, size);
  const start = typeof list.attrs?.start === "number" && Number.isFinite(list.attrs.start) ? Math.floor(list.attrs.start) : 1;
  const body: Place = {
    ...place,
    x: place.x + indent,
    width: place.width - indent,
    paragraphAfter: spacing.listParagraphAfter * size,
    listDepth: place.listDepth + 1,
    nesting: place.nesting + 1,
  };
  (list.children ?? []).forEach((item, index) => {
    const itemNode = child(node, "LI");
    const label = child(itemNode, "Lbl");
    const itemBody = child(itemNode, "LBody");
    const first = flow.fragments.length;
    const children = item.type === "list_item" || item.type === "task_item" ? item.children ?? [] : [item];
    if (item.type === "list_item" || item.type === "task_item") flow.anchors.push(item.id);
    for (const childBlock of children) layoutBlock(childBlock, body, flow, itemBody);
    if (flow.fragments.length === first) {
      // An empty item still shows its marker.
      layoutBlock({ id: `${item.id}/empty`, type: "paragraph" }, body, flow, itemBody);
    }
    const target = flow.fragments[first]!;
    const marker = markerPaints(list.type, item, start + index, place, indent, target.baseline ?? size, flow);
    flow.fragments[first] = { ...target, layers: [{ node: label, paints: marker }, ...target.layers] };
  });
  flow.gap = Math.max(flow.gap, place.listDepth > 0 ? spacing.listParagraphAfter * size : spacing.listAfter * size);
}

/** The bullet, number or checkbox beside an item's first line, right-aligned in the indent. */
function markerPaints(listType: string, item: Block, number: number, place: Place, indent: number, baseline: number, flow: Flow): Paint[] {
  const size = flow.input.fontSize;
  const right = place.x + indent - size * 0.45;
  const color = place.color;
  if (listType === "task_list") {
    const box = size * 0.78;
    const x = right - box;
    const y = baseline - box * 0.92;
    const paints: Paint[] = [{ kind: "box", x, y, width: box, height: box, lineWidth: 0.8, color: colors.checkbox, isArtifact: false }];
    if (item.type === "task_item" && item.attrs?.checked === true) {
      paints.push({
        kind: "path",
        points: [
          [x + box * 0.2, y + box * 0.52],
          [x + box * 0.42, y + box * 0.75],
          [x + box * 0.8, y + box * 0.25],
        ],
        width: 1.1,
        color: colors.checkbox,
        isArtifact: false,
      });
    }
    return paints;
  }
  if (listType === "ordered_list") {
    const style: TextBlockStyle = { size, lineHeight: 1.45, bold: false, italic: false, mono: false, color, wrap: "anywhere" };
    const [line] = layoutLines([{ text: `${number}.` }], style, 0, Infinity, flow.input.fonts);
    return line!.paints.map((paint) => (paint.kind === "text" ? { ...paint, x: paint.x + right - line!.width, baseline } : paint));
  }
  // Bullets cycle through disc, circle and square with depth, as browsers draw them.
  const dot = size * 0.34;
  const x = right - dot;
  const y = baseline - size * 0.3 - dot / 2;
  const kind = place.listDepth % 3;
  if (kind === 2) return [{ kind: "rect", x, y, width: dot, height: dot, color, isArtifact: false }];
  return [{ kind: "ellipse", x, y, width: dot, height: dot, color, isFilled: kind === 0, isArtifact: false }];
}
