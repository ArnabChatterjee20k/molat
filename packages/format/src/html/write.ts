import { resolveChartSources } from "@molat/charts";
import { blockHref, contentsDepth, contentsReader, imageAlign, imageCaption, isTextRun, maxWrittenContentsEntries, partsOfToggle, TOGGLE, TABLE_OF_CONTENTS, withSuggestionsResolved } from "@molat/engine";
import type { Attrs, Block, BlockDefinition, BlockId, Doc, Inline, SuggestionsMode } from "@molat/engine";
import { writtenSuggestion } from "../block-suggestion.ts";
import { hasAttrs, headingLevelOf, markKey, normalizeInlines } from "../inline.ts";
import { withSafeUrls } from "../url.ts";
import { DrawnMath } from "@molat/engine/math";
import { mathHtml } from "./written-math.ts";
import { checkedRendition } from "./rendition.ts";
import { atomHtml, dataAttrs, dataExtra, escapeHtmlAttr, escapeHtmlText, isMediaBlock, jsonAttribute, markHtml, mediaHtml, reviewMarkHtml, runExtraHtml } from "../tags.ts";

export interface HtmlWriteOptions {
  /**
   * Pending suggestions, on text and on blocks: "original" (the default) writes the document as if all were rejected,
   * "accepted" as if all were accepted. "markup" keeps both texts, in
   * `<ins data-suggestion>` and `<del data-suggestion>`, and every block where it is now with what is suggested for it in `data-block-suggestion`, which `fromHTML` reads back with `keepReviewMarks`.
   */
  readonly suggestions?: SuggestionsMode;
  /**
   * The custom blocks of the document. An atom block with `toHTML` is written with what `toHTML` gives as the content of its
   * element, marked `data-rendition`; `fromHTML` ignores that content and reads the block from `data-type` and `data-attrs`.
   * Output that isn't well-formed HTML from a short list of tags (see rendition.ts) is left out, and so is output that throws.
   */
  readonly blocks?: readonly BlockDefinition[];
}

/** Writes a document as semantic HTML with `data-block-id` on every block. `fromHTML` reads it back exactly, comment anchors and (with "markup") suggestions only with `keepReviewMarks`. A chart that follows a table is written with the table's data as it is now. */
export function toHTML(doc: Doc, options: HtmlWriteOptions = {}): string {
  const customBlocks = new Map((options.blocks ?? []).filter((definition) => definition.toHTML !== undefined && definition.spec.kind === "atom").map((definition) => [definition.type, definition]));
  const suggestions = options.suggestions ?? "original";
  const settled = suggestions === "markup" ? doc : withSuggestionsResolved(doc, suggestions);
  const { blocks } = resolveChartSources(settled);
  const contents = new ContentsLists(blocks);
  const context: WriteContext = { customBlocks, writesSuggestions: suggestions === "markup", contents, drawnMath: new DrawnMath() };
  return withSafeUrls(blocks).map((block) => writeBlock(block, undefined, undefined, context)).join("");
}

/** The lists of the document's tables of contents. */
class ContentsLists {
  readonly #entriesOf: ReturnType<typeof contentsReader>;
  #left = maxWrittenContentsEntries;
  readonly #listed = new Set<BlockId>();

  constructor(blocks: readonly Block[]) {
    this.#entriesOf = contentsReader(blocks);
    const depths = new Set<number>();
    const stack = [...blocks];
    while (stack.length > 0) {
      const block = stack.pop()!;
      if (block.type === TABLE_OF_CONTENTS) depths.add(contentsDepth(block.attrs));
      if (block.children) for (const child of block.children) stack.push(child);
    }
    for (const depth of depths) for (const { id } of this.#entriesOf({ depth })) this.#listed.add(id);
  }

  /** Whether a table of contents leads to this heading, so it needs an `id`. */
  has(id: BlockId): boolean {
    return this.#listed.has(id);
  }

  listFor(block: Block): string {
    const entries = this.#entriesOf(block.attrs).slice(0, this.#left);
    this.#left -= entries.length;
    let html = "";
    let open = 0;
    for (const { id, text, indent } of entries) {
      if (indent >= open) html += "<ul>";
      else html += `${"</li></ul>".repeat(open - indent - 1)}</li>`;
      open = indent + 1;
      html += `<li><a href="${escapeHtmlAttr(blockHref(id))}">${escapeHtmlText(text)}</a>`;
    }
    return html + "</li></ul>".repeat(open);
  }
}

/** What a custom block's `toHTML` gives for the block, or null when it gives nothing the writer may keep. */
function renditionOf(definition: BlockDefinition | undefined, block: Block): string | null {
  if (!definition?.toHTML || block.content || block.children) return null;
  try {
    return checkedRendition(definition.toHTML(block));
  } catch {
    return null;
  }
}

/**
 * The element a block of a type HTML has no element for is written as, by where it sits: the
 * element its parent holds (an HTML parser moves anything else out of a table, and readers look
 * only for these there), else `<p>` for a text block and `<div>` otherwise.
 */
function unknownTagIn(parentType: string | undefined, isText: boolean): string {
  switch (parentType) {
    case "bullet_list":
    case "ordered_list":
    case "task_list":
      return "li";
    case "table":
      return "tr";
    case "table_row":
      return "td";
    default:
      return isText ? "p" : "div";
  }
}

/** What holds for every block of one write. */
interface WriteContext {
  readonly customBlocks: ReadonlyMap<string, BlockDefinition>;
  /** Whether pending suggestions on blocks are written. */
  readonly writesSuggestions: boolean;
  readonly contents: ContentsLists;
  readonly drawnMath: DrawnMath;
}

function suggestionAttribute(block: Block, { writesSuggestions }: WriteContext): string {
  const suggestion = writesSuggestions ? writtenSuggestion(block) : undefined;
  return suggestion ? jsonAttribute("data-block-suggestion", suggestion as unknown as Attrs) : "";
}

/** What a table passes down to its rows and their cells. */
interface TableContext {
  readonly columns: ReadonlyMap<BlockId, Block>;
  readonly isHeaderRow: boolean;
}

/** A positive number HTML can write as an attribute and read back as the same number. */
const isWritableSize = (value: unknown): value is number => typeof value === "number" && value > 0 && /^\d+(\.\d+)?$/.test(String(value));

/** Element and the attrs it writes as HTML attributes, per block type; other attrs go in data-attrs. */
function elementOf(block: Block, parentType: string | undefined, table?: TableContext): { tag: string; attributes: string; rest: Attrs } {
  const { type } = block;
  const attrs: Record<string, unknown> = { ...block.attrs };
  const take = (key: string): unknown => {
    const value = attrs[key];
    delete attrs[key];
    return value;
  };
  switch (type) {
    case "paragraph":
      return { tag: "p", attributes: "", rest: attrs as Attrs };
    case "heading": {
      const level = headingLevelOf(attrs);
      if (Number.isInteger(level) && (level as number) >= 1 && (level as number) <= 6) {
        take("level");
        return { tag: `h${level}`, attributes: "", rest: attrs as Attrs };
      }
      break;
    }
    case "blockquote":
      return { tag: "blockquote", attributes: "", rest: attrs as Attrs };
    case "callout":
      return { tag: unknownTagIn(parentType, false), attributes: ` data-type="callout" role="note"${block.children?.length === 0 ? " data-container" : ""}`, rest: attrs as Attrs };
    // Side by side in other apps too, one below the other where there is no room.
    case "column_layout":
    case "layout_column":
      return { tag: unknownTagIn(parentType, false), attributes: ` data-type="${type}" style="${type === "column_layout" ? "display:flex;flex-wrap:wrap;gap:24px" : "flex:1 1 180px;min-width:0"}"${block.children?.length === 0 ? " data-container" : ""}`, rest: attrs as Attrs };
    case "bullet_list":
      return { tag: "ul", attributes: "", rest: attrs as Attrs };
    case "ordered_list": {
      const start = attrs.start;
      if (Number.isInteger(start)) {
        take("start");
        return { tag: "ol", attributes: ` start="${start}"`, rest: attrs as Attrs };
      }
      return { tag: "ol", attributes: "", rest: attrs as Attrs };
    }
    case "task_list":
      return { tag: "ul", attributes: ` data-type="task_list"`, rest: attrs as Attrs };
    case "list_item":
      return { tag: "li", attributes: "", rest: attrs as Attrs };
    case "task_item": {
      const checked = typeof attrs.checked === "boolean" ? (take("checked") as boolean) : false;
      return { tag: "li", attributes: ` data-checked="${checked}"`, rest: attrs as Attrs };
    }
    case "horizontal_rule":
      return { tag: "hr", attributes: "", rest: attrs as Attrs };
    case "image": {
      let attributes = "";
      for (const key of ["src", "alt", "title"]) {
        if (typeof attrs[key] === "string") attributes += ` ${key}="${escapeHtmlAttr(take(key) as string)}"`;
      }
      for (const key of ["width", "height"]) {
        const value = attrs[key];
        if ((typeof value === "number" && Number.isInteger(value) && value >= 0) || (typeof value === "string" && value !== "" && !/^\d+$/.test(value))) {
          attributes += ` ${key}="${escapeHtmlAttr(String(take(key)))}"`;
        }
      }
      return { tag: "img", attributes, rest: attrs as Attrs };
    }
    case "table":
      return { tag: "table", attributes: "", rest: attrs as Attrs };
    case "table_row":
      return { tag: "tr", attributes: "", rest: attrs as Attrs };
    case "table_caption":
      return { tag: "caption", attributes: "", rest: attrs as Attrs };
    case "table_column": {
      let attributes = "";
      if (isWritableSize(attrs.width)) attributes += ` width="${take("width")}"`;
      if (attrs.align === "left" || attrs.align === "center" || attrs.align === "right") attributes += ` align="${take("align")}"`;
      return { tag: "col", attributes, rest: attrs as Attrs };
    }
    case "table_header":
    case "table_cell": {
      const column = typeof attrs.column === "string" ? table?.columns.get(attrs.column) : undefined;
      const isHeaderColumn = column?.attrs?.header === true;
      const isHeaderCell = type === "table_header" || table?.isHeaderRow === true || isHeaderColumn;
      let attributes = "";
      for (const key of ["colspan", "rowspan"]) {
        if (typeof attrs[key] === "number" && Number.isSafeInteger(attrs[key]) && (attrs[key] as number) >= 1) attributes += ` ${key}="${take(key)}"`;
      }
      if (isHeaderCell) {
        // The scope names what the cell heads; a header cell outside a header row or column has none.
        if (table?.isHeaderRow) attributes += ` scope="${Number(block.attrs?.colspan) > 1 ? "colgroup" : "col"}"`;
        else if (isHeaderColumn) attributes += ` scope="${Number(block.attrs?.rowspan) > 1 ? "rowgroup" : "row"}"`;
        if (type === "table_cell") attributes += ` data-type="table_cell"`;
      }
      const align = column?.attrs?.align;
      if (align === "left" || align === "center" || align === "right") attributes += ` style="text-align:${align}"`;
      return { tag: isHeaderCell ? "th" : "td", attributes, rest: attrs as Attrs };
    }
  }
  // A type HTML has no element for (see unknownTagIn). The shape is in the markup: `data-text` on a
  // text block written as anything but `<p>`, and `data-container` on an empty container so it
  // doesn't read as an atom block.
  const tag = unknownTagIn(parentType, block.content !== undefined);
  const shape = block.content ? (tag === "p" ? "" : " data-text") : block.children?.length === 0 ? " data-container" : "";
  return { tag, attributes: ` data-type="${escapeHtmlAttr(type)}"${shape}`, rest: (block.attrs ?? {}) as Attrs };
}

function writeBlock(block: Block, parentType: string | undefined, table: TableContext | undefined, context: WriteContext): string {
  if (block.type === "code_block" && block.content?.every(isTextRun) && (block.attrs?.language === undefined || typeof block.attrs.language === "string" || block.attrs.language === null)) {
    const { language, ...rest } = block.attrs ?? {};
    const code = block.content.map((run) => (run as { text: string }).text).join("");
    const codeClass = typeof language === "string" ? ` class="language-${escapeHtmlAttr(language)}"` : "";
    // A newline right after <pre> is dropped by HTML parsers, so a leading newline is written twice.
    const body = escapeHtmlText(code.startsWith("\n") ? `\n${code}` : code);
    const isPlain = block.content.every((run) => !run.marks?.length && !hasAttrs(run.extra));
    if (isPlain && !/\s/.test(typeof language === "string" ? language : "")) {
      return `<pre data-block-id="${escapeHtmlAttr(block.id)}"${dataAttrs(rest as Attrs)}${dataExtra(block.extra)}${suggestionAttribute(block, context)}><code${codeClass}>${body}</code></pre>`;
    }
  }
  // Not where HTML has an element of its own for the children: a parser would move this one out of a table.
  if (block.type === TOGGLE && block.children && !["bullet_list", "ordered_list", "task_list", "table", "table_row"].includes(parentType ?? "")) return writeToggle(block, context);
  if (block.type === "image") {
    const { caption, align, ...rest } = block.attrs ?? {};
    const place = imageAlign(block.attrs);
    const isCaptioned = imageCaption(block.attrs) !== "";
    if (place || isCaptioned) {
      // What the figure can't say stays with the image, whose attrs it doesn't give.
      const kept = { ...rest, ...(place || align === undefined ? {} : { align }), ...(isCaptioned || caption === undefined ? {} : { caption }) };
      const style = place ? ` style="text-align:${place}"` : "";
      return `<figure${style}>${writeBlock({ ...block, attrs: kept }, parentType, table, context)}${isCaptioned ? `<figcaption>${escapeHtmlText(caption as string)}</figcaption>` : ""}</figure>`;
    }
  }
  if (isMediaBlock(block)) {
    const isCaptioned = imageCaption(block.attrs) !== "";
    const { caption, ...rest } = block.attrs!;
    const element = mediaHtml(isCaptioned ? { ...block, attrs: rest } : block, ` data-block-id="${escapeHtmlAttr(block.id)}"${dataExtra(block.extra)}${suggestionAttribute(block, context)}`);
    if (isCaptioned) return `<figure>${element}<figcaption>${escapeHtmlText(caption as string)}</figcaption></figure>`;
    return block.type === "file_download" ? `<p>${element}</p>` : element;
  }
  if (block.type === TABLE_OF_CONTENTS && !block.content && !block.children) {
    return `<nav data-block-id="${escapeHtmlAttr(block.id)}" data-type="${TABLE_OF_CONTENTS}" data-rendition${dataAttrs(block.attrs)}${dataExtra(block.extra)}${suggestionAttribute(block, context)}>${context.contents.listFor(block)}</nav>`;
  }
  const { tag, attributes, rest } = block.type === "code_block" ? { tag: "pre", attributes: ` data-type="code_block"`, rest: block.attrs ?? {} } : elementOf(block, parentType, table);
  const isMath = block.type === "math_block" && !block.content && !block.children && typeof block.attrs?.tex === "string";
  const rendition = isMath ? mathHtml(block.attrs!.tex as string, true, context.drawnMath) : renditionOf(context.customBlocks.get(block.type), block);
  const anchor = context.contents.has(block.id) ? ` id="${escapeHtmlAttr(block.id)}"` : "";
  const open = `<${tag} data-block-id="${escapeHtmlAttr(block.id)}"${anchor}${attributes}${rendition === null ? "" : " data-rendition"}${dataAttrs(hasAttrs(rest) ? rest : undefined)}${dataExtra(block.extra)}${suggestionAttribute(block, context)}>`;
  if (tag === "img" || tag === "hr" || tag === "col") return open;
  let inner = rendition ?? "";
  if (block.content) inner = writeInlineHtml(block.content, context.drawnMath);
  else if (block.type === "table" && block.children) inner = writeTableChildren(block.children, context);
  else if (block.children) inner = block.children.map((child) => writeBlock(child, block.type, block.type === "table_row" ? table : undefined, context)).join("");
  if (block.type === "task_item") inner = `<input type="checkbox" disabled${block.attrs?.checked === true ? " checked" : ""}>${inner}`;
  return `${open}${inner}</${tag}>`;
}

/** `<details>`, closed as a browser first shows it, with the title in its `<summary>`: a text title is the summary itself. */
function writeToggle(toggle: Block, context: WriteContext): string {
  const { title, body } = partsOfToggle(toggle);
  const identity = (block: Block): string => ` data-block-id="${escapeHtmlAttr(block.id)}"${dataAttrs(block.attrs)}${dataExtra(block.extra)}${suggestionAttribute(block, context)}`;
  let summary = "";
  if (title?.type === "paragraph" && title.content) summary = `<summary${identity(title)}>${writeInlineHtml(title.content, context.drawnMath)}</summary>`;
  else if (title) summary = `<summary>${writeBlock(title, TOGGLE, undefined, context)}</summary>`;
  return `<details${identity(toggle)}>${summary}${body.map((child) => writeBlock(child, TOGGLE, undefined, context)).join("")}</details>`;
}

/**
 * A table's children in order: columns in `<colgroup>`s and the header rows before the first body
 * row in a `<thead>`. Every row says whether it is a header row in its own attrs, so the groups
 * are for HTML readers; toHTML's reader takes the table as the children are ordered.
 */
function writeTableChildren(children: readonly Block[], context: WriteContext): string {
  const columns = new Map<BlockId, Block>();
  for (const child of children) if (child.type === "table_column") columns.set(child.id, child);
  let out = "";
  let group: "colgroup" | "thead" | null = null;
  let canHead = true;
  const closeGroup = (): void => {
    if (group === "thead") canHead = false;
    if (group) out += `</${group}>`;
    group = null;
  };
  for (const child of children) {
    const isColumn = child.type === "table_column";
    const isHeaderRow = child.type === "table_row" && child.attrs?.header === true;
    const wanted = isColumn ? "colgroup" : isHeaderRow && canHead ? "thead" : null;
    if (wanted !== group) {
      closeGroup();
      if (wanted) out += `<${wanted}>`;
      group = wanted;
    }
    if (child.type === "table_row" && !isHeaderRow) canHead = false;
    out += writeBlock(child, "table", { columns, isHeaderRow }, context);
  }
  closeGroup();
  return out;
}

/**
 * Inline content as HTML: marks as nested tags, opening the longest-running marks first. Without `drawnMath` a formula shows
 * its TeX: Markdown is written that way, so that an app that writes Markdown doesn't load what draws formulas.
 */
export function writeInlineHtml(inlines: readonly Inline[], drawnMath: DrawnMath | null): string {
  const content = normalizeInlines(inlines);
  let out = "";
  const stack: { key: string; close: string }[] = [];
  const keySets = content.map((inline) => new Set((inline.marks ?? []).map(markKey)));
  const keysAt = (i: number): Set<string> => keySets[i] ?? new Set();
  const runLength = (key: string, from: number): number => {
    let n = 0;
    while (from + n < content.length && keysAt(from + n).has(key)) n++;
    return n;
  };
  content.forEach((inline, i) => {
    const keys = keysAt(i);
    let keep = 0;
    while (keep < stack.length && keys.has(stack[keep]!.key)) keep++;
    while (stack.length > keep) out += stack.pop()!.close;
    const open = new Set(stack.map((entry) => entry.key));
    const toOpen = (inline.marks ?? [])
      .filter((m) => !open.has(markKey(m)))
      .sort((a, b) => runLength(markKey(b), i) - runLength(markKey(a), i) || (a.type === "code" ? 1 : 0) - (b.type === "code" ? 1 : 0) || markKey(a).localeCompare(markKey(b)));
    for (const m of toOpen) {
      const html = reviewMarkHtml(m) ?? markHtml(m);
      out += html.open;
      stack.push({ key: markKey(m), close: html.close });
    }
    if (isTextRun(inline)) {
      const text = escapeHtmlText(inline.text);
      out += hasAttrs(inline.extra) ? `${runExtraHtml(inline.extra).open}${text}${runExtraHtml(inline.extra).close}` : text;
    } else if (inline.type === "hard_break" && !hasAttrs(inline.attrs) && !hasAttrs(inline.extra)) out += "<br>";
    else out += atomHtml(inline.type, inline.attrs, inline.extra, inline.type === "math" && typeof inline.attrs?.tex === "string" ? mathHtml(inline.attrs.tex, false, drawnMath) : undefined);
  });
  while (stack.length) out += stack.pop()!.close;
  return out;
}
