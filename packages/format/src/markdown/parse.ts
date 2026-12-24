// Reads Markdown into the syntax tree of syntax.ts. The block phase hands over each block as it
// closes and the block becomes a node at once, so the parser's own blocks live only while open.
// The inlines of every paragraph, heading and table cell are read at the end, when the document's
// link reference definitions are all known.
import { parseBlocks, type Block, type Definition, type LinkDefinitions } from "./block-parser.ts";
import { parseInlines, TooManyDelimiters } from "./inline-parser.ts";
import type { Stretch } from "./math-span.ts";
import { readCalloutMarker } from "./callout-marker.ts";
import type { FlowNode, HeadingNode, ListItemNode, ParagraphNode, PhrasingNode, RootNode, TableRowNode } from "./syntax.ts";

/** How a line that can be a video, a sound or a file starts. */
const mediaTag = /^<(?:video|audio|a(?=\s.*\sdownload))\s/i;

export interface MarkdownParseOptions {
  /** Turns bare `www.`, `http://` and email addresses into links (GFM's extended autolinks). Off by default. */
  readonly hasAutolinkLiterals?: boolean;
  /**
   * Past this many `*`, `_` and `~` in one paragraph, heading or table row, those characters read
   * as text instead of emphasis or strikethrough. Unlimited by default.
   */
  readonly maxDelimiters?: number;
  /** Rewrites the text of each paragraph, heading and table cell before its inlines are read. */
  readonly prepareInline?: (text: string) => string;
  /** Reads a quote that opens with a line like `[!NOTE]` as a callout. Off by default. */
  readonly hasCallouts?: boolean;
  /** Reads `$…$` in text as TeX. Off by default. */
  readonly hasInlineMath?: boolean;
  /** Reads lines between `$$` and `$$` as a block of TeX. Off by default. */
  readonly hasMathBlocks?: boolean;
  /** Undoes what `prepareInline` did to a piece of text, so a reference link's label still finds its definition. */
  readonly restoreInline?: (text: string) => string;
  /** Where `prepareInline` put something in a piece of text, in order. No formula runs across one. */
  readonly setAsideIn?: (text: string) => readonly Stretch[];
  /** Where reference links look up their label, given the definitions in this text. Only those by default. */
  readonly definitionsOf?: ((own: ReadonlyMap<string, Definition>) => LinkDefinitions) | undefined;
}

/** Reads `markdown`. Throws `too_deep` (a ReadFailure) when blocks nest more than maxDepth levels. */
export function parseMarkdown(markdown: string, options: MarkdownParseOptions = {}): RootNode {
  const builder = new TreeBuilder(options);
  const { document, definitions } = parseBlocks(markdown, (block) => builder.node(block), options.hasMathBlocks);
  builder.readInlines(options.definitionsOf?.(definitions) ?? definitions);
  return { type: "root", children: document.nodes as FlowNode[] };
}

/** Texts whose inlines are read at the end, when every link definition is known, and the nodes that receive them, in order. */
interface InlineUnit {
  texts: string[];
  targets: { children: PhrasingNode[]; sourceLine?: string | null }[];
  /** A task item's paragraph: one space, tab or line ending after the checkbox leaves it too. */
  isTaskText: boolean;
}

class TreeBuilder {
  private definitions: LinkDefinitions = new Map<string, Definition>();
  private readonly options: MarkdownParseOptions;
  private readonly units: InlineUnit[] = [];

  constructor(options: MarkdownParseOptions) {
    this.options = options;
  }

  /** Reads the inlines of every unit, now that the definitions are known. */
  readInlines(definitions: LinkDefinitions): void {
    this.definitions = definitions;
    for (const unit of this.units) {
      const texts = unit.texts.map((text) => this.prepared(text));
      if (texts.length === 1) {
        const target = unit.targets[0]!;
        target.children = this.inline(texts[0]!);
        if (target.sourceLine && texts[0] !== unit.texts[0]) target.sourceLine = null;
      } else {
        const read = this.inlines(texts);
        for (let i = 0; i < read.length; i++) unit.targets[i]!.children = read[i]!;
      }
      if (unit.isTaskText) {
        const text = unit.targets[0]!.children[0];
        if (text?.type === "text" && /^[ \t\n]/.test(text.value)) {
          text.value = text.value.slice(1);
          text.raw = text.raw.slice(1);
        }
      }
    }
    this.units.length = 0;
  }

  /** `text` as its inlines are read. Asked once per text, as it can use up what stands in for set-aside markup. */
  private prepared(text: string): string {
    return this.options.prepareInline?.(text) ?? text;
  }

  /** The inlines of the prepared text of a paragraph or heading. */
  private inline(prepared: string): PhrasingNode[] {
    const { restoreInline: labelAsWritten, hasAutolinkLiterals, hasInlineMath: hasMath, setAsideIn, maxDelimiters = Infinity } = this.options;
    try {
      return parseInlines(prepared, { definitions: this.definitions, labelAsWritten, hasAutolinkLiterals, hasMath, setAsideIn, maxDelimiters }).nodes;
    } catch (error) {
      if (!(error instanceof TooManyDelimiters)) throw error;
      return parseInlines(prepared, { definitions: this.definitions, labelAsWritten, hasAutolinkLiterals, hasMath, setAsideIn, isEmphasisOff: true }).nodes;
    }
  }

  /** The inlines of the prepared texts of a table row's cells: the delimiter cap counts the whole row. */
  private inlines(prepared: readonly string[]): PhrasingNode[][] {
    const { restoreInline: labelAsWritten, hasAutolinkLiterals, hasInlineMath: hasMath, setAsideIn, maxDelimiters = Infinity } = this.options;
    const definitions = this.definitions;
    let count = 0;
    try {
      return prepared.map((text) => {
        const result = parseInlines(text, { definitions, labelAsWritten, hasAutolinkLiterals, hasMath, setAsideIn, maxDelimiters: maxDelimiters - count });
        count += result.delimiterCount;
        return result.nodes;
      });
    } catch (error) {
      if (!(error instanceof TooManyDelimiters)) throw error;
      return prepared.map((text) => parseInlines(text, { definitions, labelAsWritten, hasAutolinkLiterals, hasMath, setAsideIn, isEmphasisOff: true }).nodes);
    }
  }

  /** The node a block that just closed becomes (its children closed before it), or null for none. */
  node(block: Block): FlowNode | ListItemNode | null {
    switch (block.kind) {
      case "paragraph": {
        const isTaskText = this.isTaskParagraph(block);
        if (isTaskText) block.text = block.text.slice(3);
        else if (this.options.hasCallouts && isFirstInQuote(block)) {
          const marker = readCalloutMarker(block.text);
          if (marker) {
            block.parent!.callout = marker.tone;
            block.text = block.text.slice(marker.length);
            if (block.text === "") return null;
          }
        }
        const text = block.text;
        const line = text.includes("\n") ? null : text;
        const node: ParagraphNode = { type: "paragraph", children: [], sourceLine: line, mediaLine: line !== null && mediaTag.test(line) ? line : null };
        this.units.push({ texts: [text], targets: [node], isTaskText });
        return node;
      }
      case "heading": {
        const node: HeadingNode = { type: "heading", depth: block.level, children: [] };
        this.units.push({ texts: [block.text], targets: [node], isTaskText: false });
        return node;
      }
      case "thematicBreak":
        return { type: "thematicBreak" };
      case "blockquote":
        return { type: "blockquote", ...(block.callout ? { callout: block.callout } : {}), children: block.nodes as FlowNode[] };
      case "fencedCode":
      case "indentedCode":
        return { type: "code", info: block.info, value: block.lines.map((line) => `${line}\n`).join("") };
      case "math":
        return { type: "math", value: block.lines.join("\n").trim() };
      case "html":
        return { type: "html", value: block.lines.join("\n") };
      case "list": {
        const marker = block.list!;
        return { type: "list", ordered: marker.isOrdered, start: marker.isOrdered ? marker.start : null, isTight: block.isTight, children: block.nodes as ListItemNode[] };
      }
      case "item":
        return { type: "listItem", checked: block.checked, children: block.nodes as FlowNode[] };
      case "table": {
        const { align, rows } = block.table!;
        const children: TableRowNode[] = rows.map((cells) => {
          const kept = cells.slice(0, align.length);
          const row: TableRowNode = { type: "tableRow", children: kept.map(() => ({ type: "tableCell", children: [] })) };
          this.units.push({ texts: kept, targets: row.children, isTaskText: false });
          return row;
        });
        return { type: "table", align, children };
      }
      default:
        return null;
    }
  }

  /**
   * Whether `paragraph` makes its item a task item: it is the item's first block and opens with
   * `[ ]` or `[x]`, then a space, tab or line ending, then more text. The checkbox leaves the
   * paragraph, and the item gets its state. A paragraph that opens with link reference
   * definitions is not one, even when a checkbox follows them.
   */
  private isTaskParagraph(paragraph: Block): boolean {
    const item = paragraph.parent;
    if (item?.kind !== "item" || item.childCount !== 1 || item.nodes.length !== 0) return false;
    if ((paragraph.definitions?.end ?? 0) > 0) return false;
    const task = /^\[([ \txX])\][ \t\n]/.exec(paragraph.text);
    if (!task || !/[^ \t\n]/.test(paragraph.text.slice(3))) return false;
    item.checked = task[1] === "x" || task[1] === "X";
    return true;
  }
}

/** Whether `paragraph` is what its quote opens with. One that follows link reference definitions is not. */
function isFirstInQuote(paragraph: Block): boolean {
  const quote = paragraph.parent;
  return quote?.kind === "blockquote" && quote.childCount === 1 && quote.nodes.length === 0 && (paragraph.definitions?.end ?? 0) === 0;
}
