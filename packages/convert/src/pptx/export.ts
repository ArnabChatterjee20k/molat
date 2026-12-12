// Molat Doc → .pptx (PresentationML, ECMA-376 transitional). The document is split into slides by @molat/present:
// each slide gets its heading as the title, its blocks as one text box, its images beside the text, and its speaker
// notes on the notes page.
import { zipSync, strToU8, type Zippable } from "fflate";
import type { Block, Doc, Inline, Mark } from "@molat/engine";
import { isSafeImageUrl, isSafeLinkUrl, isTextRun } from "@molat/engine";
import { toSlides, type Slide, type SlideOptions } from "@molat/present";
import { el, escapeText, xmlDeclaration } from "../xml.ts";
import { canonicalMime, extensionOf, fromDataUrl, pixelSizeOf, type ImageBytes } from "../image.ts";
import {
  contentTypesXml,
  frames,
  notesMasterXml,
  ns,
  presentationXml,
  relationshipsXml,
  relTypes,
  slideLayoutXml,
  slideMasterXml,
  themeXml,
  xfrmXml,
  type Frame,
  type Relationship,
} from "./parts.ts";

export interface PptxExportOptions extends SlideOptions {
  /**
   * Returns the bytes of an image block's `src`. The default reads `data:` URLs only. Only sources that pass
   * `isSafeImageUrl` are asked for. When it returns null, an http or https image is written as a linked picture;
   * anything else is left out, as are formats PowerPoint cannot show (PNG, JPEG, GIF, BMP and TIFF are kept).
   */
  readonly loadImage?: (src: string) => ImageBytes | null | Promise<ImageBytes | null>;
}

/** Writes a Molat document as a .pptx deck: one slide per heading at `headingLevel` or above, or per rule. */
export async function exportPptx(doc: Doc, options: PptxExportOptions = {}): Promise<Uint8Array> {
  const slides = toSlides(doc, options);
  const images = await loadImages(slides, options.loadImage ?? fromDataUrl);

  const mtime = new Date(1980, 0, 1); // Fixed timestamps: the same document gives the same bytes.
  const files: Zippable = {};
  const put = (path: string, xml: string) => (files[path] = [strToU8(xml), { mtime }]);
  const notesNumbers: number[] = [];

  // [Content_Types].xml goes first; it is filled in last, once the parts are known.
  files["[Content_Types].xml"] = new Uint8Array();
  put("_rels/.rels", relationshipsXml([{ id: "rId1", type: relTypes.officeDocument, target: "ppt/presentation.xml" }]));
  put("ppt/presentation.xml", presentationXml(slides.length));
  put(
    "ppt/_rels/presentation.xml.rels",
    relationshipsXml([
      { id: "rId1", type: relTypes.slideMaster, target: "slideMasters/slideMaster1.xml" },
      { id: "rId2", type: relTypes.notesMaster, target: "notesMasters/notesMaster1.xml" },
      { id: "rId3", type: relTypes.theme, target: "theme/theme1.xml" },
      ...slides.map((_, i) => ({ id: `rId${i + 4}`, type: relTypes.slide, target: `slides/slide${i + 1}.xml` })),
    ]),
  );
  put("ppt/slideMasters/slideMaster1.xml", slideMasterXml());
  put(
    "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    relationshipsXml([
      { id: "rId1", type: relTypes.slideLayout, target: "../slideLayouts/slideLayout1.xml" },
      { id: "rId2", type: relTypes.theme, target: "../theme/theme1.xml" },
    ]),
  );
  put("ppt/slideLayouts/slideLayout1.xml", slideLayoutXml());
  put("ppt/slideLayouts/_rels/slideLayout1.xml.rels", relationshipsXml([{ id: "rId1", type: relTypes.slideMaster, target: "../slideMasters/slideMaster1.xml" }]));
  put("ppt/notesMasters/notesMaster1.xml", notesMasterXml());
  put("ppt/notesMasters/_rels/notesMaster1.xml.rels", relationshipsXml([{ id: "rId1", type: relTypes.theme, target: "../theme/theme2.xml" }]));
  put("ppt/theme/theme1.xml", themeXml("Molat"));
  put("ppt/theme/theme2.xml", themeXml("Molat Notes"));

  slides.forEach((slide, i) => {
    const n = i + 1;
    const notes = slide.notes.length > 0 ? linesOf(slide.notes) : [];
    const slideRels = newPartRels([{ id: "rId1", type: relTypes.slideLayout, target: "../slideLayouts/slideLayout1.xml" }]);
    if (notes.length > 0) {
      slideRels.relationships.push({ id: "rId2", type: relTypes.notesSlide, target: `../notesSlides/notesSlide${n}.xml` });
      const notesRels = newPartRels([
        { id: "rId1", type: relTypes.notesMaster, target: "../notesMasters/notesMaster1.xml" },
        { id: "rId2", type: relTypes.slide, target: `../slides/slide${n}.xml` },
      ]);
      put(`ppt/notesSlides/notesSlide${n}.xml`, notesSlideXml(notes, notesRels));
      put(`ppt/notesSlides/_rels/notesSlide${n}.xml.rels`, relationshipsXml(notesRels.relationships));
      notesNumbers.push(n);
    }
    put(`ppt/slides/slide${n}.xml`, slideXml(slide, slideRels, images));
    put(`ppt/slides/_rels/slide${n}.xml.rels`, relationshipsXml(slideRels.relationships));
  });
  for (const [path, bytes] of images.media) files[path] = [bytes, { level: 0, mtime }];
  files["[Content_Types].xml"] = [strToU8(contentTypesXml(slides.length, notesNumbers, images.mediaTypes)), { mtime }];
  return zipSync(files);
}

// ---- Images ----

/** Formats PowerPoint shows everywhere, by file extension. */
const deckImageExtensions = new Set(["png", "jpeg", "gif", "bmp", "tiff"]);

type LoadedImage =
  | { readonly kind: "embedded"; readonly path: string; readonly size: { width: number; height: number } | null }
  | { readonly kind: "linked"; readonly src: string };

interface DeckImages {
  readonly bySrc: Map<string, LoadedImage>;
  readonly media: Map<string, Uint8Array>;
  readonly mediaTypes: Map<string, string>;
}

/** How many images `loadImage` fetches at once. */
const imageLoadConcurrency = 4;

async function loadImages(slides: readonly Slide[], loadImage: (src: string) => ImageBytes | null | Promise<ImageBytes | null>): Promise<DeckImages> {
  const sources = new Set<string>();
  for (const slide of slides) {
    for (const block of imagesOf(slide.body)) {
      const src = block.attrs?.src;
      if (typeof src === "string" && src && isSafeImageUrl(src)) sources.add(src);
    }
  }
  const ordered = [...sources];
  const loaded = await mapWithLimit(ordered, imageLoadConcurrency, (src) => loadImage(src));
  const images: DeckImages = { bySrc: new Map(), media: new Map(), mediaTypes: new Map() };
  // Media names follow document order, whatever order the loads finished in.
  ordered.forEach((src, index) => {
    const image = loaded[index];
    const extension = image ? extensionOf(image.mime) : undefined;
    if (image && extension && deckImageExtensions.has(extension)) {
      const path = `ppt/media/image${images.media.size + 1}.${extension}`;
      images.media.set(path, image.bytes);
      images.mediaTypes.set(extension, canonicalMime(image.mime));
      images.bySrc.set(src, { kind: "embedded", path, size: pixelSizeOf(image.bytes) });
    } else if (/^https?:\/\//i.test(src)) {
      images.bySrc.set(src, { kind: "linked", src });
    }
  });
  return images;
}

async function mapWithLimit<T, R>(items: readonly T[], limit: number, map: (item: T) => R | Promise<R>): Promise<R[]> {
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

/** Image blocks anywhere in these blocks, in document order. Walks with a stack, so nesting depth costs no recursion. */
function imagesOf(blocks: readonly Block[]): Block[] {
  const found: Block[] = [];
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.type === "image") found.push(block);
    else if (block.children) for (let i = block.children.length - 1; i >= 0; i--) stack.push(block.children[i]!);
  }
  return found;
}

// ---- Relationships of one part ----

interface PartRels {
  readonly relationships: Relationship[];
  readonly hyperlinks: Map<string, string>;
  readonly images: Map<string, string>;
}

function newPartRels(initial: Relationship[]): PartRels {
  return { relationships: initial, hyperlinks: new Map(), images: new Map() };
}

function addRel(rels: PartRels, type: string, target: string, isExternal: boolean): string {
  const id = `rId${rels.relationships.length + 1}`;
  rels.relationships.push({ id, type, target, isExternal });
  return id;
}

// ---- Text: blocks flattened into paragraphs ----

type Bullet = { readonly kind: "char"; readonly char: string } | { readonly kind: "number"; readonly startAt: number };

/** One paragraph of a text box. */
interface Line {
  readonly content: readonly Inline[];
  /** Indent level, 0 to 8. */
  readonly level: number;
  readonly bullet?: Bullet;
  readonly style: "text" | "heading" | "code" | "quote";
}

/** PowerPoint has nine paragraph levels. Deeper blocks stay at the last one. */
const maxLevel = 8;
const bulletChars = ["•", "–", "◦"];

interface Visit {
  readonly block: Block;
  readonly level: number;
  readonly isQuote: boolean;
  readonly bullet?: Bullet;
}

/** The blocks as paragraphs, in order. Images and rules are left out; images are placed as pictures. */
function linesOf(blocks: readonly Block[]): Line[] {
  const lines: Line[] = [];
  const stack: (Visit | Line)[] = [];
  const pushBlocks = (children: readonly Block[], level: number, isQuote: boolean) => {
    for (let i = children.length - 1; i >= 0; i--) stack.push({ block: children[i]!, level, isQuote });
  };
  pushBlocks(blocks, 0, false);
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (!("block" in next)) {
      lines.push(next);
      continue;
    }
    const { block, isQuote, bullet } = next;
    const level = Math.min(next.level, maxLevel);
    const textStyle = isQuote ? "quote" : "text";
    switch (block.type) {
      case "paragraph":
        lines.push({ content: block.content ?? [], level, bullet, style: textStyle });
        break;
      case "heading":
        lines.push({ content: block.content ?? [], level, bullet, style: "heading" });
        break;
      case "code_block":
        lines.push({ content: block.content ?? [], level, bullet, style: "code" });
        break;
      case "image":
      case "horizontal_rule":
        break;
      case "blockquote":
        pushBlocks(block.children ?? [], next.level + 1, true);
        break;
      case "bullet_list":
      case "ordered_list":
      case "task_list": {
        const items = block.children ?? [];
        const start = block.attrs?.start;
        const startAt = typeof start === "number" && Number.isInteger(start) && start >= 1 && start <= 32767 ? start : 1;
        for (let i = items.length - 1; i >= 0; i--) {
          const item = items[i]!;
          const itemBullet: Bullet =
            block.type === "ordered_list"
              ? { kind: "number", startAt }
              : block.type === "task_list"
                ? { kind: "char", char: item.attrs?.checked === true ? "☑" : "☐" }
                : { kind: "char", char: bulletChars[Math.min(next.level, maxLevel) % bulletChars.length]! };
          const children = item.children ?? [];
          const first = children[0];
          const firstIsText = first !== undefined && first.content !== undefined && first.type !== "code_block";
          // The rest of the item sits one level in, without a bullet.
          pushBlocks(firstIsText ? children.slice(1) : children, next.level + 1, isQuote);
          if (firstIsText) stack.push({ block: first, level: next.level, isQuote, bullet: itemBullet });
          else stack.push({ content: [], level, bullet: itemBullet, style: textStyle });
        }
        break;
      }
      default:
        // Unknown types, and items outside a list: keep their text, or their children's.
        if (block.content) lines.push({ content: block.content, level, bullet, style: textStyle });
        else if (block.children) pushBlocks(block.children, next.level, isQuote);
    }
  }
  return lines;
}

// ---- Sizes ----

/** Body text sizes to try, in hundredths of a point, largest first. */
const bodySizes = [2400, 2000, 1800, 1600, 1400, 1200, 1000];
const titleSizes = [4000, 3600, 3200, 2800, 2400];
const emuPerPoint = 12700;
/** Left indent per level, in EMU (0.375 inch). */
const indentStep = 342900;

/** The size that fits the lines into the frame by a rough count of characters per line, or the smallest. */
function fittingSize(lines: readonly Line[], frame: Frame, sizes: readonly number[], scaleOf: (line: Line) => number): number {
  for (const size of sizes) {
    let height = 0;
    for (const line of lines) {
      const points = (size / 100) * scaleOf(line);
      const width = frame.cx / emuPerPoint - (line.level + (line.bullet ? 1 : 0)) * (indentStep / emuPerPoint);
      const charsPerRow = Math.max(1, Math.floor(width / (points * 0.5)));
      let rows = 0;
      for (const piece of plainText(line.content).split("\n")) rows += Math.max(1, Math.ceil(piece.length / charsPerRow));
      height += rows * points * 1.2 + (size / 100) * 0.3;
      if (height * emuPerPoint > frame.cy) break;
    }
    if (height * emuPerPoint <= frame.cy) return size;
  }
  return sizes[sizes.length - 1]!;
}

const styleScale = (line: Line) => (line.style === "heading" ? 1.2 : line.style === "code" ? 0.9 : 1);

function plainText(content: readonly Inline[]): string {
  let text = "";
  for (const inline of content) text += isTextRun(inline) ? inline.text : inline.type === "hard_break" ? "\n" : atomLabel(inline);
  return text;
}

// ---- Slide XML ----

const shapeTree = (shapes: string) =>
  el(
    "p:spTree",
    undefined,
    el("p:nvGrpSpPr", undefined, el("p:cNvPr", { id: 1, name: "" }) + el("p:cNvGrpSpPr") + el("p:nvPr")) +
      el("p:grpSpPr", undefined, el("a:xfrm", undefined, el("a:off", { x: 0, y: 0 }) + el("a:ext", { cx: 0, cy: 0 }) + el("a:chOff", { x: 0, y: 0 }) + el("a:chExt", { cx: 0, cy: 0 }))) +
      shapes,
  );

const rootNamespaces = { "xmlns:a": ns.a, "xmlns:r": ns.r, "xmlns:p": ns.p };
/** Gap between the text and the pictures, and between pictures, in EMU. */
const gap = 228600;

function slideXml(slide: Slide, rels: PartRels, images: DeckImages): string {
  let shapes = "";
  let nextId = 2;
  if (slide.title) {
    const title: Line = { content: slide.title.content ?? [], level: 0, style: "text" };
    const size = fittingSize([title], frames.title, titleSizes, () => 1);
    shapes += el(
      "p:sp",
      undefined,
      el("p:nvSpPr", undefined, el("p:cNvPr", { id: nextId, name: `Title ${nextId}` }) + el("p:cNvSpPr", undefined, el("a:spLocks", { noGrp: 1 })) + el("p:nvPr", undefined, el("p:ph", { type: "title" }))) +
        el("p:spPr") +
        el("p:txBody", undefined, el("a:bodyPr", undefined, el("a:normAutofit")) + el("a:lstStyle") + paragraphXml(title, size, rels, true)),
    );
    nextId++;
  }

  const area = slide.title ? frames.body : frames.untitledBody;
  const lines = linesOf(slide.body);
  const pictures = imagesOf(slide.body).flatMap((block) => {
    const src = block.attrs?.src;
    const image = typeof src === "string" ? images.bySrc.get(src) : undefined;
    return image ? [{ block, image }] : [];
  });
  const hasText = lines.some((line) => line.content.length > 0 || line.bullet);
  let textFrame: Frame = area;
  let pictureFrame: Frame = area;
  if (hasText && pictures.length > 0) {
    const textWidth = Math.round((area.cx - gap) * 0.58);
    textFrame = { ...area, cx: textWidth };
    pictureFrame = { ...area, x: area.x + textWidth + gap, cx: area.cx - textWidth - gap };
  }

  if (hasText) {
    const size = fittingSize(lines, textFrame, bodySizes, styleScale);
    let paragraphs = "";
    for (const line of lines) paragraphs += paragraphXml(line, size, rels, false);
    shapes += el(
      "p:sp",
      undefined,
      el("p:nvSpPr", undefined, el("p:cNvPr", { id: nextId, name: `Content ${nextId}` }) + el("p:cNvSpPr", { txBox: 1 }) + el("p:nvPr")) +
        el("p:spPr", undefined, xfrmXml(textFrame) + el("a:prstGeom", { prst: "rect" }, el("a:avLst")) + el("a:noFill")) +
        el("p:txBody", undefined, el("a:bodyPr", { wrap: "square", lIns: 0, rIns: 0, anchor: "t" }, el("a:normAutofit")) + el("a:lstStyle") + paragraphs),
    );
    nextId++;
  }

  // Pictures share the column top to bottom, each fitted into its slot without stretching.
  const slotHeight = pictures.length > 0 ? (pictureFrame.cy - gap * (pictures.length - 1)) / pictures.length : 0;
  pictures.forEach(({ block, image }, i) => {
    const slot: Frame = { x: pictureFrame.x, y: pictureFrame.y + i * (slotHeight + gap), cx: pictureFrame.cx, cy: Math.max(1, slotHeight) };
    shapes += pictureXml(block, image, slot, nextId, rels);
    nextId++;
  });

  return (
    xmlDeclaration +
    el("p:sld", rootNamespaces, el("p:cSld", undefined, shapeTree(shapes)) + el("p:clrMapOvr", undefined, el("a:masterClrMapping")))
  );
}

function pictureXml(block: Block, image: LoadedImage, slot: Frame, id: number, rels: PartRels): string {
  const attrs = block.attrs ?? {};
  // A header can claim any size, 0 × 0 included.
  const naturalWidth = image.kind === "embedded" ? positive(image.size?.width) : undefined;
  const naturalHeight = image.kind === "embedded" ? positive(image.size?.height) : undefined;
  const width = positive(attrs.width) ?? naturalWidth ?? positive(attrs.height) ?? 4;
  const height = positive(attrs.height) ?? (naturalWidth && naturalHeight ? (width * naturalHeight) / naturalWidth : width * 0.75);
  const scale = Math.min(slot.cx / width, slot.cy / height);
  const cx = Math.max(1, Math.round(width * scale));
  const cy = Math.max(1, Math.round(height * scale));
  const frame: Frame = { x: slot.x + Math.round((slot.cx - cx) / 2), y: slot.y + Math.round((slot.cy - cy) / 2), cx, cy };

  const key = image.kind === "embedded" ? image.path : image.src;
  let relId = rels.images.get(key);
  if (!relId) {
    relId = image.kind === "embedded" ? addRel(rels, relTypes.image, `../${image.path.slice("ppt/".length)}`, false) : addRel(rels, relTypes.image, image.src, true);
    rels.images.set(key, relId);
  }
  const alt = typeof attrs.alt === "string" ? attrs.alt : undefined;
  const blip = image.kind === "embedded" ? el("a:blip", { "r:embed": relId }) : el("a:blip", { "r:link": relId });
  return el(
    "p:pic",
    undefined,
    el("p:nvPicPr", undefined, el("p:cNvPr", { id, name: `Picture ${id}`, descr: alt }) + el("p:cNvPicPr", undefined, el("a:picLocks", { noChangeAspect: 1 })) + el("p:nvPr")) +
      el("p:blipFill", undefined, blip + el("a:stretch", undefined, el("a:fillRect"))) +
      el("p:spPr", undefined, xfrmXml(frame) + el("a:prstGeom", { prst: "rect" }, el("a:avLst"))),
  );
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function notesSlideXml(lines: readonly Line[], rels: PartRels): string {
  let paragraphs = "";
  for (const line of lines) paragraphs += paragraphXml(line, 1200, rels, false);
  const shapes =
    el(
      "p:sp",
      undefined,
      el("p:nvSpPr", undefined, el("p:cNvPr", { id: 2, name: "Slide Image 1" }) + el("p:cNvSpPr", undefined, el("a:spLocks", { noGrp: 1, noRot: 1, noChangeAspect: 1 })) + el("p:nvPr", undefined, el("p:ph", { type: "sldImg" }))) +
        el("p:spPr"),
    ) +
    el(
      "p:sp",
      undefined,
      el("p:nvSpPr", undefined, el("p:cNvPr", { id: 3, name: "Notes 2" }) + el("p:cNvSpPr", undefined, el("a:spLocks", { noGrp: 1 })) + el("p:nvPr", undefined, el("p:ph", { type: "body", idx: 1 }))) +
        el("p:spPr") +
        el("p:txBody", undefined, el("a:bodyPr") + el("a:lstStyle") + paragraphs),
    );
  return (
    xmlDeclaration +
    el("p:notes", rootNamespaces, el("p:cSld", undefined, shapeTree(shapes)) + el("p:clrMapOvr", undefined, el("a:masterClrMapping")))
  );
}

// ---- Paragraphs and runs ----

function paragraphXml(line: Line, baseSize: number, rels: PartRels, isTitle: boolean): string {
  const size = Math.round((baseSize * styleScale(line)) / 100) * 100;
  let props = "";
  if (!isTitle) {
    const marL = indentStep * (line.level + (line.bullet ? 1 : 0));
    const bullet = line.bullet;
    let children = el("a:spcBef", undefined, el("a:spcPts", { val: Math.round(baseSize * 0.3) }));
    if (!bullet) children += el("a:buNone");
    else if (bullet.kind === "number") children += el("a:buFont", { typeface: "+mj-lt" }) + el("a:buAutoNum", { type: "arabicPeriod", startAt: bullet.startAt === 1 ? undefined : bullet.startAt });
    else children += el("a:buFont", { typeface: "Arial" }) + el("a:buChar", { char: bullet.char });
    props = el("a:pPr", { marL, indent: bullet ? -indentStep : 0, lvl: line.level }, children);
  }
  const runStyle: RunStyle = { size, isBold: line.style === "heading", isItalic: line.style === "quote", isCode: line.style === "code" };
  return el("a:p", undefined, props + runsXml(line.content, runStyle, rels) + el("a:endParaRPr", { lang: "en-US", sz: size, dirty: 0 }));
}

interface RunStyle {
  readonly size: number;
  readonly isBold: boolean;
  readonly isItalic: boolean;
  readonly isCode: boolean;
}

function runsXml(content: readonly Inline[], style: RunStyle, rels: PartRels): string {
  let xml = "";
  for (const inline of content) {
    if (isTextRun(inline)) xml += textRunsXml(inline.text, inline.marks ?? [], style, rels);
    else if (inline.type === "hard_break") xml += el("a:br", undefined, runPropsXml(inline.marks ?? [], style, rels));
    else {
      const label = atomLabel(inline);
      if (label) xml += textRunsXml(label, inline.marks ?? [], style, rels);
    }
  }
  return xml;
}

function atomLabel(inline: Inline): string {
  if (isTextRun(inline)) return "";
  const attrs = inline.attrs ?? {};
  const label = typeof attrs.text === "string" ? attrs.text : typeof attrs.label === "string" ? attrs.label : "";
  return label && inline.type === "mention" ? `@${label}` : label;
}

function textRunsXml(text: string, marks: readonly Mark[], style: RunStyle, rels: PartRels): string {
  const props = runPropsXml(marks, style, rels);
  let xml = "";
  for (const piece of text.split(/(\r\n|\n|\r)/)) {
    if (!piece) continue;
    if (piece === "\n" || piece === "\r" || piece === "\r\n") xml += el("a:br", undefined, props);
    else {
      const escaped = escapeText(piece);
      if (escaped) xml += el("a:r", undefined, props + `<a:t>${escaped}</a:t>`);
    }
  }
  return xml;
}

/** The run's link target, when documents may link to it; anything else is written as plain text. */
function linkHref(marks: readonly Mark[]): string | undefined {
  const href = marks.find((mark) => mark.type === "link")?.attrs?.href;
  // In-document anchors have nowhere to go in a deck.
  return typeof href === "string" && href && !href.startsWith("#") && isSafeLinkUrl(href) ? href : undefined;
}

function runPropsXml(marks: readonly Mark[], style: RunStyle, rels: PartRels): string {
  const has = (type: string) => marks.some((mark) => mark.type === type);
  const isCode = style.isCode || has("code");
  const attrs = {
    lang: "en-US",
    sz: style.size,
    b: style.isBold || has("bold") ? 1 : undefined,
    i: style.isItalic || has("italic") ? 1 : undefined,
    u: has("underline") ? "sng" : undefined,
    strike: has("strike") ? "sngStrike" : undefined,
    baseline: has("superscript") ? 30000 : has("subscript") ? -25000 : undefined,
    dirty: 0,
  };
  let children = "";
  const highlight = marks.find((mark) => mark.type === "highlight");
  if (highlight) children += el("a:highlight", undefined, el("a:srgbClr", { val: highlightColor(highlight.attrs?.color) }));
  if (isCode) children += el("a:latin", { typeface: "Courier New" }) + el("a:cs", { typeface: "Courier New" });
  const href = linkHref(marks);
  if (href !== undefined) {
    let relId = rels.hyperlinks.get(href);
    if (!relId) {
      relId = addRel(rels, relTypes.hyperlink, href, true);
      rels.hyperlinks.set(href, relId);
    }
    children += el("a:hlinkClick", { "r:id": relId });
  }
  return el("a:rPr", attrs, children);
}

const namedHighlights: ReadonlyMap<string, string> = new Map([
  ["yellow", "FFFF00"],
  ["green", "00FF00"],
  ["cyan", "00FFFF"],
  ["magenta", "FF00FF"],
  ["blue", "0000FF"],
  ["red", "FF0000"],
  ["gray", "D3D3D3"],
]);

/** A hex colour as six upper-case digits; a few names; yellow for anything else. */
function highlightColor(color: unknown): string {
  if (typeof color === "string") {
    const hex = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color)?.[1];
    if (hex) return (hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex).toUpperCase();
    const named = namedHighlights.get(color.toLowerCase());
    if (named) return named;
  }
  return "FFFF00";
}
