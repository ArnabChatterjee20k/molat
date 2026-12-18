// Reads Markdown into the syntax tree of syntax.ts: the block phase, then the inlines of every
// paragraph, heading and table cell with the document's link reference definitions.
import { parseBlocks, type Block, type Definition } from "./block-parser.ts";
import { parseInlines, TooManyDelimiters } from "./inline-parser.ts";
import type { FlowNode, ListItemNode, PhrasingNode, RootNode, TableRowNode } from "./syntax.ts";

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
}

/** Reads `markdown`. Throws `too_deep` (a ReadFailure) when blocks nest more than maxDepth levels. */
export function parseMarkdown(markdown: string, options: MarkdownParseOptions = {}): RootNode {
  const { document, definitions } = parseBlocks(markdown);
  return { type: "root", children: new TreeBuilder(definitions, options).flow(document.children) };
}

class TreeBuilder {
  private readonly definitions: ReadonlyMap<string, Definition>;
  private readonly options: MarkdownParseOptions;

  constructor(definitions: ReadonlyMap<string, Definition>, options: MarkdownParseOptions) {
    this.definitions = definitions;
    this.options = options;
  }

  /** The inlines of the texts of one unit (a paragraph, a heading, or a table row's cells). */
  private inlines(texts: readonly string[]): PhrasingNode[][] {
    const prepared = this.options.prepareInline ? texts.map(this.options.prepareInline) : texts;
    const { hasAutolinkLiterals, maxDelimiters = Infinity } = this.options;
    const definitions = this.definitions;
    let count = 0;
    try {
      return prepared.map((text) => {
        const result = parseInlines(text, { definitions, hasAutolinkLiterals, maxDelimiters: maxDelimiters - count });
        count += result.delimiterCount;
        return result.nodes;
      });
    } catch (error) {
      if (!(error instanceof TooManyDelimiters)) throw error;
      return prepared.map((text) => parseInlines(text, { definitions, hasAutolinkLiterals, isEmphasisOff: true }).nodes);
    }
  }

  flow(blocks: readonly Block[]): FlowNode[] {
    return blocks.map((block) => this.block(block));
  }

  private block(block: Block): FlowNode {
    switch (block.kind) {
      case "paragraph": {
        const text = block.text;
        const isOneLine = !text.includes("\n") && (this.options.prepareInline?.(text) ?? text) === text;
        return { type: "paragraph", children: this.inlines([text])[0]!, sourceLine: isOneLine ? text : null };
      }
      case "heading":
        return { type: "heading", depth: block.level, children: this.inlines([block.text])[0]! };
      case "thematicBreak":
        return { type: "thematicBreak" };
      case "blockquote":
        return { type: "blockquote", children: this.flow(block.children) };
      case "fencedCode":
      case "indentedCode":
        return { type: "code", info: block.info, value: block.lines.map((line) => `${line}\n`).join("") };
      case "html":
        return { type: "html", value: block.lines.join("\n") };
      case "list": {
        const marker = block.list!;
        return {
          type: "list",
          ordered: marker.isOrdered,
          start: marker.isOrdered ? marker.start : null,
          isTight: block.isTight,
          children: block.children.map((item) => this.item(item)),
        };
      }
      case "table": {
        const { align, rows } = block.table!;
        const children: TableRowNode[] = rows.map((cells) => {
          const kept = cells.slice(0, align.length);
          return { type: "tableRow", children: this.inlines(kept).map((nodes) => ({ type: "tableCell", children: nodes })) };
        });
        return { type: "table", align, children };
      }
      default:
        return { type: "definition" };
    }
  }

  /**
   * A list item. One whose first block is a paragraph that opens with `[ ]` or `[x]`, then a space,
   * tab or line ending, then more text, is a task item: the checkbox leaves the paragraph, and so
   * does one space, tab or line ending after it.
   */
  private item(item: Block): ListItemNode {
    const first = item.children[0];
    const task = first?.kind === "paragraph" ? /^\[([ \txX])\][ \t\n]/.exec(first.text) : null;
    if (!task || !/[^ \t\n]/.test(first!.text.slice(3))) return { type: "listItem", checked: null, children: this.flow(item.children) };
    first!.text = first!.text.slice(3);
    const children = this.flow(item.children);
    const paragraph = children[0];
    const text = paragraph?.type === "paragraph" ? paragraph.children[0] : undefined;
    if (text?.type === "text" && /^[ \t\n]/.test(text.value)) {
      text.value = text.value.slice(1);
      text.raw = text.raw.slice(1);
    }
    return { type: "listItem", checked: task[1] === "x" || task[1] === "X", children };
  }
}
