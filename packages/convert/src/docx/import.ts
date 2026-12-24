// .docx (WordprocessingML) → Molat Doc.
import type { Block, BlockId, Doc, ImageAlign, Inline, InlineAtom, JsonValue, Mark } from "@molat/engine";
import { calloutTones, COMMENT_MARK, DELETION_MARK, INSERTION_MARK, isCalloutTone, isTextRun } from "@molat/engine";
import { isExportableImageSrc } from "../url.ts";
import { childElements, decodeXmlBytes, findDescendant, firstChild, parseXml, textOf, XmlSyntaxError, type XmlElement } from "../xml.ts";
import { toDataUrl } from "../image.ts";
import { normalizeInlines } from "../inline-runs.ts";
import {
  codeCharStyle,
  codeStyle,
  dropLeadingSpace,
  headingStyle,
  isElement,
  leadingCheckbox,
  linkStyle,
  marksOf,
  monospaceFont,
  quoteStyle,
  randomIds,
  safeHref,
  tableFromCells,
  titleStyle,
  uploadImages,
  type DraftCell,
  type MutableBlock,
  type PendingImage,
  type RunLook,
} from "../reading.ts";
import { readZip, ZipError } from "../zip.ts";
import { indentStep } from "./parts.ts";
import { equationPieces, type EquationPiece } from "./equation.ts";
import type { EquationReading } from "./equation-tex.ts";
import { LeftOut, plainTextOf, type DocxLeftOut } from "./left-out.ts";
import { addParagraph, placeBoxesAfterJoined, readBlockSuggestions, type ParagraphFlow, type Revision, type TrackedParagraph } from "./tracked-reading.ts";
import {
  authorAttrs,
  maxComments,
  maxOpenComments,
  readCommentLinks,
  readComments,
  readPeople,
  readWordDate,
  type AuthorLookup,
  type DocxComment,
  type DocxSuggestion,
  type DocxThread,
  type ReadComment,
} from "./review.ts";
import { blockquoteTag, calloutTag, commentKey, commentStretch, isChartPictureName, codeBlockTag, defaultHighlight, emuPerPixel, highlightNames, mentionTag } from "./conventions.ts";

export interface DocxImportOptions {
  /** Stores an embedded image and returns the `src` to use for it. The default makes a `data:` URL. */
  readonly uploadImage?: (bytes: Uint8Array, mime: string) => string | Promise<string>;
  /** Makes a new block id. The default makes short random ids, unique within the document. */
  readonly createId?: () => BlockId;
  /** Makes a new comment thread or suggestion id; it must pass `isReviewId`. The default makes short random ids. */
  readonly createReviewId?: () => string;
  /** Largest total size of the parts we unpack, in bytes. Bigger files are refused. Default 256 MiB. */
  readonly maxUnpackedBytes?: number;
}

/** A .docx file that cannot be read. `code` is stable; `fix` says what to do about it. */
export class DocxImportError extends Error {
  readonly code: "not_a_docx" | "invalid_xml" | "too_large";
  readonly fix: string;

  constructor(code: "not_a_docx" | "invalid_xml" | "too_large", message: string, fix: string) {
    super(message);
    this.code = code;
    this.fix = fix;
    this.name = "DocxImportError";
  }
}

/** A document read from a .docx file, with the comment threads and suggestions its review marks name. */
export interface DocxReview {
  readonly doc: Doc;
  /**
   * Every comment of the file, as threads in the order of their first comment. A thread with no range in the text has
   * no mark. Authors here and in the marks are what the file claims (a Word name, or an actor from `people.xml`), not
   * verified identities: a store creating these threads should set authors from its own credentials.
   */
  readonly threads: readonly DocxThread[];
  /** One per suggestion on the document's text and blocks, in document order, with the date of its tracked changes. */
  readonly suggestions: readonly DocxSuggestion[];
  /** What the file holds that the document has no place for, such as page headers and footers, with its text. At most 1,000 of them. */
  readonly leftOut: readonly DocxLeftOut[];
}

/**
 * Reads a .docx file into a Molat document. Word comments become `comment` marks and tracked changes become
 * suggestions on text (`insertion` and `deletion` marks) and on blocks; `importDocxWithReview` also returns the comment threads, the
 * suggestion dates, and what the file holds that the document doesn't.
 */
export async function importDocx(file: Uint8Array | ArrayBuffer, options: DocxImportOptions = {}): Promise<Doc> {
  return (await importDocxWithReview(file, options)).doc;
}

/**
 * Reads a .docx file into a Molat document and its review: comments and their replies (from `comments.xml` and
 * `commentsExtended.xml`) as threads anchored by `comment` marks, and tracked changes as suggestions: on text, and on
 * blocks where whole paragraphs, lists or tables are new, removed or moved, where a paragraph was split or joined to
 * another, and where its style changed between text, heading and code. Other tracked formatting reads as already made.
 * A tracked move is kept as one when what was moved reads the same at both places, else as a removal and an insertion
 * in one suggestion. Neighbouring changes by the same author at the same time are one suggestion, so a
 * deletion next to an insertion reads as a replacement. Authors Molat wrote come back as the same actors; other names
 * become users whose id is the name.
 *
 * Footnotes and endnotes become a number in the text, such as `[1]`, and paragraphs after the last one. The text of a
 * text box follows the paragraph it is on. An equation is math with its TeX; one that TeX can't hold, or that has tracked
 * changes in it, is one line of text.
 */
export async function importDocxWithReview(file: Uint8Array | ArrayBuffer, options: DocxImportOptions = {}): Promise<DocxReview> {
  const files = unzip(file instanceof Uint8Array ? file : new Uint8Array(file), options.maxUnpackedBytes ?? 256 * 1024 * 1024);
  const rootRels = readRelationships(files, "_rels/.rels", "");
  const mainPath = [...rootRels.values()].find((rel) => rel.type.endsWith("/officeDocument"))?.target ?? "word/document.xml";
  const documentXml = readXml(files, mainPath);
  if (!documentXml) {
    throw new DocxImportError("not_a_docx", `The file has no main document part (${mainPath}).`, "Pass a Word document saved as .docx.");
  }
  const rels = relationshipsOf(files, mainPath);
  const pathOfType = (suffix: string) => [...rels.values()].find((candidate) => candidate.type.endsWith(suffix) && !candidate.isExternal)?.target;
  const partOfType = (suffix: string) => {
    const path = pathOfType(suffix);
    return path === undefined ? undefined : readXml(files, path);
  };

  const authorOf = readPeople(partOfType("/people"));
  const createReviewId = options.createReviewId ?? randomIds();
  const { threads, threadOf } = readThreads(partOfType("/comments"), partOfType("/commentsExtended"), authorOf, createReviewId);
  const ctx: ReadContext = {
    files,
    rels,
    styles: readStyles(partOfType("/styles")),
    numbering: readNumbering(partOfType("/numbering")),
    pendingImages: [],
    align: undefined,
    fields: [],
    createId: options.createId ?? randomIds(),
    tableDepth: 0,
    tableCellCount: 0,
    notes: { byKey: new Map(), references: [] },
    boxBlocks: new WeakSet(),
    equations: [mainPath, pathOfType("/footnotes"), pathOfType("/endnotes")].some((path) => holdsEquation(files, path)) ? new (await import("./equation-tex.ts")).EquationReading() : null,
    leftOut: new LeftOut(),
    review: {
      authorOf,
      createReviewId,
      threadOf,
      openComments: new Map(),
      revisions: [],
      marks: null,
      neighbors: new Map(),
      suggestions: new Map(),
      openMoves: { "w:moveFrom": { names: new Map(), order: [] }, "w:moveTo": { names: new Map(), order: [] } },
      paragraphMoves: {},
      suggestionOfMove: new Map(),
      threadsByKey: threadsByKey(threads),
      stretches: new Map(),
      stretchOfThread: new Map(),
      openBookmarks: new Map(),
      flow: { paragraphs: [], isCell: false },
      flows: [],
      pictures: new Map(),
      pictureParts: new Map(),
      tables: new Map(),
      lists: new Map(),
    },
  };
  const body = firstChild(documentXml, "w:body");
  const blocks = body ? readBody(body.children.filter(isElement), ctx, 0) : [];
  for (const block of readNotes(ctx, pathOfType)) blocks.push(block);
  reportHeadersAndFooters(rels, ctx);
  ctx.review.flows.push(ctx.review.flow);
  await uploadImages(ctx.pendingImages, options.uploadImage ?? ((bytes, mime) => toDataUrl({ bytes, mime })));
  readBlockSuggestions(blocks, ctx.review);
  placeBoxesAfterJoined(blocks, ctx.boxBlocks);
  if (blocks.length === 0) blocks.push(textBlock(ctx, "paragraph", undefined, []));
  return { doc: { blocks }, threads, suggestions: suggestionsIn(blocks, ctx.review.suggestions), leftOut: ctx.leftOut.items };
}

function holdsEquation(files: PackageFiles, path: string | undefined): boolean {
  const bytes = path === undefined ? undefined : fileAt(files, path);
  return bytes !== undefined && decodeXmlBytes(bytes).includes("oMath");
}

/** The suggestions the blocks still carry, in document order, with their dates. */
function suggestionsIn(blocks: readonly Block[], dates: ReadonlyMap<string, number | null>): DocxSuggestion[] {
  const found = new Set<string>();
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.suggestion) found.add(block.suggestion.suggestion);
    for (const inline of block.content ?? []) for (const { type, attrs } of inline.marks ?? []) if (type === INSERTION_MARK || type === DELETION_MARK) found.add(attrs!.suggestion as string);
    for (let index = (block.children?.length ?? 0) - 1; index >= 0; index--) stack.push(block.children![index]!);
  }
  return [...found].map((suggestion) => ({ suggestion, createdAt: dates.get(suggestion) ?? null }));
}

// ---- Notes, headers and footers ----

/** The footnotes and endnotes the text refers to. */
interface Notes {
  /** The label of each note by kind and Word id, once the text has referred to it. */
  readonly byKey: Map<string, string>;
  readonly references: { readonly kind: "footnote" | "endnote"; readonly id: string; readonly label: string }[];
}

/** The label for a reference: footnotes and endnotes are numbered together, in the order the text refers to them. */
function noteLabel(kind: "footnote" | "endnote", id: string, { byKey, references }: Notes): string {
  const key = `${kind} ${id}`;
  let label = byKey.get(key);
  if (label === undefined) {
    label = `[${references.length + 1}]`;
    byKey.set(key, label);
    references.push({ kind, id, label });
  }
  return label;
}

/** The notes the text refers to, each starting with its label, after a line. */
function readNotes(ctx: ReadContext, pathOfType: (suffix: string) => string | undefined): MutableBlock[] {
  const parts = new Map<string, { readonly notes: ReadonlyMap<string, XmlElement>; readonly rels: ReadonlyMap<string, Relationship> }>();
  const partOf = (kind: "footnote" | "endnote") => {
    let part = parts.get(kind);
    if (!part) {
      const path = pathOfType(`/${kind}s`);
      const bytes = path === undefined ? undefined : fileAt(ctx.files, path);
      const root = bytes && parseTolerantly(bytes);
      if (bytes && !root) ctx.leftOut.add(`${kind}s`, "");
      const notes = new Map<string, XmlElement>();
      for (const note of root ? childElements(root, `w:${kind}`) : []) if (note.attrs["w:id"] !== undefined && !notes.has(note.attrs["w:id"])) notes.set(note.attrs["w:id"], note);
      parts.set(kind, (part = { notes, rels: path !== undefined && root ? noteRelationships(ctx.files, path) : new Map() }));
    }
    return part;
  };
  const blocks: MutableBlock[] = [];
  const documentRels = ctx.rels;
  // A note can refer to another; the list grows while it is read, once per note.
  for (let index = 0; index < ctx.notes.references.length; index++) {
    const { kind, id, label } = ctx.notes.references[index]!;
    const { notes, rels } = partOf(kind);
    ctx.rels = rels;
    const content = readStory(notes.get(id)?.children.filter(isElement) ?? [], ctx);
    const first = content[0];
    if (first?.content && first.type !== "code_block") first.content = normalizeInlines([{ text: `${label} ` }, ...withoutLeadingSpace(first.content)]);
    else content.unshift(textBlock(ctx, "paragraph", undefined, [{ text: label }]));
    for (const block of content) blocks.push(block);
  }
  ctx.rels = documentRels;
  return blocks.length > 0 ? [{ id: ctx.createId(), type: "horizontal_rule" }, ...blocks] : [];
}

/** Notes whose links can't be read keep their text. */
function noteRelationships(files: PackageFiles, path: string): ReadonlyMap<string, Relationship> {
  const bytes = fileAt(files, relationshipsPath(path));
  return bytes && !parseTolerantly(bytes) ? new Map() : relationshipsOf(files, path);
}

/** A note's text starts with a space or a tab after its number. */
function withoutLeadingSpace([first, ...rest]: readonly Inline[]): Inline[] {
  if (!first) return [];
  return isTextRun(first) ? [{ ...first, text: first.text.trimStart() }, ...rest] : [first, ...rest];
}

/** Page headers and footers repeat on every page, which a document has none of. */
function reportHeadersAndFooters(rels: ReadonlyMap<string, Relationship>, ctx: ReadContext): void {
  for (const { type, target, isExternal } of rels.values()) {
    const kind = type.endsWith("/header") ? "header" : type.endsWith("/footer") ? "footer" : undefined;
    const bytes = kind && !isExternal ? fileAt(ctx.files, target) : undefined;
    if (!kind || !bytes || !ctx.leftOut.isNewPart(bytes)) continue;
    const text = partText(bytes);
    if (text) ctx.leftOut.add(kind, text);
  }
}

// ---- Comments and tracked changes ----

/** Comment threads from `comments.xml`, replies joined to the thread of their first comment through `commentsExtended.xml`. */
function readThreads(
  commentsRoot: XmlElement | undefined,
  extendedRoot: XmlElement | undefined,
  authorOf: AuthorLookup,
  createReviewId: () => string,
): { threads: DocxThread[]; threadOf: Map<string, string> } {
  const threadOf = new Map<string, string>();
  if (!commentsRoot) return { threads: [], threadOf };
  const elements = childElements(commentsRoot, "w:comment");
  if (elements.length > maxComments) {
    throw new DocxImportError("too_large", `The comments are refused: there are more than ${maxComments}.`, "Delete resolved comments in Word, then save again.");
  }
  const comments = readComments(elements, authorOf);
  const links = readCommentLinks(extendedRoot);
  const byParaId = new Map<string, ReadComment>();
  for (const comment of comments) if (comment.paraId !== undefined && !byParaId.has(comment.paraId)) byParaId.set(comment.paraId, comment);
  // The paragraph id of the first comment of each reply chain; a chain that loops stops where it would repeat.
  const rootParaOf = new Map<string, string>();
  const rootPara = (paraId: string): string => {
    const path: string[] = [];
    const onPath = new Set<string>();
    let current = paraId;
    for (;;) {
      const known = rootParaOf.get(current);
      if (known !== undefined) {
        current = known;
        break;
      }
      const parent = links.parentOf.get(current);
      if (parent === undefined || !byParaId.has(parent) || onPath.has(parent)) break;
      onPath.add(current);
      path.push(current);
      current = parent;
    }
    for (const step of path) rootParaOf.set(step, current);
    rootParaOf.set(paraId, current);
    return current;
  };
  type ThreadDraft = { id: string; comments: DocxComment[]; isResolved: boolean };
  const threads: ThreadDraft[] = [];
  const threadOfComment = new Map<ReadComment, ThreadDraft>();
  const replies: [ReadComment, ReadComment][] = [];
  // First comments make the threads, in file order; replies join them after, so a reply listed first still finds its thread.
  for (const comment of comments) {
    const root = comment.paraId === undefined ? comment : byParaId.get(rootPara(comment.paraId))!;
    if (root !== comment && comment.paraId !== root.paraId) {
      replies.push([comment, root]);
      continue;
    }
    const thread = { id: createReviewId(), comments: [comment.comment], isResolved: comment.paraId !== undefined && links.isDone.get(comment.paraId) === true };
    threads.push(thread);
    threadOfComment.set(comment, thread);
  }
  for (const [reply, root] of replies) {
    const thread = threadOfComment.get(root)!;
    thread.comments.push(reply.comment);
    threadOfComment.set(reply, thread);
  }
  for (const comment of comments) {
    if (comment.wordId && !threadOf.has(comment.wordId)) threadOf.set(comment.wordId, threadOfComment.get(comment)!.id);
  }
  return { threads, threadOf };
}

// ---- Package ----

interface PackageFiles {
  readonly byName: ReadonlyMap<string, Uint8Array>;
  /** Of names that differ only in case, the first. */
  readonly byLowerCaseName: ReadonlyMap<string, Uint8Array>;
}

interface Relationship {
  readonly type: string;
  readonly target: string;
  readonly isExternal: boolean;
}

/** Parts we read: XML, relationships and pictures. Everything else in the package stays compressed. */
const neededPart = /\.(xml|rels|png|jpe?g|gif|bmp|tiff?|webp|svg|emf|wmf)$/i;

/** More entries than any real document has. */
const maxEntries = 10_000;

function unzip(bytes: Uint8Array, maxUnpackedBytes: number): PackageFiles {
  try {
    const byName = readZip(bytes, { maxEntries, maxUnpackedBytes, isNeeded: (name) => neededPart.test(name) });
    return { byName, byLowerCaseName: new Map([...byName].reverse().map(([name, part]) => [name.toLowerCase(), part])) };
  } catch (error) {
    if (error instanceof ZipError && error.reason === "too_large") {
      throw new DocxImportError(
        "too_large",
        `The package is refused: ${error.message}`,
        "Remove large embedded media, or raise maxUnpackedBytes if the file is trusted. A package written by an office app never has overlapping entries.",
      );
    }
    throw new DocxImportError(
      "not_a_docx",
      `The file is not a readable zip package: ${error instanceof Error ? error.message : String(error)}`,
      "Pass the bytes of a .docx file. Legacy binary .doc files are not supported; save them as .docx first.",
    );
  }
}

/** Zip names are case-sensitive, but some writers disagree with their own relationship targets. */
function fileAt({ byName, byLowerCaseName }: PackageFiles, path: string): Uint8Array | undefined {
  return byName.get(path) ?? byLowerCaseName.get(path.toLowerCase());
}

function readXml(files: PackageFiles, path: string): XmlElement | undefined {
  const bytes = fileAt(files, path);
  if (!bytes) return undefined;
  try {
    return parseXml(decodeXmlBytes(bytes));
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

/** The text of a part that is only reported. A broken one has none. */
function partText(bytes: Uint8Array): string {
  const root = parseTolerantly(bytes);
  return root ? plainTextOf(root) : "";
}

/** A part the document can do without, or undefined when its XML is broken: that is no reason to refuse the document. */
function parseTolerantly(bytes: Uint8Array): XmlElement | undefined {
  try {
    return parseXml(decodeXmlBytes(bytes));
  } catch (error) {
    if (error instanceof XmlSyntaxError) return undefined;
    throw error;
  }
}

/** The relationships of a part, from the `.rels` file next to it. */
function relationshipsOf(files: PackageFiles, path: string): Map<string, Relationship> {
  return readRelationships(files, relationshipsPath(path), path.slice(0, path.lastIndexOf("/") + 1));
}

function relationshipsPath(path: string): string {
  const nameStart = path.lastIndexOf("/") + 1;
  return `${path.slice(0, nameStart)}_rels/${path.slice(nameStart)}.rels`;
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
  readonly justification: string | undefined;
  /** Whether its paragraphs stay on one page with the next one. */
  readonly keepsNext: boolean | undefined;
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
      justification: val(firstChild(pPr, "w:jc")),
      keepsNext: isOn(firstChild(pPr, "w:keepNext")),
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

const alignOf = (value: string | undefined): ImageAlign | undefined => (value === "center" || value === "left" || value === "right" ? value : value === "end" ? "right" : undefined);

/** Where a paragraph puts the pictures in its text. Only what the paragraph itself says counts for the left, where they are anyway. */
function pictureAlign(styles: Styles, pPr: XmlElement | undefined): ImageAlign | undefined {
  const direct = val(firstChild(pPr, "w:jc"));
  if (direct !== undefined) return alignOf(direct);
  const inherited = alignOf(styleChain(styles, val(firstChild(pPr, "w:pStyle"))).find((style) => style.justification !== undefined)?.justification);
  return inherited === "left" ? undefined : inherited;
}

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

/** A field (`HYPERLINK`, `PAGE`, `TOC`…) open across runs; text before `separate` is its instruction. */
interface OpenField {
  instruction: string;
  isShowingResult: boolean;
  href: string | undefined;
  /** What an old form's field shows, until the file turns out to store that as its result. */
  formValue: string;
}

interface ReadContext {
  readonly files: PackageFiles;
  /** The relationships of the part the reader is in. */
  rels: ReadonlyMap<string, Relationship>;
  readonly styles: Styles;
  readonly numbering: Numbering;
  readonly pendingImages: PendingImage[];
  fields: OpenField[];
  readonly createId: () => BlockId;
  /** Where the paragraph being read puts a picture in its text. */
  align: ImageAlign | undefined;
  /** How many tables the reader is inside (a table in a cell is one deeper). */
  tableDepth: number;
  /** Cells read so far in the whole document, nested tables included. */
  tableCellCount: number;
  readonly notes: Notes;
  /** Blocks that came from text boxes: they stand next to a paragraph and are no part of it. */
  readonly boxBlocks: WeakSet<MutableBlock>;
  /** Reads equations as TeX; null when the file has none. */
  readonly equations: EquationReading | null;
  readonly leftOut: LeftOut;
  readonly review: ReviewReading;
}

/** Where the reader is among comment ranges and tracked changes. */
export interface ReviewReading {
  readonly authorOf: AuthorLookup;
  readonly createReviewId: () => string;
  /** The thread of each Word comment id; a reply's id names the thread of its first comment. */
  readonly threadOf: ReadonlyMap<string, string>;
  /** Comment ranges open here: Word comment id → thread id, in the order they opened. At most maxOpenComments. */
  readonly openComments: Map<string, string>;
  /** Tracked changes the reader is inside, outermost first. */
  readonly revisions: OpenRevision[];
  /** The review marks of text read here; rebuilt when a range or a tracked change opens or closes. */
  marks: readonly Mark[] | null;
  /** The suggestions of the tracked changes since the last plain text, by author and time: the next one like it joins its suggestion. */
  readonly neighbors: Map<string, string>;
  /** Each suggestion read, with its date. */
  readonly suggestions: Map<string, number | null>;
  /** The ranges of tracked moves open here. */
  readonly openMoves: Readonly<Record<"w:moveFrom" | "w:moveTo", OpenMoves>>;
  /** The move of each kind whose range is open where the paragraph starts, or opened last in it: its mark is read after the range has closed. */
  readonly paragraphMoves: Partial<Record<"w:moveFrom" | "w:moveTo", string | undefined>>;
  /** The suggestion of each named move, so both places are one. */
  readonly suggestionOfMove: Map<string, string>;
  /** The threads without stretches yet, by the key of their first comment, which our own bookmarks name. */
  readonly threadsByKey: ReadonlyMap<string, Set<string>>;
  /** Threads that are only on the stretches our own bookmarks mark, by the number in the bookmark names. */
  readonly stretches: Map<string, CommentStretch>;
  /** The same, by thread. */
  readonly stretchOfThread: Map<string, CommentStretch>;
  /** The bookmarks of ours that are open, by id. */
  readonly openBookmarks: Map<string, CommentStretch>;
  /** The paragraphs read in the body or the cell the reader is in. */
  flow: ParagraphFlow;
  /** The paragraphs of the body and of each cell. */
  readonly flows: ParagraphFlow[];
  /** What is tracked for each picture. */
  readonly pictures: Map<MutableBlock, { readonly insertion: Revision | undefined; readonly deletion: Revision | undefined }>;
  /** What each picture shows: the bytes of its part of the file, or its link. One object for every picture that shows the same. */
  readonly pictureParts: Map<MutableBlock, object>;
  /** Tables whose rows are all tracked as new or removed. */
  readonly tables: Map<MutableBlock, Revision>;
  /** Lists with items whose numbering has a tracked change from another kind of list; null when not all of them do. */
  readonly lists: Map<MutableBlock, { readonly type: string; readonly change: XmlElement } | null>;
}

interface OpenRevision {
  readonly mark: Mark;
  readonly revision: Revision;
}

/** Ranges of tracked moves: range id → the name that ties both places together, and the ids as they opened, closed ones too. */
interface OpenMoves {
  readonly names: Map<string, string>;
  readonly order: string[];
}

/** One of our own comments that is on several stretches of text, and how many of those the reader is in. */
interface CommentStretch {
  readonly thread: string;
  openCount: number;
}

/** The marks open comment ranges and tracked changes give the text read here: one per thread, then the innermost insertion and deletion. */
function reviewMarks(review: ReviewReading): readonly Mark[] {
  if (review.marks) return review.marks;
  const marks: Mark[] = [...new Set(review.openComments.values())].filter((thread) => review.stretchOfThread.get(thread)?.openCount !== 0).map((thread) => ({ type: COMMENT_MARK, attrs: { thread } }));
  for (const type of [INSERTION_MARK, DELETION_MARK]) {
    const innermost = review.revisions.findLast(({ mark }) => mark.type === type);
    if (innermost) marks.push(innermost.mark);
  }
  review.marks = marks;
  return marks;
}

function openComment(element: XmlElement, review: ReviewReading): void {
  const wordId = element.attrs["w:id"] ?? "";
  const thread = review.threadOf.get(wordId);
  if (thread === undefined || review.openComments.has(wordId) || review.openComments.size >= maxOpenComments) return;
  review.openComments.set(wordId, thread);
  review.marks = null;
}

function closeComment(element: XmlElement, review: ReviewReading): void {
  if (review.openComments.delete(element.attrs["w:id"] ?? "")) review.marks = null;
}

function threadsByKey(threads: readonly DocxThread[]): Map<string, Set<string>> {
  const byKey = new Map<string, Set<string>>();
  for (const { id, comments } of threads) {
    const key = commentKey(comments[0]!.body);
    const known = byKey.get(key);
    if (known) known.add(id);
    else byKey.set(key, new Set([id]));
  }
  return byKey;
}

/**
 * Our own bookmarks around the stretches of a comment that is on several. The comment is the one the bookmark's key
 * names, which can start after the bookmark: LibreOffice writes them in that order. Of several with the key, or when the
 * comment was edited since, it is the one opened last.
 */
function openStretch(element: XmlElement, review: ReviewReading): void {
  const named = commentStretch(element.attrs["w:name"]);
  if (!named) return;
  const { group, key } = named;
  const id = element.attrs["w:id"] ?? "";
  if (review.openBookmarks.has(id)) return;
  let stretch = review.stretches.get(group);
  if (!stretch) {
    const sameKey = review.threadsByKey.get(key);
    const last = [...review.openComments.values()].at(-1);
    const thread = !sameKey || (last !== undefined && sameKey.has(last)) ? last : sameKey.values().next().value;
    if (thread === undefined || review.stretchOfThread.has(thread)) return;
    stretch = { thread, openCount: 0 };
    review.stretches.set(group, stretch);
    review.stretchOfThread.set(thread, stretch);
    sameKey?.delete(thread);
  }
  stretch.openCount++;
  review.openBookmarks.set(id, stretch);
  review.marks = null;
}

function closeStretch(element: XmlElement, review: ReviewReading): void {
  const id = element.attrs["w:id"] ?? "";
  const stretch = review.openBookmarks.get(id);
  if (!stretch) return;
  review.openBookmarks.delete(id);
  stretch.openCount--;
  review.marks = null;
}

/** Reads the markers that can stand between paragraphs and between runs; false for any other element. */
function readMarker(element: XmlElement, review: ReviewReading): boolean {
  switch (element.name) {
    case "w:commentRangeStart":
      openComment(element, review);
      return true;
    case "w:commentRangeEnd":
      closeComment(element, review);
      return true;
    case "w:bookmarkStart":
      openStretch(element, review);
      return true;
    case "w:bookmarkEnd":
      closeStretch(element, review);
      return true;
    case "w:moveFromRangeStart":
    case "w:moveToRangeStart": {
      const kind = element.name === "w:moveToRangeStart" ? "w:moveTo" : "w:moveFrom";
      const { names, order } = review.openMoves[kind];
      names.set(element.attrs["w:id"] ?? "", element.attrs["w:name"] ?? "");
      order.push(element.attrs["w:id"] ?? "");
      review.paragraphMoves[kind] = element.attrs["w:name"] ?? "";
      return true;
    }
    case "w:moveFromRangeEnd":
    case "w:moveToRangeEnd":
      review.openMoves[element.name === "w:moveToRangeEnd" ? "w:moveTo" : "w:moveFrom"].names.delete(element.attrs["w:id"] ?? "");
      return true;
    default:
      return false;
  }
}

const isMoveName = (name: string): name is "w:moveFrom" | "w:moveTo" => name === "w:moveFrom" || name === "w:moveTo";
const isInsertion = (element: XmlElement) => element.name === "w:ins" || element.name === "w:moveTo";

/**
 * The suggestion a tracked change is part of. Neighbouring changes by the same author at the same time share one, and so
 * do both places of a move; a move shares none with other changes, which can be made to the moved text afterwards.
 */
function revisionOf(element: XmlElement, review: ReviewReading): Revision {
  const name = element.attrs["w:author"];
  const date = element.attrs["w:date"];
  const isMove = isMoveName(element.name);
  const key = `${isMove ? "move" : ""}\u0000${name ?? ""}\u0000${date ?? ""}`;
  const move = isMoveName(element.name) ? (lastOf(review.openMoves[element.name]) ?? review.paragraphMoves[element.name]) : undefined;
  const moveKey = move === undefined ? undefined : `${move}\u0000${name ?? ""}`;
  let suggestion = (moveKey === undefined ? undefined : review.suggestionOfMove.get(moveKey)) ?? review.neighbors.get(key);
  suggestion ??= newSuggestion(date, review);
  if (moveKey !== undefined) review.suggestionOfMove.set(moveKey, suggestion);
  review.neighbors.set(key, suggestion);
  return { isInsertion: isInsertion(element), suggestion, author: review.authorOf(name), ...(move !== undefined ? { move } : {}) };
}

function newSuggestion(date: string | undefined, review: ReviewReading): string {
  const suggestion = review.createReviewId();
  review.suggestions.set(suggestion, readWordDate(date));
  return suggestion;
}

/** The name of the range opened last that is still open. */
function lastOf({ names, order }: OpenMoves): string | undefined {
  while (order.length > 0 && !names.has(order.at(-1)!)) order.pop();
  return order.length > 0 ? names.get(order.at(-1)!) : undefined;
}

/** Reads what a tracked change holds with its mark on. */
function withRevision(element: XmlElement, review: ReviewReading, read: () => void): void {
  const revision = revisionOf(element, review);
  const mark: Mark = { type: revision.isInsertion ? INSERTION_MARK : DELETION_MARK, attrs: { suggestion: revision.suggestion, author: authorAttrs(revision.author) } };
  review.revisions.push({ mark, revision });
  review.marks = null;
  try {
    read();
  } finally {
    review.revisions.pop();
    review.marks = null;
  }
}

/** Notes what is tracked for a picture read here. */
function notePicture(block: MutableBlock, review: ReviewReading): void {
  const innermost = (isInserted: boolean) => review.revisions.findLast(({ revision }) => revision.isInsertion === isInserted)?.revision;
  if (review.revisions.length > 0) review.pictures.set(block, { insertion: innermost(true), deletion: innermost(false) });
}

function startParagraph({ openMoves, paragraphMoves }: ReviewReading): void {
  for (const kind of ["w:moveFrom", "w:moveTo"] as const) paragraphMoves[kind] = lastOf(openMoves[kind]);
}

/** The changes tracked for a paragraph's mark: whether the break after it is new, or goes. */
function readMarkRevisions(pPr: XmlElement | undefined, review: ReviewReading): Pick<TrackedParagraph, "insertion" | "deletion"> {
  const found: { insertion?: Revision; deletion?: Revision } = {};
  for (const element of childElements(firstChild(pPr, "w:rPr") ?? noElement)) {
    if (!/^w:(ins|del|moveFrom|moveTo)$/.test(element.name)) continue;
    const kind = isInsertion(element) ? "insertion" : "deletion";
    const revision = revisionOf(element, review);
    // What was moved here may have been split since; all of it goes back when the move is rejected.
    if (!found[kind] || revision.move !== undefined) found[kind] = revision;
  }
  return found;
}

const noElement: XmlElement = { name: "", attrs: {}, children: [] };

/** Whether a paragraph's start or end is a tracked change. It has to stay a paragraph then: a block would come or go as a whole. */
function isSplitOrJoined(p: XmlElement, { review }: ReadContext): boolean {
  const before = review.flow.paragraphs.at(-1);
  return before?.insertion !== undefined || before?.deletion !== undefined || childElements(firstChild(firstChild(p, "w:pPr"), "w:rPr") ?? noElement).some(({ name }) => /^w:(?:ins|del|moveFrom|moveTo)$/.test(name));
}

/** Text outside any tracked change was read: the next tracked change starts a new suggestion. */
function afterUntrackedText(review: ReviewReading): void {
  if (review.revisions.length === 0) review.neighbors.clear();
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
  /** For a quote or a callout we wrote in a list item: the item's level. */
  readonly itemLevel?: number;
  /** A Caption paragraph that isn't the caption of a picture or a table before it. */
  readonly isCaption?: boolean;
  /** For a list item: the kind of list it was in before a tracked change. */
  readonly previousList?: { readonly type: string; readonly change: XmlElement } | undefined;
}

function readBody(elements: readonly XmlElement[], ctx: ReadContext, quoteDepth: number): MutableBlock[] {
  const lines: Line[] = [];
  collectLines(elements, ctx, quoteDepth, lines);
  return assemble(lines, ctx, quoteDepth);
}

function collectLines(elements: readonly XmlElement[], ctx: ReadContext, quoteDepth: number, lines: Line[]): void {
  // A caption paragraph right before a table belongs to that table.
  let caption: XmlElement | undefined;
  let before: XmlElement | undefined;
  elements.forEach((element, index) => {
    const previous = before;
    if (!isMarkBetweenParagraphs(element)) before = element;
    switch (element.name) {
      case "w:p": {
        const isCaption = isCaptionParagraph(element, ctx) && !holdsPicture(element);
        // A Caption paragraph that holds a picture stays a paragraph, so the picture is kept.
        if (isCaption && ctx.tableDepth < maxTableDepth && nextBodyElement(elements, index + 1)?.name === "w:tbl" && !(lines.at(-1)?.block.type === "image" && isKeptWithPicture(element, previous, ctx.styles))) {
          caption = element;
          break;
        }
        const read = readParagraph(element, ctx);
        // One that is kept with the next paragraph is the caption of that. So is one that follows a picture with its caption above, unless it is kept with that picture.
        const isOfNext = isCaption && (keepsNext(element, ctx.styles) === true || (lines.at(-2)?.isCaption === true && !isKeptWithPicture(element, previous, ctx.styles)));
        if (isCaption && !isOfNext && takeCaption(read, lines.at(-1)?.block, ctx.review)) break;
        for (const line of read) lines.push(isCaption ? { ...line, isCaption } : line);
        break;
      }
      case "w:sdt":
        collectContentControl(element, ctx, quoteDepth, lines);
        break;
      case "w:tbl": {
        const own = caption;
        caption = undefined;
        if (ctx.tableDepth >= maxTableDepth) {
          // Tables nested deeper than this are read as their content, cell by cell.
          for (const row of elementsThroughControls(element, "w:tr")) {
            for (const cell of elementsThroughControls(row, "w:tc")) {
              for (const block of readBody(cell.children.filter(isElement), ctx, quoteDepth)) lines.push({ block, role: "block" });
            }
          }
          break;
        }
        // The caption is read before its table, in document order.
        const captionContent = own ? readInlines(own, ctx).inlines : undefined;
        const table = readTable(element, captionContent, ctx);
        ctx.review.flow.paragraphs.push(null);
        if (table) lines.push({ block: table, role: "block" });
        // A table with nothing to read leaves its caption as the paragraph it was.
        else if (captionContent) lines.push({ block: textBlock(ctx, "paragraph", undefined, captionContent), role: "block" });
        break;
      }
      case "w:customXml":
        collectLines(element.children.filter(isElement), ctx, quoteDepth, lines);
        break;
      case "w:ins":
      case "w:moveTo":
      case "w:del":
      case "w:moveFrom": {
        withRevision(element, ctx.review, () => collectLines(element.children.filter(isElement), ctx, quoteDepth, lines));
        break;
      }
      case "mc:AlternateContent":
        collectLines(alternateContent(element), ctx, quoteDepth, lines);
        break;
      case "m:oMathPara":
      case "m:oMath": {
        const content = equationInlines(element, ctx);
        for (const block of equationBlocks(content, ctx) ?? [textBlock(ctx, "paragraph", undefined, content)]) lines.push({ block, role: "block" });
        break;
      }
      case "w:altChunk":
        ctx.leftOut.add("embedded_document", "");
        break;
      default:
        readMarker(element, ctx.review);
        break;
    }
  });
}

// ---- Tables ----

/** Most columns a table may have; Word itself stops at 63. A wider table is refused. */
const maxTableColumns = 100;
/** Most rows a table may have. A longer table is refused. */
const maxTableRows = 10_000;
/** Most cells in all the tables of one document. A document with more is refused. */
const maxTableCells = 100_000;
/** Tables inside cells nest this deep; deeper ones are read as their content. */
const maxTableDepth = 4;
/** Pixels per twip: 96 pixels per inch, 1440 twips per inch. */
const pixelsPerTwip = 1 / 15;

function tableTooLarge(what: string): DocxImportError {
  return new DocxImportError("too_large", `The table is refused: ${what}.`, "Split the table in Word into smaller tables.");
}

function isCaptionParagraph(p: XmlElement, ctx: ReadContext): boolean {
  const styleId = val(firstChild(firstChild(p, "w:pPr"), "w:pStyle"));
  if (styleId === undefined) return false;
  const chain = styleChain(ctx.styles, styleId);
  const names = chain.length > 0 ? chain.flatMap((style) => [style.id, style.name]) : [styleId];
  return names.some((name) => /^caption$/i.test(name));
}

/**
 * Whether the file says that a caption right after a picture is the picture's. A picture is kept on one page with a caption under
 * it, and a caption over a table with that table: Word sets this when it puts one in, and so does our export.
 */
function isKeptWithPicture(caption: XmlElement, before: XmlElement | undefined, styles: Styles): boolean {
  const own = keepsNext(caption, styles);
  return own === false || (own === undefined && before?.name === "w:p" && keepsNext(before, styles) === true);
}

/** Whether a paragraph stays on one page with the next one, as it or its style says; undefined when neither does. */
function keepsNext(p: XmlElement, styles: Styles): boolean | undefined {
  const pPr = firstChild(p, "w:pPr");
  return isOn(firstChild(pPr, "w:keepNext")) ?? styleChain(styles, val(firstChild(pPr, "w:pStyle"))).find((style) => style.keepsNext !== undefined)?.keepsNext;
}

/**
 * Puts the text of a Caption paragraph on the picture right before it; false when it has to stay a paragraph. A
 * picture's caption is plain text, so links and what is noted on the text would go: comments, and changes that aren't
 * the picture's own.
 */
function takeCaption(lines: readonly Line[], picture: MutableBlock | undefined, review: ReviewReading): boolean {
  const [line] = lines;
  if (lines.length !== 1 || !line || line.numbering || line.block.type !== "paragraph" || picture?.type !== "image" || !picture.attrs || picture.attrs.caption !== undefined) return false;
  const own = review.pictures.get(picture);
  const isOwn = (kind: "insertion" | "deletion", suggestion: unknown) => suggestion === own?.[kind]?.suggestion;
  // The picture's paragraph and its caption's.
  for (const paragraph of review.flow.paragraphs.slice(-2)) {
    if (!paragraph || paragraph.previous || (paragraph.insertion && !isOwn("insertion", paragraph.insertion.suggestion)) || (paragraph.deletion && !isOwn("deletion", paragraph.deletion.suggestion))) return false;
  }
  let text = "";
  for (const inline of line.block.content ?? []) {
    const markOf = (type: string) => inline.marks?.find((mark) => mark.type === type);
    if (markOf("link") || markOf(COMMENT_MARK) || !isOwn("insertion", markOf(INSERTION_MARK)?.attrs?.suggestion) || !isOwn("deletion", markOf(DELETION_MARK)?.attrs?.suggestion)) return false;
    if (isTextRun(inline)) text += inline.text;
    else if (inline.type === "hard_break") text += " ";
    else return false;
  }
  text = text.trim();
  if (text) picture.attrs.caption = text;
  return text !== "";
}

/** Whether a paragraph holds a picture (DrawingML, VML or an embedded object), at any depth. */
function holdsPicture(p: XmlElement): boolean {
  const stack: XmlElement[] = [p];
  while (stack.length > 0) {
    const element = stack.pop()!;
    if (element.name === "w:drawing" || element.name === "w:pict" || element.name === "w:object") return true;
    for (const child of element.children) if (typeof child !== "string") stack.push(child);
  }
  return false;
}

/** Bookmarks and proofing marks, which sit between a caption and its table. */
const isMarkBetweenParagraphs = (element: XmlElement): boolean => element.name.startsWith("w:bookmark") || element.name === "w:proofErr";

/** The next element that is not such a mark. */
function nextBodyElement(elements: readonly XmlElement[], from: number): XmlElement | undefined {
  for (let index = from; index < elements.length; index++) {
    const element = elements[index]!;
    if (!isMarkBetweenParagraphs(element)) return element;
  }
  return undefined;
}

/** Child elements of a name, also those that content controls or custom XML wrap: Word puts rows and cells in them. */
function elementsThroughControls(parent: XmlElement, name: string): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (element: XmlElement): void => {
    for (const child of element.children) {
      if (typeof child === "string") continue;
      if (child.name === name) found.push(child);
      else if (child.name === "w:sdt" || child.name === "w:sdtContent" || child.name === "w:customXml") visit(child);
    }
  };
  visit(parent);
  return found;
}

const shownElements: ReadonlySet<string> = new Set(["w:t", "w:delText", "w:sym", "w:drawing", "w:pict", "w:object", "w:tbl", "w:footnoteReference", "w:endnoteReference", "m:t"]);

/** Whether anything in a cell would show, such as text, a picture or a table. */
const holdsContent = (element: XmlElement): boolean => element.children.some((child) => typeof child !== "string" && (shownElements.has(child.name) || holdsContent(child)));

/** A positive whole number from an attribute, or `fallback`; never larger than `max`. */
function boundedCount(value: string | undefined, fallback: number, max: number): number {
  const number = value === undefined ? NaN : Math.floor(Number(value));
  return Number.isFinite(number) && number >= 1 ? Math.min(number, max) : fallback;
}

/**
 * Reads a `w:tbl` into an anchored table: columns from `w:tblGrid` (and from the widest row), `w:gridSpan` as colspan,
 * `w:vMerge` runs as rowspan, leading `w:tblHeader` rows as header rows. A merge that does not line up with the cell
 * above, and a span past the last column, are cut back so the grid has no overlap, and empty cells fill the slots a
 * short row leaves. Fails with `too_large` past maxTableColumns, maxTableRows and maxTableCells.
 */
function readTable(tbl: XmlElement, captionContent: Inline[] | undefined, ctx: ReadContext): MutableBlock | undefined {
  const trs = elementsThroughControls(tbl, "w:tr");
  if (trs.length > maxTableRows) throw tableTooLarge(`it has more than ${maxTableRows} rows`);
  const gridWidths = childElements(firstChild(tbl, "w:tblGrid") ?? { name: "", attrs: {}, children: [] }, "w:gridCol").map((gridCol) => {
    const twipsWide = Number(gridCol.attrs["w:w"]);
    return Number.isFinite(twipsWide) && twipsWide > 0 ? Math.max(1, Math.round(twipsWide * pixelsPerTwip)) : null;
  });
  if (gridWidths.length > maxTableColumns) throw tableTooLarge(`it has more than ${maxTableColumns} columns`);

  const rowChanges: (Revision | undefined)[] = [];
  let columnCount = gridWidths.length;
  const byRow: DraftCell[][] = [];
  const headerRows: boolean[] = [];
  // The cell a vertical merge continues, by column; only cells of the row just read.
  let open: (DraftCell | undefined)[] = [];
  ctx.tableDepth++;
  try {
    for (const tr of trs) {
      const trPr = firstChild(tr, "w:trPr");
      headerRows.push(isOn(firstChild(trPr, "w:tblHeader")) === true);
      const rowChange = firstChild(trPr, "w:ins") ?? firstChild(trPr, "w:del");
      rowChanges.push(rowChange && revisionOf(rowChange, ctx.review));
      const cells: DraftCell[] = [];
      const nextOpen: (DraftCell | undefined)[] = [];
      // A row can start after some empty columns.
      let column = boundedCount(val(firstChild(trPr, "w:gridBefore")), 0, maxTableColumns);
      for (const tc of elementsThroughControls(tr, "w:tc")) {
        if (++ctx.tableCellCount > maxTableCells) throw tableTooLarge(`the document has more than ${maxTableCells} table cells`);
        const tcPr = firstChild(tc, "w:tcPr");
        if (column >= maxTableColumns) throw tableTooLarge(`it has more than ${maxTableColumns} columns`);
        // A span reaches at most the last column of the grid the table declares, or of the widest allowed table.
        const colspan = boundedCount(val(firstChild(tcPr, "w:gridSpan")), 1, (gridWidths.length > column ? gridWidths.length : maxTableColumns) - column);
        const merge = firstChild(tcPr, "w:vMerge");
        const above = open[column];
        if (merge && val(merge) !== "restart" && above && above.column === column && above.colspan === colspan) {
          above.rowspan++;
          // Word leaves the cells it merges empty. What another program put in one goes to the merged cell.
          if (holdsContent(tc)) for (const block of readCell(tc, ctx)) above.children.push(block);
          for (let covered = column; covered < column + colspan; covered++) nextOpen[covered] = above;
        } else {
          const children = readCell(tc, ctx);
          if (children.length === 0) children.push(textBlock(ctx, "paragraph", undefined, []));
          const cell: DraftCell = { column, colspan, rowspan: 1, children };
          cells.push(cell);
          if (merge) for (let covered = column; covered < column + colspan; covered++) nextOpen[covered] = cell;
        }
        column += colspan;
      }
      columnCount = Math.max(columnCount, column);
      open = nextOpen;
      byRow.push(cells);
    }
  } finally {
    ctx.tableDepth--;
  }
  if (columnCount > maxTableColumns) throw tableTooLarge(`it has more than ${maxTableColumns} columns`);
  if (columnCount === 0 || byRow.length === 0) return undefined;
  // Slots, merged ones too, are what the empty cells below fill; refuse before making any.
  if (columnCount * byRow.length > maxTableCells) throw tableTooLarge(`it has more than ${maxTableCells} cells, counting merged ones`);

  let headerRowCount = 0;
  while (headerRowCount < headerRows.length && headerRows[headerRowCount]) headerRowCount++;
  const columns = Array.from({ length: columnCount }, (_, index) => ({ width: gridWidths[index] ?? null, header: false, align: null }));
  const table = tableFromCells({ caption: captionContent ?? [], columns, headerRowCount, cellsByRow: byRow }, ctx.createId, () => {
    if (++ctx.tableCellCount > maxTableCells) throw tableTooLarge(`the document has more than ${maxTableCells} table cells`);
  });
  const change = rowChanges[0];
  if (change && rowChanges.every((other) => other?.isInsertion === change.isInsertion)) ctx.review.tables.set(table, change);
  return table;
}

const readCell = (tc: XmlElement, ctx: ReadContext): MutableBlock[] => readStory(tc.children.filter(isElement), ctx);

/** The blocks of a cell, a note or a text box. Its paragraphs are a sequence of their own: none of them joins one outside it. */
function readStory(elements: readonly XmlElement[], ctx: ReadContext): MutableBlock[] {
  const { review, fields } = ctx;
  ctx.fields = [];
  const around = review.flow;
  review.flow = { paragraphs: [], isCell: true };
  const children = readBody(elements, ctx, 0);
  review.flows.push(review.flow);
  review.flow = around;
  ctx.fields = fields;
  return children;
}

function collectContentControl(sdt: XmlElement, ctx: ReadContext, quoteDepth: number, lines: Line[]): void {
  const tag = val(firstChild(firstChild(sdt, "w:sdtPr"), "w:tag")) ?? "";
  const content = (firstChild(sdt, "w:sdtContent")?.children ?? []).filter(isElement);
  const itemLevel = new RegExp(`^${blockquoteTag}:([0-8])$`).exec(tag)?.[1];
  if (tag === blockquoteTag || itemLevel !== undefined) {
    const children = readBody(content, ctx, quoteDepth + 1);
    // Word leaves the control empty when all in it goes, and so the ones in it.
    if (children.length > 0) lines.push({ block: { id: ctx.createId(), type: "blockquote", children }, role: "block", ...(itemLevel !== undefined ? { itemLevel: Number(itemLevel) } : {}) });
    return;
  }
  const callout = new RegExp(`^${calloutTag}(?::([a-z]+))?(?::([0-8]))?$`).exec(tag);
  // All in a callout is written with its border. Text that joined a line before it looks as that line does, and is no callout.
  if (callout && (content[0]?.name !== "w:p" || hasBorder(firstChild(content[0], "w:pPr"), "w:left"))) {
    const tone = isCalloutTone(callout[1]) ? callout[1] : "note";
    const children = readBody(content, ctx, quoteDepth + 1);
    if (children.length === 0) return;
    // The line that names the tone is not one of its blocks, unless it was changed to say something else.
    const [label] = children;
    const isUncommented = (inline: Inline) => !inline.marks?.some((mark) => mark.type === COMMENT_MARK);
    if (label?.type === "paragraph" && label.content?.every(isUncommented) && label.content.map((inline) => (isTextRun(inline) ? inline.text : " ")).join("").trim() === calloutTones[tone]) children.shift();
    if (children.length === 0) children.push(textBlock(ctx, "paragraph", undefined, []));
    lines.push({ block: { id: ctx.createId(), type: "callout", attrs: { tone }, children }, role: "block", ...(callout[2] !== undefined ? { itemLevel: Number(callout[2]) } : {}) });
    return;
  }
  if (tag === codeBlockTag || tag.startsWith(`${codeBlockTag}:`)) {
    const language = tag.length > codeBlockTag.length + 1 ? tag.slice(codeBlockTag.length + 1) : null;
    const paragraphs = childElements({ name: "", attrs: {}, children: content }, "w:p");
    const linesOfCode = paragraphs.map((p): TrackedParagraph & { readonly text: Inline[] } => {
      startParagraph(ctx.review);
      const text = codeContent(readInlines(p, ctx).inlines);
      return { blocks: [], text, ...readMarkRevisions(firstChild(p, "w:pPr"), ctx.review) };
    });
    const pPr = firstChild(paragraphs[0], "w:pPr");
    const block = codeBlock(ctx, joinCodeLines(linesOfCode.map(({ text }) => text)), language);
    // Several paragraphs are lines of one block, so what is tracked for their marks isn't about blocks.
    const only = linesOfCode.length === 1 ? linesOfCode[0] : undefined;
    const previous = ctx.review.flow.isJoining ? {} : previousOf(pPr, ctx);
    addParagraph(ctx.review.flow, only ? { insertion: only.insertion, deletion: only.deletion, blocks: [block], ...previous } : { blocks: [block], isLineOfCode: true }, ctx.review.pictures);
    lines.push({ block, role: "block", indent: twips(directIndent(pPr)) });
    return;
  }
  collectLines(content, ctx, quoteDepth, lines);
}

/** What is in the form for older programs, or in the newer one when that is empty, as LibreOffice writes some text boxes. */
function alternateContent(element: XmlElement): XmlElement[] {
  const fallback = firstChild(element, "mc:Fallback");
  const choice = fallback && !isEmptyDrawing(fallback) ? fallback : firstChild(element, "mc:Choice");
  return (choice?.children ?? []).filter(isElement);
}

/** Whether nothing but the elements around a drawing is there. */
function isEmptyDrawing(element: XmlElement): boolean {
  return element.children.every((child) => typeof child === "string" || child.name === "w:rPr" || ((child.name === "w:r" || child.name === "w:pict") && isEmptyDrawing(child)));
}

function directIndent(pPr: XmlElement | undefined): string | undefined {
  const ind = firstChild(pPr, "w:ind");
  return ind?.attrs["w:left"] ?? ind?.attrs["w:start"];
}

function hasBorder(pPr: XmlElement | undefined, side: string): boolean {
  const border = firstChild(firstChild(pPr, "w:pBdr"), side);
  return border !== undefined && !/^(nil|none)$/.test(val(border) ?? "none");
}

/** The type a paragraph had before a tracked change to its properties, when it is one a block can have. */
function previousOf(pPr: XmlElement | undefined, ctx: ReadContext): Pick<TrackedParagraph, "previous"> {
  const change = firstChild(pPr, "w:pPrChange");
  if (!change) return {};
  const before = firstChild(change, "w:pPr");
  const role = paragraphRole(ctx.styles, val(firstChild(before, "w:pStyle")), before);
  const block: NonNullable<TrackedParagraph["previous"]>["block"] = role.kind === "heading" ? { blockType: "heading", attrs: { level: role.level } } : role.kind === "code" ? { blockType: "code_block", attrs: { language: null } } : { blockType: "paragraph" };
  return { previous: { block, suggest: () => ({ suggestion: newSuggestion(change.attrs["w:date"], ctx.review), author: ctx.review.authorOf(change.attrs["w:author"]) }) } };
}

/** The kind of list the paragraph's number was from before a tracked change, when that is another one. */
function previousListOf(pPr: XmlElement | undefined, type: string, ctx: ReadContext): { readonly type: string; readonly change: XmlElement } | undefined {
  const change = firstChild(pPr, "w:pPrChange");
  const before = readNumPr(firstChild(change, "w:pPr"));
  if (!change || before?.numId === undefined || type === "task_list" || !ctx.numbering.nums.has(before.numId)) return undefined;
  const format = levelDef(ctx, before.numId, before.ilvl ?? 0)?.format;
  const was = format === "bullet" ? "bullet_list" : format === undefined || format === "none" ? undefined : "ordered_list";
  return was !== undefined && was !== type ? { type: was, change } : undefined;
}

function readParagraph(p: XmlElement, ctx: ReadContext): Line[] {
  const { flow } = ctx.review;
  const own = firstChild(p, "w:pPr");
  // A paragraph that is to join the one before it is written with that one's look; its own is the one before the change.
  const before = flow.isJoining ? firstChild(firstChild(own, "w:pPrChange"), "w:pPr") : undefined;
  startParagraph(ctx.review);
  // A paragraph in a text box is read inside the one that holds the box.
  const { align } = ctx;
  ctx.align = pictureAlign(ctx.styles, before ?? own);
  const lines = readParagraphLines(p, before ?? own, ctx);
  ctx.align = align;
  // Lines of code are grouped into one block afterwards.
  const paragraph: TrackedParagraph = {
    blocks: lines.map((line) => line.block).filter((block) => !ctx.boxBlocks.has(block)),
    ...readMarkRevisions(own, ctx.review),
    ...(before ? {} : previousOf(own, ctx)),
    ...(lines.some((line) => line.role === "code") ? { isLineOfCode: true } : {}),
  };
  addParagraph(flow, paragraph, ctx.review.pictures);
  return lines;
}

function readParagraphLines(p: XmlElement, pPr: XmlElement | undefined, ctx: ReadContext): Line[] {
  const styleId = val(firstChild(pPr, "w:pStyle"));
  const role = paragraphRole(ctx.styles, styleId, pPr);
  const indent = twips(directIndent(pPr));
  const { inlines, segments, boxes, checked, isHorizontalRule } = readInlines(p, ctx);

  // Numbering set on the paragraph wins; numbering from the style only counts for non-headings (numbered headings stay headings).
  const own = readNumPr(pPr);
  const fromStyle = styleChain(ctx.styles, styleId).find((style) => style.numbering?.numId !== undefined)?.numbering;
  const numId = own?.numId ?? (role.kind === "heading" ? undefined : fromStyle?.numId);
  const ilvl = own?.ilvl ?? fromStyle?.ilvl ?? 0;
  const numbering = numId !== undefined && numId !== "0" && ctx.numbering.nums.has(numId) ? { numId, ilvl: Math.min(Math.max(ilvl, 0), 8) } : undefined;

  const rule = (): Line => ({ block: { id: ctx.createId(), type: "horizontal_rule" }, role: "block", indent });
  const isEmpty = segments.length === 0 && inlines.length === 0 && boxes.length === 0;
  if (isEmpty && (isHorizontalRule || (!numbering && hasBorder(pPr, "w:bottom")))) return [rule()];
  // A rule drawn inside a paragraph that also has text comes after that text, and so do text boxes.
  const withRest = (lines: Line[]): Line[] => [...lines, ...(isHorizontalRule ? [rule()] : []), ...boxes.map((block): Line => ({ block, role: "block", ...(numbering ? { followsItem: true } : { indent }) }))];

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
      ? codeBlock(ctx, codeContent(parts), null)
      : role.kind === "heading"
        ? textBlock(ctx, "heading", { level: role.level }, parts)
        : textBlock(ctx, "paragraph", undefined, parts);
  const images = segments.filter((segment): segment is MutableBlock => !Array.isArray(segment));

  if (numbering) {
    const line: Line & { numbering: NumberingRef } = { block: makeText(content), role: "block", numbering, ...(taskState !== undefined ? { checked: taskState } : {}) };
    const item: Line = { ...line, previousList: previousListOf(pPr, listTypeOf(ctx, line), ctx) };
    return withRest([item, ...images.map((block): Line => ({ block, role: "block", followsItem: true }))]);
  }
  // A paragraph that only holds a text box is that box.
  if (segments.length === 0 && inlines.length === 0 && boxes.length > 0) return withRest([]);
  if (segments.length === 0) {
    // An equation Word shows on a line of its own.
    const isAlone = role.kind !== "heading" && role.kind !== "code" && firstChild(p, "m:oMathPara") !== undefined && !isSplitOrJoined(p, ctx);
    const equations = isAlone ? equationBlocks(content, ctx) : null;
    return withRest((equations ?? [makeText(content)]).map((block): Line => ({ block, role: lineRole, indent })));
  }
  const lines: Line[] = [];
  for (const segment of segments) {
    if (!Array.isArray(segment)) lines.push({ block: segment, role: "block", indent });
    else {
      const parts = normalizeInlines(segment);
      if (parts.length > 0) lines.push({ block: makeText(parts), role: lineRole, indent });
    }
  }
  return withRest(lines);
}

function textBlock(ctx: ReadContext, type: string, attrs: Record<string, JsonValue> | undefined, content: Inline[]): MutableBlock {
  return attrs ? { id: ctx.createId(), type, attrs, content } : { id: ctx.createId(), type, content };
}

function codeBlock(ctx: ReadContext, content: Inline[], language: string | null): MutableBlock {
  return { id: ctx.createId(), type: "code_block", attrs: { language }, content };
}

const isReviewMarkType = (type: string) => type === COMMENT_MARK || type === INSERTION_MARK || type === DELETION_MARK;

/** Code is plain text: breaks become newlines, equations their TeX, other atoms are dropped, and only comments and suggestions stay marked. */
function codeContent(content: readonly Inline[]): Inline[] {
  return normalizeInlines(
    content.flatMap((inline): Inline[] => {
      const text = isTextRun(inline) ? inline.text : inline.type === "hard_break" ? "\n" : isEquation(inline) ? inline.attrs.tex : "";
      const marks = (inline.marks ?? []).filter((mark) => isReviewMarkType(mark.type));
      return text ? [marks.length > 0 ? { text, marks } : { text }] : [];
    }),
  );
}

/** Code lines, one per paragraph, joined by newlines. */
function joinCodeLines(lines: readonly Inline[][]): Inline[] {
  return normalizeInlines(lines.flatMap((line, index) => (index === 0 ? line : [{ text: "\n" }, ...line])));
}

// ---- Inline content ----

interface ParagraphInlines {
  /** All text and atoms, pictures left out. */
  inlines: Inline[];
  /** Only filled when the paragraph holds pictures: text runs and image blocks in order. */
  segments: (Inline[] | MutableBlock)[];
  /** The blocks of text boxes, which follow the paragraph. */
  boxes: MutableBlock[];
  /** Set when the paragraph starts with a checkbox content control. */
  checked: boolean | undefined;
  isHorizontalRule: boolean;
}

function readInlines(p: XmlElement, ctx: ReadContext): ParagraphInlines {
  const result: ParagraphInlines = { inlines: [], segments: [], boxes: [], checked: undefined, isHorizontalRule: false };
  let current: Inline[] = [];
  const sink: InlineSink = {
    push(inline: Inline) {
      result.inlines.push(inline);
      current.push(inline);
    },
    block(block: MutableBlock) {
      // A box beside a picture stays there, for it can hold the picture's caption: the text is split there anyway.
      const isAfterPicture = current.length === 0 && result.segments.length > 0;
      if (ctx.boxBlocks.has(block) && !isAfterPicture) {
        result.boxes.push(block);
        return;
      }
      if (block.type === "horizontal_rule" && !ctx.boxBlocks.has(block)) {
        result.isHorizontalRule = true;
        return;
      }
      result.segments.push(current, block);
      current = [];
    },
    checkbox(checked: boolean) {
      if (result.checked === undefined && result.inlines.length === 0) result.checked = checked;
      // Only the one a paragraph starts with makes it a task.
      else pushMarked({ text: checked ? "☒" : "☐" }, sink, ctx);
    },
  };
  readParagraphChildren(p.children.filter(isElement), ctx, undefined, sink);
  // Field instructions never cross a paragraph; a field still in its instruction here was never separated.
  for (const field of ctx.fields) {
    field.isShowingResult = true;
    if (field.formValue) sink.push({ text: field.formValue });
    field.formValue = "";
  }
  if (result.segments.length > 0) result.segments.push(current);
  result.inlines = normalizeInlines(result.inlines);
  return result;
}

interface InlineSink {
  push(inline: Inline): void;
  block(block: MutableBlock): void;
  checkbox(checked: boolean): void;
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
        const tag = val(firstChild(firstChild(element, "w:sdtPr"), "w:tag")) ?? "";
        if (tag.startsWith(`${mentionTag}:`) && readMention(element, tag.slice(mentionTag.length + 1), ctx, href, sink)) break;
        readParagraphChildren((firstChild(element, "w:sdtContent")?.children ?? []).filter(isElement), ctx, href, sink);
        break;
      }
      case "m:oMath":
      case "m:oMathPara":
        for (const inline of equationInlines(element, ctx)) sink.push(inline);
        break;
      case "w:ins":
      case "w:moveTo":
      case "w:del":
      case "w:moveFrom":
        withRevision(element, ctx.review, () => readParagraphChildren(element.children.filter(isElement), ctx, href, sink));
        break;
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
        readMarker(element, ctx.review);
        break;
    }
  }
}

/** Equations as blocks of their own; null when there is anything beside them, or a comment or suggestion on them, which only text can carry. */
function equationBlocks(content: readonly Inline[], ctx: ReadContext): MutableBlock[] | null {
  const equations = content.filter(isEquation).filter(({ marks }) => !marks);
  return content.length > 0 && equations.length === content.length ? equations.map(({ attrs: { tex } }) => ({ id: ctx.createId(), type: "math_block", attrs: { tex } })) : null;
}

/** Math this file read. `texOf` from `@molat/engine/math` would load the TeX reader for every file. */
function isEquation(inline: Inline): inline is InlineAtom & { readonly attrs: { readonly tex: string } } {
  return !isTextRun(inline) && inline.type === "math";
}

/** Equations as math, or as text with the changes tracked in it, with the comments and suggestions open here. */
function equationInlines(element: XmlElement, ctx: ReadContext): Inline[] {
  if (element.name === "m:oMathPara") return childElements(element).flatMap((child) => equationInlines(child, ctx));
  const tex = element.name === "m:oMath" ? ctx.equations?.tex(element) : undefined;
  const inlines: Inline[] = [];
  const sink: InlineSink = { push: (inline) => inlines.push(inline), block: () => undefined, checkbox: () => undefined };
  const read = (piece: EquationPiece): void => ("text" in piece ? pushMarked(piece, sink, ctx) : withRevision(piece.change, ctx.review, () => piece.pieces.forEach(read)));
  if (typeof tex === "string") pushMarked({ type: "math", attrs: { tex } }, sink, ctx);
  else equationPieces(element).forEach(read);
  return inlines;
}

/** Pushes an inline with the comments and suggestions open here. */
function pushMarked(inline: Inline, sink: InlineSink, ctx: ReadContext): void {
  const review = reviewMarks(ctx.review);
  const marks = [...(inline.marks ?? []), ...review];
  sink.push(marks.length > 0 ? { ...inline, marks } : inline);
  afterUntrackedText(ctx.review);
}

/** Reads a mention we wrote. False when its text was changed since: then it is only text. */
function readMention(sdt: XmlElement, id: string, ctx: ReadContext, href: string | undefined, sink: InlineSink): boolean {
  const content = (firstChild(sdt, "w:sdtContent")?.children ?? []).filter(isElement);
  const run = content.length === 1 && content[0]!.name === "w:r" ? content[0]! : undefined;
  if (!id || !run) return false;
  const inlines: Inline[] = [];
  readRun(run, ctx, href, { push: (inline) => inlines.push(inline), block: () => undefined, checkbox: () => undefined });
  const [text] = normalizeInlines(inlines);
  if (inlines.length !== 1 || !text || !isTextRun(text) || !/^@./su.test(text.text)) return false;
  const label = text.text.slice(1);
  sink.push({ type: "mention", attrs: { id, label: label === id ? null : label }, ...(text.marks ? { marks: text.marks } : {}) });
  return true;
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
  const formatting = marksOf(look, href ?? fieldHref);
  const review = reviewMarks(ctx.review);
  // Runs with only review marks share one array, so neighbours compare cheaply.
  const marks = review.length === 0 ? formatting : formatting.length === 0 ? review : [...formatting, ...review];
  const isInstruction = () => ctx.fields.some((field) => !field.isShowingResult);
  const pushText = (text: string) => {
    if (!text || isInstruction()) return;
    sink.push(marks.length > 0 ? { text, marks } : { text });
    afterUntrackedText(ctx.review);
    if (text.trim()) for (const field of ctx.fields) field.formValue = "";
  };
  for (const child of run.children) {
    if (typeof child === "string") continue;
    switch (child.name) {
      case "w:t":
      case "w:delText":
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
        if ((type === undefined || type === "textWrapping") && !isInstruction()) {
          sink.push(review.length > 0 ? { type: "hard_break", marks: review } : { type: "hard_break" });
          afterUntrackedText(ctx.review);
        }
        break;
      }
      case "w:fldChar": {
        const type = child.attrs["w:fldCharType"];
        if (type === "begin") ctx.fields.push({ instruction: "", isShowingResult: false, href: undefined, formValue: formFieldText(child) });
        else if (type === "separate") {
          const field = ctx.fields[ctx.fields.length - 1];
          if (field) {
            field.isShowingResult = true;
            field.href = safeHref(hyperlinkOf(field.instruction));
          }
        } else if (type === "end") {
          const field = ctx.fields.pop();
          if (field) pushText(field.formValue);
        }
        break;
      }
      case "w:instrText":
      case "w:delInstrText": {
        const field = ctx.fields[ctx.fields.length - 1];
        if (field && !field.isShowingResult) field.instruction += child.children.filter((node): node is string => typeof node === "string").join("");
        break;
      }
      case "w:drawing": {
        if (!isInstruction()) pushPicture(child, readDrawing(child, ctx), ctx, sink);
        break;
      }
      case "w:pict":
      case "w:object": {
        if (!isInstruction()) pushPicture(child, readVml(child, ctx), ctx, sink);
        break;
      }
      case "w:footnoteReference":
      case "w:endnoteReference": {
        const id = child.attrs["w:id"];
        if (id === undefined || isInstruction()) break;
        const label = noteLabel(child.name === "w:footnoteReference" ? "footnote" : "endnote", id, ctx.notes);
        pushMarked({ text: label, marks: [{ type: "superscript" }] }, sink, ctx);
        break;
      }
      case "w:ruby": {
        // The reading above East Asian text follows it in brackets.
        readParagraphChildren((firstChild(child, "w:rubyBase")?.children ?? []).filter(isElement), ctx, href, sink);
        const reading = plainTextOf(firstChild(child, "w:rt") ?? noElement);
        if (reading) pushText(`(${reading})`);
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

/** What a legacy form field shows that isn't text in the file: a checkbox, or the choice of a drop-down list. */
function formFieldText(fldChar: XmlElement): string {
  const data = firstChild(fldChar, "w:ffData");
  const checkBox = firstChild(data, "w:checkBox");
  if (checkBox) return isOn(firstChild(checkBox, "w:checked") ?? firstChild(checkBox, "w:default")) === true ? "☒" : "☐";
  const list = firstChild(data, "w:ddList");
  if (!list) return "";
  const chosen = Number(val(firstChild(list, "w:result") ?? firstChild(list, "w:default")) ?? 0);
  return val(childElements(list, "w:listEntry")[chosen]) ?? "";
}

/** Adds a picture and the text boxes of a drawing, or reports the drawing when it has neither. */
function pushPicture(drawing: XmlElement, picture: MutableBlock | undefined, ctx: ReadContext, sink: InlineSink): void {
  if (picture) {
    notePicture(picture, ctx.review);
    sink.block(picture);
  }
  const boxes = descendantsOutside(drawing, "w:txbxContent", "w:txbxContent");
  for (const box of boxes) {
    for (const block of readStory(box.children.filter(isElement), ctx)) {
      ctx.boxBlocks.add(block);
      sink.block(block);
    }
  }
  if (!picture && boxes.length === 0) reportDrawing(drawing, ctx);
  // Only the first picture of a group is read.
  if (picture?.type === "image") for (const _ of descendantsOutside(drawing, "a:blip", "w:txbxContent").slice(1)) ctx.leftOut.add("picture", "");
}

function reportDrawing(drawing: XmlElement, ctx: ReadContext): void {
  const docPr = findDescendant(drawing, "wp:docPr");
  if (isChartPictureName(docPr?.attrs.name)) return;
  const chart = findDescendant(drawing, "c:chart");
  const diagram = chart ? undefined : findDescendant(drawing, "dgm:relIds");
  if (chart || diagram) {
    const rel = ctx.rels.get(chart?.attrs["r:id"] ?? diagram?.attrs["r:dm"] ?? "");
    const bytes = rel && !rel.isExternal ? fileAt(ctx.files, rel.target) : undefined;
    if (bytes && !ctx.leftOut.isNewPart(bytes)) return;
    ctx.leftOut.add(chart ? "chart" : "diagram", bytes ? partText(bytes) : "");
    return;
  }
  const isPicture = findDescendant(drawing, "a:blip") ?? findDescendant(drawing, "v:imagedata");
  // The words of old WordArt and watermarks are an attribute.
  ctx.leftOut.add(isPicture ? "picture" : "drawing", docPr?.attrs.descr ?? findDescendant(drawing, "v:textpath")?.attrs.string ?? findDescendant(drawing, "v:shape")?.attrs.alt ?? "");
}

/** Every element of a name that isn't inside one named `limit`. */
function descendantsOutside(root: XmlElement, name: string, limit: string): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (element: XmlElement): void => {
    for (const child of element.children) {
      if (typeof child === "string") continue;
      if (child.name === name) found.push(child);
      if (child.name === "mc:AlternateContent") alternateContent(child).forEach((inner) => (inner.name === name ? found.push(inner) : visit(inner)));
      else if (child.name !== limit) visit(child);
    }
  };
  visit(root);
  return found;
}

// ---- Images ----

function imageFromRelationship(ctx: ReadContext, relId: string | undefined, isLinked: boolean, alt: string | null, width: number | null, height: number | null, align: ImageAlign | undefined): MutableBlock | undefined {
  const rel = relId ? ctx.rels.get(relId) : undefined;
  if (!rel) return undefined;
  const attrs: Record<string, JsonValue> = { src: rel.target, alt, width, height, ...(align ? { align } : {}) };
  if (!isLinked && !rel.isExternal) {
    const bytes = fileAt(ctx.files, rel.target);
    if (!bytes) return undefined;
    attrs.src = "";
    ctx.pendingImages.push({ attrs, path: rel.target, bytes });
  } else if (!isExportableImageSrc(rel.target)) {
    return undefined;
  }
  const image: MutableBlock = { id: ctx.createId(), type: "image", attrs };
  ctx.review.pictureParts.set(image, isLinked || rel.isExternal ? rel : fileAt(ctx.files, rel.target)!);
  return image;
}

function readDrawing(drawing: XmlElement, ctx: ReadContext): MutableBlock | undefined {
  const blip = descendantsOutside(drawing, "a:blip", "w:txbxContent")[0];
  if (!blip) return undefined;
  const frame = firstChild(drawing, "wp:inline") ?? firstChild(drawing, "wp:anchor");
  const extent = firstChild(frame, "wp:extent");
  const pixels = (emu: string | undefined) => (emu && Number(emu) > 0 ? Math.round(Number(emu) / emuPerPixel) : null);
  const docPr = firstChild(frame, "wp:docPr");
  // The picture of a chart we wrote only draws the data table that follows it, so it is not read as an image.
  if (isChartPictureName(docPr?.attrs.name)) return undefined;
  const descr = docPr?.attrs.descr;
  const embed = blip.attrs["r:embed"];
  // A picture beside the text has a place of its own, whatever the paragraph it hangs on says.
  const align = frame?.name === "wp:anchor" ? alignOf(textOf(firstChild(firstChild(frame, "wp:positionH"), "wp:align") ?? noElement).trim()) : ctx.align;
  return imageFromRelationship(ctx, embed ?? blip.attrs["r:link"], embed === undefined, descr ? descr : null, pixels(extent?.attrs.cx), pixels(extent?.attrs.cy), align);
}

/** Legacy VML pictures (`v:imagedata`) and horizontal lines (`o:hr`). */
function readVml(pict: XmlElement, ctx: ReadContext): MutableBlock | undefined {
  const isRule = (element: XmlElement): boolean => element.attrs["o:hr"] === "t" || element.children.some((child) => typeof child !== "string" && child.name !== "w:txbxContent" && isRule(child));
  if (isRule(pict)) return { id: ctx.createId(), type: "horizontal_rule" };
  const imageData = descendantsOutside(pict, "v:imagedata", "w:txbxContent")[0];
  if (!imageData) return undefined;
  const shape = findDescendant(pict, "v:shape");
  const style = shape?.attrs.style ?? "";
  const points = (name: string) => {
    const match = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([0-9.]+)pt`).exec(style);
    return match ? Math.round((Number(match[1]) * 96) / 72) : null;
  };
  const alt = shape?.attrs.alt || imageData.attrs["o:title"] || null;
  return imageFromRelationship(ctx, imageData.attrs["r:id"], false, alt, points("width"), points("height"), ctx.align);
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
    out.push({ ...codeLines[0]!, content: joinCodeLines(codeLines.map((block) => block.content ?? [])) });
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
      const list = lists[level]!.block;
      const { previousList } = line;
      const known = ctx.review.lists.get(list);
      ctx.review.lists.set(list, previousList && (list.children.length === 0 || known?.type === previousList.type) ? (known ?? previousList) : null);
      list.children.push(item);
      continue;
    }
    if (lists.length > 0 && line.followsItem) {
      lastItem(lists[lists.length - 1]!).children.push(line.block);
      continue;
    }
    if (lists.length > 0 && line.itemLevel !== undefined) {
      lists = lists.slice(0, line.itemLevel + 1);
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
