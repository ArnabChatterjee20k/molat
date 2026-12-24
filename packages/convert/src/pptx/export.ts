// Molat Doc → .pptx (PresentationML, ECMA-376 transitional). Slides come from toSlides: one per
// heading at `headingLevel` or horizontal rule, the same split as the presentation element.
import { type LoadChartFile, loadChartFiles, type LoadedChartFiles, resolveChartSources } from "@molat/charts";
import { zipSync, strToU8, type Zippable } from "fflate";
import { mathAsCode, mathBlockAsCode, texOf } from "@molat/engine/math";
import type { Block, Doc, ImageAlign, Inline, Mark } from "@molat/engine";
import { calloutTone, calloutTones, imageAlign, imageCaption, isTextRun, mediaAsText, partsOfToggle, withSuggestionsResolved, withContentsWritten } from "@molat/engine";
import { withCaptionParagraphs } from "../captions.ts";
import { checkExportSize } from "../export-size.ts";
import { withNestingCapped } from "../nesting.ts";
import { officeMathFor, officeMathNamespace } from "../math-writer.ts";
import type { OfficeMath } from "../office-math.ts";
import { toSlides, type Slide } from "@molat/present";
import { el, escapeText, xmlDeclaration } from "../xml.ts";
import { canonicalMime, extensionOf, fromDataUrl, imageLoadConcurrency, mapWithLimit, pixelSizeOf, type ImageBytes } from "../image.ts";
import { isExportableHref, isExportableImageSrc } from "../url.ts";
import { chartTitle, maxCharts } from "../docx/chart.ts";
import { chartXml, renderedChart } from "./chart.ts";
import { gap, halves, placeFigures, type Box } from "./layout.ts";
import { characterWidth, slideTable, splitTable, tableHeight, tableXml, type CellText, type SlideTable } from "./table.ts";
import {
  bodyBox,
  contentTypesXml,
  notesBodyBox,
  notesMasterXml,
  notesSlideImageBox,
  ns,
  presentationXml,
  presPropsXml,
  relationshipsXml,
  relTypes,
  shapeTreeStart,
  slideLayoutXml,
  slideMasterXml,
  tableStylesXml,
  themeXml,
  titleBox,
  viewPropsXml,
  type Relationship,
} from "./parts.ts";

export interface PptxExportOptions {
  /** Pending suggestions, on text and on blocks: "original" (the default) writes the document as if all were rejected, "accepted" as if all were accepted. */
  readonly suggestions?: "original" | "accepted";
  /** Headings at this level (1 to 6) or above start slides. Default: the highest level the document has more than once, as in the presentation element. */
  readonly headingLevel?: number;
  /** Top-level blocks of this type are speaker notes, written to each slide's notes page. Default "notes". */
  readonly notesType?: string;
  /**
   * Loads the data of a chart that keeps it in an uploaded file, such as `fetchChartData` from `@molat/charts`. By
   * default nothing is fetched, and such a chart is written as its title; so is one whose file fails to load, or past
   * `MAX_CHART_FILES`, `MAX_CHART_FILES_LENGTH` or `CHART_FILES_TIMEOUT_MS`.
   */
  readonly loadChartFile?: LoadChartFile;
  /**
   * Returns the bytes of an image block's `src`. The default reads `data:` URLs only. When it returns
   * null, the picture links to `src` instead, unless `src` is a `data:` URL: then it is left out. Sources
   * that fail `isSafeImageUrl` (as written or with character references decoded) or name a network
   * path are never loaded or linked; formats PowerPoint cannot hold are left out.
   */
  readonly loadImage?: (src: string) => ImageBytes | null | Promise<ImageBytes | null>;
}

/** Formats PowerPoint shows without a fallback picture. */
const pictureExtensions = new Set(["png", "jpeg", "gif", "bmp", "tiff", "emf", "wmf"]);
/** PowerPoint has nine paragraph levels (0 to 8). */
const maxLevel = 8;
const emuPerPixel = 9525;
/** The largest width or height an image is read as, in pixels; keeps sizes finite in EMUs. */
const maxPixelSize = 100_000;
const listStep = 342900;
const quoteStep = 457200;
const maxIndent = listStep * (maxLevel + 1);
const bodySize = 2400;
const codeSize = 2000;
const notesSize = 1200;
const captionSize = 1400;
const headingSizes = [3600, 3200, 2800, 2400, 2400, 2400];
/** EMU in a hundredth of a point. */
const emuPerSizeUnit = 127;
/** Space above each paragraph, in hundredths of a point. */
const spaceBefore = 600;
/** What one deck draws of charts and tables; past it a chart is written as its title and a table as lines of text. */
const maxChartShapes = 5_000;
const maxChartCsvLength = 1_000_000;
const maxTableSlots = 5_000;
/** A slide's text is set smaller to fit, down to this share of its size (12 points for body text); what doesn't fit then goes on over more slides. */
const smallestTextScale = 0.5;

type ImagePart = { readonly kind: "embedded"; readonly target: string } | { readonly kind: "linked"; readonly target: string };

interface PackageContext {
  readonly chartFiles: LoadedChartFiles;
  /** Writes formulas; null when the document has none. */
  readonly math: OfficeMath | null;
  readonly images: Map<string, ImagePart>;
  readonly imagePixelSizes: Map<string, { width: number; height: number } | null>;
  readonly media: Map<string, Uint8Array>;
  readonly mediaExtensions: Map<string, string>;
}

/** One part's relationships (a slide or a notes page), grown as links and pictures are written. */
class PartRelationships {
  readonly list: Relationship[] = [];
  readonly #byTarget = new Map<string, string>();

  add(type: string, target: string, isExternal = false): string {
    const key = `${type} ${target}`;
    const known = this.#byTarget.get(key);
    if (known) return known;
    const id = `rId${this.list.length + 1}`;
    this.list.push({ id, type, target, isExternal });
    this.#byTarget.set(key, id);
    return id;
  }
}

type Bullet = { readonly kind: "char"; readonly char: string; readonly font?: string } | { readonly kind: "number"; readonly startAt: number };

/** One paragraph of a slide's text, flattened out of the block tree. */
interface TextLine {
  readonly content: readonly Inline[];
  readonly left: number;
  readonly level: number;
  readonly bullet: Bullet | null;
  readonly size: number;
  readonly isBold: boolean;
  readonly isCode: boolean;
  /** Whether it is one formula, on a line of its own. */
  readonly isEquation?: boolean;
  readonly isQuote: boolean;
  readonly align?: ImageAlign;
}

/** A picture, a chart or a table on a slide, in document order. */
type SlideFigure = { readonly kind: "image" | "chart"; readonly block: Block } | { readonly kind: "table"; readonly table: SlideTable<TextLine> };

interface SlideContent {
  readonly lines: TextLine[];
  readonly figures: SlideFigure[];
  /** The share of its size the text is set in, on a slide that goes on over several; otherwise what fits its box. */
  readonly textScale?: number;
}

/** What is left of the deck's limits on charts and tables. */
interface DrawingBudget {
  /** The data of charts that keep it in a file. */
  readonly chartFiles: LoadedChartFiles;
  charts: number;
  chartShapes: number;
  chartCsvLength: number;
  tableSlots: number;
}

/** Writes a Molat document as a .pptx file, one slide per heading at `headingLevel` or horizontal rule. */
export async function exportPptx(doc: Doc, options: PptxExportOptions = {}): Promise<Uint8Array> {
  checkExportSize(doc.blocks);
  const level = options.headingLevel;
  // A chart that follows a table is drawn with the table's data as it is now.
  const written = withContentsWritten(resolveChartSources(withSuggestionsResolved(doc, options.suggestions ?? "original")));
  const chartFiles = await loadChartFiles(written.blocks, options.loadChartFile);
  const slides = toSlides(written, {
    ...(typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6 ? { headingLevel: level } : {}),
    ...(options.notesType ? { notesType: options.notesType } : {}),
  });
  const budget: DrawingBudget = { chartFiles, charts: maxCharts, chartShapes: maxChartShapes, chartCsvLength: maxChartCsvLength, tableSlots: maxTableSlots };
  // Notes hold no pictures, so a caption there is text.
  const math = await officeMathFor(written.blocks, maxEquationXml);
  const contents = slides.map((slide) => ({ slide, body: flatten(slide.body, bodySize, budget, math), notes: flatten(withCaptionParagraphs(withNestingCapped(slide.notes)), notesSize, null, null) }));
  const ctx: PackageContext = { chartFiles, math, images: new Map(), imagePixelSizes: new Map(), media: new Map(), mediaExtensions: new Map() };
  await loadImages(
    contents.flatMap((content) => content.body.figures).flatMap((figure) => (figure.kind === "image" ? [figure.block] : [])),
    ctx,
    options.loadImage ?? fromDataUrl,
  );

  const parts: Record<string, string> = {};
  // A deck with nothing in it still opens, as one empty slide.
  const deck = contents.length > 0 ? contents.flatMap((content) => slidesThatFit(content, ctx)) : [{ slide: null, body: { lines: [], figures: [] }, notes: { lines: [], figures: [] } }];
  const notesSlides: number[] = [];
  const presentationRels = new PartRelationships();
  presentationRels.add(relTypes.slideMaster, "slideMasters/slideMaster1.xml");
  const slideRelIds: string[] = [];
  deck.forEach((content, i) => {
    const n = i + 1;
    slideRelIds.push(presentationRels.add(relTypes.slide, `slides/slide${n}.xml`));
    const rels = new PartRelationships();
    rels.add(relTypes.slideLayout, "../slideLayouts/slideLayout1.xml");
    parts[`ppt/slides/slide${n}.xml`] = slideXml(content.slide, content.body, rels, ctx);
    const hasNotes = content.notes.lines.some((line) => line.content.length > 0);
    if (hasNotes) {
      notesSlides.push(n);
      rels.add(relTypes.notesSlide, `../notesSlides/notesSlide${n}.xml`);
      const notesRels = new PartRelationships();
      notesRels.add(relTypes.notesMaster, "../notesMasters/notesMaster1.xml");
      notesRels.add(relTypes.slide, `../slides/slide${n}.xml`);
      parts[`ppt/notesSlides/notesSlide${n}.xml`] = notesSlideXml(content.notes, notesRels);
      parts[`ppt/notesSlides/_rels/notesSlide${n}.xml.rels`] = relationshipsXml(notesRels.list);
    }
    parts[`ppt/slides/_rels/slide${n}.xml.rels`] = relationshipsXml(rels.list);
  });
  const notesMasterRelId = notesSlides.length > 0 ? presentationRels.add(relTypes.notesMaster, "notesMasters/notesMaster1.xml") : undefined;
  presentationRels.add(relTypes.presProps, "presProps.xml");
  presentationRels.add(relTypes.viewProps, "viewProps.xml");
  presentationRels.add(relTypes.theme, "theme/theme1.xml");
  presentationRels.add(relTypes.tableStyles, "tableStyles.xml");

  Object.assign(parts, {
    "[Content_Types].xml": contentTypesXml(deck.length, notesSlides, ctx.mediaExtensions),
    "_rels/.rels": relationshipsXml([{ id: "rId1", type: relTypes.officeDocument, target: "ppt/presentation.xml" }]),
    "ppt/presentation.xml": presentationXml(slideRelIds, notesMasterRelId),
    "ppt/_rels/presentation.xml.rels": relationshipsXml(presentationRels.list),
    "ppt/presProps.xml": presPropsXml(),
    "ppt/viewProps.xml": viewPropsXml(),
    "ppt/tableStyles.xml": tableStylesXml(),
    "ppt/slideMasters/slideMaster1.xml": slideMasterXml(),
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": relationshipsXml([
      { id: "rId1", type: relTypes.slideLayout, target: "../slideLayouts/slideLayout1.xml" },
      { id: "rId2", type: relTypes.theme, target: "../theme/theme1.xml" },
    ]),
    "ppt/slideLayouts/slideLayout1.xml": slideLayoutXml(),
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": relationshipsXml([{ id: "rId1", type: relTypes.slideMaster, target: "../slideMasters/slideMaster1.xml" }]),
    "ppt/theme/theme1.xml": themeXml("Molat"),
  });
  if (notesSlides.length > 0) {
    parts["ppt/notesMasters/notesMaster1.xml"] = notesMasterXml();
    parts["ppt/notesMasters/_rels/notesMaster1.xml.rels"] = relationshipsXml([{ id: "rId1", type: relTypes.theme, target: "../theme/theme2.xml" }]);
    parts["ppt/theme/theme2.xml"] = themeXml("Molat Notes");
  }

  const files: Zippable = {};
  // Fixed timestamps make the same document produce the same bytes; content types go first.
  const mtime = new Date(1980, 0, 1);
  files["[Content_Types].xml"] = [strToU8(parts["[Content_Types].xml"]!), { mtime }];
  for (const [path, xml] of Object.entries(parts)) {
    if (path === "[Content_Types].xml") continue;
    // A very short part, such as a slide's list of links, costs as much time to compress as a slide and saves about 150 bytes.
    files[path] = [strToU8(xml), xml.length < minCompressedLength ? { mtime, level: 0 } : { mtime }];
  }
  for (const [path, bytes] of ctx.media) files[path] = [bytes, { level: 0, mtime }];
  return zipSync(files);
}

const minCompressedLength = 512;

interface Frame {
  readonly block: Block;
  readonly left: number;
  readonly level: number;
  readonly isQuote: boolean;
  readonly bullet: Bullet | null;
}

/**
 * Flattens blocks into paragraphs and figures. It walks with its own stack, so deep nesting can't
 * overflow the call stack; indents stop growing past PowerPoint's nine levels. Without a budget (speaker notes,
 * a table's cells) charts and tables are written as text.
 */
function flatten(blocks: readonly Block[], baseSize: number, budget: DrawingBudget | null, equations: OfficeMath | null): SlideContent {
  const lines: TextLine[] = [];
  const figures: SlideFigure[] = [];
  const stack: Frame[] = [];
  const pushAll = (children: readonly Block[], frame: Omit<Frame, "block" | "bullet">) => {
    for (let i = children.length - 1; i >= 0; i--) stack.push({ ...frame, block: children[i]!, bullet: null });
  };
  pushAll(blocks, { left: 0, level: 0, isQuote: false });
  const deeper = (left: number, step: number) => Math.min(left + step, maxIndent);
  while (stack.length > 0) {
    const { block, left, level, isQuote, bullet } = stack.pop()!;
    const line = (content: readonly Inline[], extra: Partial<TextLine> = {}) =>
      lines.push({ content, left, level, bullet, size: baseSize, isBold: false, isCode: false, isQuote, ...extra });
    switch (block.type) {
      case "paragraph":
        line(block.content ?? []);
        break;
      case "heading": {
        const headingLevel = typeof block.attrs?.level === "number" ? Math.min(Math.max(Math.floor(block.attrs.level), 1), 6) : 1;
        line(block.content ?? [], { size: Math.round((baseSize * headingSizes[headingLevel - 1]!) / bodySize), isBold: true });
        break;
      }
      case "code_block":
        line(block.content ?? [], { size: Math.round((baseSize * codeSize) / bodySize), isCode: true });
        break;
      case "math_block":
        if (equations?.reserve(texOf(block.attrs))) line([{ type: "math", attrs: { tex: texOf(block.attrs) } }], { isEquation: true });
        // TeX that can't be an equation is code, over as many lines and slides as it takes.
        else line(mathBlockAsCode(block).content!, { size: Math.round((baseSize * codeSize) / bodySize), isCode: true });
        break;
      case "image":
        figures.push({ kind: "image", block });
        break;
      case "video_player":
      case "audio_player":
      case "file_download":
        line(mediaAsText(block).content ?? []);
        break;
      case "chart":
        if (budget && spendOnChart(block, budget)) figures.push({ kind: "chart", block });
        else line([{ text: chartTitle(block) }]);
        break;
      case "table": {
        const pictures: SlideFigure[] = [];
        const table = budget && slideTable<TextLine>(block, budget.tableSlots, (cell) => cellText(cell, pictures, equations));
        if (!table) {
          pushAll(block.children ?? [], { left, level, isQuote });
          break;
        }
        budget.tableSlots -= table.grid.columnCount * table.grid.rows.length;
        if (table.grid.caption?.content?.length) line(table.grid.caption.content, { isBold: true });
        figures.push({ kind: "table", table }, ...pictures);
        break;
      }
      case "horizontal_rule":
        break;
      case "blockquote":
        pushAll(block.children ?? [], { left: deeper(left, quoteStep), level, isQuote: true });
        break;
      case "callout": {
        // Its tone in words above its blocks: PowerPoint has no callout inside a text box.
        const inset = deeper(left, quoteStep);
        line([{ text: calloutTones[calloutTone(block.attrs)] }], { left: inset, isBold: true });
        pushAll(block.children ?? [], { left: inset, level, isQuote });
        break;
      }
      case "toggle": {
        // Everything shows: the title in bold, and what is under it set in.
        const { title, body } = partsOfToggle(block);
        pushAll(body, { left: deeper(left, quoteStep), level, isQuote });
        if (title?.type === "paragraph") line(title.content ?? [], { isBold: true });
        else if (title) pushAll([title], { left, level, isQuote });
        break;
      }
      case "bullet_list":
      case "ordered_list":
      case "task_list": {
        const items = block.children ?? [];
        const start = typeof block.attrs?.start === "number" && Number.isInteger(block.attrs.start) ? Math.min(Math.max(block.attrs.start, 1), 32767) : 1;
        const itemLeft = deeper(left, listStep);
        const itemLevel = Math.min(level + 1, maxLevel);
        for (let i = items.length - 1; i >= 0; i--) {
          const item = items[i]!;
          // A block of another type in a list (only an unknown type can be there) is written as an item holding it.
          const children = item.type === "list_item" || item.type === "task_item" ? item.children ?? [] : [item];
          const itemBullet: Bullet =
            block.type === "ordered_list"
              ? { kind: "number", startAt: Math.min(start + i, 32767) }
              : block.type === "task_list"
                ? { kind: "char", char: item.type === "task_item" && item.attrs?.checked === true ? "☑" : "☐", font: "Segoe UI Symbol" }
                : { kind: "char", char: "•" };
          const first = children[0];
          const firstIsText = first !== undefined && (first.type === "paragraph" || first.type === "heading");
          const rest = firstIsText ? children.slice(1) : children;
          for (let j = rest.length - 1; j >= 0; j--) stack.push({ block: rest[j]!, left: itemLeft, level: itemLevel, isQuote, bullet: null });
          // The item's first paragraph carries the bullet; anything else follows an empty bulleted line.
          stack.push({ block: firstIsText ? first : { id: `${item.id}:bullet`, type: "paragraph", content: [] }, left: itemLeft, level: itemLevel, isQuote, bullet: itemBullet });
        }
        break;
      }
      default:
        // Unknown types keep their text, or their children's.
        if (block.content) line(block.content);
        else if (block.children) pushAll(block.children, { left, level, isQuote });
    }
  }
  return { lines, figures };
}

/** Whether the chart can be drawn within what is left of the budget, which it then takes. */
function spendOnChart(block: Block, budget: DrawingBudget): boolean {
  const length = typeof block.attrs?.csv === "string" ? block.attrs.csv.length : 0;
  if (budget.charts <= 0 || budget.chartShapes <= 0 || length > budget.chartCsvLength) return false;
  budget.charts--;
  budget.chartCsvLength -= length;
  const chart = renderedChart(block, undefined, budget.chartFiles);
  if (!chart) return false;
  const shapes = chart.svg.match(/<(?:rect|circle|line|path|text)\b/g)?.length ?? 0;
  const fits = shapes <= budget.chartShapes;
  // A chart that doesn't fit ends the budget, so the ones after it cost nothing.
  budget.chartShapes = fits ? budget.chartShapes - shapes : 0;
  return fits;
}

/** A cell's paragraphs. Pictures in it go on the slide, since a PowerPoint cell holds only text. */
function cellText(cell: Block, pictures: SlideFigure[], equations: OfficeMath | null): CellText<TextLine> {
  const { lines, figures } = flatten(cell.children ?? [], bodySize, null, equations);
  pictures.push(...figures);
  return { lines, lengths: lines.flatMap((line) => rowWidths(line.content)) };
}

const wideCharacter = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/;

/** How wide a character is, in average ones: a Chinese, Japanese or Korean one is as wide as the text is high. */
function widthOf(character: string): number {
  return wideCharacter.test(character) ? 1 / characterWidth : 1;
}

/** About how wide each row of a formula is, in characters. A fraction or a sum takes the room of two rows. */
function formulaWidths(tex: string): number[] {
  const widths = tex.slice(0, maxMeasuredTex).split("\\\\").map((row) => row.replace(/\\(?:begin|end)\{\w+\*?\}|[{}^_&\s]/g, "").replace(/\\[A-Za-z]+/g, "x").length);
  if (/\\(?:[dt]?frac|[dt]?binom|sum|prod|int)(?![A-Za-z])/.test(tex)) widths.push(0);
  return widths;
}

/** Characters of equations in one file, on top of the TeX each is written as too: about 1,000 long ones. Past this they are code. */
const maxEquationXml = 4_000_000;

/** TeX past this doesn't count for the room a formula takes; no slide has room for more. */
const maxMeasuredTex = 10_000;

/** How wide each row of the content is, in average characters, when only its own line breaks start a row. */
function rowWidths(content: readonly Inline[]): number[] {
  const widths = [0];
  const add = (width: number) => (widths[widths.length - 1]! += width);
  for (const inline of content) {
    if (!isTextRun(inline)) {
      if (inline.type === "hard_break") widths.push(0);
      else if (inline.type === "math") {
        const [first, ...later] = formulaWidths(texOf(inline.attrs));
        add(first!);
        widths.push(...later);
      } else add(1);
      continue;
    }
    for (const character of inline.text) {
      if (character === "\n") widths.push(0);
      else add(character.length > 1 ? 2 : widthOf(character));
    }
  }
  return widths;
}

/** Characters that fit across a box `width` wide, less its margins, with the line's text at `scale` of its size. */
function charactersAcross(line: TextLine, width: number, scale: number): number {
  return Math.max(1, (width - line.left - 2 * 91440) / (line.size * scale * emuPerSizeUnit * characterWidth));
}

function lineHeight(line: TextLine, width: number, scale: number): number {
  const across = charactersAcross(line, width, scale);
  const rows = rowWidths(line.content).reduce((sum, row) => sum + Math.max(1, Math.ceil(row / across)), 0);
  return rows * line.size * scale * emuPerSizeUnit * 1.2 + spaceBefore * emuPerSizeUnit;
}

/** Space above and below the text in its box. */
const boxMargins = 2 * 45720;

/** About how high the lines are in a box `width` wide, with the box's own margins. */
function textHeight(lines: readonly TextLine[], width: number, scale = 1): number {
  return Math.round(lines.reduce((sum, line) => sum + lineHeight(line, width, scale), boxMargins));
}

/** The largest share of its size, in steps of 5% down to `smallestTextScale`, at which the text fits the box. */
function textScaleIn(lines: readonly TextLine[], box: Box): number {
  let [fits, tooLarge] = [Math.round(smallestTextScale * 20), 21];
  while (tooLarge - fits > 1) {
    const middle = Math.floor((fits + tooLarge) / 2);
    if (textHeight(lines, box.cx, middle / 20) <= box.cy) fits = middle;
    else tooLarge = middle;
  }
  return fits / 20;
}

/** Where a slide's body goes: below its title, or the whole slide without one. */
function bodyAreaOf(slide: Slide | null): Box {
  return slide?.title != null ? bodyBox : { x: bodyBox.x, y: titleBox.y, cx: bodyBox.cx, cy: bodyBox.y + bodyBox.cy - titleBox.y };
}

function visibleFigures(content: SlideContent, ctx: PackageContext): SlideFigure[] {
  return content.figures.filter((figure) => figure.kind !== "image" || isPictured(figure.block, ctx));
}

/** Whether the file has the picture of an image block. */
function isPictured(block: Block, ctx: PackageContext): boolean {
  return typeof block.attrs?.src === "string" && ctx.images.has(block.attrs.src);
}

interface DeckSlide {
  readonly slide: Slide | null;
  readonly body: SlideContent;
  readonly notes: SlideContent;
}

/** A long table is set in this size, in hundredths of a point, on the slides it goes on over; smaller than `smallestTableSize` it isn't set to stay on one. */
const longTableSize = 1200;
const smallestTableSize = 1000;
/** A title is repeated up to about this many characters, so a very long one doesn't fill the file. */
const maxRepeatedTitle = 120;

/** The slide, or several when its text or a table doesn't fit: pictures, charts and notes stay on the first, and the later ones repeat the title with "(2/3)". */
function slidesThatFit(given: DeckSlide, ctx: PackageContext): DeckSlide[] {
  const { slide, notes } = given;
  // The caption of a picture that can't be put in the file still says something.
  const captions = given.body.figures.flatMap((figure) => (figure.kind === "image" && !isPictured(figure.block, ctx) && imageCaption(figure.block.attrs) ? [captionLine(imageCaption(figure.block.attrs), figure.block)] : []));
  const withCaptions = captions.length > 0 ? { ...given.body, lines: [...given.body.lines, ...captions] } : given.body;
  const area = bodyAreaOf(slide);
  const { body, more } = withoutLongTables(withCaptions, area, ctx);
  // Text this long goes beside the figures.
  const first = visibleFigures(body, ctx).length > 0 ? halves(area)[0] : area;
  const texts = textHeight(body.lines, first.cx, smallestTextScale) <= first.cy ? null : splitLines(body.lines, first, area);
  const bodies: SlideContent[] = [
    texts ? { ...body, lines: texts[0]!, textScale: smallestTextScale } : body,
    ...(texts ?? []).slice(1).map((lines) => ({ lines, figures: [], textScale: smallestTextScale })),
    ...more,
  ];
  const title = slide?.title ? shortened(slide.title.content ?? [], maxRepeatedTitle) : null;
  return bodies.map((each, index): DeckSlide => {
    if (index === 0) return { slide, body: each, notes };
    const repeated = slide?.title && title ? { ...slide.title, content: [...title, { text: ` (${index + 1}/${bodies.length})` }] } : null;
    return { slide: slide && { ...slide, title: repeated }, body: each, notes: { lines: [], figures: [] } };
  });
}

/** The body without the tables that don't fit the slide at a size people can read, and slides for those. A table with at most a little text above it starts on the first slide. */
function withoutLongTables(body: SlideContent, area: Box, ctx: PackageContext): { body: SlideContent; more: SlideContent[] } {
  const figures = visibleFigures(body, ctx);
  const tables = figures.flatMap((figure) => (figure.kind === "table" ? [figure.table] : []));
  const heightAt = (size: number) => tables.reduce((sum, table) => sum + tableHeight(table, area.cx, size), gap * (tables.length - 1));
  if (tables.length === 0) return { body, more: [] };
  const others = figures.filter((figure) => figure.kind !== "table");
  const height = body.lines.some((line) => line.content.length > 0 || line.bullet) ? textHeight(body.lines, area.cx) : 0;
  const above = height > 0 ? height + gap : 0;
  // A table that fits alone can still be too high for the place it gets beside a chart or text.
  const fits = () => placeOnSlide(area, height, figures).figures.every(({ box }) => box.y + box.cy <= area.y + area.cy);
  if (heightAt(smallestTableSize) <= area.cy && (above + others.length === 0 || fits())) return { body, more: [] };
  const room = others.length === 0 && above <= area.cy * 0.4 ? area.cy - above : 0;
  const parts = tables.flatMap((table, index) => splitTable(table, area.cx, longTableSize, index === 0 ? room : 0, area.cy));
  const slides = parts.flatMap((table): SlideFigure[] => (table ? [{ kind: "table", table }] : []));
  // A slide with nothing else on it isn't left empty, even when the first row is higher than the slide.
  const isAlone = above === 0 && others.length === 0;
  const start = parts[0] || isAlone ? slides.slice(0, 1) : others;
  return { body: { ...body, figures: start }, more: (parts[0] || isAlone ? slides.slice(1) : slides).map((figure) => ({ lines: [], figures: [figure] })) };
}

/** The content's first characters, about `length` of them, with "…" when there are more. */
function shortened(content: readonly Inline[], length: number): Inline[] {
  const short: Inline[] = [];
  let left = length;
  for (const inline of content) {
    if (!isTextRun(inline)) {
      short.push(inline);
      left--;
    } else if (inline.text.length <= left) {
      short.push(inline);
      left -= inline.text.length;
    } else {
      const end = /[\uD800-\uDBFF]/.test(inline.text[left - 1] ?? "") ? left - 1 : left;
      return [...short, { ...inline, text: `${inline.text.slice(0, end).trimEnd()}…` }];
    }
    if (left <= 0) break;
  }
  return short;
}

/** The lines in groups that each fit a box at the smallest size: the first in `first`, the others in `later`. A line longer than a box is split at a space. */
function splitLines(lines: readonly TextLine[], first: Box, later: Box): TextLine[][] {
  const groups: TextLine[][] = [[]];
  let box = first;
  let used = boxMargins;
  const startGroup = () => {
    const last = groups[groups.length - 1]!;
    // A heading goes with the text below it, and so do the few right above it. In a long run of headings only the last one goes.
    const most = last.every((line) => line.isBold) ? 1 : 3;
    const moved: TextLine[] = [];
    while (last.length > 1 && moved.length < most && last[last.length - 1]!.isBold) moved.unshift(last.pop()!);
    groups.push(moved);
    box = later;
    used = textHeight(moved, box.cx, smallestTextScale);
  };
  for (const line of lines) {
    const height = lineHeight(line, box.cx, smallestTextScale);
    if (used + height > box.cy && groups[groups.length - 1]!.length > 0) startGroup();
    if (used + lineHeight(line, box.cx, smallestTextScale) <= box.cy) {
      groups[groups.length - 1]!.push(line);
      used += lineHeight(line, box.cx, smallestTextScale);
      continue;
    }
    // Longer than what is left of an empty box, or of one that holds only the line's heading.
    let rest: TextLine | null = line;
    while (rest) {
      const rowHeight = line.size * smallestTextScale * emuPerSizeUnit * 1.2;
      const rows = Math.max(1, Math.floor((box.cy - used - spaceBefore * emuPerSizeUnit) / rowHeight));
      const [head, tail] = splitContent(rest.content, rows, Math.floor(charactersAcross(line, box.cx, smallestTextScale)));
      const part: TextLine = { ...rest, content: head };
      groups[groups.length - 1]!.push(part);
      used += lineHeight(part, box.cx, smallestTextScale);
      rest = tail.length > 0 ? { ...rest, content: tail, bullet: null } : null;
      if (rest) {
        groups.push([]);
        box = later;
        used = boxMargins;
      }
    }
  }
  return groups;
}

/** The start of the content that takes at most `rows` rows of `across` characters, and the rest. It is cut at a space, also one in an earlier run, unless that leaves half the room empty. */
function splitContent(content: readonly Inline[], rows: number, across: number): [Inline[], Inline[]] {
  const room = rows * across;
  let used = 0;
  let space: { index: number; at: number } | null = null;
  const cutAt = (index: number, at: number): [Inline[], Inline[]] => {
    const inline = content[index]!;
    if (!isTextRun(inline)) return [content.slice(0, index + 1), content.slice(index + 1)];
    const head = inline.text.slice(0, at).trimEnd();
    return [
      [...content.slice(0, index), ...(head ? [{ ...inline, text: head }] : [])],
      [...(at < inline.text.length ? [{ ...inline, text: inline.text.slice(at) }] : []), ...content.slice(index + 1)],
    ];
  };
  for (const [index, inline] of content.entries()) {
    if (!isTextRun(inline)) {
      const rowsOfFormula = inline.type === "math" ? formulaWidths(texOf(inline.attrs)) : [1];
      used += inline.type === "hard_break" ? across : (rowsOfFormula.length - 1) * across + rowsOfFormula.at(-1)!;
      if (used >= room && index + 1 < content.length) return cutAt(index, 0);
      if (inline.type === "hard_break" && used > room / 2) space = { index, at: 0 };
      continue;
    }
    const { text } = inline;
    for (let at = 0; at < text.length; at++) {
      const character = text[at]!;
      used += character === "\n" ? across : widthOf(character);
      if (/\s/.test(character) && used > room / 2) space = { index, at: at + 1 };
      if (used < room) continue;
      if (space) return cutAt(space.index, space.at);
      // Not between the two halves of a surrogate pair.
      return cutAt(index, at + (/[\uD800-\uDBFF]/.test(character) ? 2 : 1));
    }
  }
  return [[...content], []];
}

async function loadImages(images: readonly Block[], ctx: PackageContext, loadImage: (src: string) => ImageBytes | null | Promise<ImageBytes | null>): Promise<void> {
  const sources = new Set<string>();
  for (const block of images) {
    const src = block.attrs?.src;
    if (typeof src === "string" && src && isExportableImageSrc(src)) sources.add(src);
  }
  const list = [...sources];
  const loaded = await mapWithLimit(list, imageLoadConcurrency, async (src) => {
    try {
      return await loadImage(src);
    } catch {
      return null;
    }
  });
  // Media names follow document order, whatever order the loads finished in.
  list.forEach((src, index) => {
    const image = loaded[index];
    const extension = image ? extensionOf(image.mime) : undefined;
    if (image && extension && pictureExtensions.has(extension)) {
      const target = `media/image${ctx.media.size + 1}.${extension}`;
      ctx.media.set(`ppt/${target}`, image.bytes);
      ctx.mediaExtensions.set(extension, canonicalMime(image.mime));
      ctx.imagePixelSizes.set(src, pixelSizeOf(image.bytes));
      ctx.images.set(src, { kind: "embedded", target: `../${target}` });
    } else if (!image && /^https?:/i.test(src)) {
      // Only an absolute web address still resolves once the file leaves the page. Like the DOCX
      // writer with data: sources, anything else it could not embed (data:, relative, blob:) is left out.
      ctx.images.set(src, { kind: "linked", target: src });
    }
  });
}

const placeOnSlide = (area: Box, height: number, figures: readonly SlideFigure[]) =>
  placeFigures(
    area,
    height,
    figures.map((figure) => ({ ...figure, tableHeight: figure.kind === "table" ? (width: number, size: number) => tableHeight(figure.table, width, size) : null })),
  );

function slideXml(slide: Slide | null, content: SlideContent, rels: PartRelationships, ctx: PackageContext): string {
  let shapeId = 1;
  let shapes = "";
  if (slide?.title) {
    const [id, title] = [++shapeId, slide.title.content ?? []];
    shapes += withEquations((math) => titleShapeXml(id, title, rels, math), ctx);
  }
  const figures = visibleFigures(content, ctx);
  // The empty line an editor keeps after a chart or a table is no text to make room for.
  const hasText = figures.some((figure) => figure.kind !== "image") ? content.lines.some((line) => line.content.length > 0 || line.bullet) : content.lines.length > 0;
  const area = bodyAreaOf(slide);
  const textXml = (box: Box) => {
    const [id, scale] = [++shapeId, content.textScale ?? textScaleIn(content.lines, box)];
    return withEquations((math) => textShapeXml(id, "Content", box, content.lines, scale, rels, math), ctx);
  };
  if (figures.every((figure) => figure.kind === "image")) {
    const [textArea, pictureArea] = hasText && figures.length > 0 ? halves(area) : [area, area];
    if (hasText || figures.length === 0) shapes += textXml(textArea);
    figures.forEach((figure, i) => {
      const slotHeight = Math.floor((pictureArea.cy - gap * (figures.length - 1)) / figures.length);
      const slot: Box = { x: pictureArea.x, y: pictureArea.y + i * (slotHeight + gap), cx: pictureArea.cx, cy: slotHeight };
      if (figure.kind === "image") shapes += captionedPictureXml(figure.block, slot, rels, ctx, () => ++shapeId);
    });
  } else {
    const placed = placeOnSlide(area, hasText ? textHeight(content.lines, area.cx) : 0, figures);
    if (hasText) shapes += textXml(placed.text);
    for (const { figure, box, size } of placed.figures) {
      if (figure.kind === "table") {
        const id = ++shapeId;
        shapes += withEquations((math) => tableXml(figure.table, box, size, id, (lines, isHeader) => lines.map((line) => paragraphXml(cellLine(line, size, isHeader), rels, { before: 0, math })).join("")), ctx);
      } else if (figure.kind === "chart") {
        const chart = renderedChart(figure.block, box, ctx.chartFiles);
        if (chart) shapes += chartXml(chart, box, () => ++shapeId);
      } else {
        shapes += captionedPictureXml(figure.block, box, rels, ctx, () => ++shapeId);
      }
    }
  }
  return (
    xmlDeclaration +
    el(
      "p:sld",
      { "xmlns:a": ns.a, "xmlns:r": ns.r, "xmlns:p": ns.p },
      el("p:cSld", undefined, el("p:spTree", undefined, shapeTreeStart() + shapes)) + el("p:clrMapOvr", undefined, el("a:masterClrMapping")),
    )
  );
}

/**
 * A shape, with its formulas as equations for programs that know them and as TeX for the others. PowerPoint writes
 * the whole shape both ways too.
 */
function withEquations(shape: (math: OfficeMath | null) => string, { math }: PackageContext): string {
  const xml = shape(math);
  if (!xml.includes("<a14:m>")) return xml;
  const drawing2010 = "http://schemas.microsoft.com/office/drawing/2010/main";
  return el("mc:AlternateContent", { "xmlns:mc": "http://schemas.openxmlformats.org/markup-compatibility/2006" }, el("mc:Choice", { "xmlns:a14": drawing2010, Requires: "a14" }, xml) + el("mc:Fallback", undefined, shape(null)));
}

/** A cell's line at the size its table is set in. */
function cellLine(line: TextLine, size: number, isHeader: boolean): TextLine {
  const scale = size / bodySize;
  return { ...line, size: Math.round(line.size * scale), left: Math.round(line.left * scale), isBold: line.isBold || isHeader };
}

function titleShapeXml(id: number, content: readonly Inline[], rels: PartRelationships, math: OfficeMath | null): string {
  return el(
    "p:sp",
    undefined,
    el(
      "p:nvSpPr",
      undefined,
      el("p:cNvPr", { id, name: `Title ${id - 1}` }) + el("p:cNvSpPr", undefined, el("a:spLocks", { noGrp: 1 })) + el("p:nvPr", undefined, el("p:ph", { type: "title" })),
    ) +
      el("p:spPr", undefined, transformXml(titleBox)) +
      el("p:txBody", undefined, el("a:bodyPr", undefined, el("a:normAutofit")) + el("a:lstStyle") + el("a:p", undefined, runsXml(content, { math }, rels) + el("a:endParaRPr", { lang: "en-US" }))),
  );
}

/** The font of a text box; without it some programs pick their own. */
const textBoxStyle = el(
  "a:lstStyle",
  undefined,
  Array.from({ length: 9 }, (_, level) => el(`a:lvl${level + 1}pPr`, undefined, el("a:defRPr", undefined, el("a:latin", { typeface: "+mn-lt" })))).join(""),
);

function textShapeXml(id: number, name: string, box: Box, lines: readonly TextLine[], scale: number, rels: PartRelationships, math: OfficeMath | null = null): string {
  // Some programs carry on in the font of the code before a line, so a line after code names its own.
  const firstCode = lines.findIndex((line) => line.isCode || line.content.some((inline) => inline.marks?.some((mark) => mark.type === "code")));
  const paragraphs = lines.length > 0 ? lines.map((line, index) => paragraphXml(line, rels, { isAfterCode: firstCode >= 0 && index > firstCode, math })).join("") : el("a:p", undefined, el("a:endParaRPr", { lang: "en-US", sz: bodySize }));
  return el(
    "p:sp",
    undefined,
    el("p:nvSpPr", undefined, el("p:cNvPr", { id, name: `${name} ${id - 1}` }) + el("p:cNvSpPr", { txBox: 1 }) + el("p:nvPr")) +
      el("p:spPr", undefined, transformXml(box) + el("a:prstGeom", { prst: "rect" }, el("a:avLst")) + el("a:noFill")) +
      el("p:txBody", undefined, el("a:bodyPr", { wrap: "square", rtlCol: 0, anchor: "t" }, el("a:normAutofit", { fontScale: scale < 1 ? Math.round(scale * 100_000) : undefined })) + textBoxStyle + paragraphs),
  );
}

function notesSlideXml(notes: SlideContent, rels: PartRelationships): string {
  const image = el(
    "p:sp",
    undefined,
    el(
      "p:nvSpPr",
      undefined,
      el("p:cNvPr", { id: 2, name: "Slide Image 1" }) +
        el("p:cNvSpPr", undefined, el("a:spLocks", { noGrp: 1, noRot: 1, noChangeAspect: 1 })) +
        el("p:nvPr", undefined, el("p:ph", { type: "sldImg" })),
    ) + el("p:spPr", undefined, transformXml(notesSlideImageBox)),
  );
  const paragraphs = notes.lines.map((line) => paragraphXml(line, rels)).join("");
  const body = el(
    "p:sp",
    undefined,
    el(
      "p:nvSpPr",
      undefined,
      el("p:cNvPr", { id: 3, name: "Notes Placeholder 2" }) + el("p:cNvSpPr", undefined, el("a:spLocks", { noGrp: 1 })) + el("p:nvPr", undefined, el("p:ph", { type: "body", idx: 1 })),
    ) +
      el("p:spPr", undefined, transformXml(notesBodyBox)) +
      el("p:txBody", undefined, el("a:bodyPr") + el("a:lstStyle") + paragraphs),
  );
  return (
    xmlDeclaration +
    el(
      "p:notes",
      { "xmlns:a": ns.a, "xmlns:r": ns.r, "xmlns:p": ns.p },
      el("p:cSld", undefined, el("p:spTree", undefined, shapeTreeStart() + image + body)) + el("p:clrMapOvr", undefined, el("a:masterClrMapping")),
    )
  );
}

function transformXml(box: Box): string {
  return el("a:xfrm", undefined, el("a:off", { x: box.x, y: box.y }) + el("a:ext", { cx: box.cx, cy: box.cy }));
}

function paragraphXml(line: TextLine, rels: PartRelationships, { before = spaceBefore, isAfterCode = false, math = null }: { readonly before?: number; readonly isAfterCode?: boolean; readonly math?: OfficeMath | null } = {}): string {
  let bullet: string;
  if (line.bullet?.kind === "number") bullet = el("a:buFont", { typeface: "+mj-lt" }) + el("a:buAutoNum", { type: "arabicPeriod", startAt: line.bullet.startAt });
  else if (line.bullet?.kind === "char") bullet = (line.bullet.font ? el("a:buFont", { typeface: line.bullet.font }) : "") + el("a:buChar", { char: line.bullet.char });
  else bullet = el("a:buNone");
  const hanging = line.bullet ? Math.min(listStep, line.left) : 0;
  const props = el(
    "a:pPr",
    { marL: line.left, indent: hanging ? -hanging : 0, lvl: line.level || undefined, algn: line.align === "center" ? "ctr" : line.align === "right" ? "r" : undefined },
    el("a:spcBef", undefined, el("a:spcPts", { val: before })) + bullet,
  );
  const base: RunBase = { size: line.size, isBold: line.isBold, isItalic: line.isQuote, isCode: line.isCode, isAfterCode, isEquation: line.isEquation === true, math };
  return el("a:p", undefined, props + runsXml(line.content, base, rels) + el("a:endParaRPr", { lang: "en-US", sz: line.size }));
}

interface RunBase {
  readonly size?: number;
  readonly isBold?: boolean;
  readonly isItalic?: boolean;
  readonly isCode?: boolean;
  /** Code comes before it in its text box. */
  readonly isAfterCode?: boolean;
  /** Whether a formula here is the only thing on its line. */
  readonly isEquation?: boolean;
  /** Writes formulas as equations; without it they are TeX in code. */
  readonly math?: OfficeMath | null;
}

/** The run's link target, when documents may link to it; a refused link, or one within the page, is written as plain text. */
function linkHref(marks: readonly Mark[] | undefined): string | undefined {
  const href = marks?.find((mark) => mark.type === "link")?.attrs?.href;
  return typeof href === "string" && href && !href.startsWith("#") && isExportableHref(href) ? href : undefined;
}

function runsXml(content: readonly Inline[], base: RunBase, rels: PartRelationships): string {
  let xml = "";
  for (const inline of content) {
    if (isTextRun(inline)) {
      xml += textRunsXml(inline.text, inline.marks ?? [], base, rels);
    } else if (inline.type === "hard_break") {
      xml += el("a:br", undefined, runPropsXml(inline.marks ?? [], base, rels));
    } else {
      const formula = mathAsCode(inline);
      if (formula) {
        const equation = base.math?.xml(formula.text, base.isEquation === true, (isSlanted) => el("a:rPr", { lang: "en-US", sz: base.size, b: base.isBold ? 1 : undefined, i: isSlanted ? 1 : 0 }, el("a:latin", { typeface: "Cambria Math" })));
        if (equation) {
          xml += el("a14:m", undefined, equation.replace(/^<m:\w+/, `$& xmlns:m="${officeMathNamespace}"`));
          continue;
        }
        xml += textRunsXml(formula.text, formula.marks ?? [], base, rels);
        continue;
      }
      const attrs = inline.attrs ?? {};
      const label = typeof attrs.text === "string" ? attrs.text : typeof attrs.label === "string" ? attrs.label : "";
      if (label) xml += textRunsXml(inline.type === "mention" ? `@${label}` : label, inline.marks ?? [], base, rels);
    }
  }
  return xml;
}

function textRunsXml(text: string, marks: readonly Mark[], base: RunBase, rels: PartRelationships): string {
  const props = runPropsXml(marks, base, rels);
  let xml = "";
  for (const piece of text.split(/(\r\n|\n|\r)/)) {
    if (!piece) continue;
    if (piece === "\n" || piece === "\r" || piece === "\r\n") xml += el("a:br", undefined, props);
    else xml += el("a:r", undefined, props + `<a:t>${escapeText(piece)}</a:t>`);
  }
  return xml;
}

const namedHighlights: Readonly<Record<string, string>> = {
  yellow: "FFFF00",
  green: "00FF00",
  cyan: "00FFFF",
  magenta: "FF00FF",
  blue: "0000FF",
  red: "FF0000",
  darkblue: "000080",
  darkcyan: "008080",
  darkgreen: "008000",
  darkmagenta: "800080",
  darkred: "800000",
  darkyellow: "808000",
  darkgray: "808080",
  lightgray: "C0C0C0",
  black: "000000",
  white: "FFFFFF",
};

function highlightColor(color: unknown): string {
  if (typeof color === "string") {
    const hex = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color)?.[1];
    if (hex) return (hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex).toUpperCase();
    const key = color.toLowerCase();
    if (Object.hasOwn(namedHighlights, key)) return namedHighlights[key]!;
  }
  return namedHighlights.yellow!;
}

function runPropsXml(marks: readonly Mark[], base: RunBase, rels: PartRelationships): string {
  const has = (type: string) => marks.some((mark) => mark.type === type);
  const isCode = base.isCode || has("code");
  const attrs = {
    lang: "en-US",
    sz: base.size,
    b: base.isBold || has("bold") ? 1 : undefined,
    i: base.isItalic || has("italic") ? 1 : undefined,
    u: has("underline") ? "sng" : undefined,
    strike: has("strike") ? "sngStrike" : undefined,
    baseline: has("superscript") ? 30000 : has("subscript") ? -25000 : undefined,
    dirty: 0,
  };
  let children = "";
  const highlight = marks.find((mark) => mark.type === "highlight");
  if (highlight) children += el("a:highlight", undefined, el("a:srgbClr", { val: highlightColor(highlight.attrs?.color) }));
  if (isCode) children += el("a:latin", { typeface: "Consolas" }) + el("a:cs", { typeface: "Consolas" });
  else if (base.isAfterCode) children += el("a:latin", { typeface: "+mn-lt" });
  const href = linkHref(marks);
  if (href !== undefined) children += el("a:hlinkClick", { "r:id": rels.add(relTypes.hyperlink, href, true) });
  return el("a:rPr", attrs, children);
}

/** A width or height from the document: a positive finite number, capped, or undefined. */
function pixelSize(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, maxPixelSize) : undefined;
}

/** Height of an image's caption on a slide: a line or two; longer text shrinks to fit. */
const captionBoxHeight = 500000;

function captionLine(caption: string, block: Block): TextLine {
  return { content: [{ text: caption }], left: 0, level: 0, bullet: null, size: captionSize, isBold: false, isCode: false, isQuote: false, align: imageAlign(block.attrs) ?? "center" };
}

/** A picture with its caption right under it, as wide as the space the two have. */
function captionedPictureXml(block: Block, slot: Box, rels: PartRelationships, ctx: PackageContext, nextId: () => number): string {
  const caption = imageCaption(block.attrs);
  const captionHeight = caption ? Math.min(captionBoxHeight, Math.floor(slot.cy / 3)) : 0;
  const { xml, bottom } = pictureXml(nextId(), block, { ...slot, cy: slot.cy - captionHeight }, rels, ctx);
  if (!caption) return xml;
  return xml + textShapeXml(nextId(), "Caption", { ...slot, y: bottom, cy: captionHeight }, [captionLine(caption, block)], 1, rels);
}

function pictureXml(id: number, block: Block, slot: Box, rels: PartRelationships, ctx: PackageContext): { readonly xml: string; readonly bottom: number } {
  const attrs = block.attrs ?? {};
  const src = attrs.src as string;
  const part = ctx.images.get(src)!;
  // A header with a zero side says nothing about the image's size, as in the DOCX writer.
  const header = ctx.imagePixelSizes.get(src);
  const natural = header && header.width > 0 && header.height > 0 ? header : null;
  const givenWidth = pixelSize(attrs.width);
  const givenHeight = pixelSize(attrs.height);
  let width = givenWidth ?? natural?.width ?? 400;
  let height = givenHeight ?? natural?.height ?? 300;
  if (givenWidth === undefined && givenHeight !== undefined && natural) width = (givenHeight * natural.width) / natural.height;
  if (givenHeight === undefined && givenWidth !== undefined && natural) height = (givenWidth * natural.height) / natural.width;
  width = Math.min(width, maxPixelSize);
  height = Math.min(height, maxPixelSize);
  // Keeps its shape and fits the slot, like the deck: never larger than its own size.
  const scale = Math.min(1, slot.cx / (width * emuPerPixel), slot.cy / (height * emuPerPixel));
  const cx = Math.max(1, Math.round(width * emuPerPixel * scale));
  const cy = Math.max(1, Math.round(height * emuPerPixel * scale));
  const room = slot.cx - cx;
  const align = imageAlign(attrs) ?? "center";
  const box: Box = { x: slot.x + (align === "left" ? 0 : align === "right" ? room : Math.round(room / 2)), y: slot.y + Math.round((slot.cy - cy) / 2), cx, cy };
  const relId = part.kind === "embedded" ? rels.add(relTypes.image, part.target) : rels.add(relTypes.image, part.target, true);
  const blip = part.kind === "embedded" ? el("a:blip", { "r:embed": relId }) : el("a:blip", { "r:link": relId });
  const alt = typeof attrs.alt === "string" ? attrs.alt : undefined;
  const xml = el(
    "p:pic",
    undefined,
    el("p:nvPicPr", undefined, el("p:cNvPr", { id, name: `Picture ${id - 1}`, descr: alt }) + el("p:cNvPicPr", undefined, el("a:picLocks", { noChangeAspect: 1 })) + el("p:nvPr")) +
      el("p:blipFill", undefined, blip + el("a:stretch", undefined, el("a:fillRect"))) +
      el("p:spPr", undefined, transformXml(box) + el("a:prstGeom", { prst: "rect" }, el("a:avLst"))),
  );
  return { xml, bottom: box.y + cy };
}
