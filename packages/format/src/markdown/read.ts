import { isMediaType } from "@molat/engine";
import type { BlockDefinition, BlockId, Doc, Inline, JsonValue, Mark, Result, SchemaSpec } from "@molat/engine";
import { TOGGLE } from "@molat/engine";
import { finishDrafts, maxDepth, readDoc, tooDeep, type Draft, type ReadOptions, lacksAttr } from "../draft.ts";
import { readColumnsComment } from "../ids.ts";
import { maxTableCells, maxTableColumns, TableBudget, tableDraft, tableTooLarge, type ColumnAlign, type SourceCell, type SourceColumns, type SourceRow } from "../table.ts";
import { checkLineNesting, maxDelimiters, reviewSetAside, withoutInlineTags, setAsideTagsIn, tagMark, withSetAsideText, type SetAside } from "./dense.ts";
import type { ReviewToken } from "./review-markup.ts";
import { joinLines, leadingBlanks, trailingBlanks } from "./blanks.ts";
import { checkMarkdownWork, defaultMaxWork, markdownWork, tagWork } from "./work.ts";
import { type MarkdownParseOptions, parseMarkdown } from "./parse.ts";
import type { FlowNode, ListNode, ParagraphNode, PhrasingNode, RootNode, TableNode, TextNode } from "./syntax.ts";
import { mark, markKey, normalizeReadInlines, uniqueMarks, withExtra, withMarks, withRunExtras } from "../inline.ts";
import { readHtmlDrafts } from "../html/read.ts";
import { endsInOpenSummary, pairDetails } from "./details.ts";
import { markOfElement, readJsonObject, readTag } from "../tags.ts";
import { readBlockCloser, readBlockOpener, readNameComment, type BlockNames } from "./block-comment.ts";
import { isSafeHref, isSafeSrc } from "../url.ts";
import { own } from "../own.ts";
import { chartFenceLanguage, readChartFence } from "./chart-fence.ts";
import { canReadLine, offeredLine, readBlockLine, withoutNames } from "./custom-block.ts";
import { contentsLineBlock } from "./contents-line.ts";
import { insertableDrafts } from "../insertable.ts";

/**
 * Reads Molat Markdown (or any CommonMark/GFM) into a document valid for `schema`, in time linear
 * in its length. Never throws. Fails with `too_large` past `options.maxLength` or `options.maxWork` and `too_deep` when
 * the input nests more than `maxDepth` levels. See SPEC.md §8 for the limits.
 */
export function fromMarkdown(text: string, schema: SchemaSpec, options: ReadOptions = {}): Result<Doc> {
  return readDoc(text, options, () => finishDrafts(readMarkdownDrafts(text, schema, options.maxWork, options.blocks), schema, options));
}

/**
 * Reads one piece of a longer Markdown text, as `fromMarkdown` does, with no blocks when it holds none. With `isInserted`,
 * the blocks are ones a local edit can insert: without what the schema doesn't know (see insertable.ts).
 * `definitionsOf` says where its reference links look up their label. `continued` gets the ids of blocks that are from
 * the same line of text as the block before them.
 */
export function readMarkdownPart(text: string, schema: SchemaSpec, options: ReadOptions = {}, { isInserted = false, definitionsOf, continued }: { readonly isInserted?: boolean; readonly definitionsOf?: DefinitionsOf; readonly continued?: Set<BlockId> } = {}): Result<Doc> {
  return readDoc(text, options, () => {
    const drafts = readMarkdownDrafts(text, schema, options.maxWork, options.blocks, definitionsOf);
    return finishDrafts(isInserted ? insertableDrafts(drafts, schema) : drafts, schema, options, true, continued);
  });
}

type DefinitionsOf = MarkdownParseOptions["definitionsOf"];

/** Reads `text` with the review markup in it set aside (see dense.ts). */
function parse(text: string, schema: SchemaSpec | undefined, definitionsOf?: DefinitionsOf): { root: RootNode; tags: ReadonlyMap<string, SetAside> } {
  // The writer's own check has no schema: it reads all the writer can write.
  const hasInlineMath = !schema || own(schema.atoms, "math") !== undefined;
  const hasMathBlocks = !schema || own(schema.blocks, "math_block")?.kind === "atom";
  const { prepareInline, tags } = reviewSetAside(text);
  const hasCallouts = own(schema?.blocks, "callout")?.kind === "container";
  return { root: parseMarkdown(text, { maxDelimiters, prepareInline, restoreInline: (inline) => withSetAsideText(inline, tags), setAsideIn: (inline) => [...setAsideTagsIn(inline, tags)], hasCallouts, hasInlineMath, hasMathBlocks, definitionsOf }), tags };
}

export function readMarkdownDrafts(text: string, schema?: SchemaSpec, maxWork = defaultMaxWork, blocks: readonly BlockDefinition[] = [], definitionsOf?: DefinitionsOf): Draft[] {
  checkLineNesting(text);
  checkMarkdownWork(withoutInlineTags(text), maxWork, text);
  const { root, tags } = parse(text, schema, definitionsOf);
  if (treeDepth(root) > maxDepth) throw tooDeep("The Markdown");
  return new MarkdownReader(schema, tags, lineBlocksOf(blocks, schema)).flow(root.children);
}

/**
 * The parsing work `fromMarkdown` counts against `maxWork` for `markdown`. Callers that write
 * Markdown they will read back use it to refuse what could not be read.
 */
export function markdownWorkOf(markdown: string): number {
  checkLineNesting(markdown);
  return markdownWork(withoutInlineTags(markdown)) + tagWork(markdown);
}

/** The inline content of one line of Markdown, without schema checks. Used to check the writer. */
export function readInlineMarkdown(text: string): Inline[] {
  const { root, tags } = parse(text, undefined);
  const first = root.children[0];
  if (!first || first.type !== "paragraph") return [];
  return withRunExtras(normalizeReadInlines(new MarkdownReader(undefined, tags).inline(first.children).content));
}

/** The blocks in each cell of a pipe table's row, without schema checks. Used to check the writer. */
export function readTableRow(row: string): Draft[][] {
  const width = row.split("|").length;
  const { root, tags } = parse(`${"|a".repeat(width)}|\n${"|-".repeat(width)}|\n${row}`, undefined);
  const [table] = root.children;
  if (root.children.length !== 1 || table?.type !== "table" || table.children.length !== 2) return [];
  const reader = new MarkdownReader(undefined, tags);
  return table.children[1]!.children.map((cell) => reader.cell(cell.children));
}

/** The blocks a line of Markdown can become: a table of contents, and atom blocks the schema has, with a `fromMarkdown`. */
function lineBlocksOf(blocks: readonly BlockDefinition[], schema: SchemaSpec | undefined): BlockDefinition[] {
  return [contentsLineBlock, ...blocks].filter((definition) => canReadLine(definition) && own(schema?.blocks, definition.type)?.kind === "atom");
}

/** Whether `line` (what the writer is about to write for a custom block) reads as one paragraph of exactly that line. */
export function readsAsParagraphLine(line: string): boolean {
  const { root, tags } = parse(line, undefined);
  const children = root.children;
  const [only] = children;
  return children.length === 1 && only!.type === "paragraph" && new MarkdownReader(undefined, tags).paragraphLine(only!)?.line === line;
}

const emptyParagraph = /^<p>\s*<\/p>\s*(<!--[\s\S]*-->)?$/i;

class MarkdownReader {
  private readonly schema: SchemaSpec | undefined;
  /** The review markup set aside before the inlines were read, by stand-in. */
  private readonly tags: ReadonlyMap<string, SetAside>;
  /** The grid slots of every table in this read, pipe tables and raw HTML ones alike. */
  private readonly budget = new TableBudget();

  /** How many text blocks written with the fallback syntax the reader is inside; lines are not offered to custom blocks there. */
  private linesOff = 0;

  /** The custom blocks a paragraph of one line is offered to, in order. */
  private readonly lineBlocks: readonly BlockDefinition[];

  constructor(schema?: SchemaSpec, tags: ReadonlyMap<string, SetAside> = new Map(), lineBlocks: readonly BlockDefinition[] = []) {
    this.lineBlocks = lineBlocks;
    this.schema = schema;
    this.tags = tags;
  }

  /** `text` with each set-aside tag put back. */
  private withTags(text: string): string;
  private withTags(text: string | null | undefined): string | null | undefined;
  private withTags(text: string | null | undefined): string | null | undefined {
    return text ? withSetAsideText(text, this.tags) : text;
  }

  /** How many text blocks of unknown type the reader is inside: what they hold is kept as written. */
  private unknownTexts = 0;

  /** How many block lists (containers and fallback blocks) the reader is inside right now. */
  private nesting = 0;

  /** Blocks from sibling nodes. */
  flow(siblings: readonly FlowNode[]): Draft[] {
    if (own(this.schema?.blocks, TOGGLE)?.kind !== "container") return this.siblings(siblings, 0, siblings.length, matchFallbackCloses(siblings));
    const { nodes, closes } = pairDetails(siblings);
    return this.siblings(nodes, 0, nodes.length, new Map([...matchFallbackCloses(nodes), ...closes]));
  }

  /**
   * Blocks from `nodes[start..end)`. `closes` pairs fallback openers and `<details>` with their closes across the
   * whole sibling list once, so reading the inside of a fallback block never rescans it.
   */
  private siblings(nodes: readonly FlowNode[], start: number, end: number, closes: ReadonlyMap<number, number>): Draft[] {
    if (this.nesting >= maxDepth) throw tooDeep("The Markdown");
    this.nesting++;
    try {
      return this.siblingsInside(nodes, start, end, closes);
    } finally {
      this.nesting--;
    }
  }

  private siblingsInside(nodes: readonly FlowNode[], start: number, end: number, closes: ReadonlyMap<number, number>): Draft[] {
    const drafts: Draft[] = [];
    let pendingNames: BlockNames | undefined;
    /** The ids a `<!-- cols:… -->` comment gave the columns of the table that follows. */
    let pendingColumns: (string | null)[] | undefined;
    const push = (items: readonly Draft[]): void => {
      if (pendingNames && items[0] && !items[0].idPath) nameDraft(items[0], pendingNames);
      pendingNames = undefined;
      for (const item of items) drafts.push(item);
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
        push(blocks);
        continue;
      }
      const html = node.value.trim();
      const names = readNameComment(html);
      if (names) {
        pendingNames = names;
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
        if (open.idPath?.length || open.suggestions) nameDraft(draft, { idPath: open.idPath ?? [], ...(open.suggestions ? { suggestions: open.suggestions } : {}) });
        // An opener without a matching close reads as self-closing, so it never swallows what follows.
        const close = open.isSelfClosing ? undefined : closes.get(i);
        if (close !== undefined && close < end) {
          // The schema says what a known type holds; for an unknown one, `text` in the opener does.
          const kind = own(this.schema?.blocks, open.type)?.kind;
          // Inside a text block the lines are its content: they are never offered to custom blocks, also
          // when this schema has the type as a container and the writer's had it as text.
          const isText = kind === "text" || open.isText;
          if (isText) this.linesOff++;
          const isUnknownText = kind === undefined && open.isText;
          if (isUnknownText) this.unknownTexts++;
          let children: Draft[];
          try {
            children = this.siblings(nodes, i + 1, close, closes);
          } finally {
            if (isText) this.linesOff--;
            if (isUnknownText) this.unknownTexts--;
          }
          i = close;
          if (kind === "text" || isUnknownText) draft.content = joinContent(children);
          else draft.children = children;
        }
        push([draft]);
        continue;
      }
      if (readBlockCloser(html) !== null) continue;
      const empty = emptyParagraph.exec(html);
      if (empty) {
        const draft: Draft = { type: "paragraph", content: [] };
        const own = empty[1] ? readNameComment(empty[1]) : null;
        if (own) nameDraft(draft, own);
        push([draft]);
        continue;
      }
      if (/^<!--/.test(html)) continue;
      const read = readHtmlDrafts(html, this.schema, this.budget);
      const close = closes.get(i);
      if (close === undefined || close >= end) {
        push(read);
        continue;
      }
      // A `<details>` closed further on: what is between is Markdown, after what its own HTML block holds.
      const toggle: Draft = read[0]?.type === TOGGLE ? read[0] : { type: TOGGLE, children: [] };
      const inner = this.siblings(nodes, i + 1, close, closes);
      // The title written as Markdown comes in place of the empty one, before any text the HTML had outside it.
      if (endsInOpenSummary(html) && toggle.children![0]?.content?.length === 0 && inner.length > 0) toggle.children![0] = inner.shift()!;
      for (const child of inner) toggle.children!.push(child);
      i = close;
      if (toggle.children!.length > 0) push([toggle]);
    }
    return drafts;
  }

  private block(node: FlowNode): Draft[] {
    switch (node.type) {
      case "paragraph":
        return this.media(node) ?? this.customBlock(node) ?? this.paragraph("paragraph", undefined, node.children);
      case "heading":
        return this.paragraph("heading", { level: node.depth }, node.children);
      case "thematicBreak":
        return [{ type: "horizontal_rule" }];
      case "math":
        return [{ type: "math_block", attrs: { tex: node.value } }];
      case "blockquote":
        return [node.callout ? { type: "callout", attrs: { tone: node.callout }, children: this.flow(node.children) } : { type: "blockquote", children: this.flow(node.children) }];
      case "code": {
        const info = node.info;
        const idMatch = /<!--[\s\S]*?-->/.exec(info);
        const language = info.replace(/<!--[\s\S]*?-->/, "").trim().split(/\s+/)[0];
        const names = idMatch ? readNameComment(idMatch[0]) : null;
        // A chart fence is a chart block when the schema has the type and the fence holds a chart; otherwise it is code.
        // The code's text without the line ending after its last line.
        const value = node.value.endsWith("\n") ? node.value.slice(0, -1) : node.value;
        const chart = language === chartFenceLanguage && own(this.schema?.blocks, "chart")?.kind === "atom" ? readChartFence(value) : null;
        if (chart) return [nameDraft({ type: "chart", attrs: chart }, names)];
        const draft: Draft = { type: "code_block", content: value ? [{ text: value }] : [] };
        if (language) draft.attrs = { language };
        return [nameDraft(draft, names)];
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
   * The text of a paragraph that is one source line, without a trailing id comment, and what that comment names; null for
   * anything longer than a custom block reads, or with inline tags, autolinks or review markup in it.
   */
  paragraphLine(node: FlowNode): { line: string; names?: BlockNames } | null {
    return node.type !== "paragraph" || node.sourceLine === null ? null : offeredLine(node.sourceLine);
  }

  /** A paragraph of one line that is a `<video>`, an `<audio>` or an `<a download>` and nothing else, as that block; null for any other. */
  private media(node: ParagraphNode): Draft[] | null {
    if (this.linesOff > 0 || node.mediaLine === null) return null;
    const { line, names } = withoutNames(node.mediaLine);
    let drafts: Draft[];
    try {
      drafts = readHtmlDrafts(line, this.schema, this.budget, false, undefined, names !== undefined);
    } catch {
      // Nested too deep to be one: read as any other paragraph.
      return null;
    }
    const [draft] = drafts;
    if (!draft || drafts.length !== 1 || !isMediaType(draft.type) || (draft.type === "file_download" && !this.isNamedAsShown(node, draft))) return null;
    return [nameDraft(draft, names)];
  }

  /** Whether the name of a file is in its tag, or is its words as Markdown shows them: with formatting, code or a picture they are more than a name. */
  private isNamedAsShown(node: ParagraphNode, { attrs }: Draft): boolean {
    if (attrs?.name === undefined) return true;
    const [tag] = node.children;
    if (tag?.type === "html" && readHtmlDrafts(tag.value, this.schema, this.budget, false, undefined, true)[0]?.attrs?.name !== undefined) return true;
    const isPlain = node.children.every((child) => child === tag || child.type !== "html" || /^<(?:\/a\s*>|!--)/i.test(child.value));
    const words = node.children.filter(({ type }) => type !== "html");
    return isPlain && words.every(({ type }) => type === "text") && words.map((word) => (word as TextNode).value).join("").replace(/\s+/g, " ").trim() === attrs.name;
  }

  /** A paragraph of one line that a custom block reads (a bare URL for an embed), as that block; null when none does. */
  private customBlock(node: FlowNode): Draft[] | null {
    if (this.lineBlocks.length === 0 || this.linesOff > 0) return null;
    const found = this.paragraphLine(node);
    if (!found) return null;
    // `[toc]` with a definition for it further on is a link.
    const isLink = node.type === "paragraph" && node.children.some((child) => child.type === "link");
    for (const definition of this.lineBlocks) {
      if (isLink && definition === contentsLineBlock) continue;
      const attrs = readBlockLine(definition, found.line);
      if (attrs) {
        // The paragraph stays as the fallback until the schema says the block fits (see fitsSchema).
        const asText = this.paragraph("paragraph", undefined, node.type === "paragraph" ? node.children : []);
        return [nameDraft({ type: definition.type, ...(Object.keys(attrs).length ? { attrs: attrs as Draft["attrs"] } : {}), ...(asText.length === 1 ? { asText: asText[0]! } : {}) }, found.names)];
      }
    }
    return null;
  }

  private list(node: ListNode): Draft {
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
    // A checklist has no numbers, so nowhere to start from.
    if (type === "ordered_list" && typeof node.start === "number" && node.start !== 1) draft.attrs = { start: node.start };
    return draft;
  }

  /**
   * A pipe table: its first row is the header row. A row longer than the header loses the extra
   * cells and a shorter one is padded, as GFM reads them. Fails with `too_large` past the limits.
   */
  private table(node: TableNode): Draft {
    const width = node.children[0]?.children.length ?? 0;
    if (width > maxTableColumns || node.children.length * width > maxTableCells) throw tableTooLarge();
    const rows: SourceRow[] = node.children.map((row, r) => ({
      isHeader: r === 0,
      cells: row.children.slice(0, width).map((cell): SourceCell => {
        return { isHeaderCell: false, colspan: 1, rowspan: 1, children: this.cell(cell.children) };
      }),
    }));
    const columns: SourceColumns[] = Array.from({ length: width }, (_, c): SourceColumns => {
      const align = node.align?.[c];
      return align ? { span: 1, align: align as ColumnAlign } : { span: 1 };
    });
    return tableDraft(rows, columns, undefined, this.budget) ?? { type: "table", children: [] };
  }

  /** The blocks in a table's cell. */
  cell(children: readonly PhrasingNode[]): Draft[] {
    return this.paragraph("paragraph", undefined, children);
  }

  /** A text block from inline content. An image in it becomes a block at its place, with the text before and after it in blocks of their own, as in HTML. */
  private paragraph(type: string, attrs: Draft["attrs"], children: readonly PhrasingNode[]): Draft[] {
    const { content, images, comments } = this.inline(children);
    const drafts: Draft[] = [];
    // One id comment names the first block, wherever it is. Of several, each names what it is after.
    const isNamedApart = images.length > 0 && comments.length > 1;
    let start = 0;
    let nextComment = 0;
    let imagesBefore = 0;
    const pushText = (end: number): void => {
      const isAfterImage = drafts.length > 0;
      const isBeforeImage = end < content.length || images.at(-1)?.at === end;
      const part = normalizeReadInlines(withoutBlanksAt(content.slice(start, end), isAfterImage, isBeforeImage));
      const image = drafts.at(-1);
      const text: Draft | undefined = part.length || images.length === 0 ? { type, ...(attrs ? { attrs } : {}), content: part } : undefined;
      if (text) drafts.push(text);
      // Where the text starts, after any blanks.
      let textStart = start;
      while (textStart < end && isBlankPiece(content[textStart]!)) textStart++;
      for (; isNamedApart && comments[nextComment]?.imagesBefore === imagesBefore; nextComment++) {
        const { at, names } = comments[nextComment]!;
        const named = (at > textStart ? text : image) ?? text;
        if (named) nameDraft(named, names);
      }
      imagesBefore++;
      start = end;
    };
    for (const image of images) {
      pushText(image.at);
      drafts.push(image.draft);
    }
    pushText(content.length);
    if (!isNamedApart) nameDraft(drafts[0]!, comments.at(-1)?.names);
    for (let i = 1; i < drafts.length; i++) drafts[i]!.isContinued = true;
    return drafts;
  }

  /**
   * The nodes with the spaces typed between text and an id comment removed, but one side's kept when the text goes on
   * after the comment. Only spaces typed as spaces go: a `&#32;` the writer used to keep a real space stays.
   */
  private withoutSeparators(nodes: readonly PhrasingNode[]): PhrasingNode[] {
    if (!nodes.some(isNameComment)) return [...nodes];
    const lastShown = nodes.findLastIndex((node) => !isNameComment(node) && !(node.type === "text" && leadingBlanks(node.raw) === node.raw.length));
    return nodes.map((node, i) => {
      if (node.type !== "text") return node;
      const source = node.raw;
      let value = node.value;
      const [previous, next] = [nodes[i - 2], nodes[i + 2]];
      const goesOn = i + 1 < lastShown && !(next?.type === "text" && next.raw.startsWith("\n"));
      if (isNameComment(nodes[i + 1]) && !goesOn) value = value.slice(0, value.length - trailingBlanks(source));
      if (isNameComment(nodes[i - 1]) && (!previous || (previous.type === "text" && trailingBlanks(previous.raw) > 0))) value = value.slice(leadingBlanks(source));
      return value === node.value ? node : { ...node, value };
    });
  }

  /** The content of inline nodes, not normalized: `at` is where in it an image or an id comment was. */
  inline(nodes: readonly PhrasingNode[]): { content: Inline[]; images: { at: number; draft: Draft }[]; comments: { at: number; imagesBefore: number; names: BlockNames }[] } {
    const content: Inline[] = [];
    const images: { at: number; draft: Draft }[] = [];
    const comments: { at: number; imagesBefore: number; names: BlockNames }[] = [];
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
     * share one array, so normalizeReadInlines keys the set once instead of once per run.
     */
    let lastRun: { marksKey: string; tagMarks: Mark[]; all: Mark[] } | undefined;
    const runMarks = (marks: readonly Mark[]): Mark[] => {
      const open = tagMarks();
      if (marks.length === 0) return open;
      const marksKey = marks.map(markKey).join("\n");
      if (lastRun?.marksKey !== marksKey || lastRun.tagMarks !== open) lastRun = { marksKey, tagMarks: open, all: [...marks, ...open] };
      return lastRun.all;
    };
    // The texts of the last entry of `content` when runs joined it, joined into it by `endRun`
    // before anything else is added: adding each run to the last would leave a string made of one
    // part per run, which the document then keeps.
    let runTexts: string[] | null = null;
    const endRun = (): void => {
      if (!runTexts) return;
      const last = content[content.length - 1] as Inline & { text: string };
      content[content.length - 1] = withMarks({ text: runTexts.join("") }, last.marks);
      runTexts = null;
    };
    const pushText = (text: string, marks: readonly Mark[]): void => {
      if (atomDepth === 0 && text) {
        const runs = runMarks(marks);
        const last = content[content.length - 1];
        // A run under the same marks array as the one before joins it, unless an image or an id comment is between them.
        if (last && "text" in last && images.at(-1)?.at !== content.length && comments.at(-1)?.at !== content.length && (last.marks ?? noMarks) === (runs.length ? runs : noMarks)) (runTexts ??= [last.text]).push(text);
        else {
          endRun();
          content.push(withMarks({ text }, runs));
        }
      }
    };
    const pushImage = (src: string, alt: string | null | undefined, title: string | null | undefined, extra?: Record<string, JsonValue>): void => {
      if (!isSafeSrc(src)) return;
      const attrs: Record<string, JsonValue> = { src };
      if (alt) attrs.alt = alt;
      if (title) attrs.title = title;
      endRun();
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
      const read = readNameComment(value);
      if (read) {
        endRun();
        comments.push({ at: content.length, imagesBefore: images.length, names: read });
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
        endRun();
        content.push(withMarks({ type: "hard_break" }, runMarks(marks)));
      } else if (name === "img") {
        const extra = readJsonObject(attribs["data-attrs"]) ?? {};
        for (const key of ["width", "height"] as const) {
          const size = attribs[key];
          if (size !== undefined) extra[key] = /^\d+$/.test(size) ? Number(size) : size;
        }
        if (attribs.src !== undefined) pushImage(attribs.src, attribs.alt, attribs.title, extra);
      } else if (name === "span" && attribs["data-atom"] && (this.unknownTexts > 0 || !lacksAttr(readJsonObject(attribs["data-attrs"]), own(this.schema?.atoms, attribs["data-atom"])?.attrs))) {
        // An atom without an attr its type requires is read as its text, as in HTML.
        const attrs = readJsonObject(attribs["data-attrs"]);
        const atom = withExtra(attrs ? { type: attribs["data-atom"], attrs } : { type: attribs["data-atom"] }, readJsonObject(attribs["data-extra"]));
        endRun();
        content.push(withMarks(atom, runMarks(marks)));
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

    const walk = (node: PhrasingNode, marks: readonly Mark[]): void => {
      switch (node.type) {
        case "text": {
          // A soft line break reads as a space.
          const text = joinLines(node.value);
          if (this.tags.size === 0 || !text.includes(tagMark)) return pushText(text, marks);
          // Text with set-aside review markup reads as the text and markup it stands for, in order.
          let from = 0;
          for (const { start, end, tag } of setAsideTagsIn(text, this.tags)) {
            pushText(text.slice(from, start), marks);
            reviewToken(tag);
            from = end;
          }
          return pushText(text.slice(from), marks);
        }
        case "inlineMath":
          if (atomDepth > 0) return;
          endRun();
          content.push(withMarks({ type: "math", attrs: { tex: node.value } }, runMarks(marks)));
          return;
        case "inlineCode":
          return pushText(node.value, [...marks, mark("code")]);
        case "strong":
          return node.children.forEach((child) => walk(child, [...marks, mark("bold")]));
        case "emphasis":
          return node.children.forEach((child) => walk(child, [...marks, mark("italic")]));
        case "delete":
          return node.children.forEach((child) => walk(child, [...marks, mark("strike")]));
        case "break":
          if (atomDepth === 0) {
            endRun();
            content.push(withMarks({ type: "hard_break" }, runMarks(marks)));
          }
          return;
        case "link":
          return node.children.forEach((child) => walk(child, [...marks, ...linkMarks(this.withTags(node.url), this.withTags(node.title))]));
        case "image":
          return pushImage(this.withTags(node.url), this.withTags(node.alt), this.withTags(node.title));
        case "html":
          return html(node.value, marks);
        default:
          return;
      }
    };
    this.withoutSeparators(nodes).forEach((node) => walk(node, []));
    endRun();
    return { content, images, comments };
  }
}

const isCode = (piece: Inline): boolean => piece.marks?.some(({ type }) => type === "code") ?? false;

/** Whether nothing of a piece is left next to an image (see withoutBlanksAt). */
function isBlankPiece(piece: Inline): boolean {
  return "text" in piece ? !isCode(piece) && leadingBlanks(piece.text) === piece.text.length : piece.type === "hard_break";
}

/** `content` without the spaces and line breaks next to an image, at the ends that are next to one. Code keeps its spaces. */
function withoutBlanksAt(content: readonly Inline[], isAfterImage: boolean, isBeforeImage: boolean): Inline[] {
  let [start, end] = [0, content.length];
  /** What is left of a piece at an end; null when it is all blank. */
  const trimmed = (piece: Inline, blanksOf: (text: string) => [from: number, to: number]): Inline | null => {
    if (!("text" in piece)) return piece.type === "hard_break" ? null : piece;
    if (isCode(piece)) return piece;
    const text = piece.text.slice(...blanksOf(piece.text));
    return text === "" ? null : { ...piece, text };
  };
  const kept = [...content];
  while (isAfterImage && start < end) {
    const piece = trimmed(kept[start]!, (text) => [leadingBlanks(text), text.length]);
    if (piece) {
      kept[start] = piece;
      break;
    }
    start++;
  }
  while (isBeforeImage && start < end) {
    const piece = trimmed(kept[end - 1]!, (text) => [0, text.length - trailingBlanks(text)]);
    if (piece) {
      kept[end - 1] = piece;
      break;
    }
    end--;
  }
  return kept.slice(start, end);
}

/** Puts what an id comment names on the draft it is on. */
function nameDraft(draft: Draft, names: BlockNames | null | undefined): Draft {
  if (names) {
    draft.idPath = names.idPath;
    if (names.suggestions) draft.pathSuggestions = names.suggestions;
  }
  return draft;
}

const noMarks: readonly Mark[] = [];

/** HTML elements that never have content, plus `p`, which can't be inline in a paragraph. */
const voidElements = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "p", "param", "source", "track", "wbr"]);

/** Whether a node is an id comment. Other tags skip the full read: a paragraph can hold tens of thousands of them. */
function isNameComment(node: PhrasingNode | undefined): boolean {
  return node?.type === "html" && node.value.trimStart().startsWith("<!--") && readNameComment(node.value) !== null;
}

function linkMarks(url: string, title: string | null | undefined): Mark[] {
  if (!isSafeHref(url)) return [];
  return [mark("link", title ? { href: url, title } : { href: url })];
}

/**
 * For each fallback opener among sibling nodes, the index of its close: the nearest unclaimed close
 * of the same type after it, as brackets pair. One pass with a stack per type.
 */
function matchFallbackCloses(nodes: readonly FlowNode[]): Map<number, number> {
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
  // Two parallel stacks, so a node costs no allocation: a paragraph can hold a node per character.
  const nodes: { children?: unknown[] }[] = [root];
  const depths: number[] = [0];
  while (nodes.length) {
    const node = nodes.pop()!;
    const depth = depths.pop()!;
    if (depth > deepest) deepest = depth;
    if (deepest > maxDepth) return deepest;
    const children = node.children;
    if (!children) continue;
    for (const child of children) {
      nodes.push(child as { children?: unknown[] });
      depths.push(depth + 1);
    }
  }
  return deepest;
}

/** The content of a text block written with the fallback syntax: its paragraphs joined by hard breaks. */
function joinContent(drafts: readonly Draft[]): Inline[] {
  const parts = drafts.filter((draft) => draft.content).map((draft) => draft.content!);
  return parts.flatMap((part, i) => (i === 0 ? part : [{ type: "hard_break" }, ...part]));
}
