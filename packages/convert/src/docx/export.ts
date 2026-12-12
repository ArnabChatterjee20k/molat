// Molat Doc → .docx (WordprocessingML, ECMA-376 transitional).
import { zipSync, strToU8, type Zippable } from "fflate";
import type { Block, BlockDefinition, Doc, Inline, Mark } from "@molat/engine";
import { isSafeImageUrl, isSafeLinkUrl, isTextRun, textFormOf } from "@molat/engine";
import { el, escapeText, xmlDeclaration } from "../xml.ts";
import { canonicalMime, extensionOf, fromDataUrl, pixelSizeOf, type ImageBytes } from "../image.ts";
import {
  contentTypesXml,
  indentStep,
  listHanging,
  listLevels,
  ns,
  numberingXml,
  relationshipsXml,
  relTypes,
  settingsXml,
  styleIds,
  stylesXml,
  type ListInstance,
  type ListKind,
  type Relationship,
} from "./parts.ts";
import { blockquoteTag, codeBlockTag, highlightNames, defaultHighlight, emuPerPixel, maxImageWidth } from "./conventions.ts";

export interface DocxExportOptions {
  /**
   * Returns the bytes of an image block's `src`. The default reads `data:` URLs only.
   * When it returns null, the image is written as a linked picture that points at `src` if `src` is an http(s) URL;
   * any other source it cannot embed is left out. `data:` sources skip `isSafeImageUrl` and are only ever embedded;
   * any other source that fails `isSafeImageUrl` (as written or with character references decoded) or names a
   * network path is never loaded or linked. Images whose format Word cannot hold are left out too.
   */
  readonly loadImage?: (src: string) => ImageBytes | null | Promise<ImageBytes | null>;
  /** Custom blocks (from `defineBlock`): each is written as a paragraph of its `toInlines`, e.g. an embed as a link. */
  readonly blocks?: readonly BlockDefinition[];
}

type ImagePart =
  | { readonly kind: "embedded"; readonly relId: string }
  | { readonly kind: "linked"; readonly relId: string };

interface ExportContext {
  readonly relationships: Relationship[];
  readonly hyperlinkRelIds: Map<string, string>;
  readonly images: Map<string, ImagePart>;
  readonly imagePixelSizes: Map<string, { width: number; height: number } | null>;
  readonly media: Map<string, Uint8Array>;
  readonly mediaExtensions: Map<string, string>;
  readonly lists: ListInstance[];
  readonly customBlocks: ReadonlyMap<string, BlockDefinition>;
  drawingCount: number;
}

/** Where a block sits: how deep in blockquotes, and how far a list item's later blocks are indented. */
interface Placement {
  readonly quoteDepth: number;
  readonly listIndent: number;
}

const topLevel: Placement = { quoteDepth: 0, listIndent: 0 };

/** Writes a Molat document as a .docx file. */
export async function exportDocx(doc: Doc, options: DocxExportOptions = {}): Promise<Uint8Array> {
  const ctx: ExportContext = {
    relationships: [
      { id: "rId1", type: relTypes.styles, target: "styles.xml" },
      { id: "rId2", type: relTypes.numbering, target: "numbering.xml" },
      { id: "rId3", type: relTypes.settings, target: "settings.xml" },
    ],
    hyperlinkRelIds: new Map(),
    images: new Map(),
    imagePixelSizes: new Map(),
    media: new Map(),
    mediaExtensions: new Map(),
    lists: [],
    customBlocks: new Map((options.blocks ?? []).map((block) => [block.type, block])),
    drawingCount: 0,
  };
  await loadImages(doc.blocks, ctx, options.loadImage ?? fromDataUrl);
  const parts = writeDocxParts(doc, ctx);

  const files: Zippable = {};
  // Fixed timestamps make the same document produce the same bytes.
  const mtime = new Date(1980, 0, 1);
  for (const [path, xml] of Object.entries(parts)) files[path] = [strToU8(xml), { mtime }];
  for (const [path, bytes] of ctx.media) files[path] = [bytes, { level: 0, mtime }];
  return zipSync(files);
}

/** The XML parts of the package, by path. */
function writeDocxParts(doc: Doc, ctx: ExportContext): Record<string, string> {
  let body = blocksXml(doc.blocks, topLevel, ctx);
  if (!body) body = el("w:p");
  const sectPr = el(
    "w:sectPr",
    undefined,
    el("w:pgSz", { "w:w": 12240, "w:h": 15840 }) +
      el("w:pgMar", { "w:top": 1440, "w:right": 1440, "w:bottom": 1440, "w:left": 1440, "w:header": 720, "w:footer": 720, "w:gutter": 0 }),
  );
  const document =
    xmlDeclaration +
    el(
      "w:document",
      {
        "xmlns:w": ns.w,
        "xmlns:r": ns.r,
        "xmlns:wp": ns.wp,
        "xmlns:a": ns.a,
        "xmlns:pic": ns.pic,
        "xmlns:w14": ns.w14,
        "xmlns:w15": ns.w15,
        "xmlns:mc": ns.mc,
        "mc:Ignorable": "w14 w15",
      },
      el("w:body", undefined, body + sectPr),
    );
  return {
    "[Content_Types].xml": contentTypesXml(ctx.mediaExtensions),
    "_rels/.rels": relationshipsXml([{ id: "rId1", type: relTypes.officeDocument, target: "word/document.xml" }]),
    "word/document.xml": document,
    "word/_rels/document.xml.rels": relationshipsXml(ctx.relationships),
    "word/styles.xml": stylesXml(),
    "word/numbering.xml": numberingXml(ctx.lists),
    "word/settings.xml": settingsXml(),
  };
}

function nextRelId(ctx: ExportContext): string {
  return `rId${ctx.relationships.length + 1}`;
}

async function loadImages(
  blocks: readonly Block[],
  ctx: ExportContext,
  loadImage: (src: string) => ImageBytes | null | Promise<ImageBytes | null>,
): Promise<void> {
  const sources = new Set<string>();
  const collect = (list: readonly Block[]) => {
    for (const block of list) {
      const src = block.attrs?.src;
      if (block.type === "image" && typeof src === "string" && src && isExportableImageSrc(src)) sources.add(src);
      if (block.children) collect(block.children);
    }
  };
  collect(blocks);
  const loaded = await mapWithLimit([...sources], imageLoadConcurrency, (src) => loadImage(src));
  // Rel ids and media names follow document order, whatever order the loads finished in.
  [...sources].forEach((src, index) => {
    const image = loaded[index];
    const extension = image ? extensionOf(image.mime) : undefined;
    // Word follows a linked picture when the file opens, so only absolute web addresses are linked.
    if (!(image && extension) && !/^https?:\/\//i.test(src)) return;
    const relId = nextRelId(ctx);
    if (image && extension) {
      const target = `media/image${ctx.media.size + 1}.${extension}`;
      ctx.media.set(`word/${target}`, image.bytes);
      ctx.mediaExtensions.set(extension, canonicalMime(image.mime));
      ctx.relationships.push({ id: relId, type: relTypes.image, target });
      const size = pixelSizeOf(image.bytes);
      ctx.imagePixelSizes.set(src, size);
      ctx.images.set(src, { kind: "embedded", relId });
    } else {
      ctx.relationships.push({ id: relId, type: relTypes.image, target: src, isExternal: true });
      ctx.images.set(src, { kind: "linked", relId });
    }
  });
}

/**
 * Whether an image block's `src` may be loaded or linked. `data:` sources are only ever embedded, so
 * they go to the loader as before; every other source must pass `isSafeImageUrl` both as written and
 * with character references decoded, and must not be a network path (`//host` or `\\host`).
 */
function isExportableImageSrc(src: string): boolean {
  if (/^data:/i.test(src)) return true;
  return [src, decodeCharacterReferences(src)].every((form) => isSafeImageUrl(form) && !isNetworkPath(form));
}

/** Whether the URL names another host without a scheme: `//host/share` or `\\host\share`. */
function isNetworkPath(url: string): boolean {
  return /^[\\/]{2}/.test(url.replace(/[\u0000- \u007f]/g, ""));
}

/**
 * Numeric and the few named character references that can spell a scheme or path separator. Like a
 * browser, it takes any number of digits (so leading zeros cannot hide a reference) and turns zero,
 * surrogate and out-of-range code points into U+FFFD.
 */
function decodeCharacterReferences(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|(colon|sol|bsol|tab|newline|amp));?/gi, (whole, hex?: string, decimal?: string, name?: string) => {
    if (name) return namedReferences.get(name.toLowerCase()) ?? whole;
    const code = codePointOf(hex ?? decimal!, hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
  });
}

/** The value of a run of digits, or Infinity when it has more significant digits than any code point needs. */
function codePointOf(digits: string, radix: 16 | 10): number {
  const significant = digits.replace(/^0+/, "");
  return significant.length > 7 ? Infinity : significant === "" ? 0 : parseInt(significant, radix);
}

const namedReferences = new Map([["colon", ":"], ["sol", "/"], ["bsol", "\\"], ["tab", "\t"], ["newline", "\n"], ["amp", "&"]]);

/** How many images `loadImage` fetches at once. */
const imageLoadConcurrency = 4;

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

function blocksXml(blocks: readonly Block[], place: Placement, ctx: ExportContext): string {
  let xml = "";
  for (const block of blocks) xml += blockXml(block, place, ctx);
  return xml;
}

function blockXml(block: Block, place: Placement, ctx: ExportContext): string {
  switch (block.type) {
    case "paragraph": {
      const style = place.quoteDepth > 0 ? styleIds.quote : place.listIndent > 0 ? styleIds.listParagraph : undefined;
      return paragraphXml(block.content ?? [], { style, place }, ctx);
    }
    case "heading":
      return paragraphXml(block.content ?? [], { style: styleIds.heading(headingLevel(block)), place }, ctx);
    case "code_block":
      return codeBlockXml(block, place);
    case "horizontal_rule":
      return el("w:p", undefined, paragraphPropsXml({ place, hasBottomBorder: true }));
    case "image":
      return imageXml(block, place, ctx);
    case "blockquote": {
      const inner = blocksXml(block.children ?? [], { ...place, quoteDepth: place.quoteDepth + 1 }, ctx);
      return sdtXml(blockquoteTag, inner || paragraphXml([], { style: styleIds.quote, place: { ...place, quoteDepth: place.quoteDepth + 1 } }, ctx));
    }
    case "bullet_list":
    case "ordered_list":
    case "task_list":
      return listXml(block, 0, place, ctx);
    default: {
      const custom = customBlockInlines(block, ctx);
      if (custom) return paragraphXml(custom, { place }, ctx);
      // Unknown types: keep their text, or their children's.
      if (block.content) return paragraphXml(block.content, { place }, ctx);
      if (block.children) return blocksXml(block.children, place, ctx);
      return "";
    }
  }
}

/** A custom block's text form, or null when it has none (see textFormOf: bad output counts as none). */
function customBlockInlines(block: Block, ctx: ExportContext): readonly Inline[] | null {
  const definition = ctx.customBlocks.get(block.type);
  return definition ? textFormOf(definition, block) : null;
}

function headingLevel(block: Block): number {
  const level = block.attrs?.level;
  return typeof level === "number" && level >= 1 && level <= 6 ? Math.floor(level) : 1;
}

function listKindOf(type: string): ListKind {
  return type === "ordered_list" ? "ordered" : type === "task_list" ? "task" : "bullet";
}

function isList(block: Block): boolean {
  return block.type === "bullet_list" || block.type === "ordered_list" || block.type === "task_list";
}

function listXml(list: Block, level: number, place: Placement, ctx: ExportContext): string {
  const kind = listKindOf(list.type);
  const numId = ctx.lists.length + 1;
  ctx.lists.push({ numId, kind });
  const ilvl = Math.min(level, listLevels - 1);
  const continuation: Placement = { quoteDepth: place.quoteDepth, listIndent: indentStep * (ilvl + 1) };
  let xml = "";
  for (const item of list.children ?? []) {
    const children = item.children ?? [];
    const first = children[0];
    const checked = kind === "task" ? item.attrs?.checked === true : undefined;
    // The item's first paragraph or heading carries the number; anything else follows an empty numbered paragraph.
    const firstIsText = first !== undefined && (first.type === "paragraph" || first.type === "heading");
    const style = firstIsText && first.type === "heading" ? styleIds.heading(headingLevel(first)) : styleIds.listParagraph;
    xml += paragraphXml(firstIsText ? first.content! : [], { style, place, numbering: { numId, ilvl }, checked }, ctx);
    for (const child of firstIsText ? children.slice(1) : children) {
      if (isList(child)) xml += listXml(child, level + 1, place, ctx);
      // A blockquote inside a list item is written as its content.
      else if (child.type === "blockquote") xml += blocksXml(child.children ?? [], continuation, ctx);
      else xml += blockXml(child, continuation, ctx);
    }
  }
  return xml;
}

interface ParagraphShape {
  readonly style?: string | undefined;
  readonly place: Placement;
  readonly numbering?: { readonly numId: number; readonly ilvl: number };
  readonly checked?: boolean | undefined;
  readonly hasBottomBorder?: boolean;
}

function paragraphPropsXml(shape: ParagraphShape): string {
  const { place, numbering } = shape;
  let props = "";
  if (shape.style) props += el("w:pStyle", { "w:val": shape.style });
  if (numbering) props += el("w:numPr", undefined, el("w:ilvl", { "w:val": numbering.ilvl }) + el("w:numId", { "w:val": numbering.numId }));
  let borders = "";
  if (place.quoteDepth > 0) borders += el("w:left", { "w:val": "single", "w:sz": 18, "w:space": 8, "w:color": "BFBFBF" });
  if (shape.hasBottomBorder) borders += el("w:bottom", { "w:val": "single", "w:sz": 6, "w:space": 1, "w:color": "auto" });
  if (borders) props += el("w:pBdr", undefined, borders);
  const quoteIndent = indentStep * place.quoteDepth;
  if (numbering) {
    // Inside a quote the list moves right with it; elsewhere the numbering definition sets the indent.
    if (quoteIndent > 0) props += el("w:ind", { "w:left": quoteIndent + indentStep * (numbering.ilvl + 1), "w:hanging": listHanging });
  } else if (quoteIndent + place.listIndent > 0) {
    props += el("w:ind", { "w:left": quoteIndent + place.listIndent });
  }
  return props ? el("w:pPr", undefined, props) : "";
}

function paragraphXml(content: readonly Inline[], shape: ParagraphShape, ctx: ExportContext): string {
  let runs = "";
  if (shape.checked !== undefined) runs += checkboxXml(shape.checked) + textRunXml(" ", []);
  runs += inlinesXml(content, ctx);
  return el("w:p", undefined, paragraphPropsXml(shape) + runs);
}

function checkboxXml(checked: boolean): string {
  const glyphFont = { "w:ascii": "MS Gothic", "w:eastAsia": "MS Gothic", "w:hAnsi": "MS Gothic" };
  const props = el(
    "w:sdtPr",
    undefined,
    el(
      "w14:checkbox",
      undefined,
      el("w14:checked", { "w14:val": checked ? 1 : 0 }) +
        el("w14:checkedState", { "w14:val": "2612", "w14:font": "MS Gothic" }) +
        el("w14:uncheckedState", { "w14:val": "2610", "w14:font": "MS Gothic" }),
    ),
  );
  const glyph = el("w:r", undefined, el("w:rPr", undefined, el("w:rFonts", glyphFont)) + el("w:t", undefined, checked ? "☒" : "☐"));
  return el("w:sdt", undefined, props + el("w:sdtContent", undefined, glyph));
}

function sdtXml(tag: string, content: string): string {
  const props = el("w:sdtPr", undefined, el("w:tag", { "w:val": tag }) + el("w15:appearance", { "w15:val": "hidden" }));
  return el("w:sdt", undefined, props + el("w:sdtContent", undefined, content));
}

function codeBlockXml(block: Block, place: Placement): string {
  const language = block.attrs?.language;
  const text = (block.content ?? []).map((inline) => (isTextRun(inline) ? inline.text : inline.type === "hard_break" ? "\n" : "")).join("");
  const paragraph = el("w:p", undefined, paragraphPropsXml({ style: styleIds.code, place }) + (text ? textRunXml(text, []) : ""));
  return sdtXml(typeof language === "string" && language ? `${codeBlockTag}:${language}` : codeBlockTag, paragraph);
}

/** The run's link target, when documents may link to it; a refused link is written as plain text. */
function linkHref(marks: readonly Mark[] | undefined): string | undefined {
  const href = marks?.find((mark) => mark.type === "link")?.attrs?.href;
  return typeof href === "string" && href && isSafeLinkUrl(href) ? href : undefined;
}

function inlinesXml(content: readonly Inline[], ctx: ExportContext): string {
  let xml = "";
  let index = 0;
  while (index < content.length) {
    const href = linkHref(content[index]!.marks);
    let runs = "";
    while (index < content.length && linkHref(content[index]!.marks) === href) {
      runs += inlineXml(content[index]!);
      index++;
    }
    xml += href === undefined ? runs : hyperlinkXml(href, runs, ctx);
  }
  return xml;
}

function hyperlinkXml(href: string, runs: string, ctx: ExportContext): string {
  if (href.startsWith("#")) return el("w:hyperlink", { "w:anchor": href.slice(1) }, runs);
  let relId = ctx.hyperlinkRelIds.get(href);
  if (!relId) {
    relId = nextRelId(ctx);
    ctx.relationships.push({ id: relId, type: relTypes.hyperlink, target: href, isExternal: true });
    ctx.hyperlinkRelIds.set(href, relId);
  }
  return el("w:hyperlink", { "r:id": relId }, runs);
}

function inlineXml(inline: Inline): string {
  if (isTextRun(inline)) return textRunXml(inline.text, inline.marks ?? []);
  if (inline.type === "hard_break") return el("w:r", undefined, runPropsXml(inline.marks ?? []) + el("w:br"));
  const attrs = inline.attrs ?? {};
  const label = typeof attrs.text === "string" ? attrs.text : typeof attrs.label === "string" ? attrs.label : "";
  if (!label) return "";
  return textRunXml(inline.type === "mention" ? `@${label}` : label, inline.marks ?? []);
}

function textRunXml(text: string, marks: readonly Mark[]): string {
  let body = "";
  for (const piece of text.split(/(\t|\r\n|\n|\r)/)) {
    if (!piece) continue;
    if (piece === "\t") body += el("w:tab");
    else if (piece === "\n" || piece === "\r" || piece === "\r\n") body += el("w:br");
    else body += `<w:t xml:space="preserve">${escapeText(piece)}</w:t>`;
  }
  return body ? el("w:r", undefined, runPropsXml(marks) + body) : "";
}

function runPropsXml(marks: readonly Mark[]): string {
  const has = (type: string) => marks.some((mark) => mark.type === type);
  let props = "";
  if (has("code")) props += el("w:rStyle", { "w:val": styleIds.inlineCode });
  else if (linkHref(marks) !== undefined) props += el("w:rStyle", { "w:val": styleIds.hyperlink });
  if (has("bold")) props += el("w:b");
  if (has("italic")) props += el("w:i");
  if (has("strike")) props += el("w:strike");
  const highlight = marks.find((mark) => mark.type === "highlight");
  const shading = highlight ? highlightXml(highlight.attrs?.color) : undefined;
  if (shading?.name) props += el("w:highlight", { "w:val": shading.name });
  if (has("underline")) props += el("w:u", { "w:val": "single" });
  if (shading?.fill) props += el("w:shd", { "w:val": "clear", "w:color": "auto", "w:fill": shading.fill });
  if (has("superscript")) props += el("w:vertAlign", { "w:val": "superscript" });
  else if (has("subscript")) props += el("w:vertAlign", { "w:val": "subscript" });
  return props ? el("w:rPr", undefined, props) : "";
}

/** Word's named highlight colors cover the common cases; any other hex color becomes run shading. */
function highlightXml(color: unknown): { name?: string; fill?: string } {
  if (typeof color === "string") {
    const hex = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color)?.[1];
    if (hex) {
      const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
      return { fill: full.toUpperCase() };
    }
    const name = highlightNames.find((candidate) => candidate.toLowerCase() === color.toLowerCase());
    if (name) return { name };
  }
  return { name: defaultHighlight };
}

function imageXml(block: Block, place: Placement, ctx: ExportContext): string {
  const attrs = block.attrs ?? {};
  const src = typeof attrs.src === "string" ? attrs.src : "";
  const part = src ? ctx.images.get(src) : undefined;
  if (!part) return "";
  const natural = ctx.imagePixelSizes.get(src) ?? null;
  let width = typeof attrs.width === "number" && attrs.width > 0 ? attrs.width : undefined;
  let height = typeof attrs.height === "number" && attrs.height > 0 ? attrs.height : undefined;
  if (width === undefined && height === undefined) {
    width = natural?.width || 300;
    height = natural?.height || 150;
  } else if (width === undefined) {
    width = natural?.height ? (height! * natural.width) / natural.height : height!;
  } else if (height === undefined) {
    height = natural?.width ? (width * natural.height) / natural.width : width;
  }
  if (width > maxImageWidth) {
    height = (height! * maxImageWidth) / width;
    width = maxImageWidth;
  }
  const cx = Math.round(width * emuPerPixel);
  const cy = Math.round(height! * emuPerPixel);
  const alt = typeof attrs.alt === "string" ? attrs.alt : undefined;
  const id = ++ctx.drawingCount;
  const name = `Picture ${id}`;
  const blip = part.kind === "embedded" ? el("a:blip", { "r:embed": part.relId }) : el("a:blip", { "r:link": part.relId });
  const picture = el(
    "pic:pic",
    undefined,
    el("pic:nvPicPr", undefined, el("pic:cNvPr", { id: 0, name, descr: alt }) + el("pic:cNvPicPr")) +
      el("pic:blipFill", undefined, blip + el("a:stretch", undefined, el("a:fillRect"))) +
      el(
        "pic:spPr",
        undefined,
        el("a:xfrm", undefined, el("a:off", { x: 0, y: 0 }) + el("a:ext", { cx, cy })) + el("a:prstGeom", { prst: "rect" }, el("a:avLst")),
      ),
  );
  const inline = el(
    "wp:inline",
    { distT: 0, distB: 0, distL: 0, distR: 0 },
    el("wp:extent", { cx, cy }) +
      el("wp:effectExtent", { l: 0, t: 0, r: 0, b: 0 }) +
      el("wp:docPr", { id, name, descr: alt }) +
      el("wp:cNvGraphicFramePr", undefined, el("a:graphicFrameLocks", { noChangeAspect: 1 })) +
      el("a:graphic", undefined, el("a:graphicData", { uri: ns.pic }, picture)),
  );
  return el("w:p", undefined, paragraphPropsXml({ place }) + el("w:r", undefined, el("w:drawing", undefined, inline)));
}
