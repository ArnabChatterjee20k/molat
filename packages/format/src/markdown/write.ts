import { resolveChartSources } from "@molat/charts";
import { calloutTone, defaultSchema, findBlockSuggestions, isCalloutTone, isTextRun, partsOfToggle, TOGGLE, withSuggestionsResolved } from "@molat/engine";
import type { Attrs, Block, BlockDefinition, BlockId, Doc, Inline, Mark, SuggestionsMode } from "@molat/engine";
import { isPortableId, writeColumnsComment } from "../ids.ts";
import { hasAttrs, headingLevelOf, markKey, normalizeInlines, sameExtra, sameMarkSet, stableJson, withRunExtras } from "../inline.ts";
import { dataAttrs, dataExtra, escapeHtmlAttr, isMediaBlock, markHtml, mediaHtml, reviewMarkHtml, runExtraHtml } from "../tags.ts";
import { readHtmlDrafts } from "../html/read.ts";
import { writeInlineHtml } from "../html/write.ts";
import { blockTypeToken, idsToken, readNameComment, suggestionTokens } from "./block-comment.ts";
import { calloutMarker, readCalloutMarker } from "./callout-marker.ts";
import { chartFenceBody, chartFenceLanguage } from "./chart-fence.ts";
import { readInlineMarkdown, readsAsParagraphLine, readTableRow } from "./read.ts";
import { blockLine, isTakenLine, lineForText } from "./custom-block.ts";
import { hasMathOnlyAt, writeMathBlock, writeMathSpan } from "./math-span.ts";
import { contentsLine, contentsLineBlock, isPlainContents } from "./contents-line.ts";
import { countDelimiters, maxDelimiters } from "./dense.ts";
import { withoutCommentAnchors } from "../review-marks.ts";
import { reviewMarkup } from "./review-markup.ts";
import { withSafeUrls } from "../url.ts";
import { own } from "../own.ts";
import { append } from "../append.ts";

export interface MarkdownWriteOptions {
  /** Write each block's id as an HTML comment (Molat Markdown). Default false: plain Markdown. */
  readonly ids?: boolean;
  /**
   * Pending suggestions, on text and on blocks: "original" (default without `ids`) writes the document as if all
   * were rejected, "accepted" as if all were accepted. "markup" keeps both texts with their marks and ids as
   * `{++inserted++}{>>s:ID a:AUTHOR<<}` and `{--deleted--}{>>…<<}`, and every block where it is now with what is
   * suggested for it in its id comment, `<!-- b:ID suggestion:{…} -->` (SPEC.md §9). `ids` or not, a block
   * something is suggested for has that comment. `fromMarkdown` reads both back with `keepReviewMarks`. With `ids` the default is "markup":
   * Molat Markdown is the agent format and shows pending suggestions.
   */
  readonly suggestions?: SuggestionsMode;
  /** Write comment anchors with their thread ids, as `{==anchored==}{>>t:ID<<}`. Default false without `ids`, true with it: the commented text is written plain when false. `fromMarkdown` reads them back with `keepReviewMarks`. */
  readonly commentAnchors?: boolean;
  /**
   * The custom blocks of the document. With `ids`, each is written with the fallback syntax, which names its type, so any
   * reader knows which block it is. Without, an atom block with `toMarkdown` and `fromMarkdown` is written as the line
   * `toMarkdown` gives, when `fromMarkdown` reads that line back as the same attrs, no other block listed here reads it as
   * something else and it reads as a paragraph of its own;
   * any other custom block is written with the fallback syntax, which keeps every attr, as for a block of unknown type.
   */
  readonly blocks?: readonly BlockDefinition[];
}

/**
 * Writes a document as Markdown. With `ids`, it is Molat Markdown, which includes pending suggestions
 * and comment anchors unless the options say otherwise, and which `fromMarkdown` reads back exactly
 * when given `keepReviewMarks`.
 */
export function toMarkdown(doc: Doc, options: MarkdownWriteOptions = {}): string {
  const withIds = options.ids ?? false;
  const suggestions = options.suggestions ?? (withIds ? "markup" : "original");
  const commentAnchors = options.commentAnchors ?? withIds;
  const settled = suggestions === "markup" ? doc : withSuggestionsResolved(doc, suggestions);
  const safe = withSafeUrls(resolveChartSources(settled).blocks);
  const lines = new MarkdownWriter(withIds, suggestions === "markup" ? namedBySuggestions(settled) : null, suggestions === "markup" || commentAnchors, options.blocks ?? []).blocks(commentAnchors ? safe : withoutCommentAnchors(safe), null, []);
  return lines.length ? `${lines.join("\n")}\n` : "";
}

type ListKind = "bullet" | "ordered";

const listItemType: Readonly<Record<string, string>> = { bullet_list: "list_item", ordered_list: "list_item", task_list: "task_item" };
const noAttrs: readonly string[] = [];
/** Attrs each block type can write natively; any other attr means the fallback syntax. */
const nativeAttrs: Readonly<Record<string, readonly string[]>> = {
  paragraph: noAttrs,
  heading: ["level"],
  blockquote: noAttrs,
  callout: ["tone"],
  toggle: noAttrs,
  bullet_list: noAttrs,
  ordered_list: ["start"],
  task_list: noAttrs,
  list_item: noAttrs,
  task_item: ["checked"],
  code_block: ["language"],
  horizontal_rule: noAttrs,
  math_block: ["tex"],
  table_of_contents: ["depth"],
  image: ["src", "alt", "title", "width", "height", "align", "caption"],
  video_player: ["src", "name", "caption"],
  audio_player: ["src", "name", "caption"],
  file_download: ["src", "name", "size", "caption"],
  table: noAttrs,
};

class MarkdownWriter {
  private readonly withIds: boolean;
  /** Whether review markup may be written, so a `{` that could start or end a span in text is escaped. */
  private readonly writesReviewMarkup: boolean;

  /** Every block a reader may offer a line to. */
  private readonly lineBlocks: readonly BlockDefinition[];
  private readonly customBlocksByType: ReadonlyMap<string, BlockDefinition>;

  /**
   * The ids suggestions on blocks need, of the suggested blocks and of those they name; written without `ids` too. Null
   * when suggestions on blocks aren't written.
   */
  private readonly namedIds: ReadonlySet<BlockId> | null;

  constructor(withIds: boolean, namedIds: ReadonlySet<BlockId> | null, writesReviewMarkup: boolean, customBlocks: readonly BlockDefinition[]) {
    this.lineBlocks = [contentsLineBlock, ...customBlocks];
    this.customBlocksByType = new Map(customBlocks.map((definition) => [definition.type, definition]));
    this.withIds = withIds;
    this.namedIds = namedIds;
    this.writesReviewMarkup = writesReviewMarkup;
  }

  /**
   * Lines for sibling blocks. `parentType` is null at the top level and inside a fallback block.
   * `path` holds the containers that start on the first block's line.
   */
  blocks(blocks: readonly Block[], parentType: string | null, path: readonly Block[]): string[] {
    const lines: string[] = [];
    const isInListItem = parentType === "list_item" || parentType === "task_item";
    let previousList: { kind: ListKind; alternate: boolean } | undefined;
    blocks.forEach((block, i) => {
      const kind = listKind(block);
      // Two lists of one kind in a row would read as one list, so the second uses the other marker.
      const alternate = kind !== undefined && previousList?.kind === kind && !previousList.alternate;
      // A blank line between blocks, except before a list nested under an item's text (keeps lists
      // tight). `<p></p>` needs the blank line: it starts an HTML block that runs to the next blank line.
      const previous = blocks[i - 1];
      const followsText = previous?.type === "paragraph" && previous.content?.length && isNative(previous, parentType);
      // Only a list starting at 1 can follow text without one (CommonMark's paragraph interruption rule).
      const canInterrupt = kind === "bullet" || (kind === "ordered" && (block.attrs?.start ?? 1) === 1);
      if (i > 0 && !(isInListItem && canInterrupt && followsText)) lines.push("");
      append(lines, this.block(block, parentType, i === 0 ? path : [], alternate));
      previousList = kind ? { kind, alternate } : undefined;
    });
    return lines;
  }

  private idComment(path: readonly Block[]): string {
    const { ids, suggestions } = this.namesOf(path);
    return ids || suggestions ? `<!--${ids}${suggestions} -->` : "";
  }

  /** What the comment on a path's last block says: the ids, and the suggestions on the path's blocks. */
  private namesOf(path: readonly Block[]): { readonly ids: string; readonly suggestions: string } {
    return {
      ids: this.withIds || path.some(({ id }) => this.namedIds?.has(id)) ? idsToken(path) : "",
      suggestions: this.namedIds ? suggestionTokens(path) : "",
    };
  }

  private block(block: Block, parentType: string | null, outer: readonly Block[], alternate: boolean): string[] {
    const path = [...outer, block];
    if (block.type === "chart") {
      const body = chartFenceBody(block);
      if (!body) return this.fallback(block, path);
      let longestRun = 0;
      for (const line of body) for (const run of line.match(/`+/g) ?? []) longestRun = Math.max(longestRun, run.length);
      const fence = "`".repeat(Math.max(3, longestRun + 1));
      return [joinSpace(`${fence}${chartFenceLanguage}`, this.idComment(path)), ...body, fence];
    }
    // A line doesn't name the block's type, so with ids, where a document reads back exactly, it isn't used, nor for a block a comment has to name.
    const definition = this.withIds ? undefined : this.customBlocksByType.get(block.type);
    if (definition && !this.idComment(path)) {
      const line = blockLine(definition, block, this.lineBlocks);
      // A list item's first line that starts with a checkbox makes it a task item.
      const isCheckbox = line !== null && parentType === "list_item" && outer.length > 0 && /^\[[ \txX]\][ \t]/.test(line);
      if (line !== null && !isCheckbox && (isPlainLine(line) || readsAsParagraphLine(line))) return [line];
    }
    // A suggestion on a toggle's title needs the comment that only the fallback syntax has room for.
    if (!isNative(block, parentType) || (block.type === TOGGLE && this.namedIds && block.children![0]!.suggestion)) return this.fallback(block, path);
    const id = this.idComment(path);
    switch (block.type) {
      case "paragraph": {
        if (!block.content!.length) return [joinSpace("<p></p>", id)];
        const lines = writeInline(block.content!, "block", false, this.writesReviewMarkup).split("\n");
        // A line a custom block would read as itself is written so it reads back as this text.
        if (lines.length === 1) {
          const text = lineForText(this.lineBlocks, lines[0]!, id);
          const readsAsText = text !== null && (text === lines[0] || stableJson(readInlineMarkdown(text)) === stableJson(readInlineMarkdown(lines[0]!)));
          // A line with a tag in it is never offered, and readers ignore a `<wbr>`.
          lines[0] = readsAsText ? text : `${lines[0]}<wbr>`;
        }
        return id ? appendToLast(lines, id) : asParagraph(lines);
      }
      case "heading": {
        const inline = writeInline(block.content!, "heading", false, this.writesReviewMarkup);
        // A `#` run at the end of the line, after a space or alone, would close the heading. With an id comment after it, it
        // is escaped too, so the text stays when someone takes the comment out.
        const text = inline.replace(/(^|[ \t])(#+)$/, "$1\\$2");
        return [joinSpace(`${"#".repeat(headingLevelOf(block.attrs) as number)}${text ? ` ${text}` : ""}`, id)];
      }
      case "code_block": {
        const code = block.content!.map((inline) => (isTextRun(inline) ? inline.text : "")).join("");
        const fence = fenceAround(code);
        const language = typeof block.attrs?.language === "string" ? escapeReferences(block.attrs.language.replace(/\\/g, "\\\\")) : "";
        return [joinSpace(`${fence}${language}`, id), ...(code === "" ? [] : code.split("\n")), fence];
      }
      case "horizontal_rule":
        return id ? [id, "---"] : ["---"];
      case "math_block": {
        const lines = writeMathBlock(block.attrs!.tex as string)!;
        return id ? [id, ...lines] : lines;
      }
      case "table_of_contents":
        return [joinSpace(contentsLine, id)];
      case "image": {
        const line = joinSpace(writeImage(block.attrs ?? {}), id);
        // An `<img>` tag is never offered to a custom block.
        return [isTakenLine(this.lineBlocks, line) ? joinSpace(writeImage(block.attrs ?? {}, true), id) : line];
      }
      case "video_player":
      case "audio_player":
      case "file_download":
        return [joinSpace(mediaHtml(block), id)];
      case "blockquote":
        return this.quote(block, path);
      case "callout":
        return this.callout(block, path);
      case "toggle":
        return this.toggle(block, path);
      case "bullet_list":
      case "ordered_list":
      case "task_list":
        return this.list(block, path, alternate);
      case "table":
        return this.table(block, path);
      default:
        return this.fallback(block, path);
    }
  }

  private quote(quote: Block, path: readonly Block[]): string[] {
    const lines = this.blocks(quote.children!, quote.type, path);
    // Text that would read as the first line of a callout.
    if (readCalloutMarker(lines[0]!)) lines[0] = `\\${lines[0]}`;
    return quoted(lines);
  }

  /** A quote whose first line names the tone. The names of the blocks that start here go on a line before it, as that line has to stand alone. */
  private callout(callout: Block, path: readonly Block[]): string[] {
    const names = this.idComment(path);
    const lines = this.blocks(callout.children!, callout.type, []);
    // Right after the marker a line of plain words is a paragraph; anything else could join the marker's line into something else.
    const isPlainText = callout.children![0]!.type === "paragraph" && /^[\p{L}\p{N}]/u.test(lines[0]!);
    return [...(names ? [names] : []), ...quoted([calloutMarker(calloutTone(callout.attrs)), ...(isPlainText ? [] : [""]), ...lines])];
  }

  /**
   * `<details>` with its title as `<summary>`, then the blocks under it as Markdown, each part ended by the blank line that
   * ends an HTML block. The toggle's names go on a line before it, and the title's id on its own tag.
   */
  private toggle(toggle: Block, path: readonly Block[]): string[] {
    const { title, body } = partsOfToggle(toggle);
    const names = this.idComment(path);
    const titleId = this.withIds || this.namedIds?.has(title!.id) ? title!.id : null;
    const inside = this.blocks(body, toggle.type, []);
    return [...(names ? [names] : []), "<details>", summaryOf(title!, titleId)!, "", ...inside, ...(inside.length ? [""] : []), "</details>"];
  }

  private list(list: Block, path: readonly Block[], alternate: boolean): string[] {
    const start = typeof list.attrs?.start === "number" ? list.attrs.start : 1;
    const lines: string[] = [];
    list.children!.forEach((item, i) => {
      let marker: string;
      if (list.type === "ordered_list") marker = `${start + i}${alternate ? ")" : "."} `;
      else marker = `${alternate ? "*" : "-"} `;
      const indent = " ".repeat(marker.length);
      const itemPath = i === 0 ? [...path, item] : [item];
      if (list.type === "task_list") marker += item.attrs?.checked === true ? "[x] " : "[ ] ";
      const body = this.blocks(item.children!, item.type, itemPath);
      // "- ---" would read as a rule rather than an item holding one.
      if (body[0] === "---") body[0] = "___";
      body.forEach((line, j) => lines.push(j === 0 ? line ? `${marker}${line}` : marker.trimEnd() : line ? `${indent}${line}` : ""));
    });
    return lines;
  }

  /**
   * A pipe table (see gfmTable). With ids, its own id is written on a line before it and its columns'
   * ids on a `cols:` line; each row's id and each cell's go in the cell's own text. In a cell with images, each
   * block's comment comes after it; a row of those that wouldn't read back exactly makes it a fallback block.
   */
  private table(table: Block, path: readonly Block[]): string[] {
    const { columns, rows: tableRows } = gfmTable(table)!;
    const head: string[] = [];
    const tableId = this.idComment(path);
    if (tableId) head.push(tableId);
    if (this.withIds) {
      const columnIds = writeColumnsComment(columns.map((column) => column.id));
      if (columnIds) head.push(columnIds);
    }
    const line = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;
    const rows: string[][] = [];
    for (const row of tableRows) {
      const cells = row.children!.map((cell, c) =>
        cell.children!.map((block, b) => ({ block, idComment: this.idComment([...(b > 0 ? [] : c === 0 ? [row, cell] : [cell]), block]) })),
      );
      // The reader caps delimiters per row, so a row over the cap is written in its dense form.
      const write = (isDense: boolean): string[] =>
        cells.map((blocks) =>
          blocks
            .map(({ block: { type, attrs, content }, idComment }) => {
              if (type === "image") return joinSpace(writeCellImage(attrs ?? {}, isDense), idComment);
              return joinSpace(content!.length ? writeInline(content!, "cell", isDense, this.writesReviewMarkup) : this.withIds ? "<p></p>" : "", idComment);
            })
            .join(" "),
        );
      let written = write(false);
      if (countDelimiters(written.join("")) > maxDelimiters) written = write(true);
      const hasImages = cells.some((blocks) => blocks.some(({ block }) => block.type === "image"));
      if (hasImages && !readsAsCells(line(written), cells)) return this.fallback(table, path);
      rows.push(written);
    }
    const delimiters = columns.map((column) => {
      const align = column.attrs?.align;
      return align === "left" ? ":---" : align === "right" ? "---:" : align === "center" ? ":---:" : "---";
    });
    return [...head, line(rows[0]!), line(delimiters), ...rows.slice(1).map(line)];
  }

  /** The table's columns' names in a cell's `column` attr: the id when it is written, else the column's place as `#index`. */
  private columnTokens: ReadonlyMap<string, string> = new Map();

  /** A block's attrs as the fallback syntax writes them: a cell's `column` by its column's token. */
  private writtenAttrs(block: Block): Attrs | undefined {
    const column = block.attrs?.column;
    if ((block.type !== "table_cell" && block.type !== "table_header") || typeof column !== "string") return block.attrs;
    const token = this.columnTokens.get(column);
    return token === undefined || token === column ? block.attrs : { ...block.attrs, column: token };
  }

  /**
   * The comment-delimited syntax for blocks Markdown cannot express: `text` marks a text block (so a
   * reader without the type knows its shape), then the id path, the attrs and `extra:` as JSON.
   */
  private fallback(block: Block, path: readonly Block[]): string[] {
    if (block.type !== "table" || !block.children) return this.fallbackLines(block, path);
    const previous = this.columnTokens;
    const tokens = new Map<string, string>();
    block.children.filter((child) => child.type === "table_column").forEach((column, index) => {
      if (!tokens.has(column.id)) tokens.set(column.id, this.withIds && isPortableId(column.id) ? column.id : `#${index}`);
    });
    this.columnTokens = tokens;
    try {
      return this.fallbackLines(block, path);
    } finally {
      this.columnTokens = previous;
    }
  }

  private fallbackLines(block: Block, path: readonly Block[]): string[] {
    const attrs = this.writtenAttrs(block);
    const { ids, suggestions } = this.namesOf(path);
    const json = (value: Attrs): string => JSON.stringify(value).replace(/>/g, "\\u003e");
    const type = blockTypeToken(block.type);
    const head = `<!-- block:${type}${block.content ? " text" : ""}${ids}${hasAttrs(attrs) ? ` ${json(attrs)}` : ""}${hasAttrs(block.extra) ? ` extra:${json(block.extra)}` : ""}${suggestions}`;
    const close = `<!-- /block:${type} -->`;
    if (block.children) {
      const body = this.blocks(block.children, null, []);
      return [`${head} -->`, ...body, ...(body.length ? [""] : []), close];
    }
    if (block.content) {
      // Plain multi-line text (code, math) goes in a fence, which keeps its newlines exactly.
      const isPlainText = block.content.every((inline) => isTextRun(inline) && !inline.marks?.length && !hasAttrs(inline.extra));
      const text = isPlainText ? block.content.map((inline) => (inline as { text: string }).text).join("") : "";
      if (text.includes("\n")) {
        const fence = fenceAround(text);
        return [`${head} -->`, fence, ...text.split("\n"), fence, close];
      }
      const body = block.content.length ? asParagraph(writeInline(block.content, "block", false, this.writesReviewMarkup).split("\n")) : [];
      return [`${head} -->`, ...body, close];
    }
    return [`${head} /-->`];
  }
}

function quoted(lines: readonly string[]): string[] {
  return lines.map((line) => (line ? `> ${line}` : ">"));
}

function listKind(block: Block): ListKind | undefined {
  if (block.type === "bullet_list" || block.type === "task_list") return "bullet";
  if (block.type === "ordered_list") return "ordered";
  return undefined;
}

/** The ids of the blocks something is suggested for, and of the blocks those suggestions name. */
function namedBySuggestions(doc: Doc): Set<BlockId> {
  const named = new Set<BlockId>();
  for (const { blockId, from, moved } of findBlockSuggestions(doc)) {
    for (const id of [blockId, from, moved]) if (id !== undefined) named.add(id);
  }
  return named;
}

/** Whether Markdown can express this block exactly, in this parent. */
function isNative(block: Block, parentType: string | null): boolean {
  const allowed = own(nativeAttrs, block.type);
  if (!allowed || hasAttrs(block.extra) || Object.keys(block.attrs ?? {}).some((key) => !allowed.includes(key))) return false;
  const itemOf = Object.entries(listItemType).filter(([, item]) => item === block.type).map(([list]) => list);
  if (itemOf.length && !itemOf.includes(parentType ?? "")) return false;
  const attrs = block.attrs ?? {};
  switch (block.type) {
    case "paragraph":
      return Array.isArray(block.content) && !block.children;
    case "heading":
      return Array.isArray(block.content) && !block.children && Number.isInteger(headingLevelOf(attrs)) && (headingLevelOf(attrs) as number) >= 1 && (headingLevelOf(attrs) as number) <= 6;
    case "code_block":
      return (
        Array.isArray(block.content) &&
        block.content.every((inline) => isTextRun(inline) && !inline.marks?.length && !hasAttrs(inline.extra)) &&
        (attrs.language === undefined || attrs.language === null || (typeof attrs.language === "string" && attrs.language !== chartFenceLanguage && !attrs.language.includes("<!--") && /^[^\s`]+$/.test(attrs.language)))
      );
    case "horizontal_rule":
      return !block.content && !block.children;
    case "math_block":
      return !block.content && !block.children && typeof attrs.tex === "string" && writeMathBlock(attrs.tex) !== null;
    case "table_of_contents":
      return !block.content && !block.children && isPlainContents(attrs);
    case "image":
      return !block.content && !block.children && typeof attrs.src === "string";
    case "video_player":
    case "audio_player":
    case "file_download":
      return isMediaBlock(block);
    case "blockquote":
      return hasChildren(block);
    case "callout":
      return hasChildren(block) && (attrs.tone === undefined || isCalloutTone(attrs.tone));
    case "toggle":
      return hasChildren(block) && summaryOf(block.children![0]!) !== null;
    case "bullet_list":
    case "ordered_list":
    case "task_list":
      return (
        hasChildren(block) &&
        block.children!.every((item) => item.type === own(listItemType, block.type) && isNative(item, block.type)) &&
        (block.type !== "ordered_list" || attrs.start === undefined || (Number.isInteger(attrs.start) && (attrs.start as number) >= 0 && (attrs.start as number) < 1e9)) &&
        (block.type !== "task_list" || block.children!.every((item) => item.children?.[0]?.type === "paragraph" && isNative(item.children[0], item.type)))
      );
    case "list_item":
      return hasChildren(block);
    case "task_item":
      return hasChildren(block) && (attrs.checked === undefined || typeof attrs.checked === "boolean");
    case "table":
      return gfmTable(block) !== null;
    default:
      return false;
  }
}

/** A toggle's title as the one-line `<summary>` that reads back as it, or null when it isn't text that can be one: the fallback syntax keeps that. */
function summaryOf(title: Block, id: BlockId | null = null): string | null {
  if ((title.type !== "paragraph" && title.type !== "heading") || !isNative(title, TOGGLE)) return null;
  // Review marks are written in Molat Markdown's own syntax, which HTML can't hold.
  if (title.content!.some((inline) => inline.marks?.some((mark) => reviewMarkHtml(mark) !== null))) return null;
  const html = writeInlineHtml(title.content!, null);
  if (html.includes("\n")) return null;
  const level = title.type === "heading" ? headingLevelOf(title.attrs) : null;
  const name = id === null ? "" : ` data-block-id="${escapeHtmlAttr(id)}"`;
  const summary = level === null ? `<summary${name}>${html}</summary>` : `<summary><h${level}${name}>${html}</h${level}></summary>`;
  const read = readHtmlDrafts(`<details>${summary}</details>`, defaultSchema.spec)[0]?.children?.[0];
  return read?.type === title.type && stableJson(normalizeInlines(read.content ?? [])) === stableJson(normalizeInlines(title.content!)) ? summary : null;
}

function hasChildren(block: Block): boolean {
  return Array.isArray(block.children) && block.children.length > 0 && !block.content;
}

const onlyKeys = (attrs: Attrs | undefined, keys: readonly string[]): boolean => Object.keys(attrs ?? {}).every((key) => keys.includes(key));
const isBare = (block: Block): boolean => !hasAttrs(block.extra) && !block.content;

/**
 * A table a GFM pipe table holds exactly: columns (alignment only), then a header row, then body
 * rows, each cell in its column with one paragraph, or images with a paragraph with text before, between or after
 * them, no spans, widths, caption or header column.
 * Anything else is written with the fallback syntax, which keeps every attr.
 */
function gfmTable(table: Block): { columns: readonly Block[]; rows: readonly Block[] } | null {
  const children = table.children;
  if (!children?.length || table.content || hasAttrs(table.attrs) || hasAttrs(table.extra)) return null;
  const columns = children.filter((child) => child.type === "table_column");
  const rows = children.filter((child) => child.type === "table_row");
  if (columns.length === 0 || rows.length === 0 || columns.length + rows.length !== children.length) return null;
  if (children.slice(0, columns.length).some((child) => child.type !== "table_column")) return null;
  const isPlainColumn = (column: Block): boolean => {
    const align = column.attrs?.align;
    return isBare(column) && !column.children && column.suggestion === undefined && onlyKeys(column.attrs, ["align"]) && (align === undefined || align === "left" || align === "center" || align === "right");
  };
  if (!columns.every(isPlainColumn)) return null;
  const isPlainRow = (row: Block, r: number): boolean => {
    if (!isBare(row) || row.children?.length !== columns.length || !onlyKeys(row.attrs, ["header"])) return false;
    if ((r === 0) !== (row.attrs?.header === true) || (row.attrs?.header !== undefined && row.attrs.header !== true)) return false;
    return row.children.every((cell, c) => {
      if (cell.type !== "table_cell" || !isBare(cell) || !onlyKeys(cell.attrs, ["column"]) || cell.attrs?.column !== columns[c]!.id) return false;
      const isParagraph = ({ type, attrs, extra, content, children }: Block): boolean => type === "paragraph" && !hasAttrs(attrs) && !hasAttrs(extra) && Array.isArray(content) && !children;
      const blocks = cell.children ?? [];
      if (blocks.length === 1 && isParagraph(blocks[0]!)) return true;
      return blocks.length > 0 && blocks.every((block, b) => (block.type === "image" ? isNative(block, null) : isParagraph(block) && block.content!.length > 0 && blocks[b - 1]?.type !== "paragraph"));
    });
  };
  return rows.every(isPlainRow) ? { columns, rows } : null;
}

/** Whether the cells of a written row that hold images read back as their blocks, with the names their comments give. */
function readsAsCells(row: string, cells: readonly (readonly { readonly block: Block; readonly idComment: string }[])[]): boolean {
  const read = readTableRow(row);
  return cells.every((blocks, c) => {
    if (!blocks.some(({ block }) => block.type === "image")) return true;
    const drafts = read[c] ?? [];
    return drafts.length === blocks.length && blocks.every(({ block, idComment }, b) => {
      const { type, attrs, content, idPath, pathSuggestions } = drafts[b]!;
      const names = idComment ? readNameComment(idComment) : null;
      return (
        type === block.type &&
        stableJson(attrs ?? {}) === stableJson(block.attrs ?? {}) &&
        sameInlines(withRunExtras(content ?? []), splitNewlines(block.content ?? [])) &&
        stableJson(idPath ?? []) === stableJson(names?.idPath ?? []) &&
        stableJson([...(pathSuggestions ?? [])]) === stableJson([...(names?.suggestions ?? [])])
      );
    });
  });
}

/**
 * A paragraph's lines, made sure to read as one: a line holding only a tag (a lone `<br>`) would
 * start an HTML block instead, so an empty comment goes after it.
 */
function asParagraph(lines: string[]): string[] {
  return /^<[^<>]*>$/.test(lines[0]!) ? [`${lines[0]}<!-- -->`, ...lines.slice(1)] : lines;
}

/**
 * Whether a line is certainly a paragraph of its own that the reader hands over unchanged: it starts with a letter (so no
 * block syntax), has no tag, review markup, stand-in or NUL character (read as U+FFFD), and is too short for the reader's
 * escapes of dense text.
 */
function isPlainLine(line: string): boolean {
  return line.length <= maxDelimiters && /^[A-Za-z][^<{\u2E2E\0]*$/.test(line);
}

function joinSpace(text: string, id: string): string {
  return id ? (text ? `${text} ${id}` : id) : text;
}

function appendToLast(lines: string[], id: string): string[] {
  if (!id) return lines;
  return [...lines.slice(0, -1), joinSpace(lines[lines.length - 1]!, id)];
}

/** An image as `![alt](src "title")` when that holds it, or as an `<img>` tag, always with `asTag`. */
function writeImage(attrs: Attrs, asTag = false): string {
  const { src, alt, title, width, height, ...rest } = attrs;
  const isText = (value: unknown): value is string => typeof value === "string" && value !== "" && !/[\n\r]/.test(value);
  const isPlain = isText(src) && width === undefined && height === undefined && !hasAttrs(rest);
  if (!asTag && isPlain && (alt === undefined || isText(alt)) && (title === undefined || isText(title))) {
    const altText = isText(alt) ? escapeText(alt, everyEscape) : "";
    const titlePart = isText(title) ? ` "${escapeReferences(title.replace(/["\\]/g, "\\$&"))}"` : "";
    return `![${altText}](${writeDestination(src as string)}${titlePart})`;
  }
  // The <img> form; values an attribute would not give back exactly go in data-attrs.
  const extra: Record<string, unknown> = { ...rest };
  let tag = `<img src="${escapeHtmlAttr(src as string)}"`;
  for (const [key, value] of Object.entries({ alt, title })) {
    if (isText(value)) tag += ` ${key}="${escapeHtmlAttr(value)}"`;
    else if (value !== undefined) extra[key] = value;
  }
  for (const [key, value] of Object.entries({ width, height })) {
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) tag += ` ${key}="${value}"`;
    else if (isText(value) && !/^\d+$/.test(value)) tag += ` ${key}="${escapeHtmlAttr(value)}"`;
    else if (value !== undefined) extra[key] = value;
  }
  return `${tag}${dataAttrs(extra as Attrs)}>`;
}

/** An image in a table's cell: as a tag when it has a `|`, which would end the cell, or with `asTag`. */
function writeCellImage(attrs: Attrs, asTag: boolean): string {
  const image = writeImage(attrs, asTag);
  return image.includes("|") ? asCellTag(writeImage(attrs, true), true) : image;
}

function writeDestination(url: string, writesReviewMarkup = false): string {
  if (/^[^\s()<>\\]*$/.test(url) && url !== "") return escapeForReview(escapeReferences(url), writesReviewMarkup);
  return `<${escapeForReview(escapeReferences(url.replace(/[<>\\]/g, "\\$&")), writesReviewMarkup)}>`;
}

/** `text` with what could hide or join review markup backslash-escaped, for a URL or title: the `{` that escapesBrace names, backticks, and a `<` that could start a tag. */
function escapeForReview(text: string, writesReviewMarkup: boolean): string {
  // Finding spans skips code and tags, and doesn't know a URL's backtick or `<` from one that starts them.
  if (writesReviewMarkup) text = text.replace(/\\[\s\S]|`|<(?=[A-Za-z/!?])/g, (found) => (found[0] === "\\" ? found : `\\${found}`));
  if (!text.includes("{")) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) out += text[i] === "{" && escapesBrace(text, i, writesReviewMarkup) ? "\\{" : text[i]!;
  return out;
}

/** Escapes each `&` that would start a character reference, so a URL or title is read back as written. */
function escapeReferences(text: string): string {
  return text.replace(/&(?=#[0-9]{1,7};|#[xX][0-9a-fA-F]{1,6};|[A-Za-z][A-Za-z0-9]{1,31};)/g, "\\&");
}

/** How a mark is written: Markdown delimiters, or an HTML tag. Code is handled separately. */
function markSyntax(m: Mark, emphasisAsHtml: boolean, linkOpen: boolean, isCell: boolean, writesReviewMarkup: boolean): { open: string; close: string; isDelimiter: boolean } {
  const plain = !hasAttrs(m.attrs) && !hasAttrs(m.extra);
  if (!emphasisAsHtml && plain) {
    if (m.type === "bold") return { open: "**", close: "**", isDelimiter: true };
    if (m.type === "italic") return { open: "*", close: "*", isDelimiter: true };
    if (m.type === "strike") return { open: "~~", close: "~~", isDelimiter: true };
  }
  if (m.type === "link" && !linkOpen && m.attrs && !hasAttrs(m.extra)) {
    const { href, title, ...rest } = m.attrs;
    const isOneLine = (value: unknown): boolean => typeof value === "string" && !/[\n\r]/.test(value);
    if (isOneLine(href) && !hasAttrs(rest) && (title === undefined || (isOneLine(title) && title !== ""))) {
      const titlePart = typeof title === "string" ? ` "${escapeForReview(escapeReferences(title.replace(/["\\]/g, "\\$&")), writesReviewMarkup)}"` : "";
      const target = `(${writeDestination(href as string, writesReviewMarkup)}${titlePart})`;
      return { open: "[", close: `]${isCell ? target.replace(/\|/g, "\\|") : target}`, isDelimiter: false };
    }
  }
  const review = reviewMarkup(m);
  if (review) return { ...review, isDelimiter: false };
  const html = markHtml(m);
  return { open: asCellTag(html.open, isCell), close: html.close, isDelimiter: false };
}

/**
 * Inline content as Markdown. Hard breaks become a line break (`\` + newline), or `<br>` in table
 * cells and at the end. Falls back to HTML tags for bold, italic and strike when the delimiters
 * would not read back as the same marks.
 */
export function writeInline(inlines: readonly Inline[], context: InlineContext, isDense = false, writesReviewMarkup = false): string {
  const isCell = context === "cell";
  const content = splitNewlines(normalizeInlines(inlines));
  const asRead = (markdown: string): Inline[] => readInlineMarkdown(isCell ? markdown.replace(/\\\|/g, "|") : markdown);
  const formulas = content.filter(isMath);
  /** TeX that would read as part of a link, a tag or an address next to it is written in a tag. */
  const hasLostMath = (markdown: string): boolean => formulas.length > 0 && !sameInlines(withoutMarks(asRead(markdown).filter(isMath)), withoutMarks(formulas));
  const dense = (): string => {
    const { text } = writeInlineWith(content, context, true, true, writesReviewMarkup, true);
    return hasLostMath(text) ? writeInlineWith(content, context, true, true, writesReviewMarkup, true, true).text : text;
  };
  if (isDense) return dense();
  let escapesDollars = false;
  let writesMathTags = false;
  let markdown = writeInlineWith(content, context, false, false, writesReviewMarkup);
  // Two dollar signs in text could read as TeX. They are escaped only when they do, so prices stay as they are.
  // Nothing here can take a formula, and only a dollar sign in the text could make another: one pass over those tells.
  const isPlain = context === "block" && !content.some(mayTakeMath);
  const readsBack = ({ text, mathStarts }: WrittenInline): boolean =>
    (isPlain && mathStarts ? hasMathOnlyAt(mathStarts, text) : null) ?? sameInlines(withoutMarks(asRead(text)), withoutMarks(content));
  if (markdown.hasTextDollar && markdown.text.indexOf("$") !== markdown.text.lastIndexOf("$") && !readsBack(markdown)) {
    escapesDollars = true;
    markdown = writeInlineWith(content, context, false, false, writesReviewMarkup, true);
  }
  if (!isPlain && hasLostMath(markdown.text)) {
    writesMathTags = true;
    markdown = writeInlineWith(content, context, false, false, writesReviewMarkup, escapesDollars, true);
  }
  // Past the reader's delimiter cap, delimiters would read as literal text: write the dense form,
  // with HTML tags for emphasis and every `_` escaped.
  if (countDelimiters(markdown.text) > maxDelimiters) return dense();
  if (!markdown.usesDelimiters) return markdown.text;
  if (sameInlines(asRead(markdown.text), content)) return markdown.text;
  return writeInlineWith(content, context, true, false, writesReviewMarkup, escapesDollars, writesMathTags).text;
}

const isMath = (inline: Inline): boolean => !isTextRun(inline) && inline.type === "math";

/** What a link, a tag, code, an escape, review markup or an address has in it, and what doesn't read back as itself. */
const takesMath = /[[\]<>(){}`\\@:&\r\0]|www\./i;

/** Whether an inline could take a formula next to it, or be one that something takes. */
function mayTakeMath(inline: Inline): boolean {
  if (inline.marks?.length || hasAttrs(inline.extra)) return true;
  if (isTextRun(inline)) return takesMath.test(inline.text);
  const tex = inline.attrs?.tex;
  return inline.type !== "math" || typeof tex !== "string" || Object.keys(inline.attrs!).length > 1 || takesMath.test(tex);
}

/** The text and atoms alone: emphasis that doesn't read back is another check's. */
function withoutMarks(inlines: readonly Inline[]): Inline[] {
  return inlines.map(({ marks: _marks, ...inline }) => inline as Inline);
}

function splitNewlines(inlines: readonly Inline[]): Inline[] {
  return inlines.flatMap((inline): Inline[] => {
    if (!isTextRun(inline) || !inline.text.includes("\n")) return [inline];
    return inline.text.split("\n").flatMap((text, i): Inline[] => {
      const parts: Inline[] = i > 0 ? [inline.marks?.length ? { type: "hard_break", marks: inline.marks } : { type: "hard_break" }] : [];
      if (text) parts.push({ ...inline, text });
      return parts;
    });
  });
}

function sameInlines(a: readonly Inline[], b: readonly Inline[]): boolean {
  const left = normalizeInlines(a);
  const right = normalizeInlines(b);
  return (
    left.length === right.length &&
    left.every((inline, i) => {
      const other = right[i]!;
      if (!sameMarkSet(inline.marks, other.marks) || !sameExtra(inline.extra, other.extra)) return false;
      if (isTextRun(inline) || isTextRun(other)) return isTextRun(inline) && isTextRun(other) && inline.text === other.text;
      return inline.type === other.type && stableJson(inline.attrs ?? {}) === stableJson(other.attrs ?? {});
    })
  );
}

/** Where inline content goes: a block's lines, one heading line, or one table cell. */
type InlineContext = "block" | "heading" | "cell";

interface WrittenInline {
  readonly text: string;
  /** Whether a mark is written with characters such as `**`, not as a tag. */
  readonly usesDelimiters: boolean;
  /** Whether text, not a formula, holds a `$`. */
  readonly hasTextDollar: boolean;
  /** Where in `text` each `$…$` starts, or null when escapes at its ends moved them. */
  readonly mathStarts: readonly number[] | null;
}

function writeInlineWith(inlines: readonly Inline[], context: InlineContext, emphasisAsHtml: boolean, escapesEveryUnderscore: boolean, writesReviewMarkup: boolean, escapesDollars = false, writesMathTags = false): WrittenInline {
  const isCell = context === "cell";
  let out = "";
  // Asking `out` itself would copy it each time, which for many short runs takes their number squared.
  let endsLine = false;
  const add = (text: string): void => {
    if (!text) return;
    out += text;
    endsLine = text.endsWith("\n");
  };
  let usesDelimiters = false;
  let hasTextDollar = false;
  const mathStarts: number[] = [];
  // Without a place, everything that could need an escape gets one.
  const escape = (text: string, place: TextPlace = { ...everyEscape, isCell, escapesEveryDelimiter: escapesEveryUnderscore, writesReviewMarkup, escapesDollars }): string => {
    hasTextDollar ||= text.includes("$");
    return escapeText(text, place);
  };
  const stack: { key: string; isLink: boolean; close: string }[] = [];
  let openLinks = 0;
  const closeLast = (): void => {
    const { isLink, close } = stack.pop()!;
    if (isLink) openLinks--;
    add(close);
  };
  const runLengths = markRunLengths(inlines);
  const lone = escapesEveryUnderscore ? noneLone : loneDelimiters(inlines);

  inlines.forEach((inline, i) => {
    const lengths = runLengths[i]!;
    let keep = 0;
    while (keep < stack.length && lengths.has(stack[keep]!.key)) keep++;
    while (stack.length > keep) closeLast();
    const open = new Set(stack.map((entry) => entry.key));
    const toOpen = (inline.marks ?? [])
      .filter((m) => m.type !== "code" && !open.has(markKey(m)))
      .sort((a, b) => lengths.get(markKey(b))! - lengths.get(markKey(a))! || markKey(a).localeCompare(markKey(b)));
    for (const m of toOpen) {
      const syntax = markSyntax(m, emphasisAsHtml, openLinks > 0, isCell, writesReviewMarkup);
      usesDelimiters ||= syntax.isDelimiter;
      add(syntax.open);
      const isLink = syntax.open === "[";
      if (isLink) openLinks++;
      stack.push({ key: markKey(m), isLink, close: syntax.close });
    }
    const isCode = inline.marks?.some((m) => m.type === "code" && !hasAttrs(m.attrs) && !hasAttrs(m.extra)) ?? false;
    const codeWithAttrs = inline.marks?.find((m) => m.type === "code" && (hasAttrs(m.attrs) || hasAttrs(m.extra)));
    let piece: string;
    if (isTextRun(inline)) {
      // Nothing after a heading's `#` or a cell's `|` starts a block.
      const atLineStart = context === "block" && (out === "" || endsLine) && !hasAttrs(inline.extra);
      const next = inlines[i + 1];
      const isInLink = openLinks > 0;
      const place: TextPlace = { atLineStart, isCell, isInLink, isLast: next === undefined, isBeforeLink: next?.marks?.some((m) => m.type === "link") ?? false, lone, escapesEveryDelimiter: escapesEveryUnderscore, writesReviewMarkup, escapesDollars };
      piece = isCode ? writeCode(inline.text, isCell, escape) : escape(inline.text, place);
    } else {
      const isLast = i === inlines.length - 1;
      if (inline.type === "hard_break" && !hasAttrs(inline.attrs) && !hasAttrs(inline.extra)) piece = context !== "block" || isLast || isCode ? "<br>" : "\\\n";
      else {
        const span = writesMathTags ? null : writeMath(inline, inlines[i + 1], isCell);
        if (span !== null) mathStarts.push(out.length);
        piece = span ?? writeAtom(inline.type, inline.attrs, inline.extra, isCell, escape);
      }
      if (isCode) piece = `<code>${piece}</code>`;
    }
    if (codeWithAttrs) {
      const html = markHtml(codeWithAttrs);
      piece = `${asCellTag(html.open, isCell)}${isTextRun(inline) ? escape(inline.text) : piece}${html.close}`;
    }
    // A run's extra goes on a span inside its marks.
    if (isTextRun(inline) && hasAttrs(inline.extra)) piece = `${asCellTag(runExtraHtml(inline.extra).open, isCell)}${piece}${runExtraHtml(inline.extra).close}`;
    add(piece);
  });
  while (stack.length) closeLast();
  const text = keepEdgeSpaces(out);
  if (context !== "block" || !definitionStart.test(text)) return { text, usesDelimiters, hasTextDollar, mathStarts: text.length === out.length ? mathStarts : null };
  // A link's own `[` can't be escaped, but readers ignore a `<wbr>`, and a definition can't come after one.
  const isLink = inlines[0]!.marks?.some((m) => m.type === "link") ?? false;
  return { text: `${isLink ? "<wbr>" : "\\"}${text}`, usesDelimiters, hasTextDollar, mathStarts: null };
}

/** For each inline, its marks other than code by key, each with how many inlines in a row from there have it. */
function markRunLengths(inlines: readonly Inline[]): ReadonlyMap<string, number>[] {
  const lengths = new Array<ReadonlyMap<string, number>>(inlines.length);
  let next: ReadonlyMap<string, number> = new Map();
  for (let i = inlines.length - 1; i >= 0; i--) {
    const here = new Map<string, number>();
    for (const m of inlines[i]!.marks ?? []) if (m.type !== "code") here.set(markKey(m), (next.get(markKey(m)) ?? 0) + 1);
    lengths[i] = next = here;
  }
  return lengths;
}

/** What starts a link definition: a paragraph that does is read as one, also when the `]:` is in code or in a tag, and leaves no text. */
const definitionStart = /^\[(?:[^[\]\\]|\\[\s\S]){0,999}\]:/;

/**
 * An atom as `<span data-atom>`. The label inside is parsed as Markdown, so it is escaped as
 * Markdown text: a backtick in it must not open a code span across `</span>`.
 */
function writeAtom(type: string, attrs: Attrs | undefined, extra: Attrs | undefined, isCell: boolean, escape: (text: string) => string): string {
  const label = typeof attrs?.label === "string" ? escape(attrs.label.replace(/\n/g, " ")) : "";
  return `${asCellTag(`<span data-atom="${escapeHtmlAttr(type)}"${dataAttrs(attrs)}${dataExtra(extra)}>`, isCell)}${label}</span>`;
}

/** A `math` atom as `$…$`, or null for any other atom and for TeX that would not read back there. */
function writeMath(atom: Exclude<Inline, { text: string }>, next: Inline | undefined, isCell: boolean): string | null {
  const tex = atom.attrs?.tex;
  if (atom.type !== "math" || typeof tex !== "string" || Object.keys(atom.attrs!).length > 1 || hasAttrs(atom.extra) || (isCell && escapedPipe.test(tex))) return null;
  const span = writeMathSpan(tex, next && (isTextRun(next) ? next.text[0] : next.type === "math" ? "$" : undefined));
  return span && (isCell ? span.replace(/\|/g, "\\|") : span);
}

/** An opening tag as it is written in a table cell, where a `|` in an attribute would end the cell. */
function asCellTag(tag: string, isCell: boolean): string {
  return isCell ? tag.replace(/\|/g, "&#124;") : tag;
}

/** Markdown drops spaces at the start and end of a line; writes those as `&#32;`/`&#9;`. */
function keepEdgeSpaces(text: string): string {
  return text
    .split("\n")
    .map((line, i, lines) => {
      let result = line.replace(/^[ \t]/, (space) => (space === " " ? "&#32;" : "&#9;"));
      if (i === lines.length - 1) result = result.replace(/[ \t]$/, (space) => (space === " " ? "&#32;" : "&#9;"));
      return result;
    })
    .join("\n");
}

/** The fence of a code block that holds `text`: longer than any run of backticks in it. */
function fenceAround(text: string): string {
  let longestRun = 0;
  for (const [run] of text.matchAll(/`+/g)) longestRun = Math.max(longestRun, run.length);
  return "`".repeat(Math.max(3, longestRun + 1));
}

/** A `\` right before a `|`, which no code span in a table cell can hold: the cell would end there. */
const escapedPipe = /(?<!\\)\\(?:\\\\)*\|/;

function writeCode(text: string, isCell: boolean, escape: (text: string) => string): string {
  // A code span can't hold a carriage return either: it would end the line.
  if (text.includes("\r") || (isCell && escapedPipe.test(text))) return `<code>${escape(text)}</code>`;
  const runs = new Set((text.match(/`+/g) ?? []).map((run) => run.length));
  let size = 1;
  while (runs.has(size)) size++;
  const fence = "`".repeat(size);
  const needsPadding = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && /[^ ]/.test(text));
  const body = isCell ? text.replace(/\|/g, "\\|") : text;
  return needsPadding ? `${fence} ${body} ${fence}` : `${fence}${body}${fence}`;
}

const isWordChar = (char: string | undefined): boolean => !!char && /[\p{L}\p{N}]/u.test(char);

/** Where a text is written, which says what in it needs an escape. */
interface TextPlace {
  /** Nothing comes before it on its line, in a place where a block can start. */
  readonly atLineStart: boolean;
  readonly isCell: boolean;
  /** Inside a link's `[…]`, or somewhere like it, where a bracket could end it. */
  readonly isInLink: boolean;
  /** Nothing comes after it but what closes its marks, and an id comment. */
  readonly isLast: boolean;
  /** A link comes right after it, which a `!` would turn into an image. */
  readonly isBeforeLink: boolean;
  /** See loneDelimiters. */
  readonly lone: ReadonlySet<string>;
  /** Whether every `*`, `_` and `~` is escaped, for text past the reader's cap of them. */
  readonly escapesEveryDelimiter: boolean;
  readonly writesReviewMarkup: boolean;
  /** Whether every `$` is escaped, for text that would read as an equation. */
  readonly escapesDollars: boolean;
}

const noneLone: ReadonlySet<string> = new Set();
/** For text whose surroundings aren't known: everything that could need an escape there gets one. */
const everyEscape: TextPlace = { atLineStart: false, isCell: false, isInLink: true, isLast: false, isBeforeLink: true, lone: noneLone, escapesEveryDelimiter: false, writesReviewMarkup: false, escapesDollars: false };

/**
 * Those of `*`, `_`, `~` and the backtick that the content holds once, in text, with no other to pair with: none that
 * marks are written with and none in an attribute. They read as text without an escape.
 */
function loneDelimiters(inlines: readonly Inline[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  const count = (char: string, times: number): void => void counts.set(char, (counts.get(char) ?? 0) + times);
  for (const inline of inlines) {
    // An atom's label and any attribute can hold them too.
    if (!isTextRun(inline) && inline.type !== "hard_break") return noneLone;
    if (hasAttrs(inline.extra)) return noneLone;
    for (const m of inline.marks ?? []) {
      if (m.type === "bold" || m.type === "italic") count("*", 2);
      else if (m.type === "strike") count("~", 2);
      else if (m.type === "code" || m.type === "link") count("`", 2);
      if (hasAttrs(m.extra) || (hasAttrs(m.attrs) && m.type !== "link")) return noneLone;
    }
    if (isTextRun(inline)) for (const [char] of inline.text.matchAll(/[*_~`]/g)) count(char, 1);
  }
  return new Set([...counts].filter(([, times]) => times === 1).map(([char]) => char));
}

/**
 * Escapes text so Markdown reads it back as the same text. What can't be read as Markdown where it stands is written as it is:
 * `a | b`, `[1]`, `3 * 4`, `snake_case`, `Done!`.
 */
function escapeText(text: string, place: TextPlace): string {
  const { atLineStart, isCell, isInLink, isLast, isBeforeLink, lone, escapesEveryDelimiter, writesReviewMarkup, escapesDollars } = place;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    const before = text[i - 1];
    const after = text[i + 1];
    switch (char) {
      case "\\":
        // Before a letter or digit it escapes nothing.
        out += isWordChar(after) ? "\\" : "\\\\";
        break;
      case "*":
      case "_":
      case "~":
      case "`": {
        // One between spaces opens and closes nothing, and one with no other of its kind has nothing to pair with. A `*` that starts a line can make it a list.
        const isAlone = (char !== "`" && before === " " && after === " ") || (lone.has(char) && !(char === "*" && i === 0 && atLineStart));
        const isInWord = char === "_" && isWordChar(before) && isWordChar(after);
        out += !escapesEveryDelimiter && (isAlone || isInWord) ? char : `\\${char}`;
        break;
      }
      case "[":
        // A link needs the `]` after it, which is escaped where it could end one. At the start of a line it can be a checkbox, or alone on it GitHub's callout tag.
        out += isInLink || (i === 0 && atLineStart && /^\[(?:[ \txX]?(?:\]|$)|![A-Za-z]*\]?[ \t]*$)/.test(text)) ? "\\[" : "[";
        break;
      case "]":
        // `](`, `][` and `]:` make links and definitions.
        out += isInLink || (after === undefined ? !isLast : after === "(" || after === "[" || after === ":") ? "\\]" : "]";
        break;
      case "|":
        out += isCell ? "\\|" : "|";
        break;
      case "!":
        out += after === undefined && isBeforeLink ? "\\!" : "!";
        break;
      case "{":
        out += escapesBrace(text, i, writesReviewMarkup) ? "\\{" : "{";
        break;
      case "$":
        out += escapesDollars ? "\\$" : "$";
        break;
      case "<":
        out += after !== undefined && /[A-Za-z/!?]/.test(after) ? "\\<" : "<";
        break;
      case "\r":
        // Written as itself, it would end the line.
        out += "&#13;";
        break;
      case "&":
        out += /^&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i.test(text.slice(i)) ? "&amp;" : "&";
        break;
      default:
        out += char;
    }
  }
  return atLineStart ? escapeLineStart(out) : out;
}

/**
 * Whether the `{` at `text[at]` is escaped. `{>>` always is, so text never holds a span's suffix.
 * When review markup is written, so is a `{` that could start an opener (`{++`, `{--`, `{==`) or
 * join the `++}`, `--}` or `==}` that may follow the run: before two such characters, one, or the
 * end of the run.
 */
function escapesBrace(text: string, at: number, writesReviewMarkup: boolean): boolean {
  const rest = text.slice(at + 1, at + 3);
  if (rest === ">>") return true;
  return writesReviewMarkup && /^(?:[+\-=]{1,2})?$/.test(rest) && (rest.length < 2 || rest[0] === rest[1]);
}

/**
 * Escapes what would start a block at the start of a line, or make the line above it a table or a heading: `# `, `> `, `- `,
 * `1. `, `---`, `===`, `:---`, `| --- |`, `$$`. More of the line may follow `text`, so what could still become one is escaped too.
 */
function escapeLineStart(text: string): string {
  if (/^(?:#{1,6}(?:[ \t]|$)|>|[-+][ \t]|\+$|=+[ \t]*$|[-:|][-:| \t]*$|\$\$)/.test(text)) return `\\${text}`;
  const numbered = /^(\d{1,9})[.)](?:[ \t]|$)/.exec(text);
  if (numbered) return `${numbered[1]}\\${text.slice(numbered[1]!.length)}`;
  return text;
}
