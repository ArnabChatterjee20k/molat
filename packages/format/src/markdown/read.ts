import { fromMarkdown as parseMdast } from "mdast-util-from-markdown";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import type { Definition, List, PhrasingContent, RootContent, Table } from "mdast";
import type { BlockDefinition, Doc, Inline, JsonValue, Mark, Result, SchemaSpec } from "@molat/engine";
import { finishDrafts, maxDepth, readDoc, tooDeep, type Draft, type ReadOptions } from "../draft.ts";
import { readColumnsComment, readIdComment } from "../ids.ts";
import { maxTableCells, maxTableColumns, TableBudget, tableDraft, tableTooLarge, type ColumnAlign, type SourceCell, type SourceColumns, type SourceRow } from "../table.ts";
import { checkLineNesting, escapeDenseMarkdown, setAsideTagsIn, tagMark, type SetAside } from "./dense.ts";
import type { ReviewToken } from "./review-markup.ts";
import { withLinearEdits } from "./linear-edits.ts";
import { checkMarkdownWork, defaultMaxWork, markdownWork, tagWork } from "./work.ts";
import { mergeData } from "./merge-data.ts";
import { mark, markKey, normalizeInlines, uniqueMarks, withExtra, withMarks, withRunExtras } from "../inline.ts";
import { readHtmlDrafts } from "../html/read.ts";
import { markOfElement, readJsonObject, readTag } from "../tags.ts";
import { readBlockCloser, readBlockOpener } from "./block-comment.ts";
import { isSafeHref, isSafeSrc } from "../url.ts";
import { own } from "../own.ts";
import { chartFenceLanguage, readChartFence } from "./chart-fence.ts";
import { canReadLine, maxCustomBlockLine, readBlockLine } from "./custom-block.ts";

/**
 * Reads Molat Markdown (or any CommonMark/GFM) into a document valid for `schema`, in time linear
 * in its length. Never throws. Fails with `too_large` past `options.maxLength` or `options.maxWork` and `too_deep` when
 * the input nests more than `maxDepth` levels. See SPEC.md §8 for the limits.
 */
export function fromMarkdown(text: string, schema: SchemaSpec, options: ReadOptions = {}): Result<Doc> {
  return readDoc(text, options, () => finishDrafts(readMarkdownDrafts(text, schema, true, options.maxWork, options.blocks), schema, options));
}

function parse(text: string) {
  return withLinearEdits(() => parseMdast(text, {
    extensions: [gfmStrikethrough(), gfmTable(), gfmTaskListItem(), mergeData],
    mdastExtensions: [gfmStrikethroughFromMarkdown(), gfmTableFromMarkdown(), gfmTaskListItemFromMarkdown()],
  }));
}

/** `setAsideTags: false` reads every inline tag through micromark (for tests). */
export function readMarkdownDrafts(input: string, schema?: SchemaSpec, setAsideTags = true, maxWork = defaultMaxWork, blocks: readonly BlockDefinition[] = []): Draft[] {
  checkLineNesting(input);
  const { text, tags } = escapeDenseMarkdown(input, false, setAsideTags);
  checkMarkdownWork(text, maxWork, input);
  const root = parse(text);
  if (treeDepth(root) > maxDepth) throw tooDeep("The Markdown");
  const definitions = new Map<string, Definition>();
  const collect = (node: RootContent): void => {
    if (node.type === "definition") definitions.set(node.identifier, node);
    if ("children" in node) (node.children as RootContent[]).forEach(collect);
  };
  root.children.forEach(collect);
  return new MarkdownReader(text, definitions, schema, tags, lineBlocksOf(blocks, schema)).flow(root.children);
}

/**
 * The parsing work `fromMarkdown` counts against `maxWork` for `markdown`: the estimate over the
 * text micromark reads, after inline tags are set aside. Callers that write Markdown they will read
 * back use it to refuse what could not be read.
 */
export function markdownWorkOf(markdown: string): number {
  checkLineNesting(markdown);
  return markdownWork(escapeDenseMarkdown(markdown, false, true).text) + tagWork(markdown);
}

/** The inline content of one line of Markdown, without schema checks. Used to check the writer. */
export function readInlineMarkdown(text: string): Inline[] {
  // Review markup is set aside as the reader does; nothing else is changed.
  const { text: prepared, tags } = text.includes("{>>") ? escapeDenseMarkdown(text, false, false) : { text, tags: new Map<string, SetAside>() };
  const first = parse(prepared).children[0];
  if (!first || first.type !== "paragraph") return [];
  return withRunExtras(new MarkdownReader(prepared, new Map(), undefined, tags).inline(first.children).content);
}

/** The custom blocks a line of Markdown can become: atom blocks the schema has, with a `fromMarkdown`. */
function lineBlocksOf(blocks: readonly BlockDefinition[], schema: SchemaSpec | undefined): BlockDefinition[] {
  return blocks.filter((definition) => canReadLine(definition) && own(schema?.blocks, definition.type)?.kind === "atom");
}

/**
 * Whether `text` (what the writer is about to write for a custom block) reads as one paragraph of exactly
 * `line`, with or without a trailing id comment. Used to check the writer.
 */
export function readsAsParagraphLine(text: string, line: string): boolean {
  const { text: prepared } = escapeDenseMarkdown(text, false, true);
  const children = parse(prepared).children;
  const [only] = children;
  return children.length === 1 && only!.type === "paragraph" && new MarkdownReader(prepared, new Map()).paragraphLine(only!)?.line === line;
}

const emptyParagraph = /^<p>\s*<\/p>\s*(<!--[\s\S]*-->)?$/i;

class MarkdownReader {
  private readonly source: string;
  private readonly definitions: ReadonlyMap<string, Definition>;
  private readonly schema: SchemaSpec | undefined;
  /** The inline tags and review markup escapeDenseMarkdown set aside, by stand-in. */
  private readonly tags: ReadonlyMap<string, SetAside>;
  /** The grid slots of every table in this read, pipe tables and raw HTML ones alike. */
  private readonly budget = new TableBudget();

  /** How many text blocks written with the fallback syntax the reader is inside; lines are not offered to custom blocks there. */
  private linesOff = 0;

  /** The custom blocks a paragraph of one line is offered to, in order. */
  private readonly lineBlocks: readonly BlockDefinition[];

  constructor(source: string, definitions: ReadonlyMap<string, Definition>, schema?: SchemaSpec, tags: ReadonlyMap<string, SetAside> = new Map(), lineBlocks: readonly BlockDefinition[] = []) {
    this.lineBlocks = lineBlocks;
    this.source = source;
    this.definitions = definitions;
    this.schema = schema;
    this.tags = tags;
  }

  /** `text` with each set-aside tag put back. */
  private withTags(text: string): string;
  private withTags(text: string | null | undefined): string | null | undefined;
  private withTags(text: string | null | undefined): string | null | undefined {
    if (!text || this.tags.size === 0 || !text.includes(tagMark)) return text;
    let out = "";
    let from = 0;
    for (const { start, end, tag } of setAsideTagsIn(text, this.tags)) {
      out += text.slice(from, start) + (typeof tag === "string" ? tag : tag.source);
      from = end;
    }
    return out + text.slice(from);
  }

  /** How many block lists (containers and fallback blocks) the reader is inside right now. */
  private nesting = 0;

  /** Blocks from sibling nodes. */
  flow(nodes: readonly RootContent[]): Draft[] {
    return this.siblings(nodes, 0, nodes.length, matchFallbackCloses(nodes));
  }

  /**
   * Blocks from `nodes[start..end)`. `closes` pairs fallback openers with their closes across the
   * whole sibling list once, so reading the inside of a fallback block never rescans it.
   */
  private siblings(nodes: readonly RootContent[], start: number, end: number, closes: ReadonlyMap<number, number>): Draft[] {
    if (this.nesting >= maxDepth) throw tooDeep("The Markdown");
    this.nesting++;
    try {
      return this.siblingsInside(nodes, start, end, closes);
    } finally {
      this.nesting--;
    }
  }

  private siblingsInside(nodes: readonly RootContent[], start: number, end: number, closes: ReadonlyMap<number, number>): Draft[] {
    const drafts: Draft[] = [];
    let pendingPath: string[] | undefined;
    /** The ids a `<!-- cols:… -->` comment gave the columns of the table that follows. */
    let pendingColumns: (string | null)[] | undefined;
    const push = (...items: Draft[]): void => {
      if (pendingPath && items[0] && !items[0].idPath) items[0].idPath = pendingPath;
      pendingPath = undefined;
      drafts.push(...items);
    };
    for (let i = start; i < end; i++) {
      const node = nodes[i]!;
      if (node.type !== "html") {
        const blocks = this.block(node);
        const table = blocks[0];
        if (pendingColumns && table?.type === "table") {
          const columns = pendingColumns;
          table.children?.filter((child) => child.type === "table_column").forEach((column, c) => {
            const id = columns[c];
            if (id) column.idPath = [id];
          });
        }
        pendingColumns = undefined;
        push(...blocks);
        continue;
      }
      const html = node.value.trim();
      const path = readIdComment(html);
      if (path) {
        pendingPath = path;
        continue;
      }
      const columnIds = readColumnsComment(html, maxTableColumns);
      if (columnIds) {
        pendingColumns = columnIds;
        continue;
      }
      const open = readBlockOpener(html);
      if (open) {
        const draft: Draft = { type: open.type };
        if (open.attrs) draft.attrs = open.attrs;
        if (open.extra) draft.extra = open.extra;
        if (open.idPath?.length) draft.idPath = open.idPath;
        // An opener without a matching close reads as self-closing, so it never swallows what follows.
        const close = open.isSelfClosing ? undefined : closes.get(i);
        if (close !== undefined && close < end) {
          // The schema says what a known type holds; for an unknown one, `text` in the opener does.
          const kind = own(this.schema?.blocks, open.type)?.kind;
          // Inside a text block the lines are its content: they are never offered to custom blocks.
          const isText = kind === "text" || (kind === undefined && open.isText);
          if (isText) this.linesOff++;
          let children: Draft[];
          try {
            children = this.siblings(nodes, i + 1, close, closes);
          } finally {
            if (isText) this.linesOff--;
          }
          i = close;
          if (kind === "text" || (kind === undefined && open.isText)) draft.content = joinContent(children);
          else draft.children = children;
        }
        push(draft);
        continue;
      }
      if (readBlockCloser(html) !== null) continue;
      const empty = emptyParagraph.exec(html);
      if (empty) {
        const draft: Draft = { type: "paragraph", content: [] };
        const idPath = empty[1] ? readIdComment(empty[1]) : null;
        if (idPath) draft.idPath = idPath;
        push(draft);
        continue;
      }
      if (/^<!--/.test(html)) continue;
      push(...readHtmlDrafts(html, this.schema, this.budget));
    }
    return drafts;
  }

  private block(node: RootContent): Draft[] {
    switch (node.type) {
      case "paragraph":
        return this.customBlock(node) ?? this.paragraph("paragraph", undefined, node.children);
      case "heading":
        return this.paragraph("heading", { level: node.depth }, node.children);
      case "thematicBreak":
        return [{ type: "horizontal_rule" }];
      case "blockquote":
        return [{ type: "blockquote", children: this.flow(node.children) }];
      case "code": {
        const info = [node.lang, node.meta].filter(Boolean).join(" ");
        const idMatch = /<!--[\s\S]*?-->/.exec(info);
        const language = info.replace(/<!--[\s\S]*?-->/, "").trim().split(/\s+/)[0];
        const idPath = idMatch ? readIdComment(idMatch[0]) : null;
        // A chart fence is a chart block when the schema has the type and the fence holds a chart; otherwise it is code.
        const chart = language === chartFenceLanguage && own(this.schema?.blocks, "chart")?.kind === "atom" ? readChartFence(node.value) : null;
        if (chart) return [{ type: "chart", attrs: chart, ...(idPath ? { idPath } : {}) }];
        const draft: Draft = { type: "code_block", content: node.value ? [{ text: node.value }] : [] };
        if (language) draft.attrs = { language };
        if (idPath) draft.idPath = idPath;
        return [draft];
      }
      case "list":
        return [this.list(node)];
      case "table":
        return [this.table(node)];
      default:
        return [];
    }
  }

  /**
   * The text of a paragraph that is one source line, without a trailing id comment, and that id path; null for
   * anything longer than a custom block reads, or with set-aside inline tags in it.
   */
  paragraphLine(node: RootContent): { line: string; idPath?: string[] } | null {
    const position = node.position;
    if (!position || position.start.line !== position.end.line || position.end.offset === undefined || position.start.offset === undefined) return null;
    // Room for an id comment after the longest line.
    if (position.end.offset - position.start.offset > maxCustomBlockLine + 128) return null;
    const slice = this.source.slice(position.start.offset, position.end.offset);
    if (slice.includes(tagMark)) return null;
    const open = slice.endsWith("-->") ? slice.lastIndexOf("<!--") : -1;
    const idPath = open === -1 ? null : readIdComment(slice.slice(open));
    const line = (idPath ? slice.slice(0, open) : slice).trim();
    return line === "" ? null : { line, ...(idPath ? { idPath } : {}) };
  }

  /** A paragraph of one line that a custom block reads (a bare URL for an embed), as that block; null when none does. */
  private customBlock(node: RootContent): Draft[] | null {
    if (this.lineBlocks.length === 0 || this.linesOff > 0) return null;
    const found = this.paragraphLine(node);
    if (!found) return null;
    for (const definition of this.lineBlocks) {
      const attrs = readBlockLine(definition, found.line);
      if (attrs) {
        // The paragraph stays as the fallback until the schema says the block fits (see fitsSchema).
        const asText = this.paragraph("paragraph", undefined, node.type === "paragraph" ? node.children : []);
        return [{ type: definition.type, ...(Object.keys(attrs).length ? { attrs: attrs as Draft["attrs"] } : {}), ...(found.idPath ? { idPath: found.idPath } : {}), ...(asText.length === 1 ? { asText: asText[0]! } : {}) }];
      }
    }
    return null;
  }

  private list(node: List): Draft {
    const isTask = node.children.some((item) => typeof item.checked === "boolean");
    const type = isTask ? "task_list" : node.ordered ? "ordered_list" : "bullet_list";
    const draft: Draft = {
      type,
      children: node.children.map((item) => {
        const child: Draft = { type: isTask ? "task_item" : "list_item", children: this.flow(item.children) };
        if (isTask) child.attrs = { checked: item.checked === true };
        return child;
      }),
    };
    if (node.ordered && typeof node.start === "number" && node.start !== 1) draft.attrs = { start: node.start };
    return draft;
  }

  /**
   * A pipe table: its first row is the header row. A row longer than the header loses the extra
   * cells and a shorter one is padded, as GFM reads them. Fails with `too_large` past the limits.
   */
  private table(node: Table): Draft {
    const width = node.children[0]?.children.length ?? 0;
    if (width > maxTableColumns || node.children.length * width > maxTableCells) throw tableTooLarge();
    const rows: SourceRow[] = node.children.map((row, r) => ({
      isHeader: r === 0,
      cells: row.children.slice(0, width).map((cell): SourceCell => {
        const [paragraph] = this.paragraph("paragraph", undefined, cell.children);
        // The id path read from the cell's line belongs to the paragraph in it.
        return { isHeaderCell: false, colspan: 1, rowspan: 1, children: paragraph ? [paragraph] : [] };
      }),
    }));
    const columns: SourceColumns[] = Array.from({ length: width }, (_, c): SourceColumns => {
      const align = node.align?.[c];
      return align ? { span: 1, align: align as ColumnAlign } : { span: 1 };
    });
    return tableDraft(rows, columns, undefined, this.budget) ?? { type: "table", children: [] };
  }

  /** A text block from inline content; images in it become image blocks around it. */
  private paragraph(type: string, attrs: Draft["attrs"], children: readonly PhrasingContent[]): Draft[] {
    const { content, images, idPath } = this.inline(children);
    const drafts: Draft[] = [];
    let start = 0;
    const flushText = (end: number): void => {
      const part = content.slice(start, end);
      if (part.length || (drafts.length === 0 && images.length === 0)) drafts.push({ type, ...(attrs ? { attrs } : {}), content: part });
    };
    for (const image of images) {
      flushText(image.at);
      drafts.push(image.draft);
      start = image.at;
    }
    flushText(content.length);
    if (drafts.length === 0) drafts.push({ type, ...(attrs ? { attrs } : {}), content: [] });
    if (idPath) drafts[0]!.idPath = idPath;
    return drafts;
  }

  /**
   * The nodes with the spaces typed between text and an id comment or image removed. Only spaces
   * typed as spaces go: a `&#32;` the writer used to keep a real space stays.
   */
  private withoutSeparators(nodes: readonly PhrasingContent[]): PhrasingContent[] {
    const withTags = (url: string): string => this.withTags(url);
    return nodes.map((node, i) => {
      if (node.type !== "text" || !node.position) return node;
      const source = this.source.slice(node.position.start.offset, node.position.end.offset);
      let value = node.value;
      if (isSeparated(nodes[i + 1], withTags)) value = value.slice(0, value.length - (/[ \t]*$/.exec(source)?.[0].length ?? 0));
      if (isSeparated(nodes[i - 1], withTags)) value = value.slice(/^[ \t]*/.exec(source)?.[0].length ?? 0);
      return { ...node, value };
    });
  }

  inline(nodes: readonly PhrasingContent[]): { content: Inline[]; images: { at: number; draft: Draft }[]; idPath?: string[] } {
    const content: Inline[] = [];
    const images: { at: number; draft: Draft }[] = [];
    let idPath: string[] | undefined;
    /** Marks opened by inline HTML tags, which can close in a different Markdown node. */
    const tagStack: { name: string; mark: Mark | null }[] = [];
    /** How many tags of each name tagStack holds, so a close with none open skips the scan. */
    const openNames = new Map<string, number>();
    /** While inside `<span data-atom>`: how many spans deep, so its label text is skipped. */
    let atomDepth = 0;

    /** The marks of the open tags, without duplicates; rebuilt only when a tag opens or closes. */
    let openTagMarks: Mark[] | undefined;
    const tagMarks = (): Mark[] => (openTagMarks ??= uniqueMarks(tagStack.flatMap((entry) => (entry.mark ? [entry.mark] : []))));
    /**
     * The marks of a run: its Markdown marks, then the open tags' marks. Runs under the same marks
     * share one array, so normalizeInlines keys the set once instead of once per run.
     */
    let lastRun: { marksKey: string; tagMarks: Mark[]; all: Mark[] } | undefined;
    const runMarks = (marks: readonly Mark[]): Mark[] => {
      const open = tagMarks();
      if (marks.length === 0) return open;
      const marksKey = marks.map(markKey).join("\n");
      if (lastRun?.marksKey !== marksKey || lastRun.tagMarks !== open) lastRun = { marksKey, tagMarks: open, all: [...marks, ...open] };
      return lastRun.all;
    };
    const pushText = (text: string, marks: readonly Mark[]): void => {
      if (atomDepth === 0 && text) {
        const runs = runMarks(marks);
        const last = content[content.length - 1];
        // A run under the same marks array as the one before joins it.
        if (last && "text" in last && (last.marks ?? noMarks) === (runs.length ? runs : noMarks)) content[content.length - 1] = withMarks({ text: last.text + text }, last.marks);
        else content.push(withMarks({ text }, runs));
      }
    };
    const pushImage = (src: string, alt: string | null | undefined, title: string | null | undefined, extra?: Record<string, JsonValue>): void => {
      if (!isSafeSrc(src)) return;
      const attrs: Record<string, JsonValue> = { src };
      if (alt) attrs.alt = alt;
      if (title) attrs.title = title;
      images.push({ at: content.length, draft: { type: "image", attrs: { ...attrs, ...extra } } });
    };

    /** Closes the nearest open tag of this name, if any. */
    const closeTag = (name: string): void => {
      if (!openNames.get(name)) return;
      for (let i = tagStack.length - 1; i >= 0; i--) {
        if (tagStack[i]!.name === name) {
          openNames.set(name, openNames.get(name)! - 1);
          tagStack.splice(i, 1);
          openTagMarks = undefined;
          break;
        }
      }
    };

    /** An opener or closer of review markup: it opens or closes the tag named for its pair, like an HTML tag. */
    const reviewToken = (token: ReviewToken): void => {
      if (atomDepth > 0) return;
      if (!token.mark) return closeTag(token.name);
      // Past maxDepth open tags, further opens are ignored (see html), and their closes find nothing.
      if (tagStack.length >= maxDepth) return;
      tagStack.push({ name: token.name, mark: token.mark });
      openNames.set(token.name, 1);
      openTagMarks = undefined;
    };

    const html = (value: string, marks: readonly Mark[]): void => {
      const path = readIdComment(value);
      if (path) {
        idPath = path;
        return;
      }
      const tag = readTag(value);
      if (!tag) return;
      if (tag.isClosing) {
        if (atomDepth > 0) {
          if (tag.name === "span") atomDepth--;
          return;
        }
        closeTag(tag.name);
        return;
      }
      if (atomDepth > 0) {
        if (tag.name === "span") atomDepth++;
        return;
      }
      const { name, attribs } = tag;
      if (name === "br") {
        content.push(withMarks({ type: "hard_break" }, [...marks, ...tagMarks()]));
      } else if (name === "img") {
        const extra = readJsonObject(attribs["data-attrs"]) ?? {};
        for (const key of ["width", "height"] as const) {
          const size = attribs[key];
          if (size !== undefined) extra[key] = /^\d+$/.test(size) ? Number(size) : size;
        }
        if (attribs.src !== undefined) pushImage(attribs.src, attribs.alt, attribs.title, extra);
      } else if (name === "span" && attribs["data-atom"]) {
        const attrs = readJsonObject(attribs["data-attrs"]);
        const atom = withExtra(attrs ? { type: attribs["data-atom"], attrs } : { type: attribs["data-atom"] }, readJsonObject(attribs["data-extra"]));
        content.push(withMarks(atom, [...marks, ...tagMarks()]));
        if (!/\/>$/.test(value.trim())) atomDepth = 1;
      } else if (!voidElements.has(name) && !/\/>$/.test(value.trim()) && tagStack.length < maxDepth) {
        // Void and self-closed tags never hold text, so they don't open. Past maxDepth open tags,
        // further opens are ignored like unknown tags: that bounds the close-tag scan and the marks
        // each text gets without failing the whole read.
        tagStack.push({ name, mark: markOfElement(name, attribs) });
        openNames.set(name, (openNames.get(name) ?? 0) + 1);
        openTagMarks = undefined;
      }
    };

    const walk = (node: PhrasingContent, marks: readonly Mark[]): void => {
      switch (node.type) {
        case "text": {
          // A soft line break reads as a space.
          const text = node.value.replace(/[ \t]*\n[ \t]*/g, " ");
          if (this.tags.size === 0 || !text.includes(tagMark)) return pushText(text, marks);
          // Text with set-aside tags reads as the text and tags it stands for, in order.
          let from = 0;
          for (const { start, end, tag } of setAsideTagsIn(text, this.tags)) {
            pushText(text.slice(from, start), marks);
            if (typeof tag === "string") html(tag, marks);
            else reviewToken(tag);
            from = end;
          }
          return pushText(text.slice(from), marks);
        }
        case "inlineCode":
          return pushText(node.value, [...marks, mark("code")]);
        case "strong":
          return node.children.forEach((child) => walk(child, [...marks, mark("bold")]));
        case "emphasis":
          return node.children.forEach((child) => walk(child, [...marks, mark("italic")]));
        case "delete":
          return node.children.forEach((child) => walk(child, [...marks, mark("strike")]));
        case "break":
          if (atomDepth === 0) content.push(withMarks({ type: "hard_break" }, [...marks, ...tagMarks()]));
          return;
        case "link":
          return node.children.forEach((child) => walk(child, [...marks, ...linkMarks(this.withTags(node.url), this.withTags(node.title))]));
        case "linkReference": {
          const definition = this.definitions.get(node.identifier);
          const linkMark = definition ? linkMarks(definition.url, definition.title) : [];
          return node.children.forEach((child) => walk(child, [...marks, ...linkMark]));
        }
        case "image":
          return pushImage(this.withTags(node.url), this.withTags(node.alt), this.withTags(node.title));
        case "imageReference": {
          const definition = this.definitions.get(node.identifier);
          if (definition) pushImage(definition.url, this.withTags(node.alt), definition.title);
          return;
        }
        case "html":
          return html(node.value, marks);
        default:
          return;
      }
    };
    this.withoutSeparators(nodes).forEach((node) => walk(node, []));
    return idPath ? { content: normalizeInlines(content), images, idPath } : { content: normalizeInlines(content), images };
  }
}

const noMarks: readonly Mark[] = [];

/** HTML elements that never have content, plus `p`, which can't be inline in a paragraph. */
const voidElements = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "p", "param", "source", "track", "wbr"]);

function isSeparated(node: PhrasingContent | undefined, withTags: (url: string) => string): boolean {
  if (!node) return false;
  if (node.type === "image") return isSafeSrc(withTags(node.url));
  if (node.type === "imageReference") return true;
  return node.type === "html" && (readIdComment(node.value) !== null || readTag(node.value)?.name === "img");
}

function linkMarks(url: string, title: string | null | undefined): Mark[] {
  if (!isSafeHref(url)) return [];
  return [mark("link", title ? { href: url, title } : { href: url })];
}

/**
 * For each fallback opener among sibling nodes, the index of its close: the nearest unclaimed close
 * of the same type after it, as brackets pair. One pass with a stack per type.
 */
function matchFallbackCloses(nodes: readonly RootContent[]): Map<number, number> {
  const closes = new Map<number, number>();
  const open = new Map<string, number[]>();
  nodes.forEach((node, i) => {
    if (node.type !== "html") return;
    const html = node.value.trim();
    const opener = readBlockOpener(html);
    if (opener && !opener.isSelfClosing) {
      const stack = open.get(opener.type) ?? [];
      stack.push(i);
      open.set(opener.type, stack);
      return;
    }
    const closeType = opener ? null : readBlockCloser(html);
    const start = closeType !== null ? open.get(closeType)?.pop() : undefined;
    if (start !== undefined) closes.set(start, i);
  });
  return closes;
}

/** How many levels deep a parsed tree goes, counted without recursion. */
function treeDepth(root: { children?: unknown[] }): number {
  let deepest = 0;
  const stack: { node: { children?: unknown[] }; depth: number }[] = [{ node: root, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    deepest = Math.max(deepest, depth);
    if (deepest > maxDepth) return deepest;
    for (const child of node.children ?? []) stack.push({ node: child as { children?: unknown[] }, depth: depth + 1 });
  }
  return deepest;
}

/** The content of a text block written with the fallback syntax: its paragraphs joined by hard breaks. */
function joinContent(drafts: readonly Draft[]): Inline[] {
  const parts = drafts.filter((draft) => draft.content).map((draft) => draft.content!);
  return parts.flatMap((part, i) => (i === 0 ? part : [{ type: "hard_break" }, ...part]));
}
