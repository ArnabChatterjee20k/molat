// Laying out blocks as a column of fragments (lines, images, rules) and building the document's structure tree.
import type { Block, Inline } from "@molat/engine";
import { mathBlockAsCode } from "@molat/engine/math";
import { calloutTone, calloutTones, type GridCell, imageAlign, imageCaption, MAX_COLUMNS, mediaAsText, partsOfToggle, tableGrid, type TableGrid } from "@molat/engine";
import { PdfExportError } from "../errors.ts";
import type { FontSet } from "../fonts/faces.ts";
import { columnWidths, longestWordIn } from "./column-widths.ts";
import { layoutLines, plainText, type LineAlign, type TextBlockStyle, type TextLine } from "./lines.ts";
import type { LoadedChartFiles } from "@molat/charts";
import { colors, shifted, type LinkTarget, type Paint, type Rgb, type ShapeStep } from "./paint.ts";
import { chartFallbackText, chartPaints, chartPicture, maxChartSvgLength, maxCharts } from "./chart.ts";
import { rowGroupPieces, type CellContent, type RowGroup } from "./row-group.ts";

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
  /** Headings that start here, at `y` from the fragment's top: they become outline entries. */
  readonly headings?: readonly { readonly level: number; readonly title: string; readonly y: number }[];
  /** Quote bars beside this fragment; a bar that `joinsAbove` also fills the space above it. */
  readonly quoteBars: readonly { readonly x: number; readonly quote: number; readonly color: Rgb; readonly joinsAbove: boolean }[];
  /** Baseline of the first line, for placing a list marker beside it. */
  readonly baseline?: number;
  /** Set on the body rows of a table that has header rows: a page that starts with this fragment repeats them first. */
  readonly repeatedHeader?: RepeatedHeader;
  /** Set on table rows taller than the column: pagination draws them in pieces, one page each. The fragment's own layers go with the first. */
  readonly tallRows?: TallRows;
}

/** Table rows that go on over several pages. */
export interface TallRows {
  readonly group: RowGroup;
  /** Later pieces draw the borders of cells that have no content left. */
  readonly hasEmptyCells: boolean;
}

/** Header rows of a table, drawn again at the top of each page its body continues on. */
export interface RepeatedHeader {
  readonly fragments: readonly Fragment[];
  readonly height: number;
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
  /** Draws images and charts at this share of their size, so they shrink with the text on a slide that is too full. Default 1. */
  readonly pictureScale?: number;
  /** On a slide, a chart is drawn as wide as the column and this high, in points, with labels to match. By default it keeps its own size. */
  readonly chartHeight?: number;
  /** The data of charts that keep it in a file. */
  readonly chartFiles?: LoadedChartFiles;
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
  /** Text is set bold: in a table's header cells. */
  readonly isBold: boolean;
  /** Where its lines stand: as a table's column says. */
  readonly align?: LineAlign;
}

/** Nesting levels that indent and draw quote bars; deeper content sits at the last level, so work stays linear. */
export const maxVisibleNesting = 8;

interface QuoteBar {
  readonly x: number;
  /** Which blockquote or callout the bar belongs to, so it joins the bar above only within the same one. */
  readonly quote: number;
  readonly color: Rgb;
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
  /** Charts drawn so far; past `maxCharts` a chart is written as its title. */
  chartCount: number;
  /** Characters of SVG read for the charts drawn so far; past `maxChartSvgLength` a chart is written as its title. */
  chartSvgLength: number;
  /** Paints added so far to the later pages of tall table rows: repeated headers and the borders of cells that have ended. */
  repeatedPaints: number;
  /** About how many pages the tall table rows so far take. */
  tallRowPages: number;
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
  captionBefore: 0.4,
  listAfter: 0.65,
  listIndent: 1.7,
  quoteIndent: 1.3,
  tableBefore: 0.5,
  tableAfter: 0.9,
  captionAfter: 0.3,
  /** Cell padding, left and right, and top and bottom. */
  cellPaddingX: 0.5,
  cellPaddingY: 0.35,
  /** Narrowest a column is squeezed to. */
  minColumn: 2.5,
  /** A table no taller than this part of a page isn't cut over two pages. */
  uncutTable: 0.3,
  /** Space after a paragraph inside a cell. */
  cellParagraphAfter: 0.35,
  columnGap: 1.8,
  /** Narrowest the columns of a layout stand side by side. */
  minLayoutColumn: 8,
} as const;

/** Heading sizes as multiples of the body size, h1 to h6. */
const headingScale = [2, 1.6, 1.35, 1.15, 1.05, 1] as const;

/** Points per CSS pixel. */
const pointsPerPixel = 0.75;

export function layoutBlocks(blocks: readonly Block[], input: BlockLayoutInput): { fragments: Fragment[]; root: StructNode; tallRowPages: number } {
  const root: StructNode = { role: "Document", children: [] };
  const flow: Flow = { input, fragments: [], gap: 0, keepNext: false, anchors: [], quoteCount: 0, chartCount: 0, chartSvgLength: 0, repeatedPaints: 0, tallRowPages: 0 };
  const place: Place = {
    x: input.x,
    width: input.width,
    quoteBars: [],
    color: colors.text,
    paragraphAfter: spacing.paragraphAfter * input.fontSize,
    listDepth: 0,
    nesting: 0,
    isBold: false,
  };
  for (const block of blocks) layoutBlock(block, place, flow, root);
  return { fragments: flow.fragments, root, tallRowPages: flow.tallRowPages };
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
    case "math_block":
      // Its TeX as code: PDF has no math layout, only glyphs placed one by one.
      layoutCode(mathBlockAsCode(block), place, flow, child(parent, "Code"));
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
      layoutCaption(block, place, flow, parent);
      return;
    case "video_player":
    case "audio_player":
    case "file_download":
      layoutBlock({ ...mediaAsText(block), id: `${block.id}/text` }, place, flow, parent);
      return;
    case "chart":
      layoutChart(block, place, flow, parent);
      return;
    case "blockquote": {
      const node = child(parent, "BlockQuote");
      const inner: Place = { ...besideBar(place, flow, size, colors.quoteBar), color: colors.muted };
      flow.gap = Math.max(flow.gap, spacing.quoteBefore * size);
      const children = block.children ?? [];
      if (children.length === 0) layoutBlock({ id: `${block.id}/empty`, type: "paragraph" }, inner, flow, node);
      for (const childBlock of children) layoutBlock(childBlock, inner, flow, node);
      flow.gap = Math.max(flow.gap, spacing.quoteAfter * size);
      return;
    }
    case "callout": {
      const node = child(parent, "Div");
      const tone = calloutTone(block.attrs);
      const inner = besideBar(place, flow, size, colors.callout[tone]);
      flow.gap = Math.max(flow.gap, spacing.quoteBefore * size);
      const label: TextBlockStyle = { ...bodyStyle(inner, size), bold: true, color: colors.callout[tone] };
      pushLines(flow, inner, lines([{ text: calloutTones[tone] }], label, inner, flow), child(node, "P"), { before: 0, after: spacing.quoteBefore * size });
      flow.keepNext = true;
      const children = block.children ?? [];
      if (children.length === 0) layoutBlock({ id: `${block.id}/empty`, type: "paragraph" }, inner, flow, node);
      for (const childBlock of children) layoutBlock(childBlock, inner, flow, node);
      flow.gap = Math.max(flow.gap, spacing.quoteAfter * size);
      return;
    }
    case "toggle": {
      // Paper can't open it, so everything shows: the title in bold, and what is under it set in.
      const { title, body } = partsOfToggle(block);
      if (title) layoutBlock(title, title.type === "paragraph" ? { ...place, isBold: true } : place, flow, parent);
      if (body.length > 0) flow.keepNext = true;
      const indent = indentWithin(place, spacing.quoteIndent * size, size);
      const inner: Place = { ...place, x: place.x + indent, width: place.width - indent, nesting: place.nesting + 1 };
      for (const childBlock of body) layoutBlock(childBlock, inner, flow, parent);
      return;
    }
    case "bullet_list":
    case "ordered_list":
    case "task_list":
      layoutList(block, place, flow, parent);
      return;
    case "column_layout":
      layoutColumns(block, place, flow, parent);
      return;
    case "table":
      layoutTable(block, place, flow, parent);
      return;
    default:
      // Unknown types: keep their text, or their children's.
      if (block.content) layoutBlock({ ...block, type: "paragraph" }, place, flow, parent);
      else if (block.children) for (const childBlock of block.children) layoutBlock(childBlock, place, flow, parent);
      return;
  }
}

/** The place beside a new bar at the left of `place`: a quote's or a callout's. */
function besideBar(place: Place, flow: Flow, size: number, color: Rgb): Place {
  const indent = indentWithin(place, spacing.quoteIndent * size, size);
  return {
    ...place,
    x: place.x + indent,
    width: place.width - indent,
    nesting: place.nesting + 1,
    quoteBars: indent > 0 ? [...place.quoteBars, { x: place.x + 1.5, quote: ++flow.quoteCount, color }] : place.quoteBars,
  };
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

/** Line height of body text, as a multiple of its size. */
const bodyLineHeight = 1.45;

function bodyStyle(place: Place, size: number): TextBlockStyle {
  return { size, lineHeight: bodyLineHeight, bold: place.isBold, italic: false, mono: false, color: place.color, wrap: "words" };
}

function lines(content: readonly Inline[], style: TextBlockStyle, place: Place, flow: Flow): TextLine[] {
  return layoutLines(content, style, place.x, place.width, flow.input.fonts, style.wrap === "anywhere" ? "left" : place.align);
}

interface FragmentInput {
  readonly height: number;
  readonly before: number;
  readonly layers: Layer[];
  readonly links?: Fragment["links"];
  readonly keepWithPrevious?: boolean;
  readonly headings?: Fragment["headings"];
  readonly baseline?: number;
  readonly repeatedHeader?: RepeatedHeader;
  readonly tallRows?: TallRows;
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
    ...(input.headings?.length ? { headings: input.headings } : {}),
    ...(input.baseline !== undefined ? { baseline: input.baseline } : {}),
    ...(input.repeatedHeader ? { repeatedHeader: input.repeatedHeader } : {}),
    ...(input.tallRows ? { tallRows: input.tallRows } : {}),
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
  readonly heading?: { readonly level: number; readonly title: string };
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
      ...(index === 0 && shape.heading ? { headings: [{ ...shape.heading, y: 0 }] } : {}),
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
    layoutPlaceholder(source.kind === "skipped" ? source.reason : "unreadable", alt, undefined, block, place, flow, parent);
    return;
  }
  let width: number;
  let height: number;
  if (givenWidth !== undefined && givenHeight !== undefined) [width, height] = [givenWidth, givenHeight];
  else if (givenWidth !== undefined) [width, height] = [givenWidth, (givenWidth * natural.height) / natural.width];
  else if (givenHeight !== undefined) [width, height] = [(givenHeight * natural.width) / natural.height, givenHeight];
  else [width, height] = [natural.width, natural.height];
  const share = flow.input.pictureScale ?? 1;
  width *= pointsPerPixel * share;
  height *= pointsPerPixel * share;
  // Scale down to fit the column, keeping the aspect ratio.
  // The first line of the caption gets room on the same page.
  const captionRoom = imageCaption(attrs) ? flow.input.fontSize * (spacing.captionBefore + captionScale * bodyLineHeight) : 0;
  const fit = Math.min(1, place.width / width, (flow.input.height - captionRoom) / height);
  width *= fit;
  height *= fit;
  if (source.kind === "skipped") {
    layoutPlaceholder(source.reason, alt, { width, height }, block, place, flow, parent);
    return;
  }
  const node = child(parent, "Figure", alt);
  const size = flow.input.fontSize;
  pushFragment(flow, place, {
    height,
    before: spacing.imageBefore * size,
    layers: [{ node, paints: [{ kind: "image", x: place.x + alignedBy(block, place.width - width), y: 0, width, height, image: source.index, isArtifact: false }] }],
  });
  flow.gap = spacing.imageAfter * size;
}

/** How far from the left of the column an image's part goes, with `room` to spare beside it. */
function alignedBy(block: Block, room: number): number {
  const align = imageAlign(block.attrs);
  return align === "right" ? room : align === "center" ? room / 2 : 0;
}

/** Size of a caption's text, as a part of the body text's. */
const captionScale = 0.88;

/** An image's caption: small lines under it, placed as it is. The first line stays on the image's page. */
function layoutCaption(block: Block, place: Place, flow: Flow, parent: StructNode): void {
  const caption = imageCaption(block.attrs);
  if (!caption) return;
  const size = flow.input.fontSize;
  const text = lines([{ text: caption }], { ...bodyStyle(place, size * captionScale), color: colors.muted }, place, flow);
  const placed = text.map((line) => {
    const by = alignedBy(block, place.width - line.width);
    return { ...line, paints: line.paints.map((paint) => (paint.kind === "text" ? { ...paint, x: paint.x + by } : paint)) };
  });
  flow.gap = spacing.captionBefore * size;
  flow.keepNext = true;
  pushLines(flow, place, placed, child(parent, "P"), { before: 0, after: spacing.imageAfter * size });
}

/**
 * A chart block drawn as vector shapes and text from the charts package's own SVG, tagged as a Figure. A chart that
 * can't be drawn (a spec the data doesn't fit, past `maxCharts`) is written as its title instead.
 */
function layoutChart(block: Block, place: Place, flow: Flow, parent: StructNode): void {
  const share = flow.input.pictureScale ?? 1;
  const { chartHeight } = flow.input;
  const space = chartHeight === undefined ? undefined : { width: place.width, height: chartHeight * share };
  let picture = flow.chartCount < maxCharts ? chartPicture(block, space, flow.input.chartFiles) : null;
  if (picture && flow.chartSvgLength + picture.svg.length > maxChartSvgLength) picture = null;
  if (!picture) {
    const text = chartFallbackText(block);
    layoutBlock({ id: `${block.id}/chart`, type: "paragraph", content: [{ text }] }, place, flow, parent);
    return;
  }
  flow.chartCount++;
  flow.chartSvgLength += picture.svg.length;
  const size = flow.input.fontSize;
  // Without a space to fill, a chart is drawn at its natural size in points (0.75 per CSS pixel). It is scaled down to fit the column and the page.
  // One with its own proportions can be limited by the width, so its width shrinks with the slide too.
  const width = place.width * (picture.isFixedShape ? share : 1);
  const scale = Math.min(space ? space.height / picture.height : pointsPerPixel * share, width / picture.width, flow.input.height / picture.height);
  const node = child(parent, "Figure", picture.alt);
  pushFragment(flow, place, {
    height: picture.height * scale,
    before: spacing.imageBefore * size,
    layers: [{ node, paints: chartPaints(picture, scale, place.x, flow.input.fonts) }],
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
function layoutPlaceholder(reason: ImageSkipReason, alt: string | undefined, box: { width: number; height: number } | undefined, block: Block, place: Place, flow: Flow, parent: StructNode): void {
  const size = flow.input.fontSize;
  const label = alt ?? placeholderLabels[reason];
  const node = child(parent, "Figure", label);
  const padding = size * 0.75;
  const width = Math.min(place.width, Math.max(box?.width ?? place.width, size * 12));
  const x = place.x + alignedBy(block, place.width - width);
  const style: TextBlockStyle = { size: size * 0.9, lineHeight: 1.3, bold: false, italic: true, mono: false, color: colors.muted, wrap: "words" };
  const textLines = layoutLines([{ text: label }], style, x + padding, Math.max(width - padding * 2, size * 4), flow.input.fonts);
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
          { kind: "rect", x, y: 0, width, height, color: colors.codeBackground, isArtifact: true },
          { kind: "box", x, y: 0, width, height, lineWidth: 0.75, color: colors.rule, isArtifact: true },
        ],
      },
      { node, paints },
    ],
  });
  flow.gap = spacing.imageAfter * size;
}

// ---- Tables ----

/** The most pages that rows and columns taller than a page may take in one document: text in a very narrow column takes a page for every few words. */
export const maxTallRowPages = 2_000;

/** Throws `PdfExportError` when tall rows take more pages than an export writes. */
export function checkTallRowPages(count: number): void {
  if (count > maxTallRowPages) throw new PdfExportError("too_large", `Table rows or columns taller than a page would take more than ${maxTallRowPages} pages`, "Give the column with the long text more width, or move the text out of it.");
}

/** The most paints tall rows add to later pages of one document. Past it their pages have no repeated header, and only borders around cells with content. */
const maxRepeatedPaints = 50_000;

/** Lays blocks out in a column of their own, no fragment taller than `room`: what a table cell or a column of a layout holds. */
function stackWithin(blocks: readonly Block[], place: Place, room: number, flow: Flow, parent: StructNode, anchors: string[] = [], fontSize = flow.input.fontSize): CellContent["items"] {
  const inner: Flow = { ...flow, input: { ...flow.input, fontSize, x: place.x, width: place.width, height: room }, fragments: [], gap: 0, keepNext: false, anchors };
  for (const block of blocks) layoutBlock(block, place, inner, parent);
  flow.quoteCount = inner.quoteCount;
  flow.chartCount = inner.chartCount;
  flow.chartSvgLength = inner.chartSvgLength;
  flow.repeatedPaints = inner.repeatedPaints;
  flow.tallRowPages = inner.tallRowPages;
  let top = 0;
  return inner.fragments.flatMap((fragment) => (fragment.tallRows ? tallRowFragments(fragment, room, room, true)! : [fragment])).map((fragment, index) => {
    const space = index === 0 ? 0 : fragment.spaceBefore;
    top += space;
    const item = { fragment, top, space };
    top += fragment.height;
    return item;
  });
}

/** Columns side by side, as one table row without borders, so they go on over pages the way a row does. One after the other when they would be too narrow. */
function layoutColumns(layout: Block, place: Place, flow: Flow, parent: StructNode): void {
  const size = flow.input.fontSize;
  const node = child(parent, "Div");
  const columns = layout.children ?? [];
  const gap = spacing.columnGap * size;
  const width = (place.width - gap * (columns.length - 1)) / Math.max(columns.length, 1);
  if (columns.length < 2 || columns.length > MAX_COLUMNS || width < size * spacing.minLayoutColumn) {
    for (const column of columns) layoutBlock(column, place, flow, node);
    return;
  }
  const row = columns.map((column, index): CellContent => {
    const x = place.x + index * (width + gap);
    const items = stackWithin(column.children ?? [], { ...place, x, width, quoteBars: [] }, flow.input.height, flow, child(node, "Div"), [column.id]);
    return { cell: { block: column, row: 0, column: index, rowspan: 1, colspan: 1 }, isHeader: false, x, width, items };
  });
  const group: RowGroup = { rows: [row], start: 0, emptyRowHeight: size * 1.45, padding: 0, isBorderless: true };
  const [whole] = rowGroupPieces(group, { first: Infinity, later: Infinity, isPageStart: true, hasEmptyCells: false })!;
  if (whole!.height > flow.input.height + 0.001) {
    flow.tallRowPages += Math.ceil(whole!.height / flow.input.height) + 1;
    checkTallRowPages(flow.tallRowPages);
    pushFragment(flow, place, { height: whole!.height, before: 0, layers: [], tallRows: { group, hasEmptyCells: false } });
  } else {
    flow.anchors.push(...whole!.anchors);
    pushFragment(flow, place, { height: whole!.height, before: 0, layers: whole!.layers, links: whole!.links, headings: whole!.headings });
  }
  flow.gap = place.paragraphAfter;
}

function layoutTable(table: Block, place: Place, flow: Flow, parent: StructNode): void {
  const result = tableGrid(table);
  if (!result.ok) {
    // Too large to read as a grid: keep the text, cell by cell.
    for (const row of table.children ?? []) for (const cell of row.children ?? []) for (const block of cell.children ?? []) layoutBlock(block, place, flow, parent);
    return;
  }
  const grid = result.value;
  const fullSize = flow.input.fontSize;
  const node = child(parent, "Table");
  flow.gap = Math.max(flow.gap, spacing.tableBefore * fullSize);

  if (grid.caption) {
    const style: TextBlockStyle = { ...bodyStyle(place, fullSize * 0.95), italic: true, color: colors.muted };
    const captionNode = child(node, "Caption");
    pushLines(flow, place, lines(grid.caption.content ?? [], style, place, flow), captionNode, { before: 0, after: spacing.captionAfter * fullSize });
    flow.keepNext = true;
  }
  if (grid.rows.length === 0 || grid.columnCount === 0) {
    flow.gap = Math.max(flow.gap, spacing.tableAfter * fullSize);
    return;
  }

  const isHeaderColumn = (column: number) => grid.columns[column]?.attrs?.header === true;
  const isHeaderCell = (cell: GridCell) => grid.rows[cell.row]!.attrs?.header === true || isHeaderColumn(cell.column) || cell.block.type === "table_header";
  const longestWords = Array.from({ length: grid.columnCount }, () => 0);
  for (const cell of grid.cells) {
    if (cell.colspan > 1) continue;
    const longest = longestWordIn(cell.block.children ?? [], { ...bodyStyle(place, fullSize), bold: isHeaderCell(cell) }, flow.input.fonts);
    // A hair more, so that rounding doesn't cut the word it was made for.
    longestWords[cell.column] = Math.max(longestWords[cell.column]!, longest + spacing.cellPaddingX * fullSize * 2 + 0.01);
  }
  const { widths, scale } = columnWidths(grid, place.width, spacing.minColumn * fullSize, longestWords, fullSize, pointsPerPixel);
  const size = fullSize * scale;
  const padX = spacing.cellPaddingX * size;
  const padY = spacing.cellPaddingY * size;
  const page = flow.input.height;
  // Nothing in a cell is taller than a page has room for inside the cell's padding.
  const cellRoom = Math.max(page - padY * 2, size * 10);
  const columnX: number[] = [];
  let edge = place.x;
  for (const width of widths) {
    columnX.push(edge);
    edge += width;
  }
  const rowNodes = grid.rows.map(() => child(node, "TR"));

  // Cells, in row order, each laid out once in its own flow.
  const cellsByRow: CellContent[][] = grid.rows.map(() => []);
  for (const cell of grid.cells) {
    const isHeader = isHeaderCell(cell);
    const align = grid.columns[cell.column]?.attrs?.align;
    const cellNode = child(rowNodes[cell.row]!, isHeader ? "TH" : "TD");
    let cellWidth = 0;
    for (let column = cell.column; column < cell.column + cell.colspan; column++) cellWidth += widths[column]!;
    const x = columnX[cell.column]! + padX;
    const width = Math.max(cellWidth - padX * 2, size);
    const cellPlace: Place = {
      x,
      width,
      quoteBars: [],
      color: colors.text,
      paragraphAfter: spacing.cellParagraphAfter * size,
      listDepth: 0,
      nesting: place.nesting + 1,
      isBold: isHeader,
      align: align === "center" || align === "right" ? align : "left",
    };
    const items = stackWithin(cell.block.children ?? [], cellPlace, cellRoom, flow, cellNode, [], size);
    cellsByRow[cell.row]!.push({ cell, isHeader, x: columnX[cell.column]!, width: cellWidth, items });
  }

  // Rows joined by a cell that spans them are one group: a page break falls inside it only when it is taller than a page.
  const groups: { start: number; end: number }[] = [];
  for (let start = 0; start < grid.rows.length; ) {
    let end = start;
    for (let row = start; row <= end; row++) for (const content of cellsByRow[row]!) end = Math.max(end, content.cell.row + content.cell.rowspan - 1);
    groups.push({ start, end });
    start = end + 1;
  }
  let headerRows = 0;
  while (headerRows < grid.rows.length && grid.rows[headerRows]!.attrs?.header === true) headerRows++;
  const headerGroups = groups.filter((group) => group.start < headerRows).length;

  const rowGroups = groups.map(({ start, end }): RowGroup => ({ rows: cellsByRow.slice(start, end + 1), start, emptyRowHeight: size * 1.45 + padY * 2, padding: padY }));
  // Each group on its own, as tall as it wants to be: the tallest cell of each row; a cell that spans rows adds what they lack to its last one.
  const wholeGroups = rowGroups.map((group) => rowGroupPieces(group, { first: Infinity, later: Infinity, isPageStart: true, hasEmptyCells: true })![0]!);
  const headerHeight = wholeGroups.slice(0, headerGroups).reduce((sum, group) => sum + group.height, 0);
  // Header rows are repeated only while they leave most of a page for the rows below them.
  const isRepeating = headerGroups > 0 && headerGroups < groups.length && headerHeight <= page * 0.4;

  const isShort = wholeGroups.reduce((sum, group) => sum + group.height, 0) <= page * spacing.uncutTable;

  let repeatedHeader: RepeatedHeader | undefined;
  const headerFragments: Fragment[] = [];
  wholeGroups.forEach((whole, index) => {
    const isBody = index >= headerGroups;
    // A body's first row stays with the header rows above it, and header rows stay together. So do all rows of a short table.
    const keepWithPrevious = index > 0 && (index <= headerGroups || isShort);
    if (whole.height > page - (isBody && isRepeating ? headerHeight : 0) + 0.001) {
      const group = rowGroups[index]!;
      const cells = group.rows.flat();
      // Something taller than the page has room for under the header rows takes a page without them.
      const isUnderHeader = isBody && isRepeating && cells.every((cell) => cell.items.every((item) => item.fragment.height + padY * 2 <= page - headerHeight));
      const headerPaints = isUnderHeader ? headerFragments.reduce((sum, header) => sum + header.layers.reduce((count, layer) => count + layer.paints.length, 0), 0) : 0;
      const pageCount = Math.ceil(whole.height / Math.max(page - headerHeight, size)) + 1;
      flow.tallRowPages += pageCount;
      checkTallRowPages(flow.tallRowPages);
      const cost = pageCount * (cells.length + headerPaints);
      const isAffordable = flow.repeatedPaints + cost <= maxRepeatedPaints;
      if (isAffordable) flow.repeatedPaints += cost;
      pushFragment(flow, place, {
        height: whole.height,
        before: 0,
        layers: [],
        keepWithPrevious,
        tallRows: { group, hasEmptyCells: isAffordable },
        ...(isUnderHeader && isAffordable && repeatedHeader ? { repeatedHeader } : {}),
      });
    } else {
      flow.anchors.push(...whole.anchors);
      pushFragment(flow, place, { height: whole.height, before: 0, layers: whole.layers, links: whole.links, keepWithPrevious, ...(isBody && repeatedHeader ? { repeatedHeader } : {}) });
    }
    if (index < headerGroups) {
      headerFragments.push(flow.fragments[flow.fragments.length - 1]!);
      if (index === headerGroups - 1 && isRepeating) repeatedHeader = { fragments: headerFragments.map(repeatedCopy), height: headerHeight };
    }
  });
  flow.gap = spacing.tableAfter * fullSize;
}

/** The fragments that draw a fragment of tall table rows, one page each. Null when `first` has no room for a start and isn't a whole page. */
export function tallRowFragments(fragment: Fragment, first: number, later: number, isPageStart: boolean): Fragment[] | null {
  const { tallRows, ...shared } = fragment;
  const pieces = rowGroupPieces(tallRows!.group, { first, later, isPageStart, hasEmptyCells: tallRows!.hasEmptyCells });
  return (
    pieces?.map((piece, index) => {
      if (index === 0) return { ...shared, ...piece, layers: [...fragment.layers, ...piece.layers], anchors: [...fragment.anchors, ...piece.anchors] };
      return { ...shared, ...piece, spaceBefore: 0, keepWithPrevious: false };
    }) ?? null
  );
}

/** A header row as it is drawn again on a later page: decoration only, so the structure tree holds it once. */
function repeatedCopy(fragment: Fragment): Fragment {
  const { headings: _headings, repeatedHeader: _repeated, ...rest } = fragment;
  return {
    ...rest,
    spaceBefore: 0,
    keepWithPrevious: false,
    anchors: [],
    layers: fragment.layers.map((layer) => ({ node: null, paints: layer.paints })),
    quoteBars: fragment.quoteBars.map((bar) => ({ ...bar, joinsAbove: false })),
  };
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
    // A marker stands beside its item's text, so the text stays at the left.
    align: "left",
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
