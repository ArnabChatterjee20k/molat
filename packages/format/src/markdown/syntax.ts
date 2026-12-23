// The syntax tree the Markdown parser gives the reader: CommonMark's blocks and inlines plus GFM
// tables, task list items and strikethrough. Node and field names follow the common Markdown syntax tree (mdast) names,
// so the tree's depth counts the same levels the reader's `maxDepth` was set for.

import type { CalloutTone } from "@molat/engine";

export type ColumnAlignment = "left" | "right" | "center" | null;

export interface ParagraphNode {
  type: "paragraph";
  children: PhrasingNode[];
  /**
   * The paragraph's text as written, when it is one source line (after any container markers and
   * definitions, trimmed) with no review markup set aside; null otherwise. Custom blocks read it.
   */
  sourceLine: string | null;
  /** The same text when it is one source line that starts like a video, a sound or a file to download, whatever else is in it; null otherwise. */
  mediaLine: string | null;
}

export interface HeadingNode {
  type: "heading";
  depth: number;
  children: PhrasingNode[];
}

export interface ThematicBreakNode {
  type: "thematicBreak";
}

export interface BlockquoteNode {
  type: "blockquote";
  /** The tone its first line named (`> [!NOTE]`), which makes it a callout; that line is not in `children`. */
  callout?: CalloutTone;
  children: FlowNode[];
}

export interface CodeNode {
  type: "code";
  /** The info string after a fence, escapes and references read; empty for indented code. */
  info: string;
  /** The code's lines, each ended by `\n`; empty when it has no lines. */
  value: string;
}

export interface HtmlNode {
  type: "html";
  /** The HTML as written: for a block, its lines joined by `\n`, container prefixes removed. */
  value: string;
}

export interface ListNode {
  type: "list";
  ordered: boolean;
  /** The first item's number, for an ordered list. */
  start: number | null;
  /** Whether no blank line separates its items or the blocks in one item. */
  isTight: boolean;
  children: ListItemNode[];
}

export interface ListItemNode {
  type: "listItem";
  /** A task list item's checkbox: true when ticked; null for an item without one. */
  checked: boolean | null;
  children: FlowNode[];
}

export interface TableNode {
  type: "table";
  align: ColumnAlignment[];
  /** The header row first, which has a cell per column; a later row may have fewer (never more). */
  children: TableRowNode[];
}

export interface TableRowNode {
  type: "tableRow";
  children: TableCellNode[];
}

export interface TableCellNode {
  type: "tableCell";
  children: PhrasingNode[];
}

/** TeX between two `$$` lines. */
export interface MathNode {
  type: "math";
  value: string;
}

/** Where a link reference definition stood. Its label, URL and title are applied by the parser. */
export interface DefinitionNode {
  type: "definition";
}

export type FlowNode = ParagraphNode | HeadingNode | ThematicBreakNode | BlockquoteNode | CodeNode | HtmlNode | ListNode | TableNode | MathNode | DefinitionNode;

export interface TextNode {
  type: "text";
  /** The text with escapes and references read; a soft line break is `\n`. */
  value: string;
  /** The Markdown it was read from. */
  raw: string;
}

export interface InlineCodeNode {
  type: "inlineCode";
  value: string;
}

/** TeX between two dollar signs. */
export interface InlineMathNode {
  type: "inlineMath";
  value: string;
}

export interface EmphasisNode {
  type: "emphasis";
  children: PhrasingNode[];
}

export interface StrongNode {
  type: "strong";
  children: PhrasingNode[];
}

export interface DeleteNode {
  type: "delete";
  children: PhrasingNode[];
}

export interface BreakNode {
  type: "break";
}

export interface LinkNode {
  type: "link";
  url: string;
  title: string | null;
  children: PhrasingNode[];
}

export interface ImageNode {
  type: "image";
  url: string;
  title: string | null;
  /** The plain text of its description. */
  alt: string;
  /** Its description as inlines, for renderers that need more than `alt`. */
  description: PhrasingNode[];
}

export type PhrasingNode = TextNode | InlineCodeNode | InlineMathNode | EmphasisNode | StrongNode | DeleteNode | BreakNode | LinkNode | ImageNode | HtmlNode;

export interface RootNode {
  type: "root";
  children: FlowNode[];
}
