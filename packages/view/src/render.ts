import type { Attrs, Block, BlockId, BlockKind, Inline, InlineAtom, Mark, SchemaSpec } from "@molat/engine";
import { isSafeImageUrl, isSafeLinkUrl, isTextRun } from "@molat/engine";
import { renderCallout } from "./callout.ts";
import { renderColumn, renderColumns } from "./columns.ts";
import { renderToggle } from "./toggle.ts";
import type { AuthorNames } from "./author-names.ts";
import { nestingOrder, reviewMarkRenderers } from "./review-marks.ts";
import { shownText, textPreview } from "./shown-text.ts";
import { markSuggestedBlock } from "./suggested-blocks.ts";
import { gridOf, layoutOf, type TableLayout } from "./table.ts";

/** The DOM of one rendered block. `contentDOM` holds the inlines (text block) or the children (container). */
export interface BlockView {
  readonly dom: HTMLElement;
  readonly contentDOM?: HTMLElement;
  /**
   * Shows new attrs of the same block in place. Return true when done; without it (or on false)
   * the block is rebuilt. Lets a custom element keep its state, e.g. a playing video.
   */
  readonly update?: (block: Block) => boolean;
}

export type BlockRenderer = (block: Block, document: Document) => BlockView;
/** Returns the element that wraps text carrying this mark. */
export type MarkRenderer = (mark: Mark, document: Document) => HTMLElement;
/** Returns the element shown for an inline atom. It is made non-editable by the view. */
export type AtomRenderer = (atom: InlineAtom, document: Document) => HTMLElement;

export interface Renderers {
  readonly blocks: Readonly<Record<string, BlockRenderer>>;
  readonly marks: Readonly<Record<string, MarkRenderer>>;
  readonly atoms: Readonly<Record<string, AtomRenderer>>;
  /** Names the authors of block suggestions; those of marks are named by their renderers. */
  readonly authorNames?: AuthorNames;
}

/** Text being composed by an input method, shown in place of `from..to` of a block until it is committed. */
export interface CompositionPreview {
  readonly from: number;
  readonly to: number;
  readonly text: string;
  readonly marks: readonly Mark[];
}

/** One block as it is on screen. */
export interface RenderedBlock {
  block: Block;
  readonly kind: BlockKind;
  /** Replaced by `drawCellAs` when a table cell starts or stops being a header; every other block keeps its element. */
  dom: HTMLElement;
  contentDOM: HTMLElement;
  readonly update?: (block: Block) => boolean;
}

export const ATOM_ATTR = "data-atom";
/** The attrs of what an element shows, as JSON, where its tag can't say them: a copy pasted back is read from them. */
export const ATTRS_ATTR = "data-attrs";
export const FILLER_ATTR = "data-molat-filler";
/** Set on the checkbox of a to-do item. */
export const TASK_BOX_ATTR = "data-task-box";
export const BLOCK_ATTR = "data-block-id";
/** Set on a block or inline atom whose type neither the schema nor any renderer knows: it is shown read-only. */
export const UNKNOWN_BLOCK_ATTR = "data-molat-unknown";
/** At most this much of an unknown type name is shown (names come from untrusted documents). */
export const MAX_SHOWN_TYPE_LENGTH = 60;
/** At most this much of an unknown block's text is shown in its placeholder. */
export const MAX_SHOWN_TEXT_LENGTH = 300;
/** Set on a placeholder cell drawn where a table's grid has empty slots (a row and a column inserted at once). */
export const GAP_ATTR = "data-molat-gap";
/**
 * Set on the element that holds the place of top-level blocks not drawn yet (a large document's
 * first render draws only what is near the viewport), with the id of the first of them as its value.
 * It holds no content of its own.
 */
export const DEFERRED_ATTR = "data-molat-deferred";
/** Top-level blocks not drawn yet share one placeholder per this many. */
const BLOCKS_PER_PLACEHOLDER = 100;
/** A block's estimated height stops counting after this many blocks inside it. */
const MAX_ESTIMATED_BLOCKS = 10_000;
/** Characters on one estimated line of text. */
const CHARS_PER_LINE = 80;
/** Widest a column is drawn, in CSS pixels (as `setColumnWidth` allows). */
const MAX_COLUMN_WIDTH = 100_000;
const ALIGNMENTS: ReadonlySet<string> = new Set(["left", "center", "right"]);
/** Stands for an inline atom in the flat text of a block (one UTF-16 unit, like the atom's length). */
export const ATOM_CHAR = "￼";

const TEXT_BLOCK_TYPES = new Set(["paragraph", "heading", "code_block"]);

/** Whether a block holds text, other blocks, or nothing. Uses the schema when given, else the block's shape. */
export function blockKind(block: Block, schema: SchemaSpec | undefined): BlockKind {
  const kind = schema && Object.hasOwn(schema.blocks, block.type) ? schema.blocks[block.type]?.kind : undefined;
  if (kind) return kind;
  if (block.content !== undefined || TEXT_BLOCK_TYPES.has(block.type)) return "text";
  if (block.children !== undefined) return "container";
  return "atom";
}

function element<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K): HTMLElementTagNameMap[K] {
  return doc.createElement(tag);
}

function headingLevel(attrs: Attrs | undefined): 1 | 2 | 3 | 4 | 5 | 6 {
  const level = Number(attrs?.level ?? 1);
  return (level >= 1 && level <= 6 ? Math.floor(level) : 1) as 1 | 2 | 3 | 4 | 5 | 6;
}

function nonEditable<T extends HTMLElement>(el: T): T {
  el.contentEditable = "false";
  return el;
}

export const defaultBlockRenderers: Readonly<Record<string, BlockRenderer>> = {
  paragraph: (_b, d) => ({ dom: element(d, "p") }),
  heading: (b, d) => ({ dom: element(d, `h${headingLevel(b.attrs)}`) }),
  blockquote: (_b, d) => ({ dom: element(d, "blockquote") }),
  callout: renderCallout,
  toggle: renderToggle,
  columns: renderColumns,
  column: renderColumn,
  bullet_list: (_b, d) => ({ dom: element(d, "ul") }),
  ordered_list: (b, d) => {
    const ol = element(d, "ol");
    if (typeof b.attrs?.start === "number" && b.attrs.start !== 1) ol.start = b.attrs.start;
    return { dom: ol };
  },
  list_item: (_b, d) => ({ dom: element(d, "li") }),
  task_list: (_b, d) => {
    const ul = element(d, "ul");
    ul.dataset.taskList = "";
    return { dom: ul };
  },
  task_item: (b, d) => {
    const li = element(d, "li");
    // Copied with the item, also when the copy starts after its checkbox.
    li.dataset.checked = String(b.attrs?.checked === true);
    const box = nonEditable(element(d, "input"));
    box.type = "checkbox";
    box.setAttribute(TASK_BOX_ATTR, "");
    box.checked = b.attrs?.checked === true;
    box.disabled = true;
    const body = element(d, "div");
    li.append(box, body);
    return { dom: li, contentDOM: body };
  },
  code_block: (b, d) => {
    const pre = element(d, "pre");
    const code = element(d, "code");
    if (typeof b.attrs?.language === "string") code.dataset.language = b.attrs.language;
    pre.append(code);
    return { dom: pre, contentDOM: code };
  },
  horizontal_rule: (_b, d) => ({ dom: nonEditable(element(d, "hr")) }),
  // A table's children are laid out by BlockTree from its grid: caption, columns, then rows.
  table: (_b, d) => {
    const wrapper = element(d, "div");
    wrapper.className = "molat-table";
    const table = element(d, "table");
    wrapper.append(table);
    return { dom: wrapper, contentDOM: table };
  },
  table_caption: (_b, d) => ({ dom: element(d, "caption") }),
  table_column: (b, d) => {
    const col = element(d, "col");
    const width = b.attrs?.width;
    if (typeof width === "number" && Number.isFinite(width) && width > 0) col.style.width = `${Math.min(width, MAX_COLUMN_WIDTH)}px`;
    if (b.attrs?.header === true) col.setAttribute(ATTRS_ATTR, '{"header":true}');
    return { dom: col };
  },
  table_row: (b, d) => {
    const tr = element(d, "tr");
    if (b.attrs?.header === true) tr.setAttribute(ATTRS_ATTR, '{"header":true}');
    return { dom: tr };
  },
  table_cell: (_b, d) => ({ dom: element(d, "td") }),
  table_header: (_b, d) => ({ dom: element(d, "th") }),
  image: (b, d) => {
    const figure = nonEditable(element(d, "figure"));
    const img = element(d, "img");
    // Same rule as every other reader and renderer: no script or SVG data URLs.
    if (typeof b.attrs?.src === "string" && isSafeImageUrl(b.attrs.src)) img.setAttribute("src", b.attrs.src);
    img.alt = typeof b.attrs?.alt === "string" ? b.attrs.alt : "";
    if (typeof b.attrs?.width === "number") img.width = b.attrs.width;
    if (typeof b.attrs?.height === "number") img.height = b.attrs.height;
    // With its size known, the image's space is held before it loads, so nothing below it moves.
    const { width, height } = b.attrs ?? {};
    if (typeof width === "number" && typeof height === "number" && width > 0 && height > 0) img.style.setProperty("aspect-ratio", `auto ${width} / ${height}`);
    figure.append(img);
    return { dom: figure };
  },
};

export const defaultMarkRenderers: Readonly<Record<string, MarkRenderer>> = {
  bold: (_m, d) => element(d, "strong"),
  italic: (_m, d) => element(d, "em"),
  underline: (_m, d) => element(d, "u"),
  strike: (_m, d) => element(d, "s"),
  code: (_m, d) => element(d, "code"),
  link: (m, d) => {
    const a = element(d, "a");
    // A link from a collaborator, an agent or a paste must not run script when activated.
    if (typeof m.attrs?.href === "string" && isSafeLinkUrl(m.attrs.href)) a.setAttribute("href", m.attrs.href);
    if (typeof m.attrs?.title === "string") a.setAttribute(ATTRS_ATTR, JSON.stringify({ title: m.attrs.title }));
    return a;
  },
  highlight: (m, d) => {
    const mark = element(d, "mark");
    if (typeof m.attrs?.color === "string") mark.style.backgroundColor = m.attrs.color;
    return mark;
  },
  subscript: (_m, d) => element(d, "sub"),
  superscript: (_m, d) => element(d, "sup"),
  ...reviewMarkRenderers,
};

export const defaultAtomRenderers: Readonly<Record<string, AtomRenderer>> = {
  hard_break: (_a, d) => element(d, "br"),
  mention: (a, d) => {
    const span = element(d, "span");
    span.textContent = `@${typeof a.attrs?.label === "string" ? a.attrs.label : String(a.attrs?.id ?? "")}`;
    return span;
  },
};

function renderMark(mark: Mark, doc: Document, renderers: Renderers): HTMLElement {
  const el = (Object.hasOwn(renderers.marks, mark.type) ? renderers.marks[mark.type] : undefined)?.(mark, doc) ?? element(doc, "span");
  el.dataset.mark = mark.type;
  return el;
}

function wrapInMarks(node: Node, marks: readonly Mark[] | undefined, doc: Document, renderers: Renderers): Node {
  let wrapped = node;
  const ordered = marks ? nestingOrder(marks) : [];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const el = renderMark(ordered[i]!, doc, renderers);
    el.append(wrapped);
    wrapped = el;
  }
  return wrapped;
}

function renderAtom(atom: InlineAtom, doc: Document, renderers: Renderers, schema: SchemaSpec | undefined): HTMLElement {
  const el = (Object.hasOwn(renderers.atoms, atom.type) ? renderers.atoms[atom.type] : undefined)?.(atom, doc) ?? unknownAtomView(atom, doc, schema);
  el.setAttribute(ATOM_ATTR, atom.type);
  if (atom.attrs && Object.keys(atom.attrs).length > 0) el.setAttribute(ATTRS_ATTR, JSON.stringify(atom.attrs));
  if (el.tagName !== "BR") el.contentEditable = "false";
  return el;
}

/** An atom no renderer knows: an empty span, or, when the schema doesn't know it either, a chip with its type. */
function unknownAtomView(atom: InlineAtom, doc: Document, schema: SchemaSpec | undefined): HTMLElement {
  const span = element(doc, "span");
  if (!schema || Object.hasOwn(schema.atoms, atom.type)) return span;
  span.setAttribute(UNKNOWN_BLOCK_ATTR, "");
  span.className = "molat-unknown-atom";
  span.textContent = shownText(atom.type, MAX_SHOWN_TYPE_LENGTH);
  return span;
}

/** Length of an inline in units: text in UTF-16 code units, an atom as 1. */
export function inlineLength(inline: Inline): number {
  return isTextRun(inline) ? inline.text.length : 1;
}

/** The flat text of a text block, with each atom as ATOM_CHAR. Offsets in it equal Point offsets. */
export function blockText(block: Block): string {
  let text = "";
  for (const inline of block.content ?? []) text += isTextRun(inline) ? inline.text : ATOM_CHAR;
  return text;
}

/** The inlines covering `from..to` of a list, splitting text runs at the edges. */
export function sliceInlines(inlines: readonly Inline[], from: number, to: number): Inline[] {
  const out: Inline[] = [];
  let pos = 0;
  for (const inline of inlines) {
    const len = inlineLength(inline);
    const start = Math.max(from, pos);
    const end = Math.min(to, pos + len);
    if (start < end) {
      if (isTextRun(inline)) out.push({ ...inline, text: inline.text.slice(start - pos, end - pos) });
      else out.push(inline);
    }
    pos += len;
  }
  return out;
}

/** Replaces the children of `target` with the DOM for `inlines`, plus a line filler where the browser needs one. */
export function renderInlines(
  target: HTMLElement,
  inlines: readonly Inline[],
  renderers: Renderers,
  composition?: CompositionPreview,
  schema?: SchemaSpec,
): void {
  const doc = target.ownerDocument;
  const fragment = doc.createDocumentFragment();
  const appendInlines = (list: readonly Inline[]) => {
    for (const inline of list) {
      if (isTextRun(inline)) {
        if (inline.text) fragment.append(wrapInMarks(doc.createTextNode(inline.text), inline.marks, doc, renderers));
      } else {
        fragment.append(wrapInMarks(renderAtom(inline, doc, renderers, schema), inline.marks, doc, renderers));
      }
    }
  };
  let last: Inline | undefined = inlines[inlines.length - 1];
  if (composition) {
    const total = inlines.reduce((n, i) => n + inlineLength(i), 0);
    const after = sliceInlines(inlines, composition.to, total);
    appendInlines(sliceInlines(inlines, 0, composition.from));
    if (composition.text) {
      const span = element(doc, "span");
      span.className = "molat-composition";
      span.append(composition.text);
      fragment.append(wrapInMarks(span, composition.marks, doc, renderers));
    }
    appendInlines(after);
    last = after.length ? after[after.length - 1] : composition.text ? { text: composition.text } : sliceInlines(inlines, 0, composition.from).pop();
  } else {
    appendInlines(inlines);
  }
  // An empty line, or a line ending in an atom, collapses or traps the caret without a trailing <br>.
  if (!last || !isTextRun(last) || !last.text) {
    const filler = element(doc, "br");
    filler.setAttribute(FILLER_ATTR, "");
    fragment.append(filler);
  }
  target.replaceChildren(fragment);
}

/** Creates the DOM for a block, without its children (the caller reconciles those). */
export function createBlockView(block: Block, kind: BlockKind, renderers: Renderers, doc: Document, schema?: SchemaSpec): RenderedBlock {
  const renderer = Object.hasOwn(renderers.blocks, block.type) ? renderers.blocks[block.type] : undefined;
  const view = renderer?.(block, doc) ?? unknownBlockView(block, doc, schema);
  const { dom } = view;
  dom.setAttribute(BLOCK_ATTR, block.id);
  dom.dataset.type = block.type;
  if (kind === "atom") dom.contentEditable = "false";
  return { block, kind, dom, contentDOM: view.contentDOM ?? dom, ...(view.update ? { update: view.update } : {}) };
}

/** Whether a block is of a type neither the schema nor any renderer knows. Such a block is shown as a read-only placeholder. */
function isUnknownBlock(block: Block, renderers: Renderers, schema: SchemaSpec | undefined): boolean {
  return !!schema && !Object.hasOwn(schema.blocks, block.type) && !Object.hasOwn(renderers.blocks, block.type);
}

/**
 * A block nothing here knows how to show (from a newer client, or a custom block this app hasn't
 * defined): kept in the document and shown read-only, as one whole block, with its type and the
 * start of its text, so it is never lost.
 */
function unknownBlockView(block: Block, doc: Document, schema: SchemaSpec | undefined): BlockView {
  const dom = element(doc, "div");
  if (!schema || Object.hasOwn(schema.blocks, block.type)) return { dom };
  dom.setAttribute(UNKNOWN_BLOCK_ATTR, "");
  const label = element(doc, "span");
  label.className = "molat-unknown-type";
  label.textContent = block.type === "" ? "Unsupported block" : `Unsupported block: ${shownText(block.type, MAX_SHOWN_TYPE_LENGTH)}`;
  dom.append(label);
  const text = textPreview(block, MAX_SHOWN_TEXT_LENGTH);
  if (text) {
    const body = element(doc, "span");
    body.className = "molat-unknown-text";
    body.textContent = text;
    dom.append(body);
  }
  return { dom };
}

/**
 * About how tall a block is drawn, in em: a line per CHARS_PER_LINE characters of each text block
 * inside it, plus a margin per block. A placeholder takes this height so the scrollbar is about right
 * before the block is drawn. Walks with a stack and stops counting after MAX_ESTIMATED_BLOCKS.
 */
export function estimatedHeight(block: Block): number {
  let em = 0;
  let visited = 0;
  const pending: Block[] = [block];
  while (pending.length > 0 && visited < MAX_ESTIMATED_BLOCKS) {
    const current = pending.pop()!;
    visited++;
    if (Array.isArray(current.content)) {
      let chars = 0;
      for (const inline of current.content) chars += isTextRun(inline) ? inline.text.length : 1;
      em += 1.5 * Math.max(1, Math.ceil(chars / CHARS_PER_LINE)) + 1;
    } else if (Array.isArray(current.children)) {
      for (const child of current.children) pending.push(child);
    } else {
      em += 3;
    }
  }
  return em;
}

/** The first or last text block in `blocks` (searched depth first), with the length of its text. */
function textEnd(blocks: readonly Block[], end: "first" | "last", kindOf: (block: Block) => BlockKind): { id: BlockId; length: number } | null {
  const pending: Block[] = end === "first" ? [...blocks].reverse() : [...blocks];
  while (pending.length > 0) {
    const block = pending.pop()!;
    const kind = kindOf(block);
    if (kind === "text") return { id: block.id, length: blockText(block).length };
    if (kind !== "container") continue;
    const children = block.children ?? [];
    if (end === "first") for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
    else for (const child of children) pending.push(child);
  }
  return null;
}

/** Whether `id` is `block` or a block inside it. */
function holds(block: Block, id: BlockId): boolean {
  const pending: Block[] = [block];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.id === id) return true;
    if (current.children) for (const child of current.children) pending.push(child);
  }
  return false;
}

/** What watches placeholders come near the viewport (an IntersectionObserver). */
export interface PlaceholderWatcher {
  observe(target: Element): void;
  unobserve(target: Element): void;
}

/** Sets a <td>/<th>'s spans; other elements (a custom renderer's) are left alone. */
function setCellSpans(el: HTMLElement, rowspan: number, colspan: number): void {
  if (el.tagName !== "TD" && el.tagName !== "TH") return;
  const cell = el as HTMLTableCellElement;
  if (cell.rowSpan !== rowspan) cell.rowSpan = rowspan;
  if (cell.colSpan !== colspan) cell.colSpan = colspan;
}

/**
 * Draws a cell as a `<th>` or a `<td>`, moving what it holds into the new element. Whether a cell is a
 * header depends on its row and column too, and they can change while the cell itself doesn't. An
 * element that is neither (a custom renderer's) is left alone.
 */
function drawCellAs(entry: RenderedBlock, tag: "TH" | "TD"): void {
  const { dom } = entry;
  if (dom.tagName === tag || entry.contentDOM !== dom || (dom.tagName !== "TD" && dom.tagName !== "TH")) return;
  const cell = element(dom.ownerDocument, tag === "TH" ? "th" : "td");
  for (const { name, value } of [...dom.attributes]) cell.setAttribute(name, value);
  cell.removeAttribute("scope");
  // The view marks selected cells after each update, on the elements it finds then.
  cell.classList.remove("molat-selected");
  cell.append(...dom.childNodes);
  dom.replaceWith(cell);
  entry.dom = entry.contentDOM = cell;
}

export function sameAttrs(a: Attrs | undefined, b: Attrs | undefined): boolean {
  if (a === b) return true;
  return JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});
}

/**
 * Keeps a DOM tree in step with a list of blocks. Only blocks that changed (by id and object identity)
 * are touched; unchanged blocks keep their elements, so selection and IME state in them survive.
 */
export class BlockTree {
  readonly #rendered = new Map<BlockId, RenderedBlock>();
  readonly #root: HTMLElement;
  readonly #renderers: Renderers;
  readonly #schema: SchemaSpec | undefined;
  #blocks: readonly Block[] | undefined;
  /** The colgroup and tbody of each rendered <table>. */
  readonly #tableParts = new WeakMap<HTMLElement, { readonly colgroup: HTMLElement; readonly tbody: HTMLElement }>();
  /** Blocks re-rendered by the last `update`, for tests and the composition guard. */
  lastRendered: BlockId[] = [];
  /** Top-level blocks not drawn yet: a placeholder holds their place until they are drawn. */
  readonly #deferred = new Set<BlockId>();
  /** The placeholders in the root, by the id of the first block each holds the place of. */
  #placeholders = new Map<BlockId, HTMLElement>();
  /** The run of top-level blocks each placeholder stands for: its first block, where that is among the top-level blocks, and how many. */
  readonly #placeholderRuns = new WeakMap<HTMLElement, { readonly first: BlockId; readonly start: number; readonly count: number }>();
  /** Blocks were drawn in place of a placeholder since the last `update`. */
  #isStale = false;
  /** Told when a placeholder is added or removed, so blocks are drawn as they come near the viewport. */
  placeholderWatcher: PlaceholderWatcher | undefined;

  constructor(root: HTMLElement, renderers: Renderers, schema: SchemaSpec | undefined) {
    this.#root = root;
    this.#renderers = renderers;
    this.#schema = schema;
  }

  /** Forgets every rendered block, so the next `update` builds the whole DOM afresh. */
  reset(): void {
    this.#rendered.clear();
    this.#blocks = undefined;
    for (const el of this.#placeholders.values()) this.placeholderWatcher?.unobserve(el);
    this.#placeholders = new Map();
    this.#root.replaceChildren();
  }

  get(id: BlockId): RenderedBlock | undefined {
    return this.#rendered.get(id);
  }

  /** Whether a block is shown only as a placeholder with its type, because nothing here knows how to draw it. */
  isShownAsUnknown(block: Block): boolean {
    return isUnknownBlock(block, this.#renderers, this.#schema);
  }

  /** Whether some top-level blocks are not drawn yet. */
  get hasDeferred(): boolean {
    return this.#deferred.size > 0;
  }

  /** Leaves these top-level blocks undrawn, behind placeholders, until they are materialized. Blocks already drawn stay. */
  defer(ids: Iterable<BlockId>): void {
    for (const id of ids) {
      if (this.#rendered.has(id)) continue;
      this.#deferred.add(id);
      this.#isStale = true;
    }
  }

  /** Marks the top-level blocks holding these blocks to be drawn on the next `update`. Returns whether any was undrawn. */
  materialize(blocks: readonly Block[], ids: readonly BlockId[]): boolean {
    let changed = false;
    for (const id of ids) {
      if (this.#deferred.size === 0 || this.#rendered.has(id)) continue;
      const index = this.#topLevelIndex(blocks, id);
      if (index >= 0) changed = this.#undefer(blocks[index]!.id) || changed;
    }
    return changed;
  }

  /**
   * Marks the top-level blocks from the one holding `fromId` to the one holding `toId` (either order),
   * and `margin` more on each side, to be drawn on the next `update`. Returns whether any was undrawn.
   */
  materializeBetween(blocks: readonly Block[], fromId: BlockId, toId: BlockId, margin: number): boolean {
    if (this.#deferred.size === 0) return false;
    const from = this.#topLevelIndex(blocks, fromId);
    const to = fromId === toId ? from : this.#topLevelIndex(blocks, toId);
    if (from < 0 && to < 0) return false;
    const start = Math.max(0, Math.min(from < 0 ? to : from, to < 0 ? from : to) - margin);
    const end = Math.min(blocks.length - 1, Math.max(from, to) + margin);
    let changed = false;
    for (let i = start; i <= end; i++) changed = this.#undefer(blocks[i]!.id) || changed;
    return changed;
  }

  /** Marks the blocks a placeholder holds the place of to be drawn on the next `update`. */
  materializePlaceholder(placeholder: Element): boolean {
    let changed = false;
    for (const block of this.blocksBehind(placeholder)) changed = this.#undefer(block.id) || changed;
    return changed;
  }

  /** The top-level blocks a placeholder holds the place of (none for any other element). */
  blocksBehind(placeholder: Element): readonly Block[] {
    const run = this.#placeholderRuns.get(placeholder as HTMLElement);
    const blocks = this.#blocks;
    if (!run || !blocks || this.#placeholders.get(run.first) !== placeholder) return [];
    return blocks.slice(run.start, run.start + run.count);
  }

  /** The top-level blocks behind the placeholder whose first block is `firstId` (a copy of a placeholder carries that id). */
  blocksBehindRun(firstId: BlockId): readonly Block[] {
    const placeholder = this.#placeholders.get(firstId);
    return placeholder ? this.blocksBehind(placeholder) : [];
  }

  /** The placeholder holding the place of the undrawn top-level block at `index` of `blocks`, if there is one. */
  placeholderAt(blocks: readonly Block[], index: number): HTMLElement | undefined {
    // A placeholder goes by the first block it stands for, at most BLOCKS_PER_PLACEHOLDER back.
    for (let i = index; i >= 0 && i > index - BLOCKS_PER_PLACEHOLDER && this.#deferred.has(blocks[i]!.id); i--) {
      const placeholder = this.#placeholders.get(blocks[i]!.id);
      if (placeholder) return placeholder;
    }
    return undefined;
  }

  /**
   * Draws `blocks` into a new element of `doc`, as this tree would (for the clipboard). Pass a
   * document with no window (`implementation.createHTMLDocument`) so images don't load and custom
   * elements don't upgrade. This tree is left as it is.
   */
  drawDetached(blocks: readonly Block[], doc: Document): HTMLElement {
    const holder = element(doc, "div");
    new BlockTree(holder, this.#renderers, this.#schema).update(blocks);
    return holder;
  }

  /** The first or last text block behind a placeholder, with the length of its text, or null. */
  textEndBehind(placeholder: Element, end: "first" | "last"): { id: BlockId; length: number } | null {
    return textEnd(this.blocksBehind(placeholder), end, (block) => (isUnknownBlock(block, this.#renderers, this.#schema) ? "atom" : blockKind(block, this.#schema)));
  }

  #undefer(id: BlockId): boolean {
    if (!this.#deferred.delete(id)) return false;
    this.#isStale = true;
    return true;
  }

  /** Index in `blocks` of the top-level block that is or holds `id`, or -1. */
  #topLevelIndex(blocks: readonly Block[], id: BlockId): number {
    const entry = this.#rendered.get(id);
    let topId = id;
    if (entry) {
      let el: HTMLElement = entry.dom;
      while (el.parentElement && el.parentElement !== this.#root) el = el.parentElement;
      topId = el.getAttribute(BLOCK_ATTR) ?? id;
    }
    const index = blocks.findIndex((block) => block.id === topId);
    if (index >= 0 || entry) return index;
    // Not drawn and not top-level: inside a block not drawn yet.
    return blocks.findIndex((block) => this.#deferred.has(block.id) && holds(block, id));
  }

  /**
   * Renders `blocks` into the root. Blocks in `force` are rebuilt even if unchanged; `preview` shows
   * a composition in one block without touching the document.
   */
  update(
    blocks: readonly Block[],
    force: ReadonlySet<BlockId> = new Set(),
    preview?: { blockId: BlockId; composition: CompositionPreview },
  ): void {
    this.lastRendered = [];
    if (blocks === this.#blocks && force.size === 0 && !preview && !this.#isStale) return;
    this.#isStale = false;
    const dropped: RenderedBlock[] = [];
    if (this.#deferred.size > 0 || this.#placeholders.size > 0) this.#reconcileTopLevel(blocks, force, preview, dropped);
    else this.#reconcile(this.#root, blocks, true, force, preview, dropped);
    this.#blocks = blocks;
    for (const entry of dropped) {
      if (!entry.dom.isConnected || !this.#root.contains(entry.dom)) this.#forget(entry);
    }
  }

  #forget(entry: RenderedBlock): void {
    if (this.#rendered.get(entry.block.id) === entry) this.#rendered.delete(entry.block.id);
    for (const child of entry.block.children ?? []) {
      const childEntry = this.#rendered.get(child.id);
      if (childEntry && !this.#root.contains(childEntry.dom)) this.#forget(childEntry);
    }
  }

  #reconcile(
    parent: HTMLElement,
    blocks: readonly Block[],
    isTopLevel: boolean,
    force: ReadonlySet<BlockId>,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
    dropped: RenderedBlock[],
  ): void {
    const wanted: HTMLElement[] = [];
    for (const block of blocks) wanted.push(this.#renderBlock(block, force, preview, dropped).dom);
    for (const el of wanted) el.classList.toggle("molat-top", isTopLevel);
    this.#place(parent, wanted, dropped);
  }

  /**
   * Reconciles the top level when some blocks are not drawn yet: each run of them is held by
   * placeholders of up to BLOCKS_PER_PLACEHOLDER blocks, sized to their estimated height. A block
   * forced or previewed is drawn.
   */
  #reconcileTopLevel(
    blocks: readonly Block[],
    force: ReadonlySet<BlockId>,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
    dropped: RenderedBlock[],
  ): void {
    const wanted: HTMLElement[] = [];
    const placeholders = new Map<BlockId, HTMLElement>();
    let runStart = -1;
    let skipped = 0;
    const endRun = (end: number) => {
      for (let start = runStart; start < end; start += BLOCKS_PER_PLACEHOLDER) {
        wanted.push(this.#placeholderFor(blocks, start, Math.min(BLOCKS_PER_PLACEHOLDER, end - start), placeholders));
      }
      runStart = -1;
    };
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!;
      if (this.#deferred.has(block.id)) {
        if (!force.has(block.id) && preview?.blockId !== block.id) {
          skipped++;
          if (runStart < 0) runStart = i;
          continue;
        }
        this.#deferred.delete(block.id);
      }
      if (runStart >= 0) endRun(i);
      const el = this.#renderBlock(block, force, preview, dropped).dom;
      el.classList.add("molat-top");
      wanted.push(el);
    }
    if (runStart >= 0) endRun(blocks.length);
    for (const [first, el] of this.#placeholders) {
      if (placeholders.get(first) !== el) this.placeholderWatcher?.unobserve(el);
    }
    this.#placeholders = placeholders;
    // Undrawn blocks that were removed, or moved inside another block (where they are drawn), are forgotten.
    if (skipped !== this.#deferred.size) {
      const present = new Set(blocks.map((block) => block.id));
      for (const id of [...this.#deferred]) if (!present.has(id)) this.#deferred.delete(id);
    }
    this.#place(this.#root, wanted, dropped);
  }

  /** The placeholder for `count` undrawn top-level blocks from `start`: the one already there for that run, else a new one. */
  #placeholderFor(blocks: readonly Block[], start: number, count: number, placeholders: Map<BlockId, HTMLElement>): HTMLElement {
    const first = blocks[start]!.id;
    let el = this.#placeholders.get(first);
    if (!el || this.#placeholderRuns.get(el)?.count !== count) {
      if (!el) {
        el = element(this.#root.ownerDocument, "div");
        el.setAttribute(DEFERRED_ATTR, first);
        el.contentEditable = "false";
        this.placeholderWatcher?.observe(el);
      }
      let em = 0;
      for (let i = start; i < start + count; i++) em += estimatedHeight(blocks[i]!);
      el.style.height = `${Math.round(em * 100) / 100}em`;
    }
    this.#placeholderRuns.set(el, { first, start, count });
    placeholders.set(first, el);
    return el;
  }

  /**
   * Places `wanted` as the children of `parent`, in order, moving only those out of place, then
   * drops the rest (including anything the browser inserted on its own). A child that is not wanted
   * is dropped where it stands, so removing one block doesn't move every block after it.
   */
  #place(parent: HTMLElement, wanted: readonly HTMLElement[], dropped: RenderedBlock[]): void {
    let isWanted: Set<Node> | undefined;
    let cursor: ChildNode | null = parent.firstChild;
    for (const el of wanted) {
      if (cursor !== el) {
        isWanted ??= new Set(wanted);
        while (cursor && cursor !== el && !isWanted.has(cursor)) cursor = this.#drop(cursor, dropped);
      }
      if (cursor === el) cursor = el.nextSibling;
      else parent.insertBefore(el, cursor);
    }
    while (cursor) cursor = this.#drop(cursor, dropped);
  }

  /** Removes a child that is no longer wanted and returns the sibling that followed it. */
  #drop(child: ChildNode, dropped: RenderedBlock[]): ChildNode | null {
    const next = child.nextSibling;
    const id = child.nodeType === 1 ? (child as Element).getAttribute(BLOCK_ATTR) : null;
    const entry = id ? this.#rendered.get(id) : undefined;
    if (entry && entry.dom === child) dropped.push(entry);
    child.remove();
    return next;
  }

  #renderBlock(
    block: Block,
    force: ReadonlySet<BlockId>,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
    dropped: RenderedBlock[],
    walksChildren = true,
  ): RenderedBlock {
    let entry = this.#rendered.get(block.id);
    const isForced = force.has(block.id) || preview?.blockId === block.id;
    // A container must be walked when anything inside it may be forced or previewed.
    const mustWalk = entry?.kind === "container" && (force.size > 0 || preview !== undefined);
    if (entry && entry.block === block && !isForced && !mustWalk) return entry;
    const isUnknown = isUnknownBlock(block, this.#renderers, this.#schema);
    // Shown as one whole block: selected, moved and deleted as a whole, never edited inside.
    const kind = isUnknown ? "atom" : blockKind(block, this.#schema);
    const isSameShape = !!entry && entry.kind === kind && entry.block.type === block.type;
    const attrsChanged = !!entry && !sameAttrs(entry.block.attrs, block.attrs);
    if (entry && isSameShape && attrsChanged && entry.update?.(block)) {
      // Updated in place: the element keeps its state; only the content below may need drawing.
      this.lastRendered.push(block.id);
      if (kind === "text" && (entry.block.content !== block.content || isForced)) {
        renderInlines(entry.contentDOM, block.content ?? [], this.#renderers, this.#previewFor(block, preview), this.#schema);
      }
    } else if (!entry || !isSameShape || attrsChanged || isUnknown) {
      // A placeholder shows the block's text, so it is rebuilt whenever the block changes (a remote edit).
      if (entry) dropped.push(entry);
      entry = createBlockView(block, kind, this.#renderers, this.#root.ownerDocument, this.#schema);
      this.#rendered.set(block.id, entry);
      this.lastRendered.push(block.id);
      if (kind === "text") renderInlines(entry.contentDOM, block.content ?? [], this.#renderers, this.#previewFor(block, preview), this.#schema);
    } else if (kind === "text") {
      if (entry.block.content !== block.content || isForced) {
        renderInlines(entry.contentDOM, block.content ?? [], this.#renderers, this.#previewFor(block, preview), this.#schema);
        this.lastRendered.push(block.id);
      }
    }
    // A block just drawn has no marking yet; one kept is marked again only when its suggestion, type or attrs changed.
    if (entry.block === block ? block.suggestion : entry.block.suggestion !== block.suggestion || attrsChanged) markSuggestedBlock(entry.dom, block, this.#renderers.authorNames);
    entry.block = block;
    if (kind === "container" && walksChildren) {
      if (block.type === "table" && entry.contentDOM.tagName === "TABLE") this.#layoutTable(entry.contentDOM, block, force, preview, dropped);
      else this.#reconcile(entry.contentDOM, block.children ?? [], false, force, preview, dropped);
    }
    return entry;
  }

  /**
   * Lays a table's children out as HTML wants them: the caption first, columns in a <colgroup>,
   * rows in a <tbody>. Anything else the table holds (a second caption) is kept, hidden, so it
   * isn't lost. When the grid can't be read (too_large), rows and cells are drawn without spans.
   */
  #layoutTable(
    table: HTMLElement,
    block: Block,
    force: ReadonlySet<BlockId>,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
    dropped: RenderedBlock[],
  ): void {
    let parts = this.#tableParts.get(table);
    if (!parts) {
      const doc = table.ownerDocument;
      parts = { colgroup: element(doc, "colgroup"), tbody: element(doc, "tbody") };
      this.#tableParts.set(table, parts);
    }
    const grid = gridOf(block);
    const layout = grid.ok ? layoutOf(grid.value) : null;
    let caption: HTMLElement | null = null;
    const columns: HTMLElement[] = [];
    const rows: HTMLElement[] = [];
    const hidden: HTMLElement[] = [];
    for (const child of block.children ?? []) {
      const isRow = child.type === "table_row";
      const entry = this.#renderBlock(child, force, preview, dropped, !isRow);
      let isShown = true;
      if (isRow) {
        this.#layoutRow(entry, child, layout, force, preview, dropped);
        rows.push(entry.dom);
      } else if (child.type === "table_column") columns.push(entry.dom);
      else if (child.type === "table_caption" && caption === null) caption = entry.dom;
      else {
        isShown = false;
        hidden.push(entry.dom);
      }
      if (entry.dom.hidden === isShown) entry.dom.hidden = !isShown;
    }
    this.#place(parts.colgroup, columns, dropped);
    this.#place(parts.tbody, [...rows, ...hidden], dropped);
    this.#place(table, caption ? [caption, parts.colgroup, parts.tbody] : [parts.colgroup, parts.tbody], dropped);
  }

  /**
   * Lays out one row from the grid: shown cells in column order with their (clipped) spans, a
   * placeholder for each run of gaps, and cells the grid doesn't show (an orphan, an overlap)
   * hidden at the end, kept until repair moves their content.
   */
  #layoutRow(
    entry: RenderedBlock,
    row: Block,
    layout: TableLayout | null,
    force: ReadonlySet<BlockId>,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
    dropped: RenderedBlock[],
  ): void {
    const tr = entry.contentDOM;
    const r = layout?.rowIndex.get(row.id);
    const isHeaderRow = row.attrs?.header === true;
    const placed: { column: number; el: HTMLElement }[] = [];
    const hidden: HTMLElement[] = [];
    for (const child of row.children ?? []) {
      const cellEntry = this.#renderBlock(child, force, preview, dropped);
      const place = layout?.grid.placeOfCell(child.id);
      const column = place && layout?.grid.columns[place.column];
      const isInHeaderColumn = column?.attrs?.header === true;
      drawCellAs(cellEntry, child.type === "table_header" || isHeaderRow || isInHeaderColumn ? "TH" : "TD");
      const cell = cellEntry.dom;
      if (!layout) {
        setCellSpans(cell, 1, 1);
        if (cell.hidden) cell.hidden = false;
        placed.push({ column: placed.length, el: cell });
        continue;
      }
      if (!place || place.row !== r) {
        if (!cell.hidden) cell.hidden = true;
        hidden.push(cell);
        continue;
      }
      if (cell.hidden) cell.hidden = false;
      setCellSpans(cell, place.rowspan, place.colspan);
      const align = column?.attrs?.align;
      const textAlign = typeof align === "string" && ALIGNMENTS.has(align) ? align : "";
      if (cell.style.textAlign !== textAlign) cell.style.textAlign = textAlign;
      if (cell.tagName === "TH") {
        const scope = isHeaderRow ? "col" : isInHeaderColumn ? "row" : "";
        if (scope) cell.setAttribute("scope", scope);
        else cell.removeAttribute("scope");
      }
      placed.push({ column: place.column, el: cell });
    }
    if (layout && r !== undefined) {
      const spare = [...tr.children].filter((el): el is HTMLElement => el.hasAttribute(GAP_ATTR));
      let next = 0;
      for (const run of layout.gaps.get(r) ?? []) {
        let gap = spare[next++];
        if (!gap) {
          gap = element(tr.ownerDocument, "td");
          gap.setAttribute(GAP_ATTR, "");
          gap.contentEditable = "false";
        }
        setCellSpans(gap, 1, run.span);
        placed.push({ column: run.column, el: gap });
      }
    }
    placed.sort((a, b) => a.column - b.column);
    this.#place(tr, [...placed.map((item) => item.el), ...hidden], dropped);
  }

  #previewFor(
    block: Block,
    preview: { blockId: BlockId; composition: CompositionPreview } | undefined,
  ): CompositionPreview | undefined {
    return preview?.blockId === block.id ? preview.composition : undefined;
  }
}
