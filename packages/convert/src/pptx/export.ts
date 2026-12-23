// Molat Doc → .pptx (PresentationML, ECMA-376 transitional). Slides come from toSlides: one per
// heading at `headingLevel` or horizontal rule, the same split as the presentation element.
import { zipSync, strToU8, type Zippable } from "fflate";
import type { Block, Doc, ImageAlign, Inline, Mark } from "@molat/engine";
import { calloutTone, calloutTones, imageAlign, imageCaption, isTextRun, withSuggestionsResolved } from "@molat/engine";
import { toSlides, type Slide } from "@molat/present";
import { el, escapeText, xmlDeclaration } from "../xml.ts";
import { canonicalMime, extensionOf, fromDataUrl, pixelSizeOf, type ImageBytes } from "../image.ts";
import { isExportableHref, isExportableImageSrc } from "../url.ts";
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
  /** Headings at this level (1 to 6, default 1) start slides, as in the presentation element. */
  readonly headingLevel?: number;
  /** Top-level blocks of this type are speaker notes, written to each slide's notes page. Default "notes". */
  readonly notesType?: string;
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
/** How many images `loadImage` fetches at once. */
const imageLoadConcurrency = 4;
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
const gap = 228600;

type ImagePart = { readonly kind: "embedded"; readonly target: string } | { readonly kind: "linked"; readonly target: string };

interface PackageContext {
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
  readonly isQuote: boolean;
  readonly align?: ImageAlign;
}

interface SlideContent {
  readonly lines: TextLine[];
  readonly images: Block[];
}

/** Writes a Molat document as a .pptx file, one slide per heading at `headingLevel` or horizontal rule. */
export async function exportPptx(doc: Doc, options: PptxExportOptions = {}): Promise<Uint8Array> {
  const level = options.headingLevel;
  const slides = toSlides(withSuggestionsResolved(doc, options.suggestions ?? "original"), {
    headingLevel: typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1,
    ...(options.notesType ? { notesType: options.notesType } : {}),
  });
  const contents = slides.map((slide) => ({ slide, body: flatten(slide.body, bodySize), notes: flatten(slide.notes, notesSize) }));
  const ctx: PackageContext = { images: new Map(), imagePixelSizes: new Map(), media: new Map(), mediaExtensions: new Map() };
  await loadImages(
    contents.flatMap((content) => content.body.images),
    ctx,
    options.loadImage ?? fromDataUrl,
  );

  const parts: Record<string, string> = {};
  // A deck with nothing in it still opens, as one empty slide.
  const deck = contents.length > 0 ? contents : [{ slide: null, body: { lines: [], images: [] }, notes: { lines: [], images: [] } }];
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
  for (const [path, xml] of Object.entries(parts)) if (path !== "[Content_Types].xml") files[path] = [strToU8(xml), { mtime }];
  for (const [path, bytes] of ctx.media) files[path] = [bytes, { level: 0, mtime }];
  return zipSync(files);
}

interface Frame {
  readonly block: Block;
  readonly left: number;
  readonly level: number;
  readonly isQuote: boolean;
  readonly bullet: Bullet | null;
}

/**
 * Flattens blocks into paragraphs and pictures. It walks with its own stack, so deep nesting can't
 * overflow the call stack; indents stop growing past PowerPoint's nine levels.
 */
function flatten(blocks: readonly Block[], baseSize: number): SlideContent {
  const lines: TextLine[] = [];
  const images: Block[] = [];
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
      case "image":
        images.push(block);
        break;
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
  return { lines, images };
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

async function mapWithLimit<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
}

function slideXml(slide: Slide | null, content: SlideContent, rels: PartRelationships, ctx: PackageContext): string {
  let shapeId = 1;
  let shapes = "";
  const hasTitle = slide?.title != null;
  if (slide?.title) shapes += titleShapeXml(++shapeId, slide.title.content ?? [], rels);
  const isPictured = (block: Block) => typeof block.attrs?.src === "string" && ctx.images.has(block.attrs.src);
  const pictures = content.images.filter(isPictured);
  // The caption of a picture that can't be put in the file still says something.
  const lines = [...content.lines, ...content.images.filter((block) => !isPictured(block) && imageCaption(block.attrs)).map((block) => captionLine(imageCaption(block.attrs), block))];
  const hasText = lines.length > 0;
  const area: Box = hasTitle ? bodyBox : { x: bodyBox.x, y: titleBox.y, cx: bodyBox.cx, cy: bodyBox.y + bodyBox.cy - titleBox.y };
  let textArea = area;
  let pictureArea = area;
  if (hasText && pictures.length > 0) {
    const half = Math.floor((area.cx - gap) / 2);
    textArea = { ...area, cx: half };
    pictureArea = { ...area, x: area.x + half + gap, cx: half };
  }
  if (hasText || pictures.length === 0) shapes += textShapeXml(++shapeId, "Content", textArea, lines, rels);
  pictures.forEach((block, i) => {
    const slotHeight = Math.floor((pictureArea.cy - gap * (pictures.length - 1)) / pictures.length);
    const slot: Box = { x: pictureArea.x, y: pictureArea.y + i * (slotHeight + gap), cx: pictureArea.cx, cy: slotHeight };
    const caption = imageCaption(block.attrs);
    const captionHeight = caption ? Math.min(captionBoxHeight, Math.floor(slot.cy / 3)) : 0;
    const placed = pictureXml(++shapeId, block, { ...slot, cy: slot.cy - captionHeight }, rels, ctx);
    shapes += placed.xml;
    // Right under the picture, as wide as the space it had.
    if (caption) shapes += textShapeXml(++shapeId, "Caption", { ...slot, y: placed.bottom, cy: captionHeight }, [captionLine(caption, block)], rels);
  });
  return (
    xmlDeclaration +
    el(
      "p:sld",
      { "xmlns:a": ns.a, "xmlns:r": ns.r, "xmlns:p": ns.p },
      el("p:cSld", undefined, el("p:spTree", undefined, shapeTreeStart() + shapes)) + el("p:clrMapOvr", undefined, el("a:masterClrMapping")),
    )
  );
}

function titleShapeXml(id: number, content: readonly Inline[], rels: PartRelationships): string {
  return el(
    "p:sp",
    undefined,
    el(
      "p:nvSpPr",
      undefined,
      el("p:cNvPr", { id, name: `Title ${id - 1}` }) + el("p:cNvSpPr", undefined, el("a:spLocks", { noGrp: 1 })) + el("p:nvPr", undefined, el("p:ph", { type: "title" })),
    ) +
      el("p:spPr", undefined, transformXml(titleBox)) +
      el("p:txBody", undefined, el("a:bodyPr", undefined, el("a:normAutofit")) + el("a:lstStyle") + el("a:p", undefined, runsXml(content, {}, rels) + el("a:endParaRPr", { lang: "en-US" }))),
  );
}

function textShapeXml(id: number, name: string, box: Box, lines: readonly TextLine[], rels: PartRelationships): string {
  const paragraphs = lines.length > 0 ? lines.map((line) => paragraphXml(line, rels)).join("") : el("a:p", undefined, el("a:endParaRPr", { lang: "en-US", sz: bodySize }));
  return el(
    "p:sp",
    undefined,
    el("p:nvSpPr", undefined, el("p:cNvPr", { id, name: `${name} ${id - 1}` }) + el("p:cNvSpPr", { txBox: 1 }) + el("p:nvPr")) +
      el("p:spPr", undefined, transformXml(box) + el("a:prstGeom", { prst: "rect" }, el("a:avLst")) + el("a:noFill")) +
      el("p:txBody", undefined, el("a:bodyPr", { wrap: "square", rtlCol: 0, anchor: "t" }, el("a:normAutofit")) + el("a:lstStyle") + paragraphs),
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

function paragraphXml(line: TextLine, rels: PartRelationships): string {
  let bullet: string;
  if (line.bullet?.kind === "number") bullet = el("a:buFont", { typeface: "+mj-lt" }) + el("a:buAutoNum", { type: "arabicPeriod", startAt: line.bullet.startAt });
  else if (line.bullet?.kind === "char") bullet = (line.bullet.font ? el("a:buFont", { typeface: line.bullet.font }) : "") + el("a:buChar", { char: line.bullet.char });
  else bullet = el("a:buNone");
  const hanging = line.bullet ? listStep : 0;
  const props = el(
    "a:pPr",
    { marL: line.left, indent: hanging ? -hanging : 0, lvl: line.level || undefined, algn: line.align === "center" ? "ctr" : line.align === "right" ? "r" : undefined },
    el("a:spcBef", undefined, el("a:spcPts", { val: 600 })) + bullet,
  );
  const base: RunBase = { size: line.size, isBold: line.isBold, isItalic: line.isQuote, isCode: line.isCode };
  return el("a:p", undefined, props + runsXml(line.content, base, rels) + el("a:endParaRPr", { lang: "en-US", sz: line.size }));
}

interface RunBase {
  readonly size?: number;
  readonly isBold?: boolean;
  readonly isItalic?: boolean;
  readonly isCode?: boolean;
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
