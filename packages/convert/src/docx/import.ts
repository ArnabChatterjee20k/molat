// .docx (WordprocessingML) → Molat Doc.
import { unzipSync } from "fflate";
import type { BlockId, Doc, Inline, JsonValue, Mark, TextRun } from "@molat/engine";
import { isTextRun } from "@molat/engine";
import { childElements, findDescendant, firstChild, parseXml, XmlSyntaxError, type XmlElement } from "../xml.ts";
import { mimeOfExtension, toDataUrl } from "../image.ts";
import { indentStep } from "./parts.ts";
import { blockquoteTag, codeBlockTag, defaultHighlight, emuPerPixel, highlightNames } from "./conventions.ts";

export interface DocxImportOptions {
  /** Stores an embedded image and returns the `src` to use for it. The default makes a `data:` URL. */
  readonly uploadImage?: (bytes: Uint8Array, mime: string) => string | Promise<string>;
  /** Makes a new block id. The default makes short random ids, unique within the document. */
  readonly createId?: () => BlockId;
  /** Largest total size of the parts we unpack, in bytes. Bigger files are refused. Default 256 MiB. */
  readonly maxUnpackedBytes?: number;
}

/** A .docx file that cannot be read. `code` is stable; `fix` says what to do about it. */
export class DocxImportError extends Error {
  constructor(
    readonly code: "not_a_docx" | "invalid_xml" | "too_large",
    message: string,
    readonly fix: string,
  ) {
    super(message);
    this.name = "DocxImportError";
  }
}

/** Reads a .docx file into a Molat document. */
export async function importDocx(file: Uint8Array | ArrayBuffer, options: DocxImportOptions = {}): Promise<Doc> {
  const files = unzip(file instanceof Uint8Array ? file : new Uint8Array(file), options.maxUnpackedBytes ?? 256 * 1024 * 1024);
  const rootRels = readRelationships(files, "_rels/.rels", "");
  const mainPath = [...rootRels.values()].find((rel) => rel.type.endsWith("/officeDocument"))?.target ?? "word/document.xml";
  const documentXml = readXml(files, mainPath);
  if (!documentXml) {
    throw new DocxImportError("not_a_docx", `The file has no main document part (${mainPath}).`, "Pass a Word document saved as .docx.");
  }
  const mainDir = mainPath.includes("/") ? mainPath.slice(0, mainPath.lastIndexOf("/") + 1) : "";
  const rels = readRelationships(files, `${mainDir}_rels/${mainPath.slice(mainDir.length)}.rels`, mainDir);
  const partOfType = (suffix: string) => {
    const rel = [...rels.values()].find((candidate) => candidate.type.endsWith(suffix) && !candidate.isExternal);
    return rel ? readXml(files, rel.target) : undefined;
  };

  const ctx: ReadContext = {
    files,
    rels,
    styles: readStyles(partOfType("/styles")),
    numbering: readNumbering(partOfType("/numbering")),
    pendingImages: [],
    fields: [],
    createId: options.createId ?? randomIds(),
  };
  const body = firstChild(documentXml, "w:body");
  const blocks = body ? readBody(body.children.filter(isElement), ctx, 0) : [];
  await uploadImages(ctx.pendingImages, options.uploadImage ?? ((bytes, mime) => toDataUrl({ bytes, mime })));
  if (blocks.length === 0) blocks.push(textBlock(ctx, "paragraph", undefined, []));
  return { blocks };
}

// ---- Package ----

type PackageFiles = Readonly<Record<string, Uint8Array>>;

interface Relationship {
  readonly type: string;
  readonly target: string;
  readonly isExternal: boolean;
}

/** Parts we read: XML, relationships and pictures. Everything else in the package stays compressed. */
const neededPart = /\.(xml|rels|png|jpe?g|gif|bmp|tiff?|webp|svg|emf|wmf)$/i;

/** More entries than any real document has; a package past this is refused before anything is unpacked. */
const maxEntries = 10_000;

/**
 * Reads the zip's central directory before anything is inflated. Entries are refused when they are too many, when two
 * share one local header, or when their compressed sizes add up to more than the file: entries that do not overlap
 * cannot, and overlapping ones would make the unzip repeat the same work. A directory we cannot read in full is refused
 * too, so the unzip never sees entries these checks skipped. With no end record at all, fflate reports "not a zip".
 */
function directoryProblem(bytes: Uint8Array): "over_limits" | "malformed" | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--) {
    if (view.getUint32(at, true) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end === -1) return undefined;
  if (end + 22 > bytes.length) return "malformed";
  let count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  // Zip64: the end record points at a larger one that holds the real count and offset.
  if ((count === 0xffff || offset === 0xffffffff) && end >= 20 && view.getUint32(end - 20, true) === 0x07064b50) {
    const zip64End = uint64(view, end - 12);
    if (zip64End + 56 > bytes.length || view.getUint32(zip64End, true) !== 0x06064b50) return "malformed";
    count = uint64(view, zip64End + 32);
    offset = uint64(view, zip64End + 48);
  }
  if (count > maxEntries) return "over_limits";
  const localHeaders = new Set<number>();
  let compressed = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) return "malformed";
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    let size = view.getUint32(offset + 20, true);
    let localHeader = view.getUint32(offset + 42, true);
    if (size === 0xffffffff || localHeader === 0xffffffff) {
      // Zip64 extra field: the 64-bit values, in order, for each 32-bit field set to 0xffffffff.
      let extra = offset + 46 + nameLength;
      const extraEnd = Math.min(extra + extraLength, bytes.length);
      while (extra + 4 <= extraEnd) {
        const id = view.getUint16(extra, true);
        const length = view.getUint16(extra + 2, true);
        if (id === 0x0001) {
          let field = extra + 4;
          if (view.getUint32(offset + 24, true) === 0xffffffff) field += 8;
          if (size === 0xffffffff && field + 8 <= extraEnd) {
            size = uint64(view, field);
            field += 8;
          }
          if (localHeader === 0xffffffff && field + 8 <= extraEnd) localHeader = uint64(view, field);
          break;
        }
        extra += 4 + length;
      }
    }
    if (localHeaders.has(localHeader)) return "over_limits";
    localHeaders.add(localHeader);
    compressed += size;
    if (compressed > bytes.length) return "over_limits";
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return undefined;
}

function uint64(view: DataView, at: number): number {
  return view.getUint32(at, true) + view.getUint32(at + 4, true) * 2 ** 32;
}

function unzip(bytes: Uint8Array, maxUnpackedBytes: number): PackageFiles {
  const problem = directoryProblem(bytes);
  if (problem === "malformed") {
    throw new DocxImportError("not_a_docx", "The zip's central directory is damaged.", "Open and re-save the file in Word or LibreOffice to repair it.");
  }
  if (problem === "over_limits") {
    throw new DocxImportError(
      "too_large",
      `The file has more than ${maxEntries} entries, or entries that overlap.`,
      "Open and re-save the file in Word or LibreOffice; a package written by an office app has neither.",
    );
  }
  let unpacked = 0;
  let entries = 0;
  let isTooLarge = false;
  const refuse = () => {
    isTooLarge = true;
    throw new Error("package too large");
  };
  try {
    return unzipSync(bytes, {
      filter(entry) {
        if (++entries > maxEntries) refuse();
        if (!neededPart.test(entry.name)) return false;
        // fflate copies a stored entry's data as is and inflates into a buffer of the declared size, so count what it
        // will really allocate. Entries that share one stretch of data are each counted in full.
        unpacked += entry.compression === 0 ? entry.size : Math.max(entry.originalSize, entry.size);
        if (unpacked > maxUnpackedBytes) refuse();
        return true;
      },
    });
  } catch (error) {
    if (isTooLarge) {
      throw new DocxImportError(
        "too_large",
        `The file has more than ${maxEntries} entries or unpacks to more than ${maxUnpackedBytes} bytes.`,
        "Remove large embedded media, or raise maxUnpackedBytes if the file is trusted.",
      );
    }
    throw new DocxImportError(
      "not_a_docx",
      `The file is not a zip package: ${error instanceof Error ? error.message : String(error)}.`,
      "Pass the bytes of a .docx file. Legacy binary .doc files are not supported; save them as .docx first.",
    );
  }
}

function fileAt(files: PackageFiles, path: string): Uint8Array | undefined {
  const exact = files[path];
  if (exact) return exact;
  // Zip names are case-sensitive, but some writers disagree with their own relationship targets.
  const lower = path.toLowerCase();
  const key = Object.keys(files).find((name) => name.toLowerCase() === lower);
  return key ? files[key] : undefined;
}

function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  return new TextDecoder("utf-8").decode(bytes);
}

function readXml(files: PackageFiles, path: string): XmlElement | undefined {
  const bytes = fileAt(files, path);
  if (!bytes) return undefined;
  try {
    return parseXml(decodeText(bytes));
  } catch (error) {
    if (error instanceof XmlSyntaxError) {
      throw new DocxImportError("invalid_xml", `${path} is not well-formed XML: ${error.message}.`, "Open and re-save the file in Word or LibreOffice to repair it.");
    }
    throw error;
  }
}

/** Resolves a relationship target against the folder of the part that owns it. */
function resolveTarget(baseDir: string, target: string): string {
  const segments = (target.startsWith("/") ? target.slice(1) : baseDir + target).split("/");
  const resolved: string[] = [];
  for (const raw of segments) {
    const segment = decodePathSegment(raw);
    if (segment === "..") resolved.pop();
    else if (segment !== "." && segment !== "") resolved.push(segment);
  }
  return resolved.join("/");
}

/** Relationship targets are URIs: `my%20image.png` names the zip entry `my image.png`. */
function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function readRelationships(files: PackageFiles, path: string, baseDir: string): Map<string, Relationship> {
  const rels = new Map<string, Relationship>();
  const root = readXml(files, path);
  if (!root) return rels;
  for (const rel of childElements(root, "rel:Relationship")) {
    const id = rel.attrs.Id;
    const target = rel.attrs.Target ?? "";
    if (!id) continue;
    const isExternal = rel.attrs.TargetMode === "External";
    rels.set(id, { type: rel.attrs.Type ?? "", target: isExternal ? target : resolveTarget(baseDir, target), isExternal });
  }
  return rels;
}

// ---- Styles ----

/** Run formatting a style or a run sets. Undefined means "not set here". */
interface RunLook {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  /** null: highlighted with the default color. */
  highlight?: string | null | false;
}

interface NumberingRef {
  readonly numId: string;
  readonly ilvl: number;
}

interface StyleDef {
  readonly id: string;
  readonly name: string;
  readonly basedOn: string | undefined;
  readonly outlineLevel: number | undefined;
  readonly numbering: Partial<NumberingRef> | undefined;
  readonly look: RunLook;
}

type Styles = ReadonlyMap<string, StyleDef>;

const val = (element: XmlElement | undefined): string | undefined => element?.attrs["w:val"];

function readStyles(root: XmlElement | undefined): Styles {
  const styles = new Map<string, StyleDef>();
  if (!root) return styles;
  for (const style of childElements(root, "w:style")) {
    const id = style.attrs["w:styleId"];
    if (!id) continue;
    const pPr = firstChild(style, "w:pPr");
    const outline = val(firstChild(pPr, "w:outlineLvl"));
    styles.set(id, {
      id,
      name: val(firstChild(style, "w:name")) ?? id,
      basedOn: val(firstChild(style, "w:basedOn")),
      outlineLevel: outline === undefined ? undefined : Number(outline),
      numbering: readNumPr(pPr),
      look: readRunLook(firstChild(style, "w:rPr")),
    });
  }
  return styles;
}

/** The style and the styles it is based on, nearest first. */
function styleChain(styles: Styles, id: string | undefined): StyleDef[] {
  const chain: StyleDef[] = [];
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    seen.add(id);
    const style = styles.get(id);
    if (!style) break;
    chain.push(style);
    id = style.basedOn;
  }
  return chain;
}

const headingStyle = /^heading\s*([1-9])$/i;
const titleStyle = /^title$/i;
const codeStyle = /^(code|code ?block|source ?code|html ?preformatted|preformatted ?text|macro ?text|verbatim)$/i;
const quoteStyle = /^(quote|intense ?quote|block ?text|block ?quote|quotations)$/i;
const linkStyle = /^(hyperlink|followed ?hyperlink|internet ?link|visited ?internet ?link)$/i;
const codeCharStyle = /code|verbatim/i;
const monospaceFont =
  /^(courier|courier new|consolas|menlo|monaco|lucida console|source code pro|fira code|fira mono|jetbrains mono|dejavu sans mono|liberation mono|roboto mono|sf mono|cascadia code|cascadia mono|ubuntu mono|monospace)$/i;

type ParagraphRole = { readonly kind: "heading"; readonly level: number } | { readonly kind: "code" | "quote" | "paragraph" };

function paragraphRole(styles: Styles, styleId: string | undefined, pPr: XmlElement | undefined): ParagraphRole {
  const chain = styleChain(styles, styleId);
  const direct = val(firstChild(pPr, "w:outlineLvl"));
  const outline = direct !== undefined ? Number(direct) : chain.find((style) => style.outlineLevel !== undefined)?.outlineLevel;
  if (outline !== undefined && outline >= 0 && outline <= 8) return { kind: "heading", level: Math.min(outline + 1, 6) };
  const names = chain.length > 0 ? chain.flatMap((style) => [style.id, style.name]) : styleId ? [styleId] : [];
  for (const name of names) {
    const heading = headingStyle.exec(name);
    if (heading) return { kind: "heading", level: Math.min(Number(heading[1]), 6) };
    if (titleStyle.test(name)) return { kind: "heading", level: 1 };
    if (codeStyle.test(name)) return { kind: "code" };
    if (quoteStyle.test(name)) return { kind: "quote" };
  }
  return { kind: "paragraph" };
}

function isOn(element: XmlElement | undefined): boolean | undefined {
  if (!element) return undefined;
  const value = val(element);
  return value === undefined || !/^(0|false|off|none)$/i.test(value);
}

function readRunLook(rPr: XmlElement | undefined): RunLook {
  const look: RunLook = {};
  if (!rPr) return look;
  const set = <K extends keyof RunLook>(key: K, value: RunLook[K] | undefined) => {
    if (value !== undefined) look[key] = value;
  };
  set("bold", isOn(firstChild(rPr, "w:b")));
  set("italic", isOn(firstChild(rPr, "w:i")));
  const underline = firstChild(rPr, "w:u");
  if (underline) look.underline = val(underline) !== "none";
  const strike = isOn(firstChild(rPr, "w:strike"));
  const doubleStrike = isOn(firstChild(rPr, "w:dstrike"));
  if (strike !== undefined || doubleStrike !== undefined) look.strike = strike === true || doubleStrike === true;
  const vertAlign = val(firstChild(rPr, "w:vertAlign"));
  if (vertAlign !== undefined) {
    look.superscript = vertAlign === "superscript";
    look.subscript = vertAlign === "subscript";
  }
  const fonts = firstChild(rPr, "w:rFonts");
  const font = fonts?.attrs["w:ascii"] ?? fonts?.attrs["w:hAnsi"];
  if (font !== undefined) look.code = monospaceFont.test(font);
  const highlight = val(firstChild(rPr, "w:highlight"));
  if (highlight !== undefined) {
    look.highlight = highlight === "none" ? false : highlight === defaultHighlight ? null : (highlightNames.find((name) => name === highlight) ?? null);
  } else {
    const fill = firstChild(rPr, "w:shd")?.attrs["w:fill"];
    if (fill !== undefined) look.highlight = /^[0-9a-f]{6}$/i.test(fill) && fill.toUpperCase() !== "FFFFFF" ? `#${fill.toLowerCase()}` : false;
  }
  return look;
}

/** Run formatting from the character style chain, then the run's own properties on top. */
function effectiveRunLook(styles: Styles, rPr: XmlElement | undefined): RunLook {
  const chain = styleChain(styles, val(firstChild(rPr, "w:rStyle")));
  const look: RunLook = {};
  for (const style of [...chain].reverse()) {
    if (linkStyle.test(style.id) || linkStyle.test(style.name)) continue;
    Object.assign(look, style.look);
    if (codeCharStyle.test(style.id) || codeCharStyle.test(style.name)) look.code = true;
  }
  const own = readRunLook(rPr);
  // A run-level font only decides "code" when it names a font; a style that says code stays code otherwise.
  if (own.code === false && look.code) delete own.code;
  Object.assign(look, own);
  return look;
}

// ---- Numbering ----

interface LevelDef {
  readonly format: string;
  readonly text: string;
  readonly indent: number | undefined;
}

interface Numbering {
  readonly nums: ReadonlyMap<string, { abstractId: string; overrides: ReadonlyMap<number, LevelDef> }>;
  readonly abstracts: ReadonlyMap<string, { levels: ReadonlyMap<number, LevelDef>; styleLink: string | undefined }>;
}

function readLevels(parent: XmlElement): Map<number, LevelDef> {
  const levels = new Map<number, LevelDef>();
  for (const lvl of childElements(parent, "w:lvl")) {
    const ind = firstChild(firstChild(lvl, "w:pPr"), "w:ind");
    levels.set(Number(lvl.attrs["w:ilvl"] ?? 0), {
      format: val(firstChild(lvl, "w:numFmt")) ?? "decimal",
      text: val(firstChild(lvl, "w:lvlText")) ?? "",
      indent: twips(ind?.attrs["w:left"] ?? ind?.attrs["w:start"]),
    });
  }
  return levels;
}

function readNumbering(root: XmlElement | undefined): Numbering {
  const abstracts = new Map<string, { levels: ReadonlyMap<number, LevelDef>; styleLink: string | undefined }>();
  const nums = new Map<string, { abstractId: string; overrides: ReadonlyMap<number, LevelDef> }>();
  if (root) {
    for (const abstract of childElements(root, "w:abstractNum")) {
      abstracts.set(abstract.attrs["w:abstractNumId"] ?? "", {
        levels: readLevels(abstract),
        styleLink: val(firstChild(abstract, "w:numStyleLink")),
      });
    }
    for (const num of childElements(root, "w:num")) {
      const overrides = new Map<number, LevelDef>();
      for (const override of childElements(num, "w:lvlOverride")) {
        for (const [ilvl, level] of readLevels(override)) overrides.set(ilvl, level);
      }
      nums.set(num.attrs["w:numId"] ?? "", { abstractId: val(firstChild(num, "w:abstractNumId")) ?? "", overrides });
    }
  }
  return { nums, abstracts };
}

function levelDef(ctx: ReadContext, numId: string, ilvl: number, depth = 0): LevelDef | undefined {
  const num = ctx.numbering.nums.get(numId);
  if (!num || depth > 4) return undefined;
  const own = num.overrides.get(ilvl);
  if (own) return own;
  const abstract = ctx.numbering.abstracts.get(num.abstractId);
  const level = abstract?.levels.get(ilvl);
  if (level) return level;
  // An abstract numbering can point at a numbering style, whose own numbering holds the levels.
  const linked = abstract?.styleLink ? styleChain(ctx.styles, abstract.styleLink).find((style) => style.numbering?.numId)?.numbering?.numId : undefined;
  return linked ? levelDef(ctx, linked, ilvl, depth + 1) : undefined;
}

function readNumPr(pPr: XmlElement | undefined): Partial<NumberingRef> | undefined {
  const numPr = firstChild(pPr, "w:numPr");
  if (!numPr) return undefined;
  const numId = val(firstChild(numPr, "w:numId"));
  const ilvl = val(firstChild(numPr, "w:ilvl"));
  const ref: { numId?: string; ilvl?: number } = {};
  if (numId !== undefined) ref.numId = numId;
  if (ilvl !== undefined) ref.ilvl = Number.isInteger(Number(ilvl)) ? Number(ilvl) : 0;
  return ref;
}

function twips(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

// ---- Reading the body ----

type MutableBlock = { id: BlockId; type: string; attrs?: Record<string, JsonValue>; content?: Inline[]; children?: MutableBlock[] };

interface PendingImage {
  readonly attrs: Record<string, JsonValue>;
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** A field (`HYPERLINK`, `PAGE`, `TOC`…) open across runs; text before `separate` is its instruction. */
interface OpenField {
  instruction: string;
  isShowingResult: boolean;
  href: string | undefined;
}

interface ReadContext {
  readonly files: PackageFiles;
  readonly rels: ReadonlyMap<string, Relationship>;
  readonly styles: Styles;
  readonly numbering: Numbering;
  readonly pendingImages: PendingImage[];
  readonly fields: OpenField[];
  readonly createId: () => BlockId;
}

/** One body-level item before lists, quotes and code lines are grouped. */
interface Line {
  readonly block: MutableBlock;
  /** "quote" and "code" lines from other editors are grouped with their neighbours. */
  readonly role: "block" | "quote" | "code";
  readonly numbering?: NumberingRef;
  readonly checked?: boolean;
  /** Direct left indent in twips, used to attach indented blocks to the list item above. */
  readonly indent?: number | undefined;
  /** Belongs to the list item opened by the line before it (an image in a list paragraph). */
  readonly followsItem?: boolean;
}

const isElement = (node: XmlElement | string): node is XmlElement => typeof node !== "string";

function readBody(elements: readonly XmlElement[], ctx: ReadContext, quoteDepth: number): MutableBlock[] {
  const lines: Line[] = [];
  collectLines(elements, ctx, quoteDepth, lines);
  return assemble(lines, ctx, quoteDepth);
}

function collectLines(elements: readonly XmlElement[], ctx: ReadContext, quoteDepth: number, lines: Line[]): void {
  for (const element of elements) {
    switch (element.name) {
      case "w:p":
        lines.push(...readParagraph(element, ctx));
        break;
      case "w:sdt":
        collectContentControl(element, ctx, quoteDepth, lines);
        break;
      case "w:tbl":
        // Tables are not in the default schema yet: keep their content, cell by cell.
        for (const row of childElements(element, "w:tr")) {
          for (const cell of childElements(row, "w:tc")) {
            for (const block of readBody(cell.children.filter(isElement), ctx, quoteDepth)) lines.push({ block, role: "block" });
          }
        }
        break;
      case "w:customXml":
      case "w:ins":
      case "w:moveTo":
        collectLines(element.children.filter(isElement), ctx, quoteDepth, lines);
        break;
      case "mc:AlternateContent":
        collectLines(alternateContent(element), ctx, quoteDepth, lines);
        break;
      default:
        break;
    }
  }
}

function collectContentControl(sdt: XmlElement, ctx: ReadContext, quoteDepth: number, lines: Line[]): void {
  const tag = val(firstChild(firstChild(sdt, "w:sdtPr"), "w:tag")) ?? "";
  const content = (firstChild(sdt, "w:sdtContent")?.children ?? []).filter(isElement);
  if (tag === blockquoteTag) {
    lines.push({ block: { id: ctx.createId(), type: "blockquote", children: readBody(content, ctx, quoteDepth + 1) }, role: "block" });
    return;
  }
  if (tag === codeBlockTag || tag.startsWith(`${codeBlockTag}:`)) {
    const language = tag.length > codeBlockTag.length + 1 ? tag.slice(codeBlockTag.length + 1) : null;
    const paragraphs = childElements({ name: "", attrs: {}, children: content }, "w:p");
    const text = paragraphs.map((p) => plainText(readInlines(p, ctx).inlines)).join("\n");
    const indent = twips(directIndent(firstChild(paragraphs[0], "w:pPr")));
    lines.push({ block: codeBlock(ctx, text, language), role: "block", indent });
    return;
  }
  collectLines(content, ctx, quoteDepth, lines);
}

function alternateContent(element: XmlElement): XmlElement[] {
  const choice = firstChild(element, "mc:Fallback") ?? firstChild(element, "mc:Choice");
  return (choice?.children ?? []).filter(isElement);
}

function directIndent(pPr: XmlElement | undefined): string | undefined {
  const ind = firstChild(pPr, "w:ind");
  return ind?.attrs["w:left"] ?? ind?.attrs["w:start"];
}

function hasBorder(pPr: XmlElement | undefined, side: string): boolean {
  const border = firstChild(firstChild(pPr, "w:pBdr"), side);
  return border !== undefined && !/^(nil|none)$/.test(val(border) ?? "none");
}

function readParagraph(p: XmlElement, ctx: ReadContext): Line[] {
  const pPr = firstChild(p, "w:pPr");
  const styleId = val(firstChild(pPr, "w:pStyle"));
  const role = paragraphRole(ctx.styles, styleId, pPr);
  const indent = twips(directIndent(pPr));
  const { inlines, segments, checked, isHorizontalRule } = readInlines(p, ctx);

  // Numbering set on the paragraph wins; numbering from the style only counts for non-headings (numbered headings stay headings).
  const own = readNumPr(pPr);
  const fromStyle = styleChain(ctx.styles, styleId).find((style) => style.numbering?.numId !== undefined)?.numbering;
  const numId = own?.numId ?? (role.kind === "heading" ? undefined : fromStyle?.numId);
  const ilvl = own?.ilvl ?? fromStyle?.ilvl ?? 0;
  const numbering = numId !== undefined && numId !== "0" && ctx.numbering.nums.has(numId) ? { numId, ilvl: Math.min(Math.max(ilvl, 0), 8) } : undefined;

  const rule = (): Line => ({ block: { id: ctx.createId(), type: "horizontal_rule" }, role: "block", indent });
  const isEmpty = segments.length === 0 && inlines.length === 0;
  if (isEmpty && (isHorizontalRule || (!numbering && hasBorder(pPr, "w:bottom")))) return [rule()];
  // A rule drawn inside a paragraph that also has text comes after that text.
  const withRule = (lines: Line[]): Line[] => (isHorizontalRule ? [...lines, rule()] : lines);

  // With pictures in the paragraph, its text is split around them; a list paragraph keeps all its text together.
  const textOnly = segments.length === 0 ? inlines : normalizeInlines(segments.flatMap((segment) => (Array.isArray(segment) ? segment : [])));
  let content = checked !== undefined ? normalizeInlines(dropLeadingSpace(textOnly)) : textOnly;
  let taskState = checked;
  if (numbering && taskState === undefined) {
    const glyph = leadingCheckbox(content);
    if (glyph) {
      taskState = glyph.checked;
      content = glyph.rest;
    } else if (/^[\u2610\u2611\u2612]$/.test(levelDef(ctx, numbering.numId, numbering.ilvl)?.text ?? "")) {
      taskState = false;
    }
  }
  const lineRole = role.kind === "code" ? "code" : role.kind === "quote" ? "quote" : "block";
  const makeText = (parts: Inline[]): MutableBlock =>
    role.kind === "code"
      ? codeBlock(ctx, plainText(parts), null)
      : role.kind === "heading"
        ? textBlock(ctx, "heading", { level: role.level }, parts)
        : textBlock(ctx, "paragraph", undefined, parts);
  const images = segments.filter((segment): segment is MutableBlock => !Array.isArray(segment));

  if (numbering) {
    const item: Line = { block: makeText(content), role: "block", numbering, ...(taskState !== undefined ? { checked: taskState } : {}) };
    return withRule([item, ...images.map((block): Line => ({ block, role: "block", followsItem: true }))]);
  }
  if (segments.length === 0) return withRule([{ block: makeText(content), role: lineRole, indent }]);
  const lines: Line[] = [];
  for (const segment of segments) {
    if (!Array.isArray(segment)) lines.push({ block: segment, role: "block", indent });
    else {
      const parts = normalizeInlines(segment);
      if (parts.length > 0) lines.push({ block: makeText(parts), role: lineRole, indent });
    }
  }
  return withRule(lines);
}

function leadingCheckbox(content: Inline[]): { checked: boolean; rest: Inline[] } | undefined {
  const first = content[0];
  if (!first || !isTextRun(first)) return undefined;
  const match = /^([☐☑☒])\s?/.exec(first.text);
  if (!match) return undefined;
  const rest = first.text.slice(match[0].length);
  return { checked: match[1] !== "☐", rest: normalizeInlines([{ ...first, text: rest }, ...content.slice(1)]) };
}

function textBlock(ctx: ReadContext, type: string, attrs: Record<string, JsonValue> | undefined, content: Inline[]): MutableBlock {
  return attrs ? { id: ctx.createId(), type, attrs, content } : { id: ctx.createId(), type, content };
}

function codeBlock(ctx: ReadContext, text: string, language: string | null): MutableBlock {
  return { id: ctx.createId(), type: "code_block", attrs: { language }, content: text ? [{ text }] : [] };
}

function plainText(content: readonly Inline[]): string {
  return content.map((inline) => (isTextRun(inline) ? inline.text : inline.type === "hard_break" ? "\n" : "")).join("");
}

// ---- Inline content ----

interface ParagraphInlines {
  /** All text and atoms, pictures left out. */
  inlines: Inline[];
  /** Only filled when the paragraph holds pictures: text runs and image blocks in order. */
  segments: (Inline[] | MutableBlock)[];
  /** Set when the paragraph starts with a checkbox content control. */
  checked: boolean | undefined;
  isHorizontalRule: boolean;
}

function readInlines(p: XmlElement, ctx: ReadContext): ParagraphInlines {
  const result: ParagraphInlines = { inlines: [], segments: [], checked: undefined, isHorizontalRule: false };
  let current: Inline[] = [];
  const sink = {
    push(inline: Inline) {
      result.inlines.push(inline);
      current.push(inline);
    },
    block(block: MutableBlock) {
      if (block.type === "horizontal_rule") {
        result.isHorizontalRule = true;
        return;
      }
      result.segments.push(current, block);
      current = [];
    },
    checkbox(checked: boolean) {
      if (result.checked === undefined && result.inlines.length === 0) result.checked = checked;
    },
  };
  readParagraphChildren(p.children.filter(isElement), ctx, undefined, sink);
  // Field instructions never cross a paragraph; a field still in its instruction here was never separated.
  for (const field of ctx.fields) field.isShowingResult = true;
  if (result.segments.length > 0) result.segments.push(current);
  result.inlines = normalizeInlines(result.inlines);
  return result;
}

interface InlineSink {
  push(inline: Inline): void;
  block(block: MutableBlock): void;
  checkbox(checked: boolean): void;
}

function dropLeadingSpace(content: Inline[]): Inline[] {
  const first = content[0];
  if (first && isTextRun(first) && first.text.startsWith(" ")) return [{ ...first, text: first.text.slice(1) }, ...content.slice(1)];
  return content;
}

function readParagraphChildren(elements: readonly XmlElement[], ctx: ReadContext, href: string | undefined, sink: InlineSink): void {
  for (const element of elements) {
    switch (element.name) {
      case "w:r":
        readRun(element, ctx, href, sink);
        break;
      case "w:hyperlink": {
        const rel = element.attrs["r:id"] ? ctx.rels.get(element.attrs["r:id"]) : undefined;
        const anchor = element.attrs["w:anchor"];
        const target = rel ? rel.target + (anchor ? `#${anchor}` : "") : anchor ? `#${anchor}` : undefined;
        readParagraphChildren(element.children.filter(isElement), ctx, safeHref(target) ?? href, sink);
        break;
      }
      case "w:fldSimple":
        readParagraphChildren(element.children.filter(isElement), ctx, safeHref(hyperlinkOf(element.attrs["w:instr"] ?? "")) ?? href, sink);
        break;
      case "w:sdt": {
        const checkbox = firstChild(firstChild(element, "w:sdtPr"), "w14:checkbox");
        if (checkbox) {
          sink.checkbox(!/^(0|false|off)$/i.test(firstChild(checkbox, "w14:checked")?.attrs["w14:val"] ?? "0"));
          break;
        }
        readParagraphChildren((firstChild(element, "w:sdtContent")?.children ?? []).filter(isElement), ctx, href, sink);
        break;
      }
      case "w:ins":
      case "w:moveTo":
      case "w:smartTag":
      case "w:customXml":
      case "w:dir":
      case "w:bdo":
        readParagraphChildren(element.children.filter(isElement), ctx, href, sink);
        break;
      case "mc:AlternateContent":
        readParagraphChildren(alternateContent(element), ctx, href, sink);
        break;
      default:
        break;
    }
  }
}

/** Leaves out link targets that run script when followed. */
function safeHref(href: string | undefined): string | undefined {
  if (href === undefined) return undefined;
  // Browsers ignore tabs, newlines and leading control characters inside a scheme.
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href.replace(/[\u0000-\u0020]/g, ""))?.[1]?.toLowerCase();
  return scheme === "javascript" || scheme === "vbscript" || scheme === "data" ? undefined : href;
}

/** The target of a `HYPERLINK "url" \l "anchor"` field instruction. */
function hyperlinkOf(instruction: string): string | undefined {
  const match = /^\s*HYPERLINK\b(.*)$/is.exec(instruction);
  if (!match) return undefined;
  const rest = match[1]!;
  const url = /^\s*"([^"]*)"/.exec(rest)?.[1] ?? /^\s*([^\s\\"]+)/.exec(rest)?.[1];
  const anchor = /\\l\s+"([^"]*)"/.exec(rest)?.[1];
  if (url && anchor) return `${url}#${anchor}`;
  return url ?? (anchor ? `#${anchor}` : undefined);
}

function readRun(run: XmlElement, ctx: ReadContext, href: string | undefined, sink: InlineSink): void {
  const look = effectiveRunLook(ctx.styles, firstChild(run, "w:rPr"));
  const fieldHref = [...ctx.fields].reverse().find((field) => field.isShowingResult && field.href)?.href;
  const marks = marksOf(look, href ?? fieldHref);
  const isInstruction = () => ctx.fields.some((field) => !field.isShowingResult);
  const pushText = (text: string) => {
    if (text && !isInstruction()) sink.push(marks.length > 0 ? { text, marks } : { text });
  };
  for (const child of run.children) {
    if (typeof child === "string") continue;
    switch (child.name) {
      case "w:t":
        pushText(child.children.filter((node): node is string => typeof node === "string").join(""));
        break;
      case "w:tab":
      case "w:ptab":
        pushText("\t");
        break;
      case "w:noBreakHyphen":
        pushText("‑");
        break;
      case "w:sym": {
        const code = parseInt(child.attrs["w:char"] ?? "", 16);
        if (Number.isFinite(code)) pushText(String.fromCharCode(code));
        break;
      }
      case "w:br":
      case "w:cr": {
        const type = child.attrs["w:type"];
        if ((type === undefined || type === "textWrapping") && !isInstruction()) sink.push({ type: "hard_break" });
        break;
      }
      case "w:fldChar": {
        const type = child.attrs["w:fldCharType"];
        if (type === "begin") ctx.fields.push({ instruction: "", isShowingResult: false, href: undefined });
        else if (type === "separate") {
          const field = ctx.fields[ctx.fields.length - 1];
          if (field) {
            field.isShowingResult = true;
            field.href = safeHref(hyperlinkOf(field.instruction));
          }
        } else if (type === "end") ctx.fields.pop();
        break;
      }
      case "w:instrText": {
        const field = ctx.fields[ctx.fields.length - 1];
        if (field && !field.isShowingResult) field.instruction += child.children.filter((node): node is string => typeof node === "string").join("");
        break;
      }
      case "w:drawing": {
        const image = readDrawing(child, ctx);
        if (image && !isInstruction()) sink.block(image);
        break;
      }
      case "w:pict":
      case "w:object": {
        const block = readVml(child, ctx);
        if (block && !isInstruction()) sink.block(block);
        break;
      }
      case "mc:AlternateContent":
        readRun({ name: "w:r", attrs: {}, children: [firstChild(run, "w:rPr"), ...alternateContent(child)].filter((node): node is XmlElement => node !== undefined) }, ctx, href, sink);
        break;
      default:
        break;
    }
  }
}

const markOrder = ["link", "bold", "italic", "underline", "strike", "code", "highlight", "subscript", "superscript"];

function marksOf(look: RunLook, href: string | undefined): Mark[] {
  const marks: Mark[] = [];
  if (href) marks.push({ type: "link", attrs: { href } });
  if (look.code) {
    marks.push({ type: "code" });
    return marks;
  }
  if (look.bold) marks.push({ type: "bold" });
  if (look.italic) marks.push({ type: "italic" });
  // Links are underlined by their style; an underline inside a link is not a separate mark.
  if (look.underline && !href) marks.push({ type: "underline" });
  if (look.strike) marks.push({ type: "strike" });
  if (look.highlight !== undefined && look.highlight !== false) marks.push({ type: "highlight", attrs: { color: look.highlight } });
  if (look.subscript) marks.push({ type: "subscript" });
  else if (look.superscript) marks.push({ type: "superscript" });
  return marks.sort((a, b) => markOrder.indexOf(a.type) - markOrder.indexOf(b.type));
}

function sameMarks(a: readonly Mark[] | undefined, b: readonly Mark[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

/** Merges neighbouring runs with the same marks and drops empty ones. */
function normalizeInlines(content: readonly Inline[]): Inline[] {
  const result: Inline[] = [];
  for (const inline of content) {
    if (isTextRun(inline)) {
      if (!inline.text) continue;
      const last = result[result.length - 1];
      if (last && isTextRun(last) && sameMarks(last.marks, inline.marks)) {
        result[result.length - 1] = { ...last, text: last.text + inline.text } satisfies TextRun;
        continue;
      }
    }
    result.push(inline);
  }
  return result;
}

// ---- Images ----

function imageFromRelationship(ctx: ReadContext, relId: string | undefined, isLinked: boolean, alt: string | null, width: number | null, height: number | null): MutableBlock | undefined {
  const rel = relId ? ctx.rels.get(relId) : undefined;
  if (!rel) return undefined;
  const attrs: Record<string, JsonValue> = { src: rel.target, alt, width, height };
  if (!isLinked && !rel.isExternal) {
    const bytes = fileAt(ctx.files, rel.target);
    if (!bytes) return undefined;
    attrs.src = "";
    ctx.pendingImages.push({ attrs, path: rel.target, bytes });
  }
  return { id: ctx.createId(), type: "image", attrs };
}

function readDrawing(drawing: XmlElement, ctx: ReadContext): MutableBlock | undefined {
  const blip = findDescendant(drawing, "a:blip");
  if (!blip) return undefined;
  const frame = firstChild(drawing, "wp:inline") ?? firstChild(drawing, "wp:anchor");
  const extent = firstChild(frame, "wp:extent");
  const pixels = (emu: string | undefined) => (emu && Number(emu) > 0 ? Math.round(Number(emu) / emuPerPixel) : null);
  const descr = firstChild(frame, "wp:docPr")?.attrs.descr;
  const embed = blip.attrs["r:embed"];
  return imageFromRelationship(ctx, embed ?? blip.attrs["r:link"], embed === undefined, descr ? descr : null, pixels(extent?.attrs.cx), pixels(extent?.attrs.cy));
}

/** Legacy VML pictures (`v:imagedata`) and horizontal lines (`o:hr`). */
function readVml(pict: XmlElement, ctx: ReadContext): MutableBlock | undefined {
  const isRule = (element: XmlElement): boolean => element.attrs["o:hr"] === "t" || element.children.some((child) => typeof child !== "string" && isRule(child));
  if (isRule(pict)) return { id: ctx.createId(), type: "horizontal_rule" };
  const imageData = findDescendant(pict, "v:imagedata");
  if (!imageData) return undefined;
  const shape = findDescendant(pict, "v:shape");
  const style = shape?.attrs.style ?? "";
  const points = (name: string) => {
    const match = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([0-9.]+)pt`).exec(style);
    return match ? Math.round((Number(match[1]) * 96) / 72) : null;
  };
  const alt = shape?.attrs.alt || imageData.attrs["o:title"] || null;
  return imageFromRelationship(ctx, imageData.attrs["r:id"], false, alt, points("width"), points("height"));
}

async function uploadImages(pending: readonly PendingImage[], upload: (bytes: Uint8Array, mime: string) => string | Promise<string>): Promise<void> {
  const byPath = new Map<string, Promise<string>>();
  await Promise.all(
    pending.map(async (image) => {
      let src = byPath.get(image.path);
      if (!src) {
        const extension = image.path.slice(image.path.lastIndexOf(".") + 1);
        src = Promise.resolve(upload(image.bytes, mimeOfExtension(extension)));
        byPath.set(image.path, src);
      }
      image.attrs.src = await src;
    }),
  );
}

// ---- Grouping lines into lists, quotes and code blocks ----

interface OpenList {
  readonly block: MutableBlock & { children: MutableBlock[] };
  readonly numId: string;
}

function listTypeOf(ctx: ReadContext, line: Line & { numbering: NumberingRef }): string {
  if (line.checked !== undefined) return "task_list";
  const format = levelDef(ctx, line.numbering.numId, line.numbering.ilvl)?.format ?? "bullet";
  return format === "bullet" || format === "none" ? "bullet_list" : "ordered_list";
}

function assemble(lines: readonly Line[], ctx: ReadContext, quoteDepth: number): MutableBlock[] {
  const out: MutableBlock[] = [];
  const base = indentStep * quoteDepth;
  let lists: OpenList[] = [];
  let quoteLines: Line[] = [];
  let codeLines: MutableBlock[] = [];

  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    const children = assemble(quoteLines.map((line) => ({ ...line, role: "block" as const })), ctx, quoteDepth);
    out.push({ id: ctx.createId(), type: "blockquote", children });
    quoteLines = [];
  };
  const flushCode = () => {
    if (codeLines.length === 0) return;
    const text = codeLines.map((block) => plainText(block.content ?? [])).join("\n");
    out.push({ ...codeLines[0]!, content: text ? [{ text }] : [] });
    codeLines = [];
  };
  const lastItem = (list: OpenList): MutableBlock & { children: MutableBlock[] } => {
    let item = list.block.children[list.block.children.length - 1];
    if (!item) {
      item = list.block.type === "task_list" ? { id: ctx.createId(), type: "task_item", attrs: { checked: false }, children: [] } : { id: ctx.createId(), type: "list_item", children: [] };
      item.children!.push(textBlock(ctx, "paragraph", undefined, []));
      list.block.children.push(item);
    }
    return item as MutableBlock & { children: MutableBlock[] };
  };
  const levelIndent = (level: number) => {
    const list = lists[level]!;
    return levelDef(ctx, list.numId, level)?.indent ?? indentStep * (level + 1);
  };

  for (const line of lines) {
    if (line.numbering) {
      flushQuote();
      flushCode();
      const level = line.numbering.ilvl;
      const type = listTypeOf(ctx, line as Line & { numbering: NumberingRef });
      if (lists.length > level + 1) lists = lists.slice(0, level + 1);
      const top = lists[level];
      if (top && (top.numId !== line.numbering.numId || top.block.type !== type)) lists = lists.slice(0, level);
      while (lists.length < level + 1) {
        const list: OpenList = { block: { id: ctx.createId(), type, children: [] }, numId: line.numbering.numId };
        const parent = lists[lists.length - 1];
        if (parent) lastItem(parent).children.push(list.block);
        else out.push(list.block);
        lists.push(list);
      }
      const item: MutableBlock =
        type === "task_list"
          ? { id: ctx.createId(), type: "task_item", attrs: { checked: line.checked === true }, children: [line.block] }
          : { id: ctx.createId(), type: "list_item", children: [line.block] };
      lists[level]!.block.children.push(item);
      continue;
    }
    if (lists.length > 0 && line.followsItem) {
      lastItem(lists[lists.length - 1]!).children.push(line.block);
      continue;
    }
    if (lists.length > 0 && line.indent !== undefined) {
      let level = -1;
      for (let candidate = lists.length - 1; candidate >= 0; candidate--) {
        if (levelIndent(candidate) <= line.indent - base + 20) {
          level = candidate;
          break;
        }
      }
      if (level >= 0) {
        lists = lists.slice(0, level + 1);
        lastItem(lists[level]!).children.push(line.block);
        continue;
      }
    }
    lists = [];
    if (line.role === "quote" && quoteDepth === 0) {
      flushCode();
      quoteLines.push(line);
      continue;
    }
    flushQuote();
    if (line.role === "code") {
      codeLines.push(line.block);
      continue;
    }
    flushCode();
    out.push(line.block);
  }
  flushQuote();
  flushCode();
  return out;
}

// ---- Ids ----

function randomIds(): () => BlockId {
  const used = new Set<string>();
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return () => {
    for (;;) {
      const bytes = crypto.getRandomValues(new Uint8Array(10));
      let id = "";
      for (const byte of bytes) id += alphabet[byte % alphabet.length];
      if (!used.has(id)) {
        used.add(id);
        return id;
      }
    }
  };
}

