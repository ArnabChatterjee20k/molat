// Tables of contents: a block that stands for the list of the document's headings. The document keeps only the block and
// how deep it goes; whoever shows or exports it makes the list from the headings as they are then.
import { texOf } from "./math/as-code.ts";
import type { Attrs, Block, BlockId, Doc, Inline } from "./model.ts";
import { DELETION_MARK } from "./review.ts";
import { isTextRun } from "./model.ts";

export const TABLE_OF_CONTENTS = "table_of_contents";
/** Lists headings of levels 1 to 3. */
export const defaultContentsDepth = 3;
/** The most headings one table of contents lists. */
export const maxContentsEntries = 1_000;
/** The most lines all the tables of contents of a document hold together when written out; later ones are left empty. */
export const maxWrittenContentsEntries = 5_000;
const maxEntryLength = 300;

/** One line of a table of contents. */
export interface ContentsEntry {
  /** The heading it leads to. */
  readonly id: BlockId;
  /** The heading's text on one line, cut when very long. */
  readonly text: string;
  readonly level: number;
  /** How far it is set in: 0 for the outermost. A heading right under one two levels up is set in once. */
  readonly indent: number;
}

/** The deepest heading level a table of contents lists: 1 to 6. */
export function contentsDepth(attrs: Attrs | undefined): number {
  const depth = attrs && Object.hasOwn(attrs, "depth") ? attrs.depth : undefined;
  return typeof depth === "number" && Number.isInteger(depth) && depth >= 1 && depth <= 6 ? depth : defaultContentsDepth;
}

interface Heading {
  readonly id: BlockId;
  readonly text: string;
  readonly level: number;
}

/** Reads the headings of `blocks` once for each depth asked for, so many tables of contents cost no more than a few. */
export function contentsReader(blocks: readonly Block[]): (attrs: Attrs | undefined) => readonly ContentsEntry[] {
  const read = new Map<number, readonly ContentsEntry[]>();
  return (attrs) => {
    const depth = contentsDepth(attrs);
    const known = read.get(depth) ?? contentsEntries(blocks, depth);
    read.set(depth, known);
    return known;
  };
}

/** A link to a block of the same document: `#` and its id. */
export function blockHref(id: BlockId): string {
  // An id cut inside a character can't be percent-encoded, and is no block's anyway.
  return `#${encodeURIComponent(id.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD"))}`;
}

/** The headings inside each container seen. Blocks never change in place, so an edit costs only what it touched. */
const headingsInside = new WeakMap<Block, readonly Heading[]>();

/**
 * The headings of `blocks` down to level `depth`, in document order, those inside other blocks too. Empty headings, and
 * headings and text suggested for removal, are left out. Linear in the document the first time, and in its top-level
 * blocks after that. Walks with an explicit stack, so deep nesting can't overflow the call stack.
 */
export function contentsEntries(blocks: readonly Block[], depth: number = defaultContentsDepth): ContentsEntry[] {
  const entries: ContentsEntry[] = [];
  /** The levels of the headings the next one could sit under, outermost first. */
  const open: number[] = [];
  const add = (heading: Heading): void => {
    if (heading.level > depth) return;
    while (open.length > 0 && open.at(-1)! >= heading.level) open.pop();
    entries.push({ ...heading, indent: open.length });
    open.push(heading.level);
  };
  for (const block of blocks) {
    if (entries.length >= maxContentsEntries) break;
    if (block.content) {
      const heading = headingOf(block);
      if (heading) add(heading);
    } else if (block.children?.length) {
      for (const heading of headingsIn(block)) add(heading);
    }
  }
  return entries.length > maxContentsEntries ? entries.slice(0, maxContentsEntries) : entries;
}

function headingsIn(container: Block): readonly Heading[] {
  const known = headingsInside.get(container);
  if (known) return known;
  const headings: Heading[] = [];
  const stack: Block[] = [container];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.suggestion?.kind === "remove") continue;
    const heading = headingOf(block);
    if (heading) headings.push(heading);
    for (let i = (block.children?.length ?? 0) - 1; i >= 0; i--) stack.push(block.children![i]!);
  }
  headingsInside.set(container, headings);
  return headings;
}

function headingOf(block: Block): Heading | null {
  if (block.type !== "heading" || !block.content || block.suggestion?.kind === "remove") return null;
  let shown = "";
  for (const inline of block.content) if (!inline.marks?.some((mark) => mark.type === DELETION_MARK)) shown += textOf(inline);
  const text = shown.replace(/\s+/g, " ").trim();
  if (text === "") return null;
  const level = block.attrs?.level;
  return {
    id: block.id,
    text: text.length > maxEntryLength ? `${[...text.slice(0, maxEntryLength)].slice(0, -1).join("").trimEnd()}…` : text,
    level: typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1,
  };
}

function textOf(inline: Inline): string {
  if (isTextRun(inline)) return inline.text;
  if (inline.type === "hard_break") return " ";
  if (inline.type === "math") return texOf(inline.attrs);
  const label = inline.attrs?.label;
  return typeof label === "string" ? `${inline.type === "mention" ? "@" : ""}${label}` : "";
}

/**
 * The document with every table of contents written out as a list of the headings as they are now, for exports and
 * slides. Each line links to its heading (`#` and its block id), unless `links` is false. The document itself is returned
 * when it has none.
 */
export function withContentsWritten(doc: Doc, options: { readonly links?: boolean } = {}): Doc {
  if (!holdsContents(doc.blocks)) return doc;
  let left = maxWrittenContentsEntries;
  const entriesOf = contentsReader(doc.blocks);
  const listFor = (block: Block): Block => {
    const entries = entriesOf(block.attrs).slice(0, left);
    left -= entries.length;
    const suggestion = block.suggestion ? { suggestion: block.suggestion } : {};
    return entries.length === 0 ? { id: block.id, type: "paragraph", content: [], ...suggestion } : { ...listOf(entries, block.id, options.links ?? true), ...suggestion };
  };
  return { ...doc, blocks: replaced(doc.blocks, listFor) };
}

function holdsContents(blocks: readonly Block[]): boolean {
  const stack = [...blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.type === TABLE_OF_CONTENTS) return true;
    if (block.children) for (const child of block.children) stack.push(child);
  }
  return false;
}

interface OpenList {
  readonly source: readonly Block[];
  readonly out: Block[];
}

/** `blocks` with `replace` applied to every table of contents in them. Blocks around none are kept as they are. */
function replaced(blocks: readonly Block[], replace: (block: Block) => Block): Block[] {
  const root: OpenList = { source: blocks, out: [] };
  const stack: OpenList[] = [root];
  while (stack.length > 0) {
    const list = stack.at(-1)!;
    const block = list.source[list.out.length];
    if (!block) {
      stack.pop();
      const parent = stack.at(-1);
      const holder = parent?.source[parent.out.length];
      if (parent && holder) parent.out.push(list.out.some((child, i) => child !== list.source[i]) ? { ...holder, children: list.out } : holder);
    } else if (block.type === TABLE_OF_CONTENTS) list.out.push(replace(block));
    else if (block.children?.length) stack.push({ source: block.children, out: [] });
    else list.out.push(block);
  }
  return root.out;
}

/** The lines as bullet lists inside each other. `id` is the outer list's; the others' are made from it. */
function listOf(entries: readonly ContentsEntry[], id: BlockId, hasLinks: boolean): Block {
  interface List { readonly id: BlockId; readonly items: { readonly id: BlockId; readonly children: Block[] }[] }
  const outer: List = { id, items: [] };
  const open: List[] = [outer];
  const close = (): void => {
    const list = open.pop()!;
    open.at(-1)!.items.at(-1)!.children.push(asBlock(list));
  };
  const asBlock = (list: List): Block => ({ id: list.id, type: "bullet_list", children: list.items.map((item) => ({ id: item.id, type: "list_item", children: item.children })) });
  entries.forEach((entry, i) => {
    while (open.length > entry.indent + 1) close();
    if (open.length < entry.indent + 1) open.push({ id: `${id}/${i}-list`, items: [] });
    const text: Inline = { text: entry.text, ...(hasLinks ? { marks: [{ type: "link", attrs: { href: blockHref(entry.id) } }] } : {}) };
    open.at(-1)!.items.push({ id: `${id}/${i}`, children: [{ id: `${id}/${i}-text`, type: "paragraph", content: [text] }] });
  });
  while (open.length > 1) close();
  return asBlock(outer);
}
